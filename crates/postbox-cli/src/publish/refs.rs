//! Local files that a document refers to: HTML, CSS, JavaScript modules, Markdown and
//! the companion files of 3D models.

use std::sync::OnceLock;

use regex::Regex;

/// A relative target in a document, with its line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    pub target: String,
    pub line: usize,
    /// A plain string in a script is only a guess, so a missing file gives no warning.
    pub certain: bool,
}

/// Documents that can refer to other files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentKind {
    Html,
    Css,
    Script,
    Markdown,
    Gltf,
    Obj,
    Mtl,
}

impl DocumentKind {
    pub fn from_extension(ext: &str) -> Option<Self> {
        Some(match ext {
            "html" | "htm" | "xhtml" => Self::Html,
            "css" => Self::Css,
            "js" | "mjs" => Self::Script,
            "md" | "markdown" => Self::Markdown,
            "gltf" => Self::Gltf,
            "obj" => Self::Obj,
            "mtl" => Self::Mtl,
            _ => return None,
        })
    }
}

macro_rules! pattern {
    ($name:ident, $source:expr) => {
        fn $name() -> &'static Regex {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new($source).expect("valid pattern"))
        }
    };
}

pattern!(comment, r"(?s)<!--.*?-->");
pattern!(script_body, r"(?is)(<script\b[^>]*>)(.*?)</script");
pattern!(style_body, r"(?is)<style\b[^>]*>(.*?)</style");
pattern!(tag, r#"(?s)<[a-zA-Z](?:[^>"']|"[^"]*"|'[^']*')*>"#);
pattern!(attribute, r#"(?i)[\s"'](srcset|imagesrcset|src|href|poster|style)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))"#);
pattern!(css_url, r#"(?i)url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')"#);
pattern!(module, r#"(?:\bfrom\s*|\bimport\s*\(?\s*)(?:"(\.\.?/[^"]+)"|'(\.\.?/[^']+)')"#);
pattern!(script_text, r#"["'`]((?:\.{0,2}/)*[\w@%+-][\w./@%+ -]*\.[A-Za-z][A-Za-z0-9]{1,8})["'`]"#);
pattern!(markdown_link, r"!?\[[^\]]*\]\(([^)\s]+)[^)]*\)");
pattern!(gltf_uri, r#""uri"\s*:\s*"([^"]+)""#);
pattern!(obj_library, r"(?m)^\s*mtllib\s+(.+?)\s*$");
pattern!(mtl_map, r"(?mi)^\s*(?:map_\w+|bump|disp|decal|refl|norm)\s+(?:.*\s)?(\S+)\s*$");

/// Keep only targets that can name a file next to the document.
fn is_local(target: &str) -> bool {
    let target = target.trim();
    let scheme = target
        .split_once(':')
        .is_some_and(|(before, _)| !before.contains(['/', '?', '#']));
    !target.is_empty()
        && !scheme
        && !target.starts_with(['/', '#', '?', '\\'])
        && !target.contains(['{', '}', '$', '<', '>'])
}

/// Replace a range with spaces. Line numbers stay correct.
fn blank(text: &str, ranges: impl Iterator<Item = std::ops::Range<usize>>) -> String {
    let mut out = text.as_bytes().to_vec();
    for range in ranges {
        for byte in &mut out[range] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    }
    // Every replaced range starts and ends at a character, so the text stays UTF-8.
    String::from_utf8_lossy(&out).into_owned()
}

struct Collector<'t> {
    line_starts: Vec<usize>,
    text: &'t str,
    found: Vec<Reference>,
}

impl<'t> Collector<'t> {
    fn new(text: &'t str) -> Self {
        let line_starts = text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i).collect();
        Self { line_starts, text, found: Vec::new() }
    }

    fn add(&mut self, at: usize, target: &str, certain: bool) {
        if is_local(target) {
            let line = self.line_starts.partition_point(|start| *start < at) + 1;
            let target = target.trim().replace("&amp;", "&");
            if !self.found.iter().any(|r| r.target == target) {
                self.found.push(Reference { target, line, certain });
            }
        }
    }

    /// Add the first group that matched, for each match in `text[offset..]`.
    fn scan(&mut self, pattern: &Regex, part: &str, offset: usize) {
        for captures in pattern.captures_iter(part) {
            if let Some(group) = captures.iter().skip(1).flatten().next() {
                self.add(offset + group.start(), group.as_str(), true);
            }
        }
    }

    /// Imports, then every string that looks like a file name: a loader call or a list of files.
    fn script(&mut self, part: &str, offset: usize) {
        self.scan(module(), part, offset);
        for captures in script_text().captures_iter(part) {
            if let Some(group) = captures.get(1) {
                self.add(offset + group.start(), group.as_str(), false);
            }
        }
    }

    fn html(&mut self) {
        let text = blank(self.text, comment().find_iter(self.text).map(|m| m.range()));
        for captures in style_body().captures_iter(&text) {
            let body = captures.get(1).expect("the style group always matches");
            self.scan(css_url(), body.as_str(), body.start());
        }
        let mut scripts = Vec::new();
        for captures in script_body().captures_iter(&text) {
            let body = captures.get(2).expect("the script group always matches");
            self.script(body.as_str(), body.start());
            scripts.push(body.range());
        }
        let markup = blank(&text, scripts.into_iter());
        for tag in tag().find_iter(&markup) {
            for captures in attribute().captures_iter(tag.as_str()) {
                let Some(value) = captures.iter().skip(2).flatten().next() else {
                    continue;
                };
                let at = tag.start() + value.start();
                match captures[1].to_ascii_lowercase().as_str() {
                    "srcset" | "imagesrcset" => {
                        for candidate in value.as_str().split(',') {
                            if let Some(url) = candidate.split_whitespace().next() {
                                self.add(at, url, true);
                            }
                        }
                    }
                    "style" => self.scan(css_url(), value.as_str(), at),
                    _ => self.add(at, value.as_str(), true),
                }
            }
        }
    }

    fn markdown(&mut self) {
        let mut offset = 0;
        let mut in_code = false;
        for line in self.text.split_inclusive('\n') {
            if line.trim_start().starts_with("```") {
                in_code = !in_code;
            } else if !in_code {
                self.scan(markdown_link(), line, offset);
            }
            offset += line.len();
        }
    }
}

/// All local references of one document, in source order, each target once.
pub fn references(kind: DocumentKind, text: &str) -> Vec<Reference> {
    let mut all = Collector::new(text);
    match kind {
        DocumentKind::Html => all.html(),
        DocumentKind::Css => all.scan(css_url(), text, 0),
        DocumentKind::Script => all.script(text, 0),
        DocumentKind::Markdown => all.markdown(),
        DocumentKind::Gltf => all.scan(gltf_uri(), text, 0),
        DocumentKind::Obj => all.scan(obj_library(), text, 0),
        DocumentKind::Mtl => all.scan(mtl_map(), text, 0),
    }
    all.found.sort_by_key(|r| r.line);
    all.found
}

/// Decoded path of a target, without its query and fragment.
pub fn target_path(target: &str) -> Option<String> {
    let path = &target[..target.find(['?', '#']).unwrap_or(target.len())];
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let escaped = (bytes[i] == b'%')
            .then(|| bytes.get(i + 1..i + 3))
            .flatten()
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        out.push(escaped.unwrap_or(bytes[i]));
        i += if escaped.is_some() { 3 } else { 1 };
    }
    String::from_utf8(out).ok().filter(|p| !p.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(kind: DocumentKind, text: &str) -> Vec<(String, usize)> {
        references(kind, text).into_iter().map(|r| (r.target, r.line)).collect()
    }

    fn list(items: &[(&str, usize)]) -> Vec<(String, usize)> {
        items.iter().map(|(t, l)| (t.to_string(), *l)).collect()
    }

    #[test]
    fn html_references_have_lines_and_skip_remote_and_script_text() {
        let html = r##"<!doctype html>
<link rel=stylesheet href=css/a.css><!-- <img src="old.png"> -->
<img src="img/a%20b.png?v=1" srcset="s1.png 1x, s2.png 2x" alt="a > b">
<video poster='p.jpg' src="https://x.example/v.mp4"></video>
<a href="#top">t</a> <a href="mailto:a@b.c">m</a> <a href="/root">r</a> <img src="data:x">
<div style="background:url('bg.png')"></div>
<style>@font-face { src: url(f.woff2) }</style>
<script>
  const s = '<img src="' + name + '">';
</script>
<script type="module">
import x from "./app.js"; new Loader().load('m.glb'); s.split('.');
</script>
<script src="{{base}}/t.js"></script>"##;
        assert_eq!(
            found(DocumentKind::Html, html),
            list(&[
                ("css/a.css", 2), ("img/a%20b.png?v=1", 3), ("s1.png", 3), ("s2.png", 3),
                ("p.jpg", 4), ("bg.png", 6), ("f.woff2", 7), ("./app.js", 12), ("m.glb", 12),
            ])
        );
    }

    #[test]
    fn other_documents_have_their_own_rules() {
        assert_eq!(
            found(DocumentKind::Css, "@import 'b.css';\n.a{background:url( \"i.png\" )} .b{x:url(#id)}"),
            list(&[("b.css", 1), ("i.png", 2)])
        );
        assert_eq!(
            found(DocumentKind::Script, "import './a.js'\nexport * from \"../b.js\"\nimport r from 'react'\nimport('./c.js')\nnew URL('d.wasm', import.meta.url)"),
            list(&[("./a.js", 1), ("../b.js", 2), ("./c.js", 4), ("d.wasm", 5)])
        );
        assert_eq!(
            found(DocumentKind::Markdown, "![a](x.png)\n```\n![no](n.png)\n```\n[d](d.csv \"t\") [w](https://a.b)"),
            list(&[("x.png", 1), ("d.csv", 5)])
        );
        assert_eq!(found(DocumentKind::Gltf, r#"{"buffers":[{"uri":"m.bin"},{"uri":"data:x"}]}"#), list(&[("m.bin", 1)]));
        assert_eq!(found(DocumentKind::Obj, "# x\nmtllib my mat.mtl\n"), list(&[("my mat.mtl", 2)]));
        assert_eq!(found(DocumentKind::Mtl, "newmtl a\nmap_Kd -s 1 1 1 t.png\n"), list(&[("t.png", 2)]));
    }

    #[test]
    fn target_paths_are_decoded_once() {
        assert_eq!(target_path("a%20b.png?x#y").as_deref(), Some("a b.png"));
        assert_eq!(target_path("100%.png").as_deref(), Some("100%.png"));
        assert_eq!(target_path("%252e").as_deref(), Some("%2e"));
        assert_eq!(target_path("?x"), None);
    }
}
