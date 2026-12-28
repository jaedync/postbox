//! Turn command-line paths into a publish plan: kind, title, entry and files.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use postbox_artifacts::bundle::{validate_path, viewer_for, Viewer, INDEX_HTML, MAX_BUNDLE_FILES};

use super::refs::{references, target_path, DocumentKind};

/// Folder entries that never belong to a published artifact.
const SKIPPED_NAMES: &[&str] = &[
    ".git", ".hg", ".svn", ".jj", ".DS_Store", "Thumbs.db", "desktop.ini", "node_modules", "__pycache__",
    ".venv", "venv", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".direnv", ".idea", ".vscode",
];
/// Largest document that this command reads for its references and title.
const MAX_DOCUMENT_BYTES: u64 = 16 * 1024 * 1024;

/// Files by their path in the artifact, and what the reader of the output must know.
#[derive(Debug, Default)]
pub struct FileSet {
    pub files: BTreeMap<String, PathBuf>,
    pub warnings: Vec<String>,
}

fn is_skipped(name: &str) -> bool {
    SKIPPED_NAMES.contains(&name) || name == ".env" || name.starts_with(".env.") || name.starts_with("._")
}

/// Open a regular file without following a symbolic link on the final path component and verify
/// `fstat` reports a regular file on the opened descriptor.
pub(super) fn open_regular_nofollow(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    let file = {
        use rustix::fs::{Mode, OFlags};

        let fd = rustix::fs::open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(std::io::Error::from)?;
        std::fs::File::from(fd)
    };
    #[cfg(not(unix))]
    let file = {
        if std::fs::symlink_metadata(path)?.file_type().is_symlink() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "refusing to follow symbolic link",
            ));
        }
        std::fs::File::open(path)?
    };
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    Ok(file)
}

fn read_document(path: &Path) -> Result<Option<String>, String> {
    let fail = |e: std::io::Error| format!("cannot read {}: {e}", path.display());
    let file = open_regular_nofollow(path).map_err(fail)?;
    if file.metadata().map_err(fail)?.len() > MAX_DOCUMENT_BYTES {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MAX_DOCUMENT_BYTES).read_to_end(&mut bytes).map_err(fail)?;
    Ok(String::from_utf8(bytes).ok())
}

fn document_kind(path: &str) -> Option<DocumentKind> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    DocumentKind::from_extension(&ext)
}

impl FileSet {
    fn insert(&mut self, name: String, path: PathBuf) -> Result<bool, String> {
        validate_path(&name).map_err(|e| e.to_string())?;
        if let Some(present) = self.files.get(&name) {
            if *present == path {
                return Ok(false);
            }
            return Err(format!(
                "{} and {} are both named {name}; put them in one folder and publish the folder",
                present.display(),
                path.display()
            ));
        }
        self.files.insert(name, path);
        if self.files.len() > MAX_BUNDLE_FILES {
            return Err(format!("more than {MAX_BUNDLE_FILES} files; publish a zip archive or a smaller folder"));
        }
        Ok(true)
    }

