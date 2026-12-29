//! Files of an artifact: path rules, media types, viewers and the entry file.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::ArtifactError;

/// Most files that one revision can have.
pub const MAX_BUNDLE_FILES: usize = 2000;
/// Longest path of one file, in bytes.
pub const MAX_BUNDLE_PATH_BYTES: usize = 512;
/// Stored path of the poster. An uploaded path cannot start with "~".
pub const POSTER_PATH: &str = "~poster";
/// Path of an inline HTML body.
pub const INDEX_HTML: &str = "index.html";
/// Closed set of viewers for a file or an artifact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Viewer {
    Page,
    Image,
    Video,
    Audio,
    Model,
    Pdf,
    Markdown,
    Text,
    Table,
    Folder,
    Download,
}

/// One file of a revision, as stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleFile {
    pub path: String,
    pub sha256: String,
    pub size: u64,
    pub mime: String,
}

const OCTET_STREAM: &str = "application/octet-stream";
const PLAIN_TEXT: &str = "text/plain; charset=utf-8";

/// Extension, media type and viewer. A viewer decides how the web app shows the file.
pub(crate) const FILE_TYPES: &[(&str, &str, Viewer)] = &[
    ("html", "text/html; charset=utf-8", Viewer::Page),
    ("htm", "text/html; charset=utf-8", Viewer::Page),
    ("xhtml", "application/xhtml+xml; charset=utf-8", Viewer::Page),
    ("png", "image/png", Viewer::Image),
    ("apng", "image/apng", Viewer::Image),
    ("jpg", "image/jpeg", Viewer::Image),
    ("jpeg", "image/jpeg", Viewer::Image),
    ("gif", "image/gif", Viewer::Image),
    ("webp", "image/webp", Viewer::Image),
    ("avif", "image/avif", Viewer::Image),
    ("svg", "image/svg+xml; charset=utf-8", Viewer::Image),
    ("heic", "image/heic", Viewer::Image),
    ("heif", "image/heif", Viewer::Image),
    ("jxl", "image/jxl", Viewer::Image),
    ("bmp", "image/bmp", Viewer::Image),
    ("ico", "image/x-icon", Viewer::Image),
    ("tif", "image/tiff", Viewer::Image),
    ("tiff", "image/tiff", Viewer::Image),
    ("mp4", "video/mp4", Viewer::Video),
    ("m4v", "video/x-m4v", Viewer::Video),
    ("mov", "video/quicktime", Viewer::Video),
    ("webm", "video/webm", Viewer::Video),
    ("mkv", "video/x-matroska", Viewer::Video),
    ("ogv", "video/ogg", Viewer::Video),
    ("mp3", "audio/mpeg", Viewer::Audio),
    ("m4a", "audio/mp4", Viewer::Audio),
    ("aac", "audio/aac", Viewer::Audio),
    ("wav", "audio/wav", Viewer::Audio),
    ("flac", "audio/flac", Viewer::Audio),
    ("ogg", "audio/ogg", Viewer::Audio),
    ("oga", "audio/ogg", Viewer::Audio),
    ("opus", "audio/ogg", Viewer::Audio),
    ("aiff", "audio/aiff", Viewer::Audio),
    ("aif", "audio/aiff", Viewer::Audio),
    ("glb", "model/gltf-binary", Viewer::Model),
    ("gltf", "model/gltf+json", Viewer::Model),
    ("stl", "model/stl", Viewer::Model),
    ("obj", "model/obj", Viewer::Model),
    ("ply", "model/ply", Viewer::Model),
    ("3mf", "model/3mf", Viewer::Model),
    ("usdz", "model/vnd.usdz+zip", Viewer::Model),
    ("fbx", OCTET_STREAM, Viewer::Model),
    ("pdf", "application/pdf", Viewer::Pdf),
    ("md", "text/markdown; charset=utf-8", Viewer::Markdown),
    ("markdown", "text/markdown; charset=utf-8", Viewer::Markdown),
    ("csv", "text/csv; charset=utf-8", Viewer::Table),
    ("tsv", "text/tab-separated-values; charset=utf-8", Viewer::Table),
    ("js", "text/javascript; charset=utf-8", Viewer::Text),
    ("mjs", "text/javascript; charset=utf-8", Viewer::Text),
    ("cjs", "text/javascript; charset=utf-8", Viewer::Text),
    ("css", "text/css; charset=utf-8", Viewer::Text),
    ("json", "application/json; charset=utf-8", Viewer::Text),
    ("map", "application/json; charset=utf-8", Viewer::Text),
    ("geojson", "application/geo+json; charset=utf-8", Viewer::Text),
    ("webmanifest", "application/manifest+json; charset=utf-8", Viewer::Text),
    ("xml", "application/xml; charset=utf-8", Viewer::Text),
    ("vtt", "text/vtt; charset=utf-8", Viewer::Text),
    ("mtl", "model/mtl", Viewer::Text),
    ("wasm", "application/wasm", Viewer::Download),
    ("woff2", "font/woff2", Viewer::Download),
    ("woff", "font/woff", Viewer::Download),
    ("ttf", "font/ttf", Viewer::Download),
    ("otf", "font/otf", Viewer::Download),
    ("zip", "application/zip", Viewer::Download),
    ("gz", "application/gzip", Viewer::Download),
    ("tgz", "application/gzip", Viewer::Download),
    ("tar", "application/x-tar", Viewer::Download),
    ("7z", "application/x-7z-compressed", Viewer::Download),
    ("ktx2", "image/ktx2", Viewer::Download),
    ("hdr", "image/vnd.radiance", Viewer::Download),
    ("exr", "image/x-exr", Viewer::Download),
];

