//! One publish request from the command line: kind, title, content and files.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use postbox_artifacts::bundle::{default_entry, viewer_for, Viewer};
use serde_json::Value;

use super::source::{check_explicit_path, check_reference_root, file_title_for, open_regular_nofollow, stem, FileSet};
use super::PublishKind;

/// A larger document goes up as a file, because the hub keeps a body in its database.
const INLINE_BODY_BYTES: u64 = 1024 * 1024;
const MAX_STRUCTURED_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, PartialEq)]
pub enum Content {
    /// All content is in the files.
    Files,
    Text(String),
    Payload(Value),
}

#[derive(Debug)]
pub struct Draft {
    pub kind: PublishKind,
    pub title: String,
    pub content: Content,
    pub entry: Option<String>,
    pub files: BTreeMap<String, PathBuf>,
    pub warnings: Vec<String>,
}

enum BoundedReadError {
    Io(std::io::Error),
    TooLarge,
    InvalidUtf8,
}

fn read_bounded_utf8<R: Read>(reader: R, limit: u64) -> Result<String, BoundedReadError> {
    let mut bytes = Vec::new();
    reader
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(BoundedReadError::Io)?;
    if bytes.len() as u64 > limit {
        return Err(BoundedReadError::TooLarge);
    }
    String::from_utf8(bytes).map_err(|_| BoundedReadError::InvalidUtf8)
}

fn read_text_bounded(path: &Path, limit: u64) -> Result<String, BoundedReadError> {
    let file = open_regular_nofollow(path).map_err(BoundedReadError::Io)?;
    if file.metadata().map_err(BoundedReadError::Io)?.len() > limit {
        return Err(BoundedReadError::TooLarge);
    }
    read_bounded_utf8(file, limit)
}

fn format_read_error(path: &Path, limit_mb: u64, err: BoundedReadError) -> String {
    match err {
        BoundedReadError::Io(e) => format!("cannot read {}: {e}", path.display()),
        BoundedReadError::TooLarge => {
            format!("{} is larger than {limit_mb} MB; use --kind files", path.display())
        }
        BoundedReadError::InvalidUtf8 => {
            format!("cannot read {}: stream did not contain valid UTF-8", path.display())
        }
    }
}

fn structured_kind(text: &str) -> Option<PublishKind> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    match parsed.get("kind").and_then(Value::as_str) {
        Some("gallery") => Some(PublishKind::Gallery),
        Some("dashboard") => Some(PublishKind::Dashboard),
        Some("form") => Some(PublishKind::Form),
        _ => parsed.get("fields").is_some_and(Value::is_array).then_some(PublishKind::Form),
    }
}

fn infer_kind(real: &Path, display_path: &Path) -> Result<PublishKind, String> {
    let ext = display_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    Ok(match ext.as_str() {
        "html" | "htm" => PublishKind::Html,
        "md" | "markdown" => PublishKind::Markdown,
        "diff" | "patch" => PublishKind::Diff,
        "json" => match read_text_bounded(real, INLINE_BODY_BYTES) {
            Ok(text) => structured_kind(&text).unwrap_or(PublishKind::Files),
            Err(BoundedReadError::TooLarge | BoundedReadError::InvalidUtf8) => PublishKind::Files,
            Err(err) => return Err(format_read_error(real, INLINE_BODY_BYTES / (1024 * 1024), err)),
        },
        _ => PublishKind::Files,
    })
}

fn size(path: &Path) -> Result<u64, String> {
    std::fs::metadata(path).map(|m| m.len()).map_err(|e| format!("cannot read {}: {e}", path.display()))
}

fn regular_size(path: &Path) -> Result<u64, String> {
    let fail = |e: std::io::Error| format!("cannot read {}: {e}", path.display());
    open_regular_nofollow(path)
        .and_then(|file| file.metadata())
        .map(|meta| meta.len())
        .map_err(fail)
}

fn read_text(path: &Path) -> Result<String, String> {
    read_text_bounded(path, MAX_STRUCTURED_BYTES)
        .map_err(|e| format_read_error(path, MAX_STRUCTURED_BYTES / (1024 * 1024), e))
}

/// Draft of a kind that the hub reads as text or as JSON.
fn text_draft(kind: PublishKind, title: String, text: String) -> Result<Draft, String> {
    if text.trim().is_empty() {
        return Err("empty artifact: pass a non-empty file or pipe content to stdin".into());
    }
    let content = if kind.is_structured_json() {
        let mut parsed: Value = serde_json::from_str(&text)
            .map_err(|e| format!("kind `{}` requires valid JSON input: {e}", kind.as_str()))?;
        let wrapped = parsed.get("kind").is_some() && parsed.get("payload").is_some();
        Content::Payload(if wrapped { parsed["payload"].take() } else { parsed })
    } else {
        Content::Text(text)
    };
    Ok(Draft { kind, title, content, entry: None, files: BTreeMap::new(), warnings: Vec::new() })
}