    /// Add a folder below `prefix`. A link that leaves the folder is not followed.
    pub fn add_folder(&mut self, folder: &Path, prefix: &str) -> Result<(), String> {
        let fail = |path: &Path, e: std::io::Error| format!("cannot read {}: {e}", path.display());
        let root = folder.canonicalize().map_err(|e| fail(folder, e))?;
        let mut pending = vec![(root.clone(), prefix.to_string())];
        while let Some((dir, prefix)) = pending.pop() {
            for entry in std::fs::read_dir(&dir).map_err(|e| fail(&dir, e))? {
                let path = entry.map_err(|e| fail(&dir, e))?.path();
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    self.warnings.push(format!("skipped {}: its name is not UTF-8", path.display()));
                    continue;
                };
                if is_skipped(name) {
                    if name.starts_with(".env") {
                        self.warnings.push(format!("skipped {}: it can hold secrets", path.display()));
                    }
                    continue;
                }
                let name = format!("{prefix}{name}");
                if let Err(e) = validate_path(&name) {
                    self.warnings.push(format!("skipped {}: {e}", path.display()));
                    continue;
                }
                let kind = std::fs::symlink_metadata(&path).map_err(|e| fail(&path, e))?.file_type();
                if kind.is_dir() {
                    pending.push((path, format!("{name}/")));
                } else if kind.is_file() {
                    self.insert(name, path)?;
                } else if kind.is_symlink() {
                    match path.canonicalize() {
                        Ok(target)
                            if target.starts_with(&root)
                                && std::fs::symlink_metadata(&target)
                                    .is_ok_and(|m| m.file_type().is_file()) =>
                        {
                            self.insert(name, target)?;
                        }
                        _ => self.warnings.push(format!("skipped the link {}", path.display())),
                    }
                }
            }
        }
        Ok(())
    }

    /// Add one file, then the local files that it and its style sheets, scripts and pages use.
    pub fn add_file(&mut self, file: &Path) -> Result<String, String> {
        let real = file.canonicalize().map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        let name = file.file_name().and_then(|n| n.to_str()).ok_or("the file name is not UTF-8")?.to_string();
        // The links of a document start at the folder that the user named, not at a link target.
        let folder = file.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let root = folder.canonicalize().map_err(|e| format!("cannot read {}: {e}", folder.display()))?;
        self.insert(name.clone(), real)?;
        let mut pending = vec![name.clone()];
        while let Some(document) = pending.pop() {
            pending.extend(self.add_references(&root, &document)?);
        }
        Ok(name)
    }

    fn add_references(&mut self, root: &Path, document: &str) -> Result<Vec<String>, String> {
        let Some(kind) = document_kind(document) else {
            return Ok(Vec::new());
        };
        let Some(text) = read_document(&self.files[document])? else {
            return Ok(Vec::new());
        };
        let folder = document.rsplit_once('/').map_or("", |(folder, _)| folder);
        let mut added = Vec::new();
        for reference in references(kind, &text) {
            let Some(target) = target_path(&reference.target) else {
                continue;
            };
            // A script resolves a plain string from its page, and a module from itself.
            let folders = if reference.certain { vec![folder] } else { vec![folder, ""] };
            let mut problem = None;
            for folder in folders {
                match locate(root, folder, &target) {
                    Ok(Some((name, path))) => {
                        if !self.files.contains_key(&name) && self.insert(name.clone(), path)? {
                            added.push(name);
                        }
                        problem = None;
                        break;
                    }
                    Ok(None) => {}
                    Err(text) => problem = Some(text),
                }
            }
            if let Some(problem) = problem.filter(|_| reference.certain) {
                self.warnings.push(format!("{document}:{}: {target} {problem}", reference.line));
            }
        }
        Ok(added)
    }
}

const OUTSIDE: &str = "is outside the folder of the page and was not published";

/// File of a target. None for a folder without an index page.
fn locate(root: &Path, folder: &str, target: &str) -> Result<Option<(String, PathBuf)>, &'static str> {
    let mut name = join(folder, target).ok_or(OUTSIDE)?;
    let mut real = root.join(&name).canonicalize().map_err(|_| "does not exist")?;
    if real.is_dir() {
        let index = real.join(INDEX_HTML);
        if !index.is_file() {
            return Ok(None);
        }
        real = index.canonicalize().map_err(|_| "does not exist")?;
        name = if name.is_empty() { INDEX_HTML.into() } else { format!("{name}/{INDEX_HTML}") };
    }
    if real.starts_with(root)
        && std::fs::symlink_metadata(&real).is_ok_and(|m| m.file_type().is_file())
    {
        Ok(Some((name, real)))
    } else {
        Err(OUTSIDE)
    }
}

