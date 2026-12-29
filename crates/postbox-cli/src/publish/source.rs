//! Turn command-line paths into a publish plan: kind, title, entry and files.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use postbox_artifacts::bundle::{validate_path, viewer_for, Viewer, INDEX_HTML, MAX_BUNDLE_FILES};

use super::refs::{references, target_path, DocumentKind};

/// Folder entries that never belong to a published artifact (compared lowercase).
const SKIPPED_NAMES_LOWER: &[&str] = &[
    ".git", ".hg", ".svn", ".jj", ".ds_store", "thumbs.db", "desktop.ini", "node_modules", "__pycache__",
    ".venv", "venv", ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".direnv", ".idea", ".vscode",
];
/// Ancestor directories excluded even on explicit file paths (`.cache` stays allowed as an ancestor
/// so reports saved under user cache folders remain publishable).
const EXPLICIT_EXCLUDED_ANCESTORS_LOWER: &[&str] = &[
    ".git", ".hg", ".svn", ".jj", ".ds_store", "thumbs.db", "desktop.ini", "node_modules", "__pycache__",
    ".venv", "venv", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".direnv", ".idea", ".vscode",
];
/// Largest document that this command reads for its references and title.
const MAX_DOCUMENT_BYTES: u64 = 16 * 1024 * 1024;

/// Closed classification for excluded path segments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ExclusionReason {
    SecretEnv,
    SkippedEntry,
}

/// Files by their path in the artifact, and what the reader of the output must know.
#[derive(Debug, Default)]
pub struct FileSet {
    pub files: BTreeMap<String, PathBuf>,
    pub warnings: Vec<String>,
}

fn is_env_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == ".env" || lower.starts_with(".env.")
}

fn segment_exclusion(name: &str) -> Option<ExclusionReason> {
    if is_env_name(name) {
        return Some(ExclusionReason::SecretEnv);
    }
    let lower = name.to_ascii_lowercase();
    if SKIPPED_NAMES_LOWER.contains(&lower.as_str()) || name.starts_with("._") {
        return Some(ExclusionReason::SkippedEntry);
    }
    None
}

fn path_exclusion(rel: &Path) -> Option<ExclusionReason> {
    let mut skipped = false;
    for comp in rel.components() {
        if let std::path::Component::Normal(part) = comp {
            let name = part.to_string_lossy();
            match segment_exclusion(&name) {
                Some(ExclusionReason::SecretEnv) => return Some(ExclusionReason::SecretEnv),
                Some(ExclusionReason::SkippedEntry) => skipped = true,
                None => {}
            }
        }
    }
    skipped.then_some(ExclusionReason::SkippedEntry)
}

fn ancestor_path_exclusion(path: &Path) -> Option<ExclusionReason> {
    let mut skipped = false;
    for comp in path.components() {
        if let std::path::Component::Normal(part) = comp {
            let name = part.to_string_lossy();
            if is_env_name(&name) {
                return Some(ExclusionReason::SecretEnv);
            }
            let lower = name.to_ascii_lowercase();
            if EXPLICIT_EXCLUDED_ANCESTORS_LOWER.contains(&lower.as_str()) || name.starts_with("._") {
                skipped = true;
            }
        }
    }
    skipped.then_some(ExclusionReason::SkippedEntry)
}

fn explicit_path_exclusion(path: &Path) -> Option<ExclusionReason> {
    let mut skipped = false;
    if let Some(part) = path.file_name() {
        let name = part.to_string_lossy();
        match segment_exclusion(&name) {
            Some(ExclusionReason::SecretEnv) => return Some(ExclusionReason::SecretEnv),
            Some(ExclusionReason::SkippedEntry) => skipped = true,
            None => {}
        }
    }
    match ancestor_path_exclusion(path) {
        Some(ExclusionReason::SecretEnv) => Some(ExclusionReason::SecretEnv),
        Some(ExclusionReason::SkippedEntry) => Some(ExclusionReason::SkippedEntry),
        None => skipped.then_some(ExclusionReason::SkippedEntry),
    }
}