/// Extensions shown as plain text: logs, configuration and source code.
pub(crate) const TEXT_EXTENSIONS: &[&str] = &[
    "txt", "text", "log", "jsonl", "ndjson", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf",
    "properties", "env", "rs", "py", "pyi", "rb", "go", "java", "kt", "kts", "scala", "swift", "c",
    "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "cs", "fs", "ts", "tsx", "mts", "cts", "jsx",
    "vue", "svelte", "astro", "php", "pl", "pm", "lua", "r", "jl", "ex", "exs", "erl", "hs", "ml",
    "clj", "zig", "nim", "dart", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "graphql",
    "gql", "proto", "scss", "sass", "less", "tex", "bib", "rst", "adoc", "org", "diff", "patch",
    "srt", "ass", "glsl", "vert", "frag", "wgsl", "hlsl", "metal", "cmake", "mk", "gradle", "nix",
    "tf", "tfvars", "hcl", "qnt", "tla", "asm", "s", "v", "sv", "vhd", "ipynb", "lock", "gcode", "ics", "vcf",
];

/// File names without an extension that are plain text.
pub(crate) const TEXT_NAMES: &[&str] = &[
    "makefile", "dockerfile", "license", "readme", "notice", "changelog", "authors", "justfile",
    "gemfile", "rakefile", "procfile", ".gitignore", ".gitattributes", ".editorconfig", ".env",
];

fn lower_name(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .unwrap_or(path)
        .to_ascii_lowercase()
}

fn extension(name: &str) -> Option<&str> {
    name.rsplit_once('.').map(|(_, ext)| ext)
}

fn file_type_for_lower_name(name: &str) -> (&'static str, Viewer) {
    if let Some(ext) = extension(name) {
        if let Some((_, mime, viewer)) = FILE_TYPES.iter().find(|(known, _, _)| *known == ext) {
            return (mime, *viewer);
        }
        if TEXT_EXTENSIONS.contains(&ext) {
            return (PLAIN_TEXT, Viewer::Text);
        }
    }
    if TEXT_NAMES.contains(&name) || name.starts_with(".env.") {
        return (PLAIN_TEXT, Viewer::Text);
    }
    (OCTET_STREAM, Viewer::Download)
}

/// Media type and viewer from the file name.
pub fn file_type(path: &str) -> (&'static str, Viewer) {
    let name = lower_name(path);
    file_type_for_lower_name(&name)
}

