//! Safe Markdown-to-HTML renderer, HTML sanitizer, relative image bundler, and offline HTML export.

use std::path::Path;
use std::sync::OnceLock;

use base64::Engine;
use regex::Regex;

use crate::exif::strip_jpeg_exif;
use crate::{ArtifactError, ArtifactKind};

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn is_safe_link_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || lower.starts_with('#')
        || lower.starts_with('/')
    {
        return true;
    }
    // Allow relative paths that do not carry a scheme (e.g. `docs/page.html`).
    !lower.contains(':')
}

fn is_safe_image_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("data:image/png;base64,")
        || lower.starts_with("data:image/jpeg;base64,")
        || lower.starts_with("data:image/jpg;base64,")
        || lower.starts_with("data:image/gif;base64,")
        || lower.starts_with("data:image/webp;base64,")
        || lower.starts_with("data:image/avif;base64,")
    {
        return true;
    }
    is_safe_link_url(trimmed)
}

fn render_inline_safe(raw: &str) -> String {
    // First escape every raw HTML character so raw `<script>` / `on*` cannot execute.
    let mut text = escape_html(raw);

    // Protect inline code spans with placeholders before formatting emphasis/links.
    static CODE_RE: OnceLock<Regex> = OnceLock::new();
    let code_re = CODE_RE.get_or_init(|| Regex::new(r"`([^`]+)`").expect("valid regex"));
    let mut code_spans: Vec<String> = Vec::new();
    text = code_re
        .replace_all(&text, |caps: &regex::Captures| {
            let idx = code_spans.len();
            code_spans.push(format!("<code>{}</code>", &caps[1]));
            format!("\x00CODE{idx}\x00")
        })
        .into_owned();

    // Images: ![alt](url)
    static IMG_RE: OnceLock<Regex> = OnceLock::new();
    let img_re =
        IMG_RE.get_or_init(|| Regex::new(r"!\[([^\]]*)\]\(([^)\s]+)\)").expect("valid regex"));
    text = img_re
        .replace_all(&text, |caps: &regex::Captures| {
            let alt = &caps[1];
            let url = &caps[2];
            if is_safe_image_url(url) {
                format!(r#"<img src="{url}" alt="{alt}" loading="lazy">"#)
            } else {
                alt.to_string()
            }
        })
        .into_owned();

    // Links: [label](url)
    static LINK_RE: OnceLock<Regex> = OnceLock::new();
    let link_re =
        LINK_RE.get_or_init(|| Regex::new(r"\[([^\]]+)\]\(([^)\s]+)\)").expect("valid regex"));
    text = link_re
        .replace_all(&text, |caps: &regex::Captures| {
            let label = &caps[1];
            let url = &caps[2];
            if is_safe_link_url(url) {
                format!(r#"<a href="{url}" rel="noopener noreferrer">{label}</a>"#)
            } else {
                label.to_string()
            }
        })
        .into_owned();

    // Bold, italic, strikethrough.
    static BOLD_RE: OnceLock<Regex> = OnceLock::new();
    static ITALIC_RE: OnceLock<Regex> = OnceLock::new();
    static STRIKE_RE: OnceLock<Regex> = OnceLock::new();
    let bold_re = BOLD_RE.get_or_init(|| Regex::new(r"\*\*([^*]+)\*\*").expect("valid regex"));
    let italic_re = ITALIC_RE.get_or_init(|| Regex::new(r"\*([^*]+)\*").expect("valid regex"));
    let strike_re = STRIKE_RE.get_or_init(|| Regex::new(r"~~([^~]+)~~").expect("valid regex"));

    text = bold_re.replace_all(&text, "<strong>$1</strong>").into_owned();
    text = italic_re.replace_all(&text, "<em>$1</em>").into_owned();
    text = strike_re.replace_all(&text, "<del>$1</del>").into_owned();

    for (idx, html) in code_spans.into_iter().enumerate() {
        text = text.replace(&format!("\x00CODE{idx}\x00"), &html);
    }
    text
}

/// Render Markdown into safe HTML, escaping all raw HTML and blocking unsafe URL schemes.
pub fn render_markdown_safe(markdown: &str) -> String {
    let lines: Vec<&str> = markdown.lines().collect();
    let mut out = String::new();
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        // Fenced code blocks.
        if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.trim();
            i += 1;
            let mut code = String::new();
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code.push_str(lines[i]);
                code.push('\n');
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            let class_attr = if !lang.is_empty()
                && lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                format!(r#" class="language-{lang}""#)
            } else {
                String::new()
            };
            out.push_str(&format!("<pre><code{class_attr}>{}</code></pre>\n", escape_html(&code)));
            continue;
        }
        // Headings.
        if let Some(level) = heading_level(trimmed) {
            let content = trimmed[level..].trim_start();
            out.push_str(&format!("<h{level}>{}</h{level}>\n", render_inline_safe(content)));
            i += 1;
            continue;
        }
        // Horizontal rule.
        if trimmed == "---" || trimmed == "***" || trimmed == "___" {
            out.push_str("<hr>\n");
            i += 1;
            continue;
        }
        // Blockquote.
        if trimmed.starts_with('>') {
            let mut quote_lines = Vec::new();
            while i < lines.len() && lines[i].trim().starts_with('>') {
                quote_lines.push(lines[i].trim().trim_start_matches('>').trim_start());
                i += 1;
            }
            out.push_str(&format!(
                "<blockquote><p>{}</p></blockquote>\n",
                render_inline_safe(&quote_lines.join(" "))
            ));
            continue;
        }
        // Unordered list.
        if is_ul_item(trimmed) {
            out.push_str("<ul>\n");
            while i < lines.len() && is_ul_item(lines[i].trim()) {
                let item = lines[i].trim()[2..].trim();
                out.push_str(&format!("<li>{}</li>\n", render_inline_safe(item)));
                i += 1;
            }
            out.push_str("</ul>\n");
            continue;
        }
        // Ordered list.
        if let Some(first) = strip_ol_prefix(trimmed) {
            out.push_str("<ol>\n");
            out.push_str(&format!("<li>{}</li>\n", render_inline_safe(first)));
            i += 1;
            while i < lines.len() {
                if let Some(item) = strip_ol_prefix(lines[i].trim()) {
                    out.push_str(&format!("<li>{}</li>\n", render_inline_safe(item)));
                    i += 1;
                } else {
                    break;
                }
            }
            out.push_str("</ol>\n");
            continue;
        }
        // Paragraph.
        let mut para = Vec::new();
        while i < lines.len() {
            let t = lines[i].trim();
            if t.is_empty()
                || t.starts_with("```")
                || heading_level(t).is_some()
                || t.starts_with('>')
                || is_ul_item(t)
                || strip_ol_prefix(t).is_some()
            {
                break;
            }
            para.push(t);
            i += 1;
        }
        out.push_str(&format!("<p>{}</p>\n", render_inline_safe(&para.join(" "))));
    }

    out
}