pub(super) fn check_explicit_path(given: &Path, real: &Path) -> Result<(), String> {
    let reason = match (explicit_path_exclusion(given), explicit_path_exclusion(real)) {
        (Some(ExclusionReason::SecretEnv), _) | (_, Some(ExclusionReason::SecretEnv)) => {
            Some(ExclusionReason::SecretEnv)
        }
        (Some(ExclusionReason::SkippedEntry), _) | (_, Some(ExclusionReason::SkippedEntry)) => {
            Some(ExclusionReason::SkippedEntry)
        }
        (None, None) => None,
    };
    match reason {
        Some(ExclusionReason::SecretEnv) => {
            Err(format!("refusing to publish {}: it can hold secrets", given.display()))
        }
        Some(ExclusionReason::SkippedEntry) => {
            Err(format!("refusing to publish {}: excluded path", given.display()))
        }
        None => Ok(()),
    }
}

pub(super) fn check_reference_root(given: &Path, folder: &Path, root: &Path) -> Result<(), String> {
    let reason = match (ancestor_path_exclusion(folder), ancestor_path_exclusion(root)) {
        (Some(ExclusionReason::SecretEnv), _) | (_, Some(ExclusionReason::SecretEnv)) => {
            Some(ExclusionReason::SecretEnv)
        }
        (Some(ExclusionReason::SkippedEntry), _) | (_, Some(ExclusionReason::SkippedEntry)) => {
            Some(ExclusionReason::SkippedEntry)
        }
        (None, None) => None,
    };
    match reason {
        Some(ExclusionReason::SecretEnv) => {
            Err(format!("refusing to publish {}: it can hold secrets", given.display()))
        }
        Some(ExclusionReason::SkippedEntry) => {
            Err(format!("refusing to publish {}: excluded path", given.display()))
        }
        None => Ok(()),
    }
}

#[cfg(unix)]
fn open_step_dir_flags() -> rustix::fs::OFlags {
    use rustix::fs::OFlags;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
    }
}

#[cfg(unix)]
fn open_path_nofollow_unix(path: &Path, final_flags: rustix::fs::OFlags) -> std::io::Result<rustix::fd::OwnedFd> {
    use std::path::Component;
    use rustix::fd::OwnedFd;
    use rustix::fs::{openat, Mode, OFlags, CWD};

    let mut comps = path.components().peekable();
    let mut dir_fd: Option<OwnedFd> = match comps.peek() {
        Some(Component::RootDir) => {
            comps.next();
            #[cfg(any(target_os = "linux", target_os = "android"))]
            let root_flags = OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC;
            #[cfg(not(any(target_os = "linux", target_os = "android")))]
            let root_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
            Some(openat(CWD, "/", root_flags, Mode::empty()).map_err(std::io::Error::from)?)
        }
        Some(_) => None,
        None => {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "empty path"));
        }
    };

    if comps.peek().is_none() {
        if final_flags.contains(OFlags::DIRECTORY) {
            return openat(CWD, "/", final_flags, Mode::empty()).map_err(std::io::Error::from);
        }
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "path does not name a file"));
    }

    let step_flags = open_step_dir_flags();
    while let Some(comp) = comps.next() {
        let seg = match comp {
            Component::Normal(s) => s,
            Component::CurDir => continue,
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "refusing non-normal path component",
                ));
            }
        };
        let is_last = comps.peek().is_none();
        let flags = if is_last { final_flags } else { step_flags };
        let next_fd = match dir_fd.as_ref() {
            Some(parent) => openat(parent, seg, flags, Mode::empty()),
            None => openat(CWD, seg, flags, Mode::empty()),
        }
        .map_err(std::io::Error::from)?;
        if is_last {
            return Ok(next_fd);
        }
        dir_fd = Some(next_fd);
    }
    Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "path does not name a file"))
}

#[cfg(unix)]
fn open_dir_nofollow(path: &Path) -> std::io::Result<rustix::fd::OwnedFd> {
    use rustix::fs::OFlags;
    open_path_nofollow_unix(path, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC)
}

