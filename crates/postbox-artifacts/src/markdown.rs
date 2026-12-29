//! Safe Markdown-to-HTML renderer, HTML sanitizer, relative image bundler, and offline HTML export.

use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;

use base64::Engine;
use regex::Regex;

use crate::bundle::{encode_path, resolve_link, viewer_for, BundleFile, Viewer};
use crate::exif::strip_jpeg_exif;
use crate::media::is_safe_data_image;
use crate::{ArtifactError, ArtifactKind};

fn push_escaped_char(out: &mut String, ch: char) {
    match ch {
        '&' => out.push_str("&amp;"),
        '<' => out.push_str("&lt;"),
        '>' => out.push_str("&gt;"),
        '"' => out.push_str("&quot;"),
        '\'' => out.push_str("&#39;"),
        _ => out.push(ch),
    }
}

pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        push_escaped_char(&mut out, ch);
    }
    out
}

fn is_protocol_relative_prefix(trimmed: &str) -> bool {
    trimmed.starts_with("//") || trimmed.starts_with("/\\") || trimmed.starts_with('\\')
}

fn is_safe_link_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control())
        || is_protocol_relative_prefix(trimmed)
    {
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
    is_safe_data_image(url)
        || (!url.trim().to_ascii_lowercase().starts_with("mailto:") && is_safe_link_url(url))
}

/// Files that relative targets of a Markdown document can name.
pub struct MarkdownFiles<'a> {
    base_url: &'a str,
    by_path: HashMap<&'a str, &'a BundleFile>,
}

impl<'a> MarkdownFiles<'a> {
    pub fn new(base_url: &'a str, files: &'a [BundleFile]) -> Self {
        let by_path = files.iter().map(|f| (f.path.as_str(), f)).collect();
        Self { base_url, by_path }
    }

    /// URL (escaped for an attribute) and viewer of a raw target.
    fn resolve(&self, raw_target: &str) -> Option<(String, Viewer)> {
        if raw_target.chars().any(char::is_control) {
            return None;
        }
        let (path, suffix) = resolve_link(raw_target, &self.by_path)?;
        let url = format!("{}{}{}", self.base_url, encode_path(&path), suffix);
        Some((escape_html(&url), viewer_for(&path)))
    }

    fn image(&self, raw_alt: &str, raw_target: &str, allow_links: bool) -> Option<String> {
        let (url, viewer) = self.resolve(raw_target)?;
        let escaped_alt = escape_html(raw_alt);
        Some(match viewer {
            Viewer::Video => {
                format!(
                    r#"<video src="{url}" title="{escaped_alt}" controls playsinline preload="metadata"></video>"#
                )
            }
            Viewer::Audio => {
                format!(
                    r#"<audio src="{url}" title="{escaped_alt}" controls preload="metadata"></audio>"#
                )
            }
            Viewer::Image => format!(r#"<img src="{url}" alt="{escaped_alt}" loading="lazy">"#),
            _ => {
                let label = if raw_alt.is_empty() {
                    escape_html(raw_target)
                } else {
                    escaped_alt
                };
                if allow_links {
                    format!(r#"<a href="{url}" rel="noopener noreferrer">{label}</a>"#)
                } else {
                    label
                }
            }
        })
    }
}

const MAX_INLINE_DEPTH: usize = 8;

#[derive(Clone, Copy)]
struct BracketSpan {
    close_bracket: usize,
    url_end: usize,
    is_image: bool,
}

enum UrlScan {
    Found(usize),
    Whitespace(usize),
    NoCloseParen,
}

#[derive(Clone, Copy)]
enum InlineDelim {
    Bold,
    Italic,
    Strike,
}

fn scan_url_end(raw: &str, open_paren: usize) -> UrlScan {
    let url_start = open_paren + 1;
    for (rel, ch) in raw[url_start..].char_indices() {
        if ch == ')' {
            return if rel > 0 {
                UrlScan::Found(url_start + rel)
            } else {
                UrlScan::Whitespace(url_start)
            };
        }
        if ch.is_whitespace() {
            return UrlScan::Whitespace(url_start + rel);
        }
    }
    UrlScan::NoCloseParen
}

/// Linear-time pre-indexer of `[label](url)` and `![alt](url)` spans.
/// Skips inline code spans and consumes full URLs so `[` inside a URL cannot open a link.
fn preindex_brackets(raw: &str) -> HashMap<usize, BracketSpan> {
    if !raw.contains("](") {
        return HashMap::new();
    }
    let bytes = raw.as_bytes();
    let mut brackets = HashMap::new();
    let mut open_stack: Vec<(usize, bool)> = Vec::new();
    let mut no_more_backtick = false;
    let mut bad_url_until = 0usize;
    let mut p = 0usize;

    while p < bytes.len() {
        match bytes[p] {
            b'`' if !no_more_backtick => match raw[p + 1..].find('`') {
                Some(rel) if rel > 0 => p += rel + 2,
                Some(_) => p += 1,
                None => {
                    no_more_backtick = true;
                    p += 1;
                }
            },
            b'!' if bytes.get(p + 1) == Some(&b'[') => {
                open_stack.push((p, true));
                p += 2;
            }
            b'[' => {
                open_stack.push((p, false));
                p += 1;
            }
            b']' => {
                if let Some((open_pos, is_image)) = open_stack.pop() {
                    let content_start = open_pos + if is_image { 2 } else { 1 };
                    let has_paren = bytes.get(p + 1) == Some(&b'(');
                    if (is_image || p > content_start) && has_paren && p + 1 >= bad_url_until {
                        match scan_url_end(raw, p + 1) {
                            UrlScan::Found(url_end) => {
                                brackets.insert(
                                    open_pos,
                                    BracketSpan {
                                        close_bracket: p,
                                        url_end,
                                        is_image,
                                    },
                                );
                                p = url_end + 1;
                                continue;
                            }
                            UrlScan::Whitespace(ws_pos) => {
                                bad_url_until = ws_pos;
                            }
                            UrlScan::NoCloseParen => break,
                        }
                    }
                }
                p += 1;
            }
            _ => p += 1,
        }
    }
    brackets
}

struct InlineParser<'a> {
    raw: &'a str,
    files: Option<&'a MarkdownFiles<'a>>,
    brackets: HashMap<usize, BracketSpan>,
    last_backtick: Option<usize>,
}

impl<'a> InlineParser<'a> {
    fn new(raw: &'a str, files: Option<&'a MarkdownFiles<'a>>) -> Self {
        Self {
            raw,
            files,
            brackets: preindex_brackets(raw),
            last_backtick: raw.rfind('`'),
        }
    }

    fn render(&self) -> String {
        let mut out = String::with_capacity(self.raw.len() + 16);
        self.render_slice(0, self.raw.len(), 0, true, &mut out);
        out
    }

    fn find_closing_delim(
        &self,
        delim: InlineDelim,
        start: usize,
        end: usize,
    ) -> Option<(usize, usize)> {
        let bytes = self.raw.as_bytes();
        let mut j = start;
        while j < end {
            if bytes[j] == b'`'
                && self.last_backtick.is_some_and(|lb| lb > j)
                && let Some(rel) = self.raw[j + 1..end].find('`')
            {
                j += if rel > 0 { rel + 2 } else { 1 };
                continue;
            }
            if let Some(span) = self.brackets.get(&j)
                && span.url_end < end
            {
                j = span.url_end + 1;
                continue;
            }
            match delim {
                InlineDelim::Bold if bytes[j] == b'*' => {
                    let run = bytes[j..end].iter().take_while(|&&b| b == b'*').count();
                    if run >= 2 && j + run - 2 > start {
                        return Some((j + run - 2, j + run));
                    }
                    j += run;
                }
                InlineDelim::Italic if bytes[j] == b'*' => {
                    let run = bytes[j..end].iter().take_while(|&&b| b == b'*').count();
                    if (run == 1 || run >= 3) && j + run - 1 > start {
                        return Some((j + run - 1, j + run));
                    }
                    j += run;
                }
                InlineDelim::Strike if bytes[j] == b'~' => {
                    let run = bytes[j..end].iter().take_while(|&&b| b == b'~').count();
                    if run >= 2 && j + run - 2 > start {
                        return Some((j + run - 2, j + run));
                    }
                    j += run;
                }
                _ => j += 1,
            }
        }
        None
    }