fn files_draft(kind: PublishKind, title: String, entry: Option<String>, set: FileSet) -> Draft {
    Draft { kind, title, content: Content::Files, entry, files: set.files, warnings: set.warnings }
}

fn file_draft(path: &Path, kind: Option<PublishKind>) -> Result<Draft, String> {
    let real = path
        .canonicalize()
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    check_explicit_path(path, &real)?;
    let folder = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let parent_root = folder
        .canonicalize()
        .map_err(|e| format!("cannot read {}: {e}", folder.display()))?;
    check_reference_root(path, folder, &parent_root)?;
    let bytes = regular_size(&real)?;
    if bytes == 0 {
        return Err(format!("{} is empty", path.display()));
    }
    let kind = match kind {
        Some(kind) => kind,
        None => infer_kind(&real, path)?,
    };
    if !matches!(kind, PublishKind::Html | PublishKind::Markdown | PublishKind::Files) {
        if bytes > MAX_STRUCTURED_BYTES {
            return Err(format!("{} is larger than 32 MB; use --kind files", path.display()));
        }
        return text_draft(kind, stem(path), read_text(&real)?);
    }
    let mut set = FileSet::default();
    let name = set.add_file(path)?;
    let entry_real = set.files.get(&name).cloned().unwrap_or(real);
    let title = file_title_for(&entry_real, &name)?;
    // Links between pages use the file name, and a body has none.
    let has_other_pages = kind == PublishKind::Html
        && set.files.keys().any(|other| *other != name && viewer_for(other) == Viewer::Page);
    if kind == PublishKind::Files || bytes > INLINE_BODY_BYTES || has_other_pages {
        let kind = if kind == PublishKind::Html { kind } else { PublishKind::Files };
        return Ok(files_draft(kind, title, Some(name), set));
    }
    match read_text_bounded(&entry_real, INLINE_BODY_BYTES) {
        Ok(text) => {
            set.files.remove(&name);
            let draft = text_draft(kind, title, text)?;
            Ok(Draft { files: set.files, warnings: set.warnings, ..draft })
        }
        Err(BoundedReadError::TooLarge) => {
            let kind = if kind == PublishKind::Html { kind } else { PublishKind::Files };
            Ok(files_draft(kind, title, Some(name), set))
        }
        Err(err) => Err(format_read_error(&entry_real, INLINE_BODY_BYTES / (1024 * 1024), err)),
    }
}

fn folder_name(path: &Path) -> Result<String, String> {
    let real = path.canonicalize().map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    Ok(real.file_name().and_then(|n| n.to_str()).unwrap_or("artifact").to_string())
}

fn many_draft(paths: &[PathBuf], kind: Option<PublishKind>) -> Result<Draft, String> {
    if let Some(kind) = kind.filter(|k| !matches!(k, PublishKind::Files | PublishKind::Html)) {
        return Err(format!("kind `{}` takes one file, not a folder or a list", kind.as_str()));
    }
    let mut set = FileSet::default();
    for path in paths {
        // Read the size first: a missing path must give its own name in the error.
        size(path)?;
        match (path.is_dir(), paths.len()) {
            (true, 1) => set.add_folder(path, "")?,
            (true, _) => set.add_folder(path, &format!("{}/", folder_name(path)?))?,
            (false, _) => {
                set.add_file(path)?;
            }
        }
    }
    if set.files.is_empty() {
        return Err(format!("{} has no files to publish", paths[0].display()));
    }
    let names: Vec<&str> = set.files.keys().map(String::as_str).collect();
    let page = default_entry(&names).filter(|name| matches!(viewer_for(name), Viewer::Page | Viewer::Markdown));
    let title = match (page, paths) {
        (Some(page), _) => file_title_for(&set.files[page], page)?,
        (None, [folder]) => folder_name(folder)?,
        (None, _) => format!("{} and {} more", folder_name(&paths[0])?, paths.len() - 1),
    };
    Ok(files_draft(kind.unwrap_or(PublishKind::Files), title, None, set))
}

fn draft_from_reader<R: Read>(reader: R, kind: Option<PublishKind>, limit: u64) -> Result<Draft, String> {
    let text = read_bounded_utf8(reader, limit).map_err(|err| match err {
        BoundedReadError::Io(e) => format!("cannot read artifact from stdin: {e}"),
        BoundedReadError::TooLarge => format!(
            "stdin artifact is larger than {} MB; save it to a file and publish the file",
            limit / (1024 * 1024)
        ),
        BoundedReadError::InvalidUtf8 => {
            "cannot read artifact from stdin: stream did not contain valid UTF-8".into()
        }
    })?;
    text_draft(kind.unwrap_or(PublishKind::Markdown), "stdin-artifact".into(), text)
}

