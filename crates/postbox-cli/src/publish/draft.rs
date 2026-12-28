//! One publish request from the command line: kind, title, content and files.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use postbox_artifacts::bundle::{default_entry, viewer_for, Viewer};
use serde_json::Value;

use super::source::{file_title_for, open_regular_nofollow, stem, FileSet};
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
        "json" if regular_size(real)? <= INLINE_BODY_BYTES => {
            structured_kind(&read_text(real)?).unwrap_or(PublishKind::Files)
        }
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
    let fail = |e: std::io::Error| format!("cannot read {}: {e}", path.display());
    let mut file = open_regular_nofollow(path).map_err(fail)?;
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(fail)?;
    Ok(text)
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
    set.files.remove(&name);
    let draft = text_draft(kind, title, read_text(&entry_real)?)?;
    Ok(Draft { files: set.files, warnings: set.warnings, ..draft })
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

/// Read the paths of the command. No path, or "-", reads stdin.
pub fn draft(paths: &[PathBuf], kind: Option<PublishKind>) -> Result<Draft, String> {
    match paths {
        [only] if only.as_os_str() != "-" && !only.is_dir() => file_draft(only, kind),
        [] | [_] if paths.first().is_none_or(|p| p.as_os_str() == "-") => {
            let mut text = String::new();
            std::io::stdin()
                .read_to_string(&mut text)
                .map_err(|e| format!("cannot read artifact from stdin: {e}"))?;
            text_draft(kind.unwrap_or(PublishKind::Markdown), "stdin-artifact".into(), text)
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
}