fn heading_level(trimmed: &str) -> Option<usize> {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) && trimmed.as_bytes().get(hashes) == Some(&b' ') {
        Some(hashes)
    } else {
        None
    }
}

fn is_ul_item(trimmed: &str) -> bool {
    trimmed.starts_with("- ") || trimmed.starts_with("* ")
}

fn strip_ol_prefix(trimmed: &str) -> Option<&str> {
    let digits = trimmed.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0 && trimmed.as_bytes().get(digits) == Some(&b'.') && trimmed.as_bytes().get(digits + 1) == Some(&b' ') {
        Some(trimmed[digits + 2..].trim())
    } else {
        None
    }
}

/// Sanitize raw HTML by stripping active tags (`script`, `iframe`, `object`, `embed`, `form`),
/// inline `on*` event handlers, and `javascript:`/`vbscript:` URI attributes.
pub fn sanitize_html(html: &str) -> String {
    static DANGEROUS_BLOCKS: OnceLock<Regex> = OnceLock::new();
    static DANGEROUS_SELF: OnceLock<Regex> = OnceLock::new();
    static EVENT_ATTRS: OnceLock<Regex> = OnceLock::new();
    static JS_URI_ATTRS: OnceLock<Regex> = OnceLock::new();

    let blocks = DANGEROUS_BLOCKS.get_or_init(|| {
        Regex::new(r"(?is)<(script|iframe|object|applet|form)\b[^>]*>.*?</(script|iframe|object|applet|form)>")
            .expect("valid regex")
    });
    let self_tags = DANGEROUS_SELF.get_or_init(|| {
        Regex::new(r"(?is)</?(script|iframe|object|embed|applet|base|form)\b[^>]*>")
            .expect("valid regex")
    });
    let event_attrs = EVENT_ATTRS.get_or_init(|| {
        Regex::new(r#"(?i)\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#).expect("valid regex")
    });
    let js_uris = JS_URI_ATTRS.get_or_init(|| {
        Regex::new(r#"(?i)\b(href|src|action|xlink:href)\s*=\s*(?:"\s*(?:javascript|vbscript|data:text/html)[^"]*"|'\s*(?:javascript|vbscript|data:text/html)[^']*')"#)
            .expect("valid regex")
    });

    let s = blocks.replace_all(html, "");
    let s = self_tags.replace_all(&s, "");
    let s = event_attrs.replace_all(&s, "");
    js_uris.replace_all(&s, r##"$1="#""##).into_owned()
}

fn detect_image_mime(path: &Path, bytes: &[u8]) -> Result<(&'static str, bool), ArtifactError> {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return Ok(("image/jpeg", true));
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(("image/png", false));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok(("image/gif", false));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Ok(("image/webp", false));
    }
    Err(ArtifactError::UnsupportedImage(
        path.display().to_string(),
    ))
}

/// Replace relative image references in Markdown with inline base64 data URIs.
/// Rejects path traversal outside `base_dir` and strips EXIF metadata from JPEGs automatically.
pub fn bundle_relative_images(markdown: &str, base_dir: &Path) -> Result<String, ArtifactError> {
    static IMG_RE: OnceLock<Regex> = OnceLock::new();
    let img_re =
        IMG_RE.get_or_init(|| Regex::new(r"!\[([^\]]*)\]\(([^)\s]+)\)").expect("valid regex"));

    let canonical_base = std::fs::canonicalize(base_dir)?;
    let mut out = String::with_capacity(markdown.len());
    let mut last = 0usize;

    for caps in img_re.captures_iter(markdown) {
        let full = caps.get(0).expect("full match");
        let alt = &caps[1];
        let target = &caps[2];
        out.push_str(&markdown[last..full.start()]);
        last = full.end();

        let lower = target.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("data:")
        {
            out.push_str(full.as_str());
            continue;
        }
        if target.starts_with('/') || target.contains("..") {
            return Err(ArtifactError::PathTraversal(target.to_string()));
        }

        let joined = canonical_base.join(target);
        let resolved = std::fs::canonicalize(&joined)?;
        if !resolved.starts_with(&canonical_base) {
            return Err(ArtifactError::PathTraversal(target.to_string()));
        }

        let raw = std::fs::read(&resolved)?;
        let (mime, is_jpeg) = detect_image_mime(&resolved, &raw)?;
        let clean = if is_jpeg { strip_jpeg_exif(&raw)? } else { raw };
        let encoded = base64::engine::general_purpose::STANDARD.encode(clean);
        out.push_str(&format!("![{alt}](data:{mime};base64,{encoded})"));
    }

    out.push_str(&markdown[last..]);
    Ok(out)
}

/// Wrap rendered HTML body into a standalone offline HTML5 file with strict CSP.
pub fn export_offline_html(title: &str, kind: ArtifactKind, body_html: &str) -> String {
    let safe_title = escape_html(title);
    let kind_label = kind.as_str();
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data:;">
<title>{safe_title}</title>
<style>
:root {{ color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }}
body {{ max-width: 52rem; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.6; }}
header {{ border-bottom: 1px solid #d0d7de; padding-bottom: 0.75rem; margin-bottom: 1.5rem; }}
.kind {{ display: inline-block; font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; padding: 0.15rem 0.5rem; border: 1px solid currentColor; border-radius: 999px; opacity: 0.75; }}
pre {{ overflow-x: auto; padding: 0.85rem; border-radius: 6px; background: rgba(127,127,127,0.12); }}
code {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }}
img {{ max-width: 100%; height: auto; border-radius: 4px; }}
blockquote {{ margin: 1rem 0; padding-left: 1rem; border-left: 3px solid #888; opacity: 0.9; }}
</style>
</head>
<body>
<header>
<span class="kind">{kind_label}</span>
<h1>{safe_title}</h1>
</header>
<main>
{body_html}
</main>
</body>
</html>
"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn markdown_escapes_script_and_event_handlers_and_blocks_js_urls() {
        let md = r#"# Report <script>alert(1)</script>

Hello **world** and `code`.

<img src=x onerror=alert(1)>
[click](javascript:alert(1))
[safe](https://example.org/docs)
"#;
        let html = render_markdown_safe(md);
        assert!(html.contains("<h1>"));
        assert!(html.contains("<strong>world</strong>"));
        assert!(html.contains("<code>code</code>"));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img src=x"));
        assert!(!html.contains("javascript:"));
        assert!(html.contains("https://example.org/docs"));
    }

    #[test]
    fn sanitize_html_removes_dangerous_tags_and_handlers() {
        let dirty = r#"<div onclick="alert(1)"><script>evil()</script><p>Safe</p><a href="javascript:steal()">x</a></div>"#;
        let clean = sanitize_html(dirty);
        assert!(!clean.contains("<script"));
        assert!(!clean.contains("onclick"));
        assert!(!clean.contains("javascript:"));
        assert!(clean.contains("<p>Safe</p>"));
    }

    #[test]
    fn bundles_relative_jpeg_strips_exif_and_blocks_traversal() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("photo.jpg");
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10];
        jpeg.extend_from_slice(b"Exif\0\0GPS_DATA");
        jpeg.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x04, 0x01, 0x00, 0x55, 0xFF, 0xD9]);
        std::fs::write(&img_path, &jpeg).unwrap();

        let md = "Check ![pic](photo.jpg) now.";
        let bundled = bundle_relative_images(md, dir.path()).unwrap();
        assert!(bundled.contains("data:image/jpeg;base64,"));
        let b64 = bundled
            .split("data:image/jpeg;base64,")
            .nth(1)
            .unwrap()
            .split(')')
            .next()
            .unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap();
        assert!(!decoded.windows(4).any(|w| w == b"Exif"));

        let bad = bundle_relative_images("![bad](../etc/passwd)", dir.path());
        assert!(matches!(bad, Err(ArtifactError::PathTraversal(_))));
    }

    #[test]
    fn export_offline_html_produces_self_contained_document() {
        let doc = export_offline_html("Demo <1>", ArtifactKind::Markdown, "<p>Body</p>");
        assert!(doc.starts_with("<!DOCTYPE html>"));
        assert!(doc.contains("Demo &lt;1&gt;"));
        assert!(doc.contains("Content-Security-Policy"));
        assert!(doc.contains("<p>Body</p>"));
    }
}