    fn emit_bracket_span(
        &self,
        open_pos: usize,
        span: BracketSpan,
        depth: usize,
        allow_links: bool,
        out: &mut String,
    ) -> bool {
        let raw_url = &self.raw[span.close_bracket + 2..span.url_end];
        if span.is_image {
            let raw_alt = &self.raw[open_pos + 2..span.close_bracket];
            if let Some(html) = self.files.and_then(|f| f.image(raw_alt, raw_url, allow_links)) {
                out.push_str(&html);
            } else if is_safe_image_url(raw_url) {
                let safe_url = escape_html(raw_url.trim());
                let safe_alt = escape_html(raw_alt);
                out.push_str(&format!(
                    r#"<img src="{safe_url}" alt="{safe_alt}" loading="lazy">"#
                ));
            } else {
                out.push_str(&escape_html(raw_alt));
            }
            return true;
        }
        if !allow_links {
            return false;
        }
        let label_start = open_pos + 1;
        let label_end = span.close_bracket;
        let safe_url = self
            .files
            .and_then(|f| f.resolve(raw_url))
            .map(|(u, _)| u)
            .or_else(|| is_safe_link_url(raw_url).then(|| escape_html(raw_url.trim())));
        if let Some(url) = safe_url {
            out.push_str(&format!(r#"<a href="{url}" rel="noopener noreferrer">"#));
            self.render_slice(label_start, label_end, depth + 1, false, out);
            out.push_str("</a>");
        } else {
            self.render_slice(label_start, label_end, depth + 1, allow_links, out);
        }
        true
    }

    fn render_slice(
        &self,
        start: usize,
        end: usize,
        depth: usize,
        allow_links: bool,
        out: &mut String,
    ) {
        if depth >= MAX_INLINE_DEPTH {
            out.push_str(&escape_html(&self.raw[start..end]));
            return;
        }
        let bytes = self.raw.as_bytes();
        let (mut no_backtick, mut no_bold, mut no_italic, mut no_strike) =
            (false, false, false, false);
        let mut i = start;

        while i < end {
            if bytes[i] == b'`' && !no_backtick {
                if self.last_backtick.is_some_and(|lb| lb > i)
                    && let Some(rel) = self.raw[i + 1..end].find('`')
                {
                    if rel > 0 {
                        out.push_str("<code>");
                        out.push_str(&escape_html(&self.raw[i + 1..i + 1 + rel]));
                        out.push_str("</code>");
                        i += rel + 2;
                        continue;
                    }
                } else {
                    no_backtick = true;
                }
            }

            if let Some(&span) = self.brackets.get(&i)
                && span.url_end < end
                && self.emit_bracket_span(i, span, depth, allow_links, out)
            {
                i = span.url_end + 1;
                continue;
            }

            if bytes[i] == b'*' {
                let run = bytes[i..end].iter().take_while(|&&b| b == b'*').count();
                if run > 3 {
                    let literal = run - 3;
                    out.push_str(&self.raw[i..i + literal]);
                    i += literal;
                }
                let rem = bytes[i..end].iter().take_while(|&&b| b == b'*').count();
                if !no_bold && rem >= 2 {
                    if let Some((content_end, next_i)) =
                        self.find_closing_delim(InlineDelim::Bold, i + 2, end)
                    {
                        out.push_str("<strong>");
                        self.render_slice(i + 2, content_end, depth + 1, allow_links, out);
                        out.push_str("</strong>");
                        i = next_i;
                        continue;
                    }
                    no_bold = true;
                }
                if !no_italic && rem == 1 {
                    if let Some((content_end, next_i)) =
                        self.find_closing_delim(InlineDelim::Italic, i + 1, end)
                    {
                        out.push_str("<em>");
                        self.render_slice(i + 1, content_end, depth + 1, allow_links, out);
                        out.push_str("</em>");
                        i = next_i;
                        continue;
                    }
                    no_italic = true;
                }
            }

            if bytes[i] == b'~' {
                let run = bytes[i..end].iter().take_while(|&&b| b == b'~').count();
                if run > 2 {
                    let literal = run - 2;
                    out.push_str(&self.raw[i..i + literal]);
                    i += literal;
                }
                if !no_strike && self.raw[i..end].starts_with("~~") {
                    if let Some((content_end, next_i)) =
                        self.find_closing_delim(InlineDelim::Strike, i + 2, end)
                    {
                        out.push_str("<del>");
                        self.render_slice(i + 2, content_end, depth + 1, allow_links, out);
                        out.push_str("</del>");
                        i = next_i;
                        continue;
                    }
                    no_strike = true;
                }
            }

            let ch = self.raw[i..end].chars().next().unwrap_or('\0');
            push_escaped_char(out, ch);
            i += ch.len_utf8();
        }
    }
}

fn render_inline_safe(raw: &str, files: Option<&MarkdownFiles<'_>>) -> String {
    InlineParser::new(raw, files).render()
}

/// Render Markdown into safe HTML, escaping all raw HTML and blocking unsafe URL schemes.
pub fn render_markdown_safe(markdown: &str) -> String {
    render_markdown(markdown, None)
}

/// Render like [`render_markdown_safe`], and link relative targets to the files of the artifact.
pub fn render_markdown_with_files(markdown: &str, files: &MarkdownFiles<'_>) -> String {
    render_markdown(markdown, Some(files))
}

fn render_markdown(markdown: &str, files: Option<&MarkdownFiles<'_>>) -> String {
    let mut out = String::new();
    for block in Blocks::new(markdown) {
        render_block(&mut out, block, files);
    }
    out
}

fn render_block(out: &mut String, block: Block<'_>, files: Option<&MarkdownFiles<'_>>) {
    let inline = |raw: &str| render_inline_safe(raw, files);
    match block {
        Block::Code { lang, lines } => {
            let class_attr = if !lang.is_empty()
                && lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                format!(r#" class="language-{lang}""#)
            } else {
                String::new()
            };
            let code: String = lines.iter().flat_map(|line| [*line, "\n"]).collect();
            out.push_str(&format!("<pre><code{class_attr}>{}</code></pre>\n", escape_html(&code)));
        }
        Block::Heading { level, text } => {
            out.push_str(&format!("<h{level}>{}</h{level}>\n", inline(text)));
        }
        Block::Rule => out.push_str("<hr>\n"),
        Block::Quote(lines) => {
            out.push_str(&format!("<blockquote><p>{}</p></blockquote>\n", inline(&lines.join(" "))));
        }
        Block::Bullets(items) => render_list(out, "ul", &items, files),
        Block::Numbered(items) => render_list(out, "ol", &items, files),
        Block::Table { head, rows } => render_table(out, &head, &rows, files),
        Block::Paragraph(lines) => {
            out.push_str(&format!("<p>{}</p>\n", inline(&lines.join(" "))));
        }
    }
}

fn render_list(out: &mut String, tag: &str, items: &[&str], files: Option<&MarkdownFiles<'_>>) {
    out.push_str(&format!("<{tag}>\n"));
    for item in items {
        out.push_str(&format!("<li>{}</li>\n", render_inline_safe(item, files)));
    }
    out.push_str(&format!("</{tag}>\n"));
}

fn render_table(out: &mut String, head: &[&str], rows: &[Vec<&str>], files: Option<&MarkdownFiles<'_>>) {
    out.push_str("<table>\n<thead>\n<tr>");
    for cell in head {
        out.push_str(&format!("<th>{}</th>", render_inline_safe(cell, files)));
    }
    out.push_str("</tr>\n</thead>\n<tbody>\n");
    for cells in rows {
        out.push_str("<tr>");
        for cell in cells {
            out.push_str(&format!("<td>{}</td>", render_inline_safe(cell, files)));
        }
        out.push_str("</tr>\n");
    }
    out.push_str("</tbody>\n</table>\n");
}

/// One block of a Markdown document. The renderer and the library preview read the same blocks.
pub(crate) enum Block<'a> {
    Code { lang: &'a str, lines: Vec<&'a str> },
    Heading { level: usize, text: &'a str },
    Rule,
    Quote(Vec<&'a str>),
    Bullets(Vec<&'a str>),
    Numbered(Vec<&'a str>),
    Table { head: Vec<&'a str>, rows: Vec<Vec<&'a str>> },
    Paragraph(Vec<&'a str>),
}

/// The blocks of a Markdown document, in order.
pub(crate) struct Blocks<'a> {
    lines: Vec<&'a str>,
    i: usize,
}

impl<'a> Blocks<'a> {
    pub(crate) fn new(markdown: &'a str) -> Self {
        Self { lines: markdown.lines().collect(), i: 0 }
    }

    fn trimmed(&self, at: usize) -> Option<&'a str> {
        self.lines.get(at).map(|line| line.trim())
    }

    fn starts_table(&self, at: usize) -> bool {
        self.trimmed(at).is_some_and(|t| t.contains('|'))
            && self.trimmed(at + 1).is_some_and(is_table_separator)
    }

    /// Take lines while `keep` returns a value for the trimmed line.
    fn take_while<T>(&mut self, keep: impl Fn(&'a str) -> Option<T>) -> Vec<T> {
        let mut taken = Vec::new();
        while let Some(value) = self.trimmed(self.i).and_then(&keep) {
            taken.push(value);
            self.i += 1;
        }
        taken
    }

    fn code(&mut self, lang: &'a str) -> Block<'a> {
        let mut lines = Vec::new();
        while let Some(line) = self.lines.get(self.i).filter(|l| !l.trim().starts_with("```")) {
            lines.push(*line);
            self.i += 1;
        }
        if self.i < self.lines.len() {
            self.i += 1;
        }
        Block::Code { lang, lines }
    }

    fn table(&mut self, first: &'a str) -> Block<'a> {
        self.i += 2;
        let rows = self.take_while(|t| (!t.is_empty() && t.contains('|')).then(|| split_table_row(t)));
        Block::Table { head: split_table_row(first), rows }
    }

    fn ends_paragraph(&self, t: &str) -> bool {
        t.is_empty()
            || t.starts_with("```")
            || heading_level(t).is_some()
            || is_rule(t)
            || t.starts_with('>')
            || is_ul_item(t)
            || strip_ol_prefix(t).is_some()
            || self.starts_table(self.i)
    }

    fn paragraph(&mut self, first: &'a str) -> Block<'a> {
        let mut lines = vec![first];
        self.i += 1;
        while let Some(t) = self.trimmed(self.i).filter(|t| !self.ends_paragraph(t)) {
            lines.push(t);
            self.i += 1;
        }
        Block::Paragraph(lines)
    }
}

impl<'a> Iterator for Blocks<'a> {
    type Item = Block<'a>;

    fn next(&mut self) -> Option<Block<'a>> {
        while self.trimmed(self.i)?.is_empty() {
            self.i += 1;
        }
        let t = self.trimmed(self.i)?;
        if let Some(rest) = t.strip_prefix("```") {
            self.i += 1;
            return Some(self.code(rest.trim()));
        }
        if let Some(level) = heading_level(t) {
            self.i += 1;
            return Some(Block::Heading { level, text: t[level..].trim_start() });
        }
        if is_rule(t) {
            self.i += 1;
            return Some(Block::Rule);
        }
        if t.starts_with('>') {
            return Some(Block::Quote(self.take_while(|t| t.strip_prefix('>').map(|_| t.trim_start_matches('>').trim_start()))));
        }
        if is_ul_item(t) {
            return Some(Block::Bullets(self.take_while(|t| is_ul_item(t).then(|| t[2..].trim()))));
        }
        if strip_ol_prefix(t).is_some() {
            return Some(Block::Numbered(self.take_while(strip_ol_prefix)));
        }
        if self.starts_table(self.i) {
            return Some(self.table(t));
        }
        Some(self.paragraph(t))
    }
}

fn is_rule(trimmed: &str) -> bool {
    trimmed == "---" || trimmed == "***" || trimmed == "___"
}

fn is_table_separator(trimmed: &str) -> bool {
    let stripped = trimmed.trim_matches('|');
    let cols: Vec<&str> = stripped.split('|').collect();
    if cols.is_empty() || !trimmed.contains('|') {
        return false;
    }
    cols.iter().all(|c| {
        let cell = c.trim();
        !cell.is_empty()
            && cell.contains('-')
            && cell.bytes().all(|b| matches!(b, b'-' | b':'))
    })
}

fn split_table_row(trimmed: &str) -> Vec<&str> {
    let inner = trimmed
        .strip_prefix('|')
        .unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    inner.split('|').map(str::trim).collect()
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

const ALLOWED_TAGS: &[&str] = &[
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre",
    "code", "em", "strong", "del", "a", "img", "table", "thead", "tbody", "tr", "th", "td", "span",
    "div", "figure", "figcaption", "details", "summary",
];

const STRIPPED_BODY_TAGS: &[&str] = &[
    "script", "style", "iframe", "object", "svg", "math", "form", "applet", "noscript", "template",
    "textarea",
];

fn is_allowed_tag(tag: &str) -> bool {
    ALLOWED_TAGS.contains(&tag)
}

fn is_void_allowed_tag(tag: &str) -> bool {
    matches!(tag, "br" | "hr" | "img")
}

fn is_stripped_body_tag(tag: &str) -> bool {
    STRIPPED_BODY_TAGS.contains(&tag)
}

fn is_raw_text_stripped_tag(tag: &str) -> bool {
    matches!(tag, "script" | "style")
}

fn decode_named_entity(name: &str) -> Option<char> {
    match name.to_ascii_lowercase().as_str() {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        "colon" => Some(':'),
        "tab" => Some('\t'),
        "newline" => Some('\n'),
        "nbsp" => Some('\u{00A0}'),
        "sol" => Some('/'),
        "bsol" => Some('\\'),
        "semi" => Some(';'),
        "lpar" => Some('('),
        "rpar" => Some(')'),
        "num" => Some('#'),
        "equals" => Some('='),
        _ => None,
    }
}

fn parse_numeric_entity(part: &str, radix: u32, prefix_len: usize) -> Option<(char, usize)> {
    let len = part
        .bytes()
        .take_while(|b| (radix == 16 && b.is_ascii_hexdigit()) || (radix == 10 && b.is_ascii_digit()))
        .count();
    if len == 0 {
        return None;
    }
    let digits = part[..len].trim_start_matches('0');
    let code = if digits.is_empty() {
        0u32
    } else {
        u32::from_str_radix(digits, radix).ok()?
    };
    let ch = char::from_u32(code)?;
    let semi = usize::from(part.as_bytes().get(len) == Some(&b';'));
    Some((ch, prefix_len + len + semi))
}

/// Decode HTML numeric (`&#97;`, `&#x61;`, with or without `;`) and named entities.
pub(crate) fn decode_html_entities(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some((decoded, consumed)) = parse_entity_at(&input[i..])
        {
            out.push(decoded);
            i += consumed;
        } else {
            let ch = input[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn parse_entity_at(slice: &str) -> Option<(char, usize)> {
    let rest = slice.strip_prefix('&')?;
    if let Some(hex_part) = rest.strip_prefix("#x").or_else(|| rest.strip_prefix("#X")) {
        return parse_numeric_entity(hex_part, 16, 3);
    }
    if let Some(dec_part) = rest.strip_prefix('#') {
        return parse_numeric_entity(dec_part, 10, 2);
    }
    let name_len = rest.bytes().take_while(|b| b.is_ascii_alphabetic()).count();
    if name_len > 0 && rest.as_bytes().get(name_len) == Some(&b';') {
        return decode_named_entity(&rest[..name_len]).map(|ch| (ch, name_len + 2));
    }
    None
}

fn is_safe_sanitized_link_url(decoded: &str) -> bool {
    let trimmed = decoded.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| c.is_control())
        || is_protocol_relative_prefix(trimmed)
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || lower.starts_with('/')
        || lower.starts_with("./")
        || lower.starts_with("../")
        || lower.starts_with('#')
    {
        return true;
    }
    !lower.contains(':')
}

fn is_safe_sanitized_image_url(decoded: &str) -> bool {
    is_safe_data_image(decoded)
        || (!decoded.trim().to_ascii_lowercase().starts_with("mailto:")
            && is_safe_sanitized_link_url(decoded))
}

fn is_safe_class_attr(decoded: &str) -> bool {
    let trimmed = decoded.trim();
    !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_'))
}

fn is_safe_dimension(decoded: &str) -> bool {
    let trimmed = decoded.trim();
    !trimmed.is_empty() && trimmed.len() <= 5 && trimmed.chars().all(|c| c.is_ascii_digit())
}

fn filter_allowed_attrs(tag: &str, raw_attrs: &[(String, String)]) -> Vec<(String, String)> {
    let mut kept: Vec<(String, String)> = Vec::new();
    for (name, raw_val) in raw_attrs {
        if kept.iter().any(|(existing, _)| existing == name) {
            continue;
        }
        let decoded = decode_html_entities(raw_val);
        let accepted = match (tag, name.as_str()) {
            ("a", "href") => is_safe_sanitized_link_url(&decoded).then(|| decoded.trim().to_string()),
            ("img", "src") => {
                is_safe_sanitized_image_url(&decoded).then(|| decoded.trim().to_string())
            }
            ("img", "alt") => Some(decoded),
            ("img", "width" | "height") => {
                is_safe_dimension(&decoded).then(|| decoded.trim().to_string())
            }
            (_, "title") => Some(decoded),
            (_, "class") => is_safe_class_attr(&decoded).then(|| decoded.trim().to_string()),
            _ => None,
        };
        if let Some(val) = accepted {
            kept.push((name.clone(), val));
        }
    }
    kept
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HtmlScanState {
    Text,
    TagOpen,
    EndTagOpen,
    TagName,
    BeforeAttrName,
    AttrName,
    AfterAttrName,
    BeforeAttrValue,
    AttrValueDouble,
    AttrValueSingle,
    AttrValueUnquoted,
    BogusMarkup,
    Comment,
}

struct HtmlSanitizer {
    state: HtmlScanState,
    out: String,
    tag_name: String,
    is_end_tag: bool,
    self_closing: bool,
    attrs: Vec<(String, String)>,
    attr_name: String,
    attr_val: String,
    skip_stack: Vec<String>,
}

impl HtmlSanitizer {
    fn new(cap: usize) -> Self {
        Self {
            state: HtmlScanState::Text,
            out: String::with_capacity(cap),
            tag_name: String::new(),
            is_end_tag: false,
            self_closing: false,
            attrs: Vec::new(),
            attr_name: String::new(),
            attr_val: String::new(),
            skip_stack: Vec::new(),
        }
    }

    fn is_skipping(&self) -> bool {
        !self.skip_stack.is_empty()
    }

    fn push_attr(&mut self) {
        if !self.attr_name.is_empty() {
            let name = std::mem::take(&mut self.attr_name);
            let val = std::mem::take(&mut self.attr_val);
            self.attrs.push((name, val));
        }
    }

    fn emit_tag(&mut self) {
        let tag = std::mem::take(&mut self.tag_name);
        let attrs = std::mem::take(&mut self.attrs);
        let is_end = self.is_end_tag;
        let self_closing = self.self_closing;
        self.is_end_tag = false;
        self.self_closing = false;

        if tag.is_empty() {
            return;
        }
        if let Some(top) = self.skip_stack.last() {
            if is_end && *top == tag {
                self.skip_stack.pop();
            } else if !is_end && *top == tag && !self_closing {
                self.skip_stack.push(tag);
            }
            return;
        }
        if is_stripped_body_tag(&tag) {
            if !is_end && !(self_closing && matches!(tag.as_str(), "svg" | "math")) {
                self.skip_stack.push(tag);
            }
            return;
        }
        if !is_allowed_tag(&tag) {
            return;
        }
        if is_end {
            if !is_void_allowed_tag(&tag) {
                self.out.push_str("</");
                self.out.push_str(&tag);
                self.out.push('>');
            }
            return;
        }
        self.out.push('<');
        self.out.push_str(&tag);
        for (k, v) in filter_allowed_attrs(&tag, &attrs) {
            self.out.push(' ');
            self.out.push_str(&k);
            self.out.push_str("=\"");
            self.out.push_str(&escape_html(&v));
            self.out.push('"');
        }
        self.out.push('>');
    }

    fn run(mut self, html: &str) -> String {
        let bytes = html.as_bytes();
        let mut i = 0usize;

        while i < bytes.len() {
            // Raw-text stripped elements (`script`, `style`) consume everything until `</tag>`.
            if self.state == HtmlScanState::Text
                && let Some(top) = self.skip_stack.last()
                && is_raw_text_stripped_tag(top)
            {
                if let Some(consumed) = match_raw_end_tag(&html[i..], top) {
                    self.skip_stack.pop();
                    i += consumed;
                } else {
                    let ch = html[i..].chars().next().unwrap_or('\0');
                    i += ch.len_utf8();
                }
                continue;
            }

            if self.state == HtmlScanState::Comment {
                if html[i..].starts_with("-->") {
                    i += 3;
                    self.state = HtmlScanState::Text;
                } else {
                    let ch = html[i..].chars().next().unwrap_or('\0');
                    i += ch.len_utf8();
                }
                continue;
            }

            let ch = html[i..].chars().next().unwrap_or('\0');
            if self.state == HtmlScanState::TagOpen && ch == '!' {
                if html[i + 1..].starts_with("--") {
                    self.state = HtmlScanState::Comment;
                    i += 3;
                } else {
                    self.state = HtmlScanState::BogusMarkup;
                    i += 1;
                }
                continue;
            }

            let reprocess = self.step_char(ch);
            if !reprocess {
                i += ch.len_utf8();
            }
        }
        self.out
    }

    fn step_char(&mut self, ch: char) -> bool {
        match self.state {
            HtmlScanState::Text => {
                if ch == '<' {
                    self.state = HtmlScanState::TagOpen;
                } else if !self.is_skipping() {
                    if ch == '>' {
                        self.out.push_str("&gt;");
                    } else {
                        self.out.push(ch);
                    }
                }
            }
            HtmlScanState::TagOpen => match ch {
                '/' => {
                    self.is_end_tag = true;
                    self.state = HtmlScanState::EndTagOpen;
                }
                '?' => self.state = HtmlScanState::BogusMarkup,
                c if c.is_ascii_alphabetic() => {
                    self.tag_name.clear();
                    self.attrs.clear();
                    self.is_end_tag = false;
                    self.self_closing = false;
                    self.tag_name.push(c.to_ascii_lowercase());
                    self.state = HtmlScanState::TagName;
                }
                _ => {
                    if !self.is_skipping() {
                        self.out.push_str("&lt;");
                    }
                    self.state = HtmlScanState::Text;
                    return true;
                }
            },
            HtmlScanState::EndTagOpen => match ch {
                c if c.is_ascii_alphabetic() => {
                    self.tag_name.clear();
                    self.attrs.clear();
                    self.is_end_tag = true;
                    self.self_closing = false;
                    self.tag_name.push(c.to_ascii_lowercase());
                    self.state = HtmlScanState::TagName;
                }
                '>' => self.state = HtmlScanState::Text,
                _ => self.state = HtmlScanState::BogusMarkup,
            },
            HtmlScanState::TagName => match ch {
                c if c.is_ascii_alphanumeric() || c == '-' || c == ':' => {
                    self.tag_name.push(c.to_ascii_lowercase());
                }
                c if c.is_ascii_whitespace() => self.state = HtmlScanState::BeforeAttrName,
                '/' => {
                    self.self_closing = true;
                    self.state = HtmlScanState::BeforeAttrName;
                }
                '>' => {
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                _ => self.state = HtmlScanState::BeforeAttrName,
            },
            HtmlScanState::BeforeAttrName => match ch {
                c if c.is_ascii_whitespace() => {}
                '/' => self.self_closing = true,
                '>' => {
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                c => {
                    self.self_closing = false;
                    self.attr_name.clear();
                    self.attr_val.clear();
                    self.attr_name.push(c.to_ascii_lowercase());
                    self.state = HtmlScanState::AttrName;
                }
            },
            HtmlScanState::AttrName => match ch {
                '=' => self.state = HtmlScanState::BeforeAttrValue,
                c if c.is_ascii_whitespace() => self.state = HtmlScanState::AfterAttrName,
                '/' => {
                    self.push_attr();
                    self.self_closing = true;
                    self.state = HtmlScanState::BeforeAttrName;
                }
                '>' => {
                    self.push_attr();
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                c => self.attr_name.push(c.to_ascii_lowercase()),
            },
            HtmlScanState::AfterAttrName => match ch {
                c if c.is_ascii_whitespace() => {}
                '=' => self.state = HtmlScanState::BeforeAttrValue,
                '/' => {
                    self.push_attr();
                    self.self_closing = true;
                    self.state = HtmlScanState::BeforeAttrName;
                }
                '>' => {
                    self.push_attr();
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                c => {
                    self.push_attr();
                    self.attr_name.push(c.to_ascii_lowercase());
                    self.state = HtmlScanState::AttrName;
                }
            },
            HtmlScanState::BeforeAttrValue => match ch {
                c if c.is_ascii_whitespace() => {}
                '"' => self.state = HtmlScanState::AttrValueDouble,
                '\'' => self.state = HtmlScanState::AttrValueSingle,
                '>' => {
                    self.push_attr();
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                c => {
                    self.attr_val.push(c);
                    self.state = HtmlScanState::AttrValueUnquoted;
                }
            },
            HtmlScanState::AttrValueDouble => {
                if ch == '"' {
                    self.push_attr();
                    self.state = HtmlScanState::BeforeAttrName;
                } else {
                    self.attr_val.push(ch);
                }
            }
            HtmlScanState::AttrValueSingle => {
                if ch == '\'' {
                    self.push_attr();
                    self.state = HtmlScanState::BeforeAttrName;
                } else {
                    self.attr_val.push(ch);
                }
            }
            HtmlScanState::AttrValueUnquoted => match ch {
                c if c.is_ascii_whitespace() => {
                    self.push_attr();
                    self.state = HtmlScanState::BeforeAttrName;
                }
                '>' => {
                    self.push_attr();
                    self.emit_tag();
                    self.state = HtmlScanState::Text;
                }
                c => self.attr_val.push(c),
            },
            HtmlScanState::BogusMarkup => {
                if ch == '>' {
                    self.state = HtmlScanState::Text;
                }
            }
            HtmlScanState::Comment => {}
        }
        false
    }
}

fn match_raw_end_tag(slice: &str, expected_tag: &str) -> Option<usize> {
    let bytes = slice.as_bytes();
    let prefix_len = 2 + expected_tag.len();
    if bytes.len() < prefix_len + 1 || bytes[0] != b'<' || bytes[1] != b'/' {
        return None;
    }
    if !bytes[2..prefix_len].eq_ignore_ascii_case(expected_tag.as_bytes()) {
        return None;
    }
    let next = bytes[prefix_len];
    if !next.is_ascii_whitespace() && next != b'>' && next != b'/' {
        return None;
    }
    let close_rel = slice[prefix_len..].find('>')?;
    Some(prefix_len + close_rel + 1)
}

/// Sanitize raw HTML using a strict state-machine tokenizer and tag/attribute allowlist.
/// Strips dangerous elements with their bodies and decodes HTML entities before URL scheme checks.
pub fn sanitize_html(html: &str) -> String {
    HtmlSanitizer::new(html.len()).run(html)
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

/// Extract the real `<body>` inner HTML with an HTML5 parser so `export_offline_html`
/// never emits nested `<!DOCTYPE html>` tags (PB-W04) and cannot break out via `<body >`
/// inside `<style>`, `<title>`, or comments (PB-AUD-01).
fn unwrap_full_html_body(raw: &str) -> String {
    let doc = scraper::Html::parse_document(raw);
    let Some(body) = doc
        .root_element()
        .child_elements()
        .find(|el| el.value().name() == "body")
    else {
        return String::new();
    };
    body.inner_html().trim().to_string()
}

/// Wrap rendered HTML body into a standalone offline HTML5 file with strict CSP.
pub fn export_offline_html(title: &str, kind: ArtifactKind, body_html: &str) -> String {
    let safe_title = escape_html(title);
    let kind_label = kind.as_str();
    let inner_body = unwrap_full_html_body(body_html);
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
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
{inner_body}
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
    fn relative_targets_link_to_files_and_everything_else_stays_strict() {
        let file = |path: &str| BundleFile {
            path: path.into(), sha256: "0".repeat(64), size: 1, mime: String::new(),
        };
        let stored = [file("img/a.png"), file("a&b.mp4"), file("s.mp3"), file("d/x y.csv")];
        let files = MarkdownFiles::new("/a/CAP/", &stored);
        let md = "![A **b**](./img/a.png) ![clip](a&b.mp4) ![s](s.mp3)\n\n[data](d/x%20y.csv#r1)\n\n\
                  ![no](img/none.png) ![x](javascript:alert(1)) `![A](img/a.png)` <script>x</script>";
        let html = render_markdown_with_files(md, &files);
        assert!(html.contains(r#"<img src="/a/CAP/img/a.png" alt="A "#), "{html}");
        assert!(html.contains(r#"<video src="/a/CAP/a%26b.mp4" title="clip" controls"#), "{html}");
        assert!(html.contains(r#"<audio src="/a/CAP/s.mp3""#), "{html}");
        assert!(html.contains(r#"<a href="/a/CAP/d/x%20y.csv#r1" rel="noopener noreferrer">data</a>"#), "{html}");
        assert!(html.contains(r#"<img src="img/none.png""#), "{html}");
        assert!(html.contains("<code>![A](img/a.png)</code>"), "{html}");
        assert!(!html.contains("javascript:") && !html.contains("<script"), "{html}");
        assert!(render_markdown_safe(md).contains(r#"<img src="./img/a.png""#));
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
        assert!(doc.contains(
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"
        ));
        assert!(!doc.contains("img-src data: https:"));
        assert!(doc.contains("<p>Body</p>"));
    }

    #[test]
    fn sanitize_html_neutralizes_all_m3_xss_bypass_vectors() {
        // 1. Slash-separated event handler without whitespace.
        let v1 = sanitize_html(r#"<img src="x"/onerror=alert(1)>"#);
        assert!(!v1.to_ascii_lowercase().contains("onerror"), "v1: {v1}");
        assert!(!v1.contains("alert(1)"), "v1: {v1}");
        assert!(v1.contains(r#"<img src="x">"#), "v1: {v1}");

        // 2. Unquoted javascript: href.
        let v2 = sanitize_html(r#"<a href=javascript:alert(1)>click</a>"#);
        assert!(!v2.to_ascii_lowercase().contains("javascript"), "v2: {v2}");
        assert!(!v2.contains("href="), "v2: {v2}");
        assert!(v2.contains("click"), "v2: {v2}");

        // 3. Entity-encoded and control-char obfuscated javascript: href.
        let v3 = sanitize_html(r#"<a href="jav&#x61;script:alert(1)">click</a>"#);
        assert!(!v3.contains("href="), "v3: {v3}");
        assert!(!v3.to_ascii_lowercase().contains("alert"), "v3: {v3}");

        let v3b = sanitize_html(
            r#"<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&colon;alert(1)">x</a>"#,
        );
        assert!(!v3b.contains("href="), "v3b: {v3b}");

        let v3c = sanitize_html(r#"<a href="jav&#x09;ascript:alert(1)">x</a>"#);
        assert!(!v3c.contains("href="), "v3c: {v3c}");

        let v3d = sanitize_html(r#"<a href="jav&#97script:alert(1)">x</a>"#);
        assert!(!v3d.contains("href="), "v3d: {v3d}");

        // 4. SVG with animate javascript: payload (stripped including body).
        let v4 = sanitize_html(r#"<p>Before</p><svg><animate values="javascript:alert(1)"></svg><p>After</p>"#);
        assert!(!v4.to_ascii_lowercase().contains("<svg"), "v4: {v4}");
        assert!(!v4.to_ascii_lowercase().contains("animate"), "v4: {v4}");
        assert!(!v4.to_ascii_lowercase().contains("javascript"), "v4: {v4}");
        assert!(v4.contains("<p>Before</p>"), "v4: {v4}");
        assert!(v4.contains("<p>After</p>"), "v4: {v4}");

        // 5. Meta refresh redirect (void dangerous tag stripped without eating body).
        let v5 = sanitize_html(
            r#"<meta http-equiv=refresh content="0;url=https://evil.example"><p>Kept</p>"#,
        );
        assert!(!v5.to_ascii_lowercase().contains("<meta"), "v5: {v5}");
        assert!(!v5.contains("evil.example"), "v5: {v5}");
        assert!(v5.contains("<p>Kept</p>"), "v5: {v5}");
    }

    #[test]
    fn sanitize_html_strips_dangerous_bodies_and_preserves_safe_allowlist() {
        let dirty = concat!(
            "<!-- secret comment -->",
            "<style>body{display:none}</style>",
            "<iframe src=\"https://evil.example\">inside iframe</iframe>",
            "<object data=\"x\">inside obj</object>",
            "<math><mtext>inside math</mtext></math>",
            "<form action=\"/steal\"><input name=\"tok\"></form>",
            "<base href=\"https://evil.example\">",
            "<link rel=\"stylesheet\" href=\"https://evil.example/a.css\">",
            "<embed src=\"https://evil.example/e.swf\">",
            "<img src=\"data:image/svg+xml;base64,PHN2Zy8+\">",
            "<img src=\"data:image/png;base64,iVBORw0KGgo=\" alt=\"ok\" width=\"64\" height=\"32\">",
            "<a href=\"https://example.org/docs\" title=\"Docs\" class=\"nav-link\" data-x=\"1\">Docs</a>",
            "<a href=\"mailto:info@example.org\">Mail</a>",
            "<a href=\"./rel/path\">Rel</a>",
            "<details><summary>More</summary><table><thead><tr><th>H</th></tr></thead><tbody><tr><td>V</td></tr></tbody></table></details>"
        );
        let clean = sanitize_html(dirty);
        for forbidden in [
            "secret comment",
            "<style",
            "display:none",
            "<iframe",
            "inside iframe",
            "<object",
            "inside obj",
            "<math",
            "inside math",
            "<form",
            "<input",
            "<base",
            "<link",
            "<embed",
            "image/svg+xml",
            "data-x=",
        ] {
            assert!(
                !clean.to_ascii_lowercase().contains(&forbidden.to_ascii_lowercase()),
                "forbidden `{forbidden}` leaked into: {clean}"
            );
        }
        assert!(clean.contains(r#"<img src="data:image/png;base64,iVBORw0KGgo=" alt="ok" width="64" height="32">"#), "clean: {clean}");
        assert!(clean.contains(r#"<a href="https://example.org/docs" title="Docs" class="nav-link">Docs</a>"#), "clean: {clean}");
        assert!(clean.contains(r#"<a href="mailto:info@example.org">Mail</a>"#), "clean: {clean}");
        assert!(clean.contains(r#"<a href="./rel/path">Rel</a>"#), "clean: {clean}");
        assert!(clean.contains("<details><summary>More</summary><table><thead><tr><th>H</th></tr></thead><tbody><tr><td>V</td></tr></tbody></table></details>"), "clean: {clean}");
    }

    #[test]
    fn sanitize_html_property_fuzz_never_panics_or_emits_active_payloads() {
        let fragments = [
            "<p>", "</p>", "<img src=\"x\"/onerror=alert(1)>", "<script>alert(1)</script>",
            "<svg><animate values=\"javascript:alert(1)\"></svg>", "<a href=javascript:x>",
            "<a href=\"jav&#x61;script:alert(1)\">", "<meta http-equiv=refresh content=0>",
            "<!-- comment -->", "</script>", "<div class=\"ok\" onclick='x'>", "</div>",
            "<", ">", "\"", "'", "/", "&colon;", "&#x09;", "hello",
        ];
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        for _ in 0..200 {
            let mut doc = String::new();
            for _ in 0..10 {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                doc.push_str(fragments[(seed as usize) % fragments.len()]);
            }
            let out = sanitize_html(&doc);
            let lower = out.to_ascii_lowercase();
            assert!(!lower.contains("<script"), "leaked script: {out}");
            assert!(!lower.contains("<svg"), "leaked svg: {out}");
            assert!(!lower.contains("<meta"), "leaked meta: {out}");
            assert!(!lower.contains("onerror="), "leaked onerror: {out}");
            assert!(!lower.contains("onclick="), "leaked onclick: {out}");
            assert!(!lower.contains("javascript:"), "leaked javascript: {out}");
        }
    }

    #[test]
    fn render_markdown_safe_renders_tables_ordered_lists_and_blockquotes_safely() {
        let md = "\
# Report

> Important note with **bold**

1. First step
2. Second step

| Item | Status | Notes |
| --- | :---: | ---: |
| `wal` | **ok** | <script>alert(1)</script> |
| [link](javascript:alert(1)) | ok | [safe](https://example.org) |
";
        let html = render_markdown_safe(md);
        assert!(html.contains("<blockquote><p>Important note with <strong>bold</strong></p></blockquote>"), "html: {html}");
        assert!(html.contains("<ol>\n<li>First step</li>\n<li>Second step</li>\n</ol>"), "html: {html}");
        assert!(html.contains("<table>\n<thead>\n<tr><th>Item</th><th>Status</th><th>Notes</th></tr>\n</thead>"), "html: {html}");
        assert!(html.contains("<td><code>wal</code></td><td><strong>ok</strong></td><td>&lt;script&gt;alert(1)&lt;/script&gt;</td>"), "html: {html}");
        assert!(html.contains(r#"<a href="https://example.org" rel="noopener noreferrer">safe</a>"#), "html: {html}");
        assert!(!html.contains("javascript:"), "html: {html}");
        assert!(!html.contains("<script>"), "html: {html}");

        // Reject protocol-relative `//` and `/\` URLs in both markdown renderer and HTML sanitizer.
        let proto_rel = render_markdown_safe(
            r#"[slash](//evil.example/a) [bs](/\evil.example/b) ![img](/\evil.example/c.png)"#,
        );
        assert!(!proto_rel.contains("href="), "proto_rel: {proto_rel}");
        assert!(!proto_rel.contains("<img"), "proto_rel: {proto_rel}");
        let san_proto = sanitize_html(r#"<a href="/\evil.example/x">x</a><a href="//evil.example/y">y</a>"#);
        assert!(!san_proto.contains("href="), "san_proto: {san_proto}");
    }

    fn assert_safe_inline_dom(html: &str, allowed_tags: &[&str], allowed_attrs: &[&str]) {
        use scraper::{ElementRef, Html};

        let lower = html.to_ascii_lowercase();
        assert!(
            !lower.contains("<html") && !lower.contains("<body"),
            "rendered inline HTML must not emit document wrapper tags: {html}"
        );

        let frag = Html::parse_fragment(html);
        for el in frag.tree.nodes().filter_map(ElementRef::wrap) {
            let tag = el.value().name();
            if matches!(tag, "html" | "body") && el.value().attrs().next().is_none() {
                continue;
            }
            assert!(
                allowed_tags.contains(&tag),
                "unexpected tag <{tag}> in rendered HTML: {html}"
            );
            if tag == "a" {
                let mut parent = el.parent();
                while let Some(node) = parent {
                    if let Some(pel) = ElementRef::wrap(node) {
                        assert_ne!(pel.value().name(), "a", "nested <a> detected in: {html}");
                    }
                    parent = node.parent();
                }
            }
            for (attr, val) in el.value().attrs() {
                let attr_lower = attr.to_ascii_lowercase();
                assert!(
                    !attr_lower.starts_with("on") && attr_lower != "style",
                    "dangerous attribute {attr:?} in: {html}"
                );
                assert!(
                    allowed_attrs.contains(&attr),
                    "unexpected attribute {attr:?} on <{tag}> in: {html}"
                );
                if attr == "href" {
                    assert!(is_safe_link_url(val), "unsafe href {val:?} in: {html}");
                }
                if attr == "src" {
                    assert!(is_safe_image_url(val), "unsafe src {val:?} in: {html}");
                }
            }
        }
    }

    #[test]
    fn f1_1_blocks_multipass_image_link_attribute_breakout_xss() {
        for payload in [
            "![a](x/[)](onerror=alert(1)//)",
            "![a](x/[)](/onerror=alert(document.domain)//)",
            "![a](x/[)](/style=position:fixed;inset:0//)",
        ] {
            let html = render_markdown_safe(payload);
            assert!(
                html.contains(r#"<img src="x/[" alt="a" loading="lazy">"#),
                "expected safe img for {payload:?}, got: {html}"
            );
            assert_safe_inline_dom(&html, &["p", "img"], &["src", "alt", "loading"]);
        }
    }

    #[test]
    fn f1_2_blocks_markdown_files_suffix_breakout_nested_links_and_control_chars() {
        let file = |path: &str| BundleFile {
            path: path.into(),
            sha256: "0".repeat(64),
            size: 1,
            mime: String::new(),
        };
        let stored = [file("img/a.png"), file("d/x y.csv")];
        let files = MarkdownFiles::new("/a/CAP/", &stored);

        let md = "![a](img/a.png?[)](/onerror=alert(1)//) [![doc](d/x%20y.csv)](https://example.org)";
        let html = render_markdown_with_files(md, &files);
        assert!(
            html.contains(r#"<img src="/a/CAP/img/a.png?[" alt="a" loading="lazy">"#),
            "expected safe file img, got: {html}"
        );
        assert!(
            html.contains(r#"<a href="https://example.org" rel="noopener noreferrer">doc</a>"#),
            "expected outer link without nested <a>, got: {html}"
        );
        assert_safe_inline_dom(
            &html,
            &["p", "img", "a"],
            &["src", "alt", "loading", "href", "rel"],
        );

        let ctrl = render_markdown_with_files(
            "![a](img/a.png?\x07) [b](d/x%20y.csv#\x07)",
            &files,
        );
        assert!(!ctrl.contains("<img"), "control char suffix must reject img: {ctrl}");
        assert!(!ctrl.contains("<a "), "control char suffix must reject link: {ctrl}");
    }

    #[test]
    fn f1_3_preserves_emphasis_markers_inside_attributes_without_tag_injection() {
        use scraper::{ElementRef, Html};

        let md = "![a*](x) [b](https://example.org/*) ![A **b**](./img/a.png) [c](https://example.org/a~~b) ~~d~~";
        let html = render_markdown_safe(md);
        assert_safe_inline_dom(
            &html,
            &["p", "img", "a", "del"],
            &["src", "alt", "loading", "href", "rel"],
        );

        let frag = Html::parse_fragment(&html);
        let imgs: Vec<(Option<&str>, Option<&str>)> = frag
            .tree
            .nodes()
            .filter_map(ElementRef::wrap)
            .filter(|e| e.value().name() == "img")
            .map(|e| (e.value().attr("src"), e.value().attr("alt")))
            .collect();
        assert_eq!(imgs, vec![(Some("x"), Some("a*")), (Some("./img/a.png"), Some("A **b**"))]);

        let links: Vec<Option<&str>> = frag
            .tree
            .nodes()
            .filter_map(ElementRef::wrap)
            .filter(|e| e.value().name() == "a")
            .map(|e| e.value().attr("href"))
            .collect();
        assert_eq!(
            links,
            vec![
                Some("https://example.org/*"),
                Some("https://example.org/a~~b"),
            ]
        );
        assert!(html.contains("<del>d</del>"), "expected <del>d</del>: {html}");
    }

    #[test]
    fn f1_4_eliminates_placeholder_collision_and_billion_laughs_dos() {
        use scraper::{ElementRef, Html};

        let collision = render_markdown_safe("![\x00CODE0\x00](https://example.org/a.png) `x`");
        assert!(
            collision.contains("alt=\"\x00CODE0\x00\""),
            "placeholder leaked into raw alt attribute: {collision}"
        );
        assert!(
            collision.contains("<code>x</code>"),
            "expected standalone code span: {collision}"
        );
        assert_safe_inline_dom(
            &collision,
            &["p", "img", "code"],
            &["src", "alt", "loading"],
        );
        let frag = Html::parse_fragment(&collision);
        let alt = frag
            .tree
            .nodes()
            .filter_map(ElementRef::wrap)
            .find(|e| e.value().name() == "img")
            .and_then(|e| e.value().attr("alt"));
        // HTML5 attribute parsing maps U+0000 to U+FFFD; no <code> tag may appear in alt.
        assert_eq!(
            alt,
            Some("\u{fffd}CODE0\u{fffd}"),
            "unexpected parsed alt in DOM: {collision}"
        );

        const SPANS: usize = 25;
        let mut parts = Vec::with_capacity(SPANS);
        for i in 1..SPANS {
            parts.push(format!("`\x00CODE{i}\x00\x00CODE{i}\x00`"));
        }
        parts.push("`A`".to_string());
        let payload = parts.join(" ");
        let html = render_markdown_safe(&payload);
        assert!(
            html.len() < 4096,
            "billion-laughs expanded to {} bytes",
            html.len()
        );
        assert!(!html.contains("<code><code>"), "nested <code> expansion: {html}");
    }

    #[test]
    fn f1_5_dom_fuzz_linear_stress_and_image_mailto_block() {
        let tokens = [
            "[",
            "]",
            "![",
            "(",
            ")",
            "*",
            "**",
            "~~",
            "`",
            "\x00CODE0\x00",
            "/onerror=alert(1)//",
            "/style=color:red//",
            "\"",
            "'",
            "<script>",
            "javascript:alert(1)",
            "mailto:a@b.example",
            "https://example.org/a",
            "x",
            " ",
        ];
        let mut seed: u64 = 0x517c_c1b7_2722_0a95;
        for _ in 0..200 {
            let mut md = String::new();
            for _ in 0..16 {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                md.push_str(tokens[(seed as usize) % tokens.len()]);
            }
            let html = render_markdown_safe(&md);
            assert_safe_inline_dom(
                &html,
                &["p", "strong", "em", "del", "code", "a", "img"],
                &["href", "rel", "src", "alt", "loading"],
            );
        }

        let brackets = format!("{}{}", "[".repeat(20_000), "](".repeat(20_000));
        let rendered_brackets = render_markdown_safe(&brackets);
        assert!(!rendered_brackets.contains("<a "), "unclosed brackets emitted link");
        assert!(rendered_brackets.len() >= 60_000);

        let stars = "*".repeat(50_000);
        assert_eq!(render_markdown_safe(&stars), format!("<p>{stars}</p>\n"));

        let tildes = "~".repeat(50_000);
        assert_eq!(render_markdown_safe(&tildes), format!("<p>{tildes}</p>\n"));

        let mailto_img = render_markdown_safe("![m](mailto:a@b.example) ![M](MAILTO:a@b.example)");
        assert!(!mailto_img.contains("<img"), "mailto image must be blocked: {mailto_img}");
        assert!(!mailto_img.to_ascii_lowercase().contains("mailto:"), "mailto leaked: {mailto_img}");
    }

    #[test]
    fn pb_aud_01_export_offline_html_blocks_style_body_tag_breakout() {
        let malicious = r#"<style>/* <body > */ <meta http-equiv="refresh" content="0;url=https://example.invalid"> <a href="https://example.invalid">x</a> <script>/* raw */</script></style><p>ok</p>"#;
        let sanitized = crate::html::sanitize_document(malicious);
        let exported = export_offline_html("T", ArtifactKind::Html, &sanitized);
        let lower = exported.to_ascii_lowercase();
        assert!(exported.contains("<p>ok</p>"), "missing body content: {exported}");
        assert!(!lower.contains("http-equiv=\"refresh\""), "meta refresh breakout: {exported}");
        assert!(!lower.contains("example.invalid"), "injected style text broke into DOM: {exported}");
        assert!(!lower.contains("<script"), "script tag broke into DOM: {exported}");
        assert_eq!(lower.matches("<!doctype html>").count(), 1, "nested doctype: {exported}");
        assert_eq!(lower.matches("<body>").count(), 1, "nested body open: {exported}");
        assert_eq!(lower.matches("</body>").count(), 1, "nested body close: {exported}");

        let title_trick = "<!DOCTYPE html><html><head><title><body ><meta http-equiv=\"refresh\" content=\"0;url=https://example.invalid\"></title></head><body><p>safe</p></body></html>";
        let title_exported = export_offline_html("T", ArtifactKind::Html, title_trick);
        assert!(title_exported.contains("<p>safe</p>"), "title_exported: {title_exported}");
        assert!(!title_exported.contains("example.invalid"), "title breakout: {title_exported}");

        let comment_trick = "<!DOCTYPE html><html><!-- <body><script>evil()</script> --><head></head><body><p>clean</p></body></html>";
        let comment_exported = export_offline_html("T", ArtifactKind::Html, comment_trick);
        assert!(comment_exported.contains("<p>clean</p>"), "comment_exported: {comment_exported}");
        assert!(!comment_exported.contains("<script>"), "comment breakout: {comment_exported}");

        let frameset = "<!DOCTYPE html><html><frameset></frameset></html>";
        let frameset_exported = export_offline_html("T", ArtifactKind::Html, frameset);
        assert_eq!(frameset_exported.to_ascii_lowercase().matches("<!doctype html>").count(), 1);
        assert!(!frameset_exported.to_ascii_lowercase().contains("<frameset"));
    }

    #[test]
    fn pb_aud_10_blocks_backslash_protocol_relative_urls_in_markdown_and_html() {
        for bad in [
            r"\\evil.example/x",
            r"\/evil.example/y",
            r"\evil.example/z",
            r"/\evil.example/w",
            "//evil.example/v",
            r"\\\evil.example/a",
            r"\/\evil.example/b",
        ] {
            let md = render_markdown_safe(&format!("[link]({bad}) ![img]({bad})"));
            assert!(!md.contains("href="), "markdown link allowed {bad:?}: {md}");
            assert!(!md.contains("<img"), "markdown img allowed {bad:?}: {md}");

            let html = sanitize_html(&format!(r#"<a href="{bad}">x</a><img src="{bad}">"#));
            assert!(!html.contains("href="), "sanitize_html href allowed {bad:?}: {html}");
            assert!(!html.contains("src="), "sanitize_html src allowed {bad:?}: {html}");
        }

        for encoded in [
            r#"<a href="&#92;&#92;evil.example/x">x</a>"#,
            r#"<a href="&bsol;&sol;evil.example/y">x</a>"#,
            r#"<a href="&#x5c;&#x2f;evil.example/z">x</a>"#,
            r#"<a href="&#x09;\\evil.example/t">x</a>"#,
            r#"<img src="&bsol;&bsol;evil.example/img.png">"#,
        ] {
            let html = sanitize_html(encoded);
            assert!(!html.contains("href="), "encoded href allowed {encoded}: {html}");
            assert!(!html.contains("src="), "encoded src allowed {encoded}: {html}");
        }
    }

    #[test]
    fn pb_aud_10_property_fuzz_url_filters_reject_whitespace_control_and_slash_bypasses() {
        let prefixes = [
            "",
            " ",
            "\t",
            "\n",
            "\r",
            "\x0b",
            "\x0c",
            "\u{00a0}",
            "\x00",
            "\x01",
            "\x1f",
            "\x7f",
        ];
        let bad_cores = [
            "//evil.example/x",
            r"/\evil.example/x",
            r"\/evil.example/x",
            r"\\evil.example/x",
            r"\evil.example/x",
            "///evil.example/x",
            r"\\\evil.example/x",
            r"/\/evil.example/x",
            r"\/\evil.example/x",
            "/\t/evil.example/x",
            "/\n/evil.example/x",
            "/\r/evil.example/x",
            "\\\t\\evil.example/x",
            "javascript:alert(1)",
            "JaVaScRiPt:alert(1)",
            "jav\tascript:alert(1)",
            "vbscript:msgbox(1)",
            "data:text/html,<script>alert(1)</script>",
            "data:image/svg+xml;base64,PHN2Zy8+",
            "file:///etc/passwd",
            r"http:\\evil.example/x",
            r"https:/\evil.example/x",
        ];
        let suffixes = ["", " ", "\t", "\n", "\x00", "\x07"];

        for pre in prefixes {
            for core in bad_cores {
                for suf in suffixes {
                    let candidate = format!("{pre}{core}{suf}");
                    assert!(
                        !is_safe_link_url(&candidate),
                        "is_safe_link_url accepted {candidate:?}"
                    );
                    assert!(
                        !is_safe_image_url(&candidate),
                        "is_safe_image_url accepted {candidate:?}"
                    );
                    assert!(
                        !is_safe_sanitized_link_url(&candidate),
                        "is_safe_sanitized_link_url accepted {candidate:?}"
                    );
                    assert!(
                        !is_safe_sanitized_image_url(&candidate),
                        "is_safe_sanitized_image_url accepted {candidate:?}"
                    );
                }
            }
        }

        // Entity-encoded backslash/slash/control combinations in sanitize_html.
        let slash_tokens = [
            "/", "\\", "&#47;", "&#x2f;", "&sol;", "&#92;", "&#x5c;", "&bsol;",
        ];
        let lead_tokens = ["", " ", "&#x09;", "&#10;", "&#13;", "&#x00;", "&#x0b;"];
        let mut seed: u64 = 0x243f_6a88_85a3_08d3;
        for _ in 0..256 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let lead = lead_tokens[(seed as usize) % lead_tokens.len()];
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let s1 = slash_tokens[(seed as usize) % slash_tokens.len()];
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            let s2 = slash_tokens[(seed as usize) % slash_tokens.len()];
            let raw = format!("{lead}{s1}{s2}evil.example/p");
            let html = sanitize_html(&format!(r#"<a href="{raw}">x</a><img src="{raw}">"#));
            assert!(!html.contains("href="), "entity href bypass `{raw}`: {html}");
            assert!(!html.contains("src="), "entity src bypass `{raw}`: {html}");
        }

        // Confirm valid URLs continue to pass.
        for good in [
            "https://example.org/docs",
            "http://example.org/docs",
            "/assets/diagram.png",
            "docs/page.html",
            "./rel/page.html",
            "../parent/page.html",
            "#section-1",
        ] {
            assert!(is_safe_link_url(good), "safe link rejected: {good}");
            assert!(is_safe_sanitized_link_url(good), "safe sanitized link rejected: {good}");
        }
    }
}