/// Join a relative target to a folder of the artifact. None when it leaves the artifact.
fn join(folder: &str, target: &str) -> Option<String> {
    let mut parts: Vec<&str> = folder.split('/').filter(|p| !p.is_empty()).collect();
    for part in target.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

fn squeeze(text: &str) -> Option<String> {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = clean.chars().take(200).collect();
    (!short.is_empty()).then_some(short)
}

fn decode_entities(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
}

/// Title from the content of a document: its title element or its first heading.
pub fn document_title(name: &str, text: &str) -> Option<String> {
    match viewer_for(name) {
        Viewer::Page => {
            let lower = text.to_ascii_lowercase();
            let open = lower.find("<title")?;
            let start = open + lower[open..].find('>')? + 1;
            let end = start + lower[start..].find("</title")?;
            squeeze(&decode_entities(&text[start..end]))
        }
        Viewer::Markdown => {
            let mut in_code = false;
            text.lines().find_map(|line| {
                if line.trim_start().starts_with("```") {
                    in_code = !in_code;
                }
                let hashes = line.bytes().take_while(|b| *b == b'#').count();
                let heading = !in_code && (1..=6).contains(&hashes) && line[hashes..].starts_with(' ');
                if heading { squeeze(line[hashes..].trim_end_matches('#')) } else { None }
            })
        }
        _ => None,
    }
}

/// File name without its extension.
pub fn stem(path: &Path) -> String {
    path.file_stem().and_then(|s| s.to_str()).unwrap_or("artifact").to_string()
}

/// Title of a resolved file using `display_name` for viewer type and fallback stem.
pub fn file_title_for(path: &Path, display_name: &str) -> Result<String, String> {
    let title = match viewer_for(display_name) {
        Viewer::Page | Viewer::Markdown => {
            read_document(path)?.and_then(|text| document_title(display_name, &text))
        }
        Viewer::Text | Viewer::Download => squeeze(display_name),
        _ => None,
    };
    Ok(title.unwrap_or_else(|| stem(Path::new(display_name))))
}

/// Title of a file: from its content, else from its name. The type of a source file is a part of its name.
#[cfg_attr(not(test), allow(dead_code))]
pub fn file_title(path: &Path) -> Result<String, String> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    file_title_for(path, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    #[test]
    fn a_page_takes_its_files_and_reports_the_rest() {
        let dir = tree(&[
            ("site/p.html", "<link href=css/a.css rel=stylesheet>\n<img src=gone.png>\n<img src=../secret.txt><a href=sub/>s</a>"),
            ("site/css/a.css", "@import 'b.css'; .a{background:url(../img/i.png)}"),
            ("site/css/b.css", ""),
            ("site/img/i.png", "i"),
            ("site/sub/index.html", "<img src=../img/i.png><script type=module src=m.js></script>"),
            ("site/sub/m.js", "import './n.js'; load('img/page.png'); load('data.bin'); load('none.bin')"),
            ("site/img/page.png", ""),
            ("site/sub/data.bin", ""),
            ("site/sub/n.js", ""),
            ("site/unused.png", ""),
            ("secret.txt", "s"),
        ]);
        let mut set = FileSet::default();
        assert_eq!(set.add_file(&dir.path().join("site/p.html")).unwrap(), "p.html");
        let names: Vec<&str> = set.files.keys().map(String::as_str).collect();
        assert_eq!(names, ["css/a.css", "css/b.css", "img/i.png", "img/page.png", "p.html", "sub/data.bin", "sub/index.html", "sub/m.js", "sub/n.js"]);
        assert_eq!(set.warnings, [
            "p.html:2: gone.png does not exist",
            "p.html:3: ../secret.txt is outside the folder of the page and was not published",
        ]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_skips_tool_folders_secrets_and_links_that_leave_it() {
        let dir = tree(&[
            ("f/index.html", ""), ("f/a/b.txt", ""), ("f/.git/config", ""), ("f/node_modules/x/i.js", ""),
            ("f/.DS_Store", ""), ("f/.env", "K=1"), ("f/.well-known/x", ""), ("secret", ""),
        ]);
        let link = |to: &str, name: &str| std::os::unix::fs::symlink(dir.path().join(to), dir.path().join("f").join(name)).unwrap();
        link("secret", "out");
        link("f/a/b.txt", "in.txt");
        link("f", "loop");
        let mut set = FileSet::default();
        set.add_folder(&dir.path().join("f"), "").unwrap();
        let names: Vec<&str> = set.files.keys().map(String::as_str).collect();
        assert_eq!(names, [".well-known/x", "a/b.txt", "in.txt", "index.html"]);
        assert_eq!(set.warnings.len(), 3, "{:?}", set.warnings);
    }

    #[test]
    fn a_link_in_a_page_cannot_leave_its_folder() {
        let dir = tree(&[("s/p.html", "<img src=x.png>"), ("secret.png", "")]);
        std::os::unix::fs::symlink(dir.path().join("secret.png"), dir.path().join("s/x.png")).unwrap();
        let mut set = FileSet::default();
        set.add_file(&dir.path().join("s/p.html")).unwrap();
        assert_eq!((set.files.len(), set.warnings.len()), (1, 1));
    }

    #[test]
    fn titles_come_from_the_content() {
        assert_eq!(document_title("a.html", "<TITLE lang=x>A &amp;\n B</title>").as_deref(), Some("A & B"));
        assert_eq!(document_title("a.html", "<title> </title>"), None);
        assert_eq!(document_title("a.md", "```\n# no\n```\ntext\n## Yes ##\n").as_deref(), Some("Yes"));
        assert_eq!(document_title("a.rs", "# x"), None);
        assert_eq!(join("a/b", "../c.png").as_deref(), Some("a/c.png"));
        assert_eq!(join("a", "../../c.png"), None);
    }

    #[test]
    fn a_source_file_keeps_its_extension_in_the_title() {
        for (name, title) in [("scan.py", "scan.py"), ("run.tar.gz", "run.tar.gz"), ("knot.glb", "knot"), ("rows.csv", "rows")] {
            assert_eq!(file_title(Path::new(name)).as_deref(), Ok(title));
        }
    }

    #[cfg(unix)]
    #[test]
    fn read_document_refuses_symlink_swap() {
        let dir = tree(&[("outside/secret.html", "<title>Secret</title>"), ("site/page.html", "<title>Safe</title>")]);
        let page = dir.path().join("site/page.html");
        std::fs::remove_file(&page).unwrap();
        std::os::unix::fs::symlink(dir.path().join("outside/secret.html"), &page).unwrap();
        let err = read_document(&page).unwrap_err();
        assert!(err.contains("cannot read"), "expected read failure on symlink swap, got: {err}");
    }
}