/// True when `path` is served as text, markup, markdown, or tabular data, or uses a text
/// XML/JSON/dotenv format that must never downgrade to `Encoding::Binary` on stray NUL bytes
/// (PB-B06 / PB-H2).
///
/// Shares one source of truth with [`file_type`] so every `Viewer::Text`, `Viewer::Page`,
/// `Viewer::Markdown`, and `Viewer::Table` file type is covered automatically.
pub fn is_text_typed_path(path: &str) -> bool {
    let name = lower_name(path);
    if name.starts_with(".env.") {
        return true;
    }
    let (mime, viewer) = file_type_for_lower_name(&name);
    matches!(
        viewer,
        Viewer::Page | Viewer::Markdown | Viewer::Table | Viewer::Text
    ) || mime == "image/svg+xml; charset=utf-8"
        || mime == "model/gltf+json"
}

pub fn mime_for(path: &str) -> &'static str {
    file_type(path).0
}

pub fn viewer_for(path: &str) -> Viewer {
    file_type(path).1
}

/// Media type of an accepted poster, from its first bytes.
pub fn poster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub fn is_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn path_problem(path: &str) -> Option<&'static str> {
    if path.is_empty() {
        return Some("the path is empty");
    }
    if path.len() > MAX_BUNDLE_PATH_BYTES {
        return Some("the path is longer than 512 bytes");
    }
    if path.starts_with('/') {
        return Some("the path must be relative");
    }
    if path.starts_with('~') {
        return Some("the path must not start with \"~\"");
    }
    if path.contains('\\') {
        return Some("use \"/\" as the separator");
    }
    if path.chars().any(char::is_control) {
        return Some("the path has a control character");
    }
    if path.split('/').any(|segment| matches!(segment, "" | "." | "..")) {
        return Some("the path has an empty, \".\" or \"..\" segment");
    }
    None
}

/// Accept only a relative path that cannot leave its folder.
pub fn validate_path(path: &str) -> Result<(), ArtifactError> {
    match path_problem(path) {
        None => Ok(()),
        Some(problem) => Err(ArtifactError::Validation(format!(
            "invalid file path {path:?}: {problem}"
        ))),
    }
}

/// Check every path, the count, duplicates, and a name used as a file and as a folder.
pub fn validate_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Result<(), ArtifactError> {
    check_path_collisions_with_limit(paths, MAX_BUNDLE_FILES)
}

/// A download can include an inline body in addition to the uploaded files.
pub fn check_path_collisions_with_limit<'a>(
    paths: impl IntoIterator<Item = &'a str>,
    max_files: usize,
) -> Result<(), ArtifactError> {
    let mut seen: HashMap<String, &str> = HashMap::new();
    for path in paths {
        if seen.len() >= max_files {
            return Err(ArtifactError::Validation(format!(
                "an artifact can have at most {max_files} files; publish a zip archive or fewer files"
            )));
        }
        validate_path(path)?;
        if let Some(existing) = seen.insert(path.to_lowercase(), path) {
            let message = if existing == path {
                format!("the file path {path:?} occurs twice; give each file its own path")
            } else {
                format!("the file paths {existing:?} and {path:?} differ only in case; give each file a distinct path")
            };
            return Err(ArtifactError::Validation(message));
        }
    }
    // A stable order gives the same diagnostic when several paths conflict.
    let mut ordered: Vec<_> = seen.iter().collect();
    ordered.sort_unstable_by_key(|(folded, _)| *folded);
    for (folded, path) in ordered {
        let mut parent = folded.as_str();
        while let Some((folder, _)) = parent.rsplit_once('/') {
            if let Some(existing) = seen.get(folder) {
                return Err(ArtifactError::Validation(format!(
                    "{existing:?} is a file and also a folder of {path:?}"
                )));
            }
            parent = folder;
        }
    }
    Ok(())
}