/// Read the paths of the command. No path, or "-", reads stdin.
pub fn draft(paths: &[PathBuf], kind: Option<PublishKind>) -> Result<Draft, String> {
    match paths {
        [only] if only.as_os_str() != "-" && !only.is_dir() => file_draft(only, kind),
        [] | [_] if paths.first().is_none_or(|p| p.as_os_str() == "-") => {
            draft_from_reader(std::io::stdin().lock(), kind, MAX_STRUCTURED_BYTES)
        }
        _ => many_draft(paths, kind),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    fn names(draft: &Draft) -> Vec<&str> {
        draft.files.keys().map(String::as_str).collect()
    }

    #[test]
    fn kinds_and_titles_come_from_the_content() {
        let gltf = r#"{"buffers":[{"uri":"s.bin"}]}"#;
        let big = format!("<title>Big</title>{}", "x".repeat(1024 * 1024));
        let dir = folder(&[
            ("n.md", "# The plan\n![a](a.png)"), ("a.png", "x"), ("p.diff", "--- a\n+++ b\n"), ("d.json", "[1]"),
            ("f.json", r#"{"fields":[]}"#), ("g.json", r#"{"kind":"gallery","payload":{"items":[]}}"#),
            ("s.gltf", gltf), ("s.bin", "x"), ("zero", ""), ("big.html", &big),
            ("one.html", "<a href=two.html>"), ("two.html", "<title>2</title>"),
        ]);
        let make = |name: &str| draft(&[dir.path().join(name)], None);
        let note = make("n.md").unwrap();
        assert_eq!((note.kind, note.title.as_str(), names(&note)), (PublishKind::Markdown, "The plan", vec!["a.png"]));
        for (name, kind, title) in [
            ("p.diff", PublishKind::Diff, "p"), ("d.json", PublishKind::Files, "d.json"), ("f.json", PublishKind::Form, "f"),
            ("a.png", PublishKind::Files, "a"), ("two.html", PublishKind::Html, "2"), ("big.html", PublishKind::Html, "Big"),
        ] {
            let made = make(name).unwrap();
            assert_eq!((made.kind, made.title.as_str()), (kind, title), "{name}");
        }
        assert_eq!(make("g.json").unwrap().content, Content::Payload(serde_json::json!({ "items": [] })));
        let scene = make("s.gltf").unwrap();
        assert_eq!((names(&scene), scene.entry.as_deref()), (vec!["s.bin", "s.gltf"], Some("s.gltf")));
        for (name, entry) in [("big.html", "big.html"), ("one.html", "one.html")] {
            let page = make(name).unwrap();
            assert_eq!((&page.content, page.entry.as_deref()), (&Content::Files, Some(entry)));
        }
        assert!(make("zero").unwrap_err().contains("is empty"));
        assert!(make("none").unwrap_err().contains("none"));
    }

    #[test]
    fn folders_and_lists_become_one_artifact() {
        let dir = folder(&[
            ("w/index.html", "<title>Site</title>"), ("w/a.png", "1"), ("shots/a.png", "2"), ("shots/b.png", "3"), ("w/n/x", ""),
        ]);
        let at = |name: &str| dir.path().join(name);
        assert_eq!(draft(&[at("w")], None).unwrap().title, "Site");
        assert_eq!(draft(&[at("shots")], None).unwrap().title, "shots");
        let both = draft(&[at("shots/a.png"), at("w/n")], None).unwrap();
        assert_eq!((both.title.as_str(), names(&both)), ("a.png and 1 more", vec!["a.png", "n/x"]));
        let clash = draft(&[at("shots/a.png"), at("w/a.png")], None).unwrap_err();
        assert!(clash.contains("both named a.png"), "{clash}");
        assert!(draft(&[at("w")], Some(PublishKind::Diff)).is_err());
        std::fs::create_dir(at("empty")).unwrap();
        assert!(draft(&[at("empty")], None).unwrap_err().contains("no files"));
    }

    #[cfg(unix)]
    #[test]
    fn publishing_a_symlinked_page_or_markdown_file_works_and_read_text_refuses_symlinks() {
        let dir = folder(&[
            ("targets/page.html", "<title>Linked Page</title><img src=pic.png>"),
            ("targets/note.md", "# Linked Note\nHello."),
            ("targets/form.json", r#"{"fields":[]}"#),
            ("links/pic.png", "png"),
        ]);
        let link_html = dir.path().join("links/entry.html");
        let link_md = dir.path().join("links/entry.md");
        let link_json = dir.path().join("links/entry.json");
        std::os::unix::fs::symlink(dir.path().join("targets/page.html"), &link_html).unwrap();
        std::os::unix::fs::symlink(dir.path().join("targets/note.md"), &link_md).unwrap();
        std::os::unix::fs::symlink(dir.path().join("targets/form.json"), &link_json).unwrap();

        let html = draft(std::slice::from_ref(&link_html), None).unwrap();
        assert_eq!(html.kind, PublishKind::Html);
        assert_eq!(html.title, "Linked Page");
        assert_eq!(names(&html), vec!["pic.png"]);

        let md = draft(&[link_md], None).unwrap();
        assert_eq!(md.kind, PublishKind::Markdown);
        assert_eq!(md.title, "Linked Note");

        let form = draft(&[link_json], None).unwrap();
        assert_eq!(form.kind, PublishKind::Form);
        assert_eq!(form.title, "entry");

        // Direct read_text on an uncanonicalized symlink must still fail closed.
        let err = read_text(&link_html).unwrap_err();
        assert!(err.contains("cannot read"), "read_text must refuse symlinks, got: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn pb_h4_draft_rejects_explicit_env_and_git_files() {
        let dir = folder(&[
            (".env", "SECRET=1"),
            (".ENV.local", "SECRET=2"),
            (".git/config", "[core]"),
            ("ok.txt", "safe"),
        ]);
        let alias = dir.path().join("alias.txt");
        std::os::unix::fs::symlink(dir.path().join(".env"), &alias).unwrap();

        for blocked in [".env", ".ENV.local", ".git/config", "alias.txt"] {
            assert!(
                draft(&[dir.path().join(blocked)], None).is_err(),
                "draft({blocked}) must fail closed"
            );
        }
        assert!(
            draft(&[dir.path().join("ok.txt"), dir.path().join(".env")], None).is_err(),
            "multi-file draft containing .env must fail closed"
        );
    }

    #[test]
    fn pb_m6_read_text_enforces_size_limit() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let big = root.join("oversize.txt");
        std::fs::write(&big, vec![b'a'; (MAX_STRUCTURED_BYTES as usize) + 1]).unwrap();
        let err = read_text(&big).unwrap_err();
        assert!(
            err.contains("larger than"),
            "read_text must reject files exceeding MAX_STRUCTURED_BYTES, got: {err}"
        );

        let small = root.join("bounded.txt");
        std::fs::write(&small, vec![b'b'; 128]).unwrap();
        assert!(matches!(read_text_bounded(&small, 64), Err(BoundedReadError::TooLarge)));
        assert_eq!(read_text_bounded(&small, 128).ok().as_deref(), Some("b".repeat(128).as_str()));
    }

    #[test]
    fn pb_m6_draft_from_reader_caps_unbounded_stdin() {
        let err = draft_from_reader(std::io::repeat(b'a'), None, MAX_STRUCTURED_BYTES).unwrap_err();
        assert!(
            err.contains("larger than 32 MB"),
            "infinite stdin must stop at MAX_STRUCTURED_BYTES + 1, got: {err}"
        );

        let ok = draft_from_reader(b"# Hello\n".as_slice(), None, MAX_STRUCTURED_BYTES).unwrap();
        assert_eq!(ok.kind, PublishKind::Markdown);
        assert_eq!(ok.content, Content::Text("# Hello\n".into()));
    }

    #[test]
    fn pb_h4_explicit_file_inside_user_cache_dir_remains_publishable() {
        let dir = folder(&[
            (".cache/report.html", "<title>Top Cache</title>"),
            (".cache/project/report.md", "# Cached report\nBody"),
        ]);
        let top = draft(&[dir.path().join(".cache/report.html")], None).unwrap();
        assert_eq!(top.kind, PublishKind::Html);
        assert_eq!(top.title, "Top Cache");

        let made = draft(&[dir.path().join(".cache/project/report.md")], None).unwrap();
        assert_eq!(made.kind, PublishKind::Markdown);
        assert_eq!(made.title, "Cached report");
    }

    #[cfg(unix)]
    #[test]
    fn r1_h1_draft_rejects_symlinked_git_reference_root_for_html_and_diff() {
        let dir = folder(&[
            ("workspace/.git/config", "[core]\n"),
            ("workspace/public/page.html", "<title>R</title><img src=\"config\">"),
            ("workspace/public/item.diff", "--- a\n+++ b\n"),
        ]);
        let ws = dir.path().join("workspace");
        std::os::unix::fs::symlink(ws.join("public/page.html"), ws.join(".git/page.html")).unwrap();
        std::os::unix::fs::symlink(ws.join("public/item.diff"), ws.join(".git/item.diff")).unwrap();
        std::os::unix::fs::symlink(ws.join(".git"), ws.join("docs")).unwrap();

        assert!(draft(&[ws.join("docs/page.html")], None).is_err());
        assert!(draft(&[ws.join("docs/item.diff")], None).is_err());
    }
}