/// Open a regular file without following a symbolic link on ANY path component and verify
/// `fstat` reports a regular file on the opened descriptor.
pub(super) fn open_regular_nofollow(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    let file = {
        use rustix::fs::OFlags;

        let fd = open_path_nofollow_unix(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
        )?;
        std::fs::File::from(fd)
    };
    #[cfg(not(unix))]
    let file = {
        let mut prefix = PathBuf::new();
        for comp in path.components() {
            prefix.push(comp);
            if matches!(comp, std::path::Component::Normal(_))
                && std::fs::symlink_metadata(&prefix)?.file_type().is_symlink()
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "refusing to follow symbolic link",
                ));
            }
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
    file.take(MAX_DOCUMENT_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(fail)?;
    if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
        return Ok(None);
    }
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

    fn insert_folder_symlink(&mut self, root: &Path, link_path: &Path, name: String) -> Result<(), String> {
        match link_path.canonicalize() {
            Ok(target) => match target.strip_prefix(root) {
                Ok(rel) => match path_exclusion(rel) {
                    Some(ExclusionReason::SecretEnv) => {
                        self.warnings.push(format!(
                            "skipped the link {}: it can hold secrets",
                            link_path.display()
                        ));
                    }
                    Some(ExclusionReason::SkippedEntry) => {
                        self.warnings.push(format!("skipped the link {}", link_path.display()));
                    }
                    None if open_regular_nofollow(&target).is_ok() => {
                        self.insert(name, target)?;
                    }
                    None => self.warnings.push(format!("skipped the link {}", link_path.display())),
                },
                Err(_) => self.warnings.push(format!("skipped the link {}", link_path.display())),
            },
            Err(_) => self.warnings.push(format!("skipped the link {}", link_path.display())),
        }
        Ok(())
    }

    /// Add a folder below `prefix`. A link that leaves the folder or targets an excluded path is not followed.
    pub fn add_folder(&mut self, folder: &Path, prefix: &str) -> Result<(), String> {
        let fail = |path: &Path, e: std::io::Error| format!("cannot read {}: {e}", path.display());
        let root = folder.canonicalize().map_err(|e| fail(folder, e))?;
        check_explicit_path(folder, &root)?;
        let mut pending = vec![(root.clone(), prefix.to_string())];
        while let Some((dir, prefix)) = pending.pop() {
            #[cfg(unix)]
            {
                use std::ffi::OsStr;
                use std::os::unix::ffi::OsStrExt;
                use rustix::fs::{statat, AtFlags, Dir, FileType};

                let dir_fd = open_dir_nofollow(&dir).map_err(|e| fail(&dir, e))?;
                let reader = Dir::read_from(&dir_fd).map_err(|e| fail(&dir, std::io::Error::from(e)))?;
                for entry in reader {
                    let entry = entry.map_err(|e| fail(&dir, std::io::Error::from(e)))?;
                    let raw = entry.file_name().to_bytes();
                    if raw == b"." || raw == b".." {
                        continue;
                    }
                    let path = dir.join(OsStr::from_bytes(raw));
                    let Ok(entry_name) = std::str::from_utf8(raw) else {
                        self.warnings.push(format!("skipped {}: its name is not UTF-8", path.display()));
                        continue;
                    };
                    match segment_exclusion(entry_name) {
                        Some(ExclusionReason::SecretEnv) => {
                            self.warnings.push(format!("skipped {}: it can hold secrets", path.display()));
                            continue;
                        }
                        Some(ExclusionReason::SkippedEntry) => continue,
                        None => {}
                    }
                    let name = format!("{prefix}{entry_name}");
                    if let Err(e) = validate_path(&name) {
                        self.warnings.push(format!("skipped {}: {e}", path.display()));
                        continue;
                    }
                    let stat = statat(&dir_fd, entry.file_name(), AtFlags::SYMLINK_NOFOLLOW)
                        .map_err(|e| fail(&path, std::io::Error::from(e)))?;
                    match FileType::from_raw_mode(stat.st_mode) {
                        FileType::Directory => pending.push((path, format!("{name}/"))),
                        FileType::RegularFile => {
                            self.insert(name, path)?;
                        }
                        FileType::Symlink => self.insert_folder_symlink(&root, &path, name)?,
                        _ => {}
                    }
                }
            }
            #[cfg(not(unix))]
            {
                for entry in std::fs::read_dir(&dir).map_err(|e| fail(&dir, e))? {
                    let path = entry.map_err(|e| fail(&dir, e))?.path();
                    let Some(entry_name) = path.file_name().and_then(|n| n.to_str()) else {
                        self.warnings.push(format!("skipped {}: its name is not UTF-8", path.display()));
                        continue;
                    };
                    match segment_exclusion(entry_name) {
                        Some(ExclusionReason::SecretEnv) => {
                            self.warnings.push(format!("skipped {}: it can hold secrets", path.display()));
                            continue;
                        }
                        Some(ExclusionReason::SkippedEntry) => continue,
                        None => {}
                    }
                    let name = format!("{prefix}{entry_name}");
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
                        self.insert_folder_symlink(&root, &path, name)?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Add one file, then the local files that it and its style sheets, scripts and pages use.
    pub fn add_file(&mut self, file: &Path) -> Result<String, String> {
        let real = file.canonicalize().map_err(|e| format!("cannot read {}: {e}", file.display()))?;
        check_explicit_path(file, &real)?;
        let name = file.file_name().and_then(|n| n.to_str()).ok_or("the file name is not UTF-8")?.to_string();
        // The links of a document start at the folder that the user named, not at a link target.
        let folder = file.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let root = folder.canonicalize().map_err(|e| format!("cannot read {}: {e}", folder.display()))?;
        check_reference_root(file, folder, &root)?;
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
const SECRET_ENV: &str = "can hold secrets and was not published";
const EXCLUDED: &str = "is in a skipped folder and was not published";

/// File of a target. None for a folder without an index page.
fn locate(root: &Path, folder: &str, target: &str) -> Result<Option<(String, PathBuf)>, &'static str> {
    let mut name = join(folder, target).ok_or(OUTSIDE)?;
    match path_exclusion(Path::new(&name)) {
        Some(ExclusionReason::SecretEnv) => return Err(SECRET_ENV),
        Some(ExclusionReason::SkippedEntry) => return Err(EXCLUDED),
        None => {}
    }
    let mut real = root.join(&name).canonicalize().map_err(|_| "does not exist")?;
    if real.is_dir() {
        let index = real.join(INDEX_HTML);
        if !index.is_file() {
            return Ok(None);
        }
        real = index.canonicalize().map_err(|_| "does not exist")?;
        name = if name.is_empty() { INDEX_HTML.into() } else { format!("{name}/{INDEX_HTML}") };
    }
    let rel = real.strip_prefix(root).map_err(|_| OUTSIDE)?;
    match path_exclusion(rel) {
        Some(ExclusionReason::SecretEnv) => return Err(SECRET_ENV),
        Some(ExclusionReason::SkippedEntry) => return Err(EXCLUDED),
        None => {}
    }
    if open_regular_nofollow(&real).is_ok() {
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

    #[cfg(unix)]
    #[test]
    fn pb_h4_intra_folder_symlinks_to_env_and_git_are_skipped() {
        let dir = tree(&[
            ("f/index.html", "<title>Safe</title>"),
            ("f/sub/ok.txt", "ok"),
            ("f/.env", "API_KEY=secret-1"),
            ("f/.ENV.local", "API_KEY=secret-2"),
            ("f/.git/config", "[core]\n\trepositoryformatversion = 0\n"),
            ("f/.venv/pyvenv.cfg", "home = /usr/bin"),
        ]);
        let f = dir.path().join("f");
        std::os::unix::fs::symlink(f.join(".env"), f.join("config.bin")).unwrap();
        std::os::unix::fs::symlink(f.join(".ENV.local"), f.join("sub/env_local.txt")).unwrap();
        std::os::unix::fs::symlink(f.join(".git/config"), f.join("sub/git_link")).unwrap();
        std::os::unix::fs::symlink(f.join(".venv/pyvenv.cfg"), f.join("venv_link")).unwrap();

        let mut set = FileSet::default();
        set.add_folder(&f, "").unwrap();
        let names: Vec<&str> = set.files.keys().map(String::as_str).collect();
        assert_eq!(names, ["index.html", "sub/ok.txt"], "excluded symlink targets leaked: {:?}", set.files);
    }

    #[cfg(unix)]
    #[test]
    fn pb_h4_add_file_and_locate_exclude_env_git_and_symlinks_to_them() {
        let dir = tree(&[
            (
                "site/page.html",
                "<a href=\".env\">a</a>\n<a href=\".ENV.local\">b</a>\n<img src=\".git/config\">\n<a href=\"alias.bin\">c</a>\n<a href=\"sub/gitlink\">d</a>\n<img src=\"ok.png\">",
            ),
            ("site/.env", "SECRET=1"),
            ("site/.ENV.local", "SECRET=2"),
            ("site/.git/config", "[core]"),
            ("site/ok.png", "png"),
            ("site/sub/keep.txt", "k"),
        ]);
        let site = dir.path().join("site");
        std::os::unix::fs::symlink(site.join(".env"), site.join("alias.bin")).unwrap();
        std::os::unix::fs::symlink(site.join(".git/config"), site.join("sub/gitlink")).unwrap();

        let mut set = FileSet::default();
        set.add_file(&site.join("page.html")).unwrap();
        let names: Vec<&str> = set.files.keys().map(String::as_str).collect();
        assert_eq!(names, ["ok.png", "page.html"], "excluded refs leaked: {:?}", set.files);
        assert_eq!(set.warnings.len(), 5, "expected warnings for all 5 blocked refs: {:?}", set.warnings);

        // Explicit add_file calls on excluded paths or symlinks to them must fail closed.
        for blocked in [".env", ".ENV.local", ".git/config", "alias.bin", "sub/gitlink"] {
            let mut explicit = FileSet::default();
            assert!(
                explicit.add_file(&site.join(blocked)).is_err(),
                "add_file({blocked}) must reject excluded path"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn pb_m1_intermediate_directory_symlink_swap_blocked_on_read_document() {
        let dir = tree(&[
            ("site/sub/page.html", "<title>Inside</title>"),
            ("outside/page.html", "<title>Outside Secret</title>"),
        ]);
        let site = dir.path().join("site");
        let outside = dir.path().join("outside");

        let mut set = FileSet::default();
        set.add_folder(&site, "").unwrap();
        let walked = set.files.get("sub/page.html").unwrap().clone();

        // Replace intermediate directory `site/sub` with a symlink to `outside`.
        std::fs::remove_dir_all(site.join("sub")).unwrap();
        std::os::unix::fs::symlink(&outside, site.join("sub")).unwrap();

        let err = read_document(&walked).unwrap_err();
        assert!(err.contains("cannot read"), "expected read_document to reject intermediate symlink swap, got: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn r1_h1_add_file_rejects_symlinked_excluded_reference_root_and_allows_cache_parent() {
        let dir = tree(&[
            ("workspace/.git/config", "[core]\n\trepositoryformatversion = 0\n"),
            ("workspace/.env.dir/secret.txt", "SECRET=1\n"),
            ("workspace/public/page.html", "<title>R</title><img src=\"config\">"),
            ("workspace/public/envpage.html", "<title>E</title><img src=\"secret.txt\">"),
            (".cache/report.html", "<title>Top Cache</title><img src=\"pic.png\">"),
            (".cache/pic.png", "png"),
            (".cache/project/page.html", "<title>Nested Cache</title><img src=\"pic.png\">"),
            (".cache/project/pic.png", "png"),
        ]);
        let ws = dir.path().join("workspace");
        std::os::unix::fs::symlink(ws.join("public/page.html"), ws.join(".git/page.html")).unwrap();
        std::os::unix::fs::symlink(ws.join(".git"), ws.join("docs")).unwrap();
        std::os::unix::fs::symlink(ws.join("public/envpage.html"), ws.join(".env.dir/page.html")).unwrap();
        std::os::unix::fs::symlink(ws.join(".env.dir"), ws.join("envdocs")).unwrap();

        let mut git_set = FileSet::default();
        assert!(
            git_set.add_file(&ws.join("docs/page.html")).is_err(),
            "docs -> .git reference root must be rejected, got files: {:?}",
            git_set.files
        );

        let mut env_set = FileSet::default();
        let env_err = env_set.add_file(&ws.join("envdocs/page.html")).unwrap_err();
        assert!(
            env_err.contains("secrets"),
            "envdocs -> .env.dir reference root must fail as secrets, got: {env_err}"
        );

        // Both direct `.cache/report.html` and nested `.cache/project/page.html` must stay publishable.
        let mut cache_top = FileSet::default();
        cache_top.add_file(&dir.path().join(".cache/report.html")).unwrap();
        let top_names: Vec<&str> = cache_top.files.keys().map(String::as_str).collect();
        assert_eq!(top_names, ["pic.png", "report.html"]);

        let mut cache_nested = FileSet::default();
        cache_nested.add_file(&dir.path().join(".cache/project/page.html")).unwrap();
        let nested_names: Vec<&str> = cache_nested.files.keys().map(String::as_str).collect();
        assert_eq!(nested_names, ["page.html", "pic.png"]);
    }

    #[cfg(unix)]
    #[test]
    fn r1_m2_non_utf8_env_symlink_targets_are_excluded() {
        use std::ffi::OsStr;
        use std::os::unix::ffi::OsStrExt;

        let dir = tree(&[
            ("site/index.html", "<title>Safe</title>"),
            ("site/ok.txt", "ok"),
            ("site/page.html", "<a href=\"alias.txt\">a</a>\n<a href=\"apple.txt\">b</a>\n<img src=\"ok.txt\">"),
        ]);
        let site = dir.path().join("site");
        let non_utf8_env = site.join(OsStr::from_bytes(b".env.\xff"));
        let non_utf8_apple = site.join(OsStr::from_bytes(b"._\xff"));
        std::fs::write(&non_utf8_env, b"SECRET=nonutf8").unwrap();
        std::fs::write(&non_utf8_apple, b"resource-fork").unwrap();
        std::os::unix::fs::symlink(&non_utf8_env, site.join("alias.txt")).unwrap();
        std::os::unix::fs::symlink(&non_utf8_apple, site.join("apple.txt")).unwrap();

        let mut folder_set = FileSet::default();
        folder_set.add_folder(&site, "").unwrap();
        let folder_names: Vec<&str> = folder_set.files.keys().map(String::as_str).collect();
        assert_eq!(
            folder_names,
            ["index.html", "ok.txt", "page.html"],
            "non-UTF-8 .env/._ symlink targets leaked in folder walk: {:?}",
            folder_set.files
        );

        let mut page_set = FileSet::default();
        page_set.add_file(&site.join("page.html")).unwrap();
        let page_names: Vec<&str> = page_set.files.keys().map(String::as_str).collect();
        assert_eq!(
            page_names,
            ["ok.txt", "page.html"],
            "non-UTF-8 .env/._ symlink targets leaked in locate: {:?}",
            page_set.files
        );

        let mut explicit_env = FileSet::default();
        assert!(
            explicit_env.add_file(&site.join("alias.txt")).is_err(),
            "explicit add_file on symlink to non-UTF-8 .env.* must fail closed"
        );
        let mut explicit_apple = FileSet::default();
        assert!(
            explicit_apple.add_file(&site.join("apple.txt")).is_err(),
            "explicit add_file on symlink to non-UTF-8 ._* must fail closed"
        );
    }
}