/// The file that opens first: index.html at the root, else the only file, else
/// the only HTML file at the root, else a read-me or the only Markdown file at
/// the root, else none (the folder view).
pub fn default_entry<'a>(paths: &[&'a str]) -> Option<&'a str> {
    if let Some(index) = paths.iter().find(|p| **p == INDEX_HTML) {
        return Some(index);
    }
    if let [only] = paths {
        return Some(only);
    }
    let at_root = |viewer: Viewer| -> Vec<&'a str> {
        paths.iter().copied().filter(|p| !p.contains('/') && viewer_for(p) == viewer).collect()
    };
    if let [only] = at_root(Viewer::Page)[..] {
        return Some(only);
    }
    let documents = at_root(Viewer::Markdown);
    let read_me = documents.iter().copied().find(|p| p.eq_ignore_ascii_case("readme.md"));
    match documents[..] {
        [only] => Some(only),
        _ => read_me,
    }
}

/// Use the requested entry when it names a file; else apply [`default_entry`].
pub fn resolve_entry(
    requested: Option<&str>,
    paths: &[&str],
) -> Result<Option<String>, ArtifactError> {
    match requested {
        Some(entry) if paths.contains(&entry) => Ok(Some(entry.to_string())),
        Some(entry) => Err(ArtifactError::Validation(format!(
            "the entry {entry:?} is not one of the files"
        ))),
        None => Ok(default_entry(paths).map(str::to_string)),
    }
}

/// Resolve a relative link of a document at the bundle root to a file path.
/// Returns the path and the suffix (query and fragment) of the link.
pub fn resolve_link<'l>(
    link: &'l str,
    files: &HashMap<&str, &BundleFile>,
) -> Option<(String, &'l str)> {
    let link = link.trim();
    let cut = link.find(['?', '#']).unwrap_or(link.len());
    let (raw_path, suffix) = link.split_at(cut);
    if raw_path.is_empty() || raw_path.starts_with('/') || raw_path.contains(':') {
        return None;
    }
    let decoded = percent_decode(raw_path)?;
    let mut clean: Vec<&str> = Vec::new();
    for segment in decoded.split('/') {
        match segment {
            "." => {}
            "" | ".." => return None,
            other => clean.push(other),
        }
    }
    let path = clean.join("/");
    files.contains_key(path.as_str()).then_some((path, suffix))
}

fn percent_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Percent-encode each segment of a file path for a URL.
pub fn encode_path(path: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(byte as char);
        } else {
            write!(out, "%{byte:02X}").expect("a String accepts every write");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_paths_that_leave_the_folder_or_hide_a_reserved_name() {
        for bad in [
            "", "/etc/passwd", "../a", "a/../b", "a//b", "a/", "./a", "a/.", "~poster", "~/x",
            "a\\b", "a\0b", "a\nb",
        ] {
            assert!(validate_path(bad).is_err(), "{bad:?} must be refused");
        }
        assert!(validate_path(&"a".repeat(513)).is_err());
        for good in ["index.html", "a/b c/ü.png", "..a/b..", "a/~b", ".env", &"a".repeat(512)] {
            assert!(validate_path(good).is_ok(), "{good:?} must be accepted");
        }
    }

    #[test]
    fn rejects_duplicates_and_a_file_that_is_also_a_folder() {
        assert!(validate_paths(["a", "b", "a"]).is_err());
        assert!(validate_paths(["a", "a/b/c"]).is_err());
        assert!(validate_paths(["a/b", "a/c", "ab"]).is_ok());
        let many: Vec<String> = (0..=MAX_BUNDLE_FILES).map(|i| format!("f{i}")).collect();
        assert!(validate_paths(many.iter().map(String::as_str)).is_err());
        assert!(validate_paths(many[1..].iter().map(String::as_str)).is_ok());
    }

    #[test]
    fn rejects_case_insensitive_duplicates_and_prefix_collisions() {
        for [a, b] in [
            ["a.txt", "A.TXT"], ["Docs/a.txt", "docs/A.txt"], ["Ü.txt", "ü.txt"],
            ["Docs", "docs/a.txt"], ["a/B", "A/b/c.txt"], ["Ü", "ü/a.txt"],
            ["a/B", "A/b/c/d/e.txt"],
        ] {
            for pair in [[a, b], [b, a]] {
                assert!(validate_paths(pair).is_err(), "{pair:?}");
            }
        }
        assert!(validate_paths(["a/b", "a/c", "ab"]).is_ok());
        let paths: Vec<_> = (0..=MAX_BUNDLE_FILES).map(|n| format!("f{n}")).collect();
        let extra = std::iter::once_with(|| panic!("read past the file limit"));
        assert!(validate_paths(paths.iter().map(String::as_str).chain(extra)).is_err());
        check_path_collisions_with_limit(paths.iter().map(String::as_str), MAX_BUNDLE_FILES + 1).unwrap();
    }

    #[test]
    fn entry_follows_the_documented_order() {
        assert_eq!(default_entry(&["b.html", "index.html"]), Some("index.html"));
        assert_eq!(default_entry(&["model.glb"]), Some("model.glb"));
        assert_eq!(default_entry(&["demo.html", "a.js", "x/other.html"]), Some("demo.html"));
        assert_eq!(default_entry(&["a.html", "b.html"]), None);
        assert_eq!(default_entry(&["a.png", "b.png"]), None);
        assert_eq!(default_entry(&["docs/index.html", "a.png"]), None);
        assert_eq!(default_entry(&["notes.md", "a.png", "x/other.md"]), Some("notes.md"));
        assert_eq!(default_entry(&["notes.md", "ReadMe.md", "a.png"]), Some("ReadMe.md"));
        assert_eq!(default_entry(&["a.md", "b.md"]), None);
        assert_eq!(default_entry(&["README.md", "demo.html"]), Some("demo.html"));
        assert_eq!(default_entry(&["README.md", "a.html", "b.html"]), Some("README.md"));
        assert!(resolve_entry(Some("nope"), &["a"]).is_err());
        assert_eq!(resolve_entry(Some("b"), &["a", "b"]).unwrap().as_deref(), Some("b"));
    }

    #[test]
    fn types_and_viewers_match_the_contract() {
        for (path, mime, viewer) in [
            ("a.GLB", "model/gltf-binary", Viewer::Model),
            ("a.usdz", "model/vnd.usdz+zip", Viewer::Model),
            ("a.stl", "model/stl", Viewer::Model),
            ("a.mjs", "text/javascript; charset=utf-8", Viewer::Text),
            ("a.wasm", "application/wasm", Viewer::Download),
            ("a.mov", "video/quicktime", Viewer::Video),
            ("a.heic", "image/heic", Viewer::Image),
            ("a.avif", "image/avif", Viewer::Image),
            ("x/y.csv", "text/csv; charset=utf-8", Viewer::Table),
            ("Makefile", "text/plain; charset=utf-8", Viewer::Text),
            ("noext", "application/octet-stream", Viewer::Download),
            ("a.rs", "text/plain; charset=utf-8", Viewer::Text),
        ] {
            assert_eq!(file_type(path), (mime, viewer), "{path}");
        }
    }

    #[test]
    fn links_resolve_only_to_files_of_the_bundle() {
        let file = BundleFile {
            path: "img/a b.png".into(), sha256: "0".repeat(64), size: 1, mime: "image/png".into(),
        };
        let files = HashMap::from([(file.path.as_str(), &file)]);
        for (link, want) in [
            ("img/a%20b.png", Some(("img/a b.png".to_string(), ""))),
            ("./img/a%20b.png?x#y", Some(("img/a b.png".to_string(), "?x#y"))),
            ("img/../img/a%20b.png", None),
            ("%2e%2e/img/a%20b.png", None),
            ("/img/a%20b.png", None),
            ("https://x/img/a%20b.png", None),
            ("img/none.png", None),
            ("#top", None),
            ("img/%zz.png", None),
        ] {
            assert_eq!(resolve_link(link, &files), want, "{link}");
        }
        assert_eq!(encode_path("img/a b#?.png"), "img/a%20b%23%3F.png");
    }
}
