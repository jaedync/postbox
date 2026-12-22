//! Short plain-text previews of artifacts for the library list. The web app draws
//! them as a miniature page, because most artifacts have no poster image.
//! The input is untrusted: every reader cuts it to a few kilobytes first.

use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;

use crate::diff::{first_hunk, DiffLineKind};
use crate::form::{FormField, FormSchema};
use crate::markdown::{decode_html_entities, Block, Blocks};
use crate::structured::DashboardPayload;

/// Most blocks in one preview.
pub const MAX_BLOCKS: usize = 14;
/// Most characters in all blocks of one preview.
pub const MAX_CHARS: usize = 700;
/// Most characters in one block.
pub const MAX_BLOCK_CHARS: usize = 200;
/// Bytes of a body that a preview reads.
pub const SOURCE_BYTES: usize = 8 * 1024;
/// Bytes of a stored file that a preview reads.
pub const FILE_BYTES: usize = 4 * 1024;
/// A block shorter than this is not worth a line, so the preview ends.
const MIN_ROOM: usize = 12;
const FORM_OPTIONS: usize = 4;

/// What a block is, so that the web app can draw it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Heading.
    H,
    /// Paragraph.
    P,
    /// List item.
    Li,
    /// One line of code.
    Code,
    /// Quote, or the label of a form field.
    Q,
    /// Table row; the cells are joined with " | ".
    Tr,
    /// Option of a form field.
    O,
    Add,
    Del,
    Ctx,
    /// Metric: label and value, joined with a tab.
    M,
}

impl Role {
    /// Code and diff lines keep their spaces, because indentation is part of their look.
    fn keeps_spaces(self) -> bool {
        matches!(self, Self::Code | Self::Add | Self::Del | Self::Ctx)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PreviewBlock {
    pub role: Role,
    pub text: String,
}

/// Collects blocks until a limit is reached.
#[derive(Default)]
struct Builder {
    blocks: Vec<PreviewBlock>,
    chars: usize,
}

impl Builder {
    fn room(&self) -> usize {
        if self.blocks.len() >= MAX_BLOCKS {
            return 0;
        }
        MAX_BLOCK_CHARS.min(MAX_CHARS - self.chars)
    }

    fn full(&self) -> bool {
        self.room() < MIN_ROOM
    }

    /// Add a cleaned block. Returns false when the preview is full.
    fn push(&mut self, role: Role, raw: &str) -> bool {
        let clean = if role.keeps_spaces() { clean_code(raw) } else { clean_text(raw) };
        self.push_clean(role, &clean)
    }

    fn push_clean(&mut self, role: Role, clean: &str) -> bool {
        if self.full() {
            return false;
        }
        if !clean.is_empty() {
            let text = cut_at_word(clean, self.room());
            self.chars += text.chars().count();
            self.blocks.push(PreviewBlock { role, text });
        }
        !self.full()
    }
}

/// The longest valid UTF-8 start of `bytes`, at most `max` bytes. A cut character
/// or the first invalid byte ends it.
pub fn utf8_prefix(bytes: &[u8], max: usize) -> &str {
    let head = &bytes[..bytes.len().min(max)];
    match std::str::from_utf8(head) {
        Ok(text) => text,
        Err(error) => std::str::from_utf8(&head[..error.valid_up_to()]).unwrap_or_default(),
    }
}

/// Characters that change the direction or hide text. A preview must show what it says.
fn is_hidden(c: char) -> bool {
    matches!(c, '\u{061C}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2069}' | '\u{FEFF}')
}

/// Plain text on one line: hidden characters removed, all other space collapsed.
fn clean_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_BLOCK_CHARS * 4));
    for word in raw.split(|c: char| c.is_whitespace() || c.is_control()) {
        let word: String = word.chars().filter(|c| !is_hidden(*c)).collect();
        if word.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&word);
    }
    out
}

/// One line of code: tabs and leading spaces stay, other control characters go.
fn clean_code(raw: &str) -> String {
    let kept = raw.chars().filter(|c| (*c == '\t' || !c.is_control()) && !is_hidden(*c));
    kept.collect::<String>().trim_end().to_string()
}

/// Cut `text` to `max` characters at a word, and mark the cut with "…".
fn cut_at_word(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let keep: String = text.chars().take(max.saturating_sub(1)).collect();
    let cut = match keep.rfind(' ') {
        Some(at) if at >= keep.len() / 2 => keep[..at].trim_end(),
        _ => keep.as_str(),
    };
    format!("{cut}…")
}

fn regex(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid regex"))
}

/// Markdown inline text as plain text: links keep their label, images and tags go.
fn inline_plain(raw: &str) -> String {
    static DROPPED: OnceLock<Regex> = OnceLock::new();
    static LINK: OnceLock<Regex> = OnceLock::new();
    static TAG: OnceLock<Regex> = OnceLock::new();
    static MARK: OnceLock<Regex> = OnceLock::new();
    let dropped = regex(&DROPPED, r"(?is)<!--.*?(?:-->|$)|<script\b.*?(?:</script\s*>|$)|<style\b.*?(?:</style\s*>|$)|!\[[^\]]*\]\([^)]*\)");
    let link = regex(&LINK, r"\[([^\]]*)\]\([^)]*\)|<((?:https?|mailto):[^<>\s]*)>");
    let tag = regex(&TAG, r"</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>");
    let mark = regex(&MARK, r"`+([^`]+)`+|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|~~([^~]+)~~|\b_([^_]+)_\b");
    let text = dropped.replace_all(raw, "");
    let text = link.replace_all(&text, "$1$2");
    let text = tag.replace_all(&text, "");
    let text = mark.replace_all(&text, "$1$2$3$4$5$6");
    decode_html_entities(&text)
}

fn same_words(a: &str, b: &str) -> bool {
    clean_text(a).to_lowercase() == clean_text(b).to_lowercase()
}

/// Preview of a Markdown body. A first heading that repeats the title is left out.
pub fn markdown(source: &[u8], title: &str) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    for (index, block) in Blocks::new(utf8_prefix(source, SOURCE_BYTES)).enumerate() {
        if index == 0
            && let Block::Heading { text, .. } = block
            && same_words(&inline_plain(text), title)
        {
            continue;
        }
        if !markdown_block(&mut out, block) {
            break;
        }
    }
    out.blocks
}

fn markdown_block(out: &mut Builder, block: Block<'_>) -> bool {
    match block {
        Block::Heading { text, .. } => out.push(Role::H, &inline_plain(text)),
        Block::Paragraph(lines) => out.push(Role::P, &inline_plain(&lines.join(" "))),
        Block::Quote(lines) => {
            let lines: Vec<&str> = lines.iter().map(|l| l.trim_start_matches(['>', ' ', '\t'])).collect();
            out.push(Role::Q, &inline_plain(&lines.join(" ")))
        }
        Block::Bullets(items) | Block::Numbered(items) => {
            items.iter().all(|item| out.push(Role::Li, &inline_plain(item)))
        }
        Block::Table { head, rows } => std::iter::once(&head)
            .chain(&rows)
            .all(|cells| out.push(Role::Tr, &table_row(cells.iter().map(|c| inline_plain(c))))),
        Block::Code { lines, .. } => lines.iter().all(|line| out.push(Role::Code, line)),
        Block::Rule => true,
    }
}

/// Cells joined with " | ". It stops early, because a row can have a thousand cells.
fn table_row(cells: impl Iterator<Item = String>) -> String {
    let mut row = String::new();
    for (index, cell) in cells.enumerate() {
        if row.chars().count() > MAX_BLOCK_CHARS {
            break;
        }
        if index > 0 {
            row.push_str(" | ");
        }
        row.push_str(&clean_text(&cell));
    }
    row
}

/// Preview of a form: the label of each field, then its first options.
pub fn form(schema: &FormSchema) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    for field in &schema.fields {
        if !out.push(Role::Q, field.label()) {
            break;
        }
        let options = match field {
            FormField::Choice { options, .. } | FormField::Multi { options, .. } => options.as_slice(),
            FormField::Scale { .. } | FormField::Text { .. } | FormField::Confirm { .. } => &[],
        };
        if !options.iter().take(FORM_OPTIONS).all(|option| out.push(Role::O, option)) {
            break;
        }
    }
    out.blocks
}

/// Preview of a diff: the first lines of its first hunk.
pub fn diff_hunk(source: &[u8]) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    let Some(hunk) = first_hunk(utf8_prefix(source, SOURCE_BYTES)) else {
        return Vec::new();
    };
    for line in &hunk.lines {
        let role = match line.kind {
            DiffLineKind::Added => Role::Add,
            DiffLineKind::Removed => Role::Del,
            DiffLineKind::Context => Role::Ctx,
        };
        if !out.push(role, &line.text) {
            break;
        }
    }
    out.blocks
}

/// Preview of a dashboard: the label and value of its first metrics.
pub fn dashboard(payload: &DashboardPayload) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    for kpi in &payload.kpis {
        let label = cut_at_word(&clean_text(&kpi.label), MAX_BLOCK_CHARS / 2);
        let value = match kpi.unit.as_deref().map(clean_text) {
            Some(unit) if unit == "%" => format!("{}%", kpi.value),
            Some(unit) if !unit.is_empty() => format!("{} {unit}", kpi.value),
            _ => kpi.value.to_string(),
        };
        if label.is_empty() || !out.push_clean(Role::M, &format!("{label}\t{value}")) {
            break;
        }
    }
    out.blocks
}

/// Preview of a text file: its first lines.
pub fn text_file(source: &[u8]) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    for line in utf8_prefix(source, FILE_BYTES).lines() {
        if !out.push(Role::Code, line) {
            break;
        }
    }
    out.blocks
}

/// Preview of a CSV or TSV file: its first rows.
pub fn table_file(source: &[u8], delimiter: char) -> Vec<PreviewBlock> {
    let mut out = Builder::default();
    for line in utf8_prefix(source, FILE_BYTES).lines() {
        if !out.push(Role::Tr, &table_row(split_cells(line, delimiter).into_iter())) {
            break;
        }
    }
    out.blocks
}

/// Cells of one line. Quotes group a cell, and two quotes in a cell are one quote.
fn split_cells(line: &str, delimiter: char) -> Vec<String> {
    let mut cells = vec![String::new()];
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        let cell = cells.last_mut().expect("cells starts with one cell");
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cell.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            c if c == delimiter && !quoted => cells.push(String::new()),
            c => cell.push(c),
        }
    }
    cells
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roles(preview: &[PreviewBlock]) -> Vec<(Role, &str)> {
        preview.iter().map(|b| (b.role, b.text.as_str())).collect()
    }

    fn total_chars(preview: &[PreviewBlock]) -> usize {
        preview.iter().map(|b| b.text.chars().count()).sum()
    }

    #[test]
    fn markdown_gives_each_role_as_plain_text() {
        let md = "# Report title\n## Findings\nSome **bold** and [a link](https://x.org) and `code`.\n\n\
            ![img](a.png)\n\n- first\n\n1. second\n\n> quoted *text*\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\n\
            ```rust\nfn main() {\n    run();\n}\n```\n<div align=\"center\">raw</div>\n";
        let preview = markdown(md.as_bytes(), "Report  TITLE");
        assert_eq!(roles(&preview), vec![
            (Role::H, "Findings"),
            (Role::P, "Some bold and a link and code."),
            (Role::Li, "first"),
            (Role::Li, "second"),
            (Role::Q, "quoted text"),
            (Role::Tr, "a | b"),
            (Role::Tr, "1 | 2"),
            (Role::Code, "fn main() {"),
            (Role::Code, "    run();"),
            (Role::Code, "}"),
            (Role::P, "raw"),
        ]);
    }

    #[test]
    fn markdown_keeps_a_first_heading_that_is_not_the_title() {
        let preview = markdown(b"# Plan\n\ntext", "Report");
        assert_eq!(roles(&preview), vec![(Role::H, "Plan"), (Role::P, "text")]);
    }

    #[test]
    fn markdown_decodes_entities_and_drops_comments_and_scripts() {
        let md = "a &amp; b <!-- hidden --> <script>alert(1)</script>c <https://x.org/a>";
        assert_eq!(roles(&markdown(md.as_bytes(), "")), vec![(Role::P, "a & b c https://x.org/a")]);
    }

    #[test]
    fn form_gives_labels_and_the_first_four_options() {
        let schema: FormSchema = serde_json::from_value(serde_json::json!({ "fields": [
            { "type": "choice", "id": "c", "label": "Pick one", "options": ["a", "b", "c", "d", "e", "f"] },
            { "type": "text", "id": "t", "label": "Why?" },
            { "type": "scale", "id": "s", "label": "How sure", "min": 1, "max": 5 },
            { "type": "multi", "id": "m", "label": "Any", "options": ["x"] },
            { "type": "confirm", "id": "k", "label": "Ship it" },
        ]})).unwrap();
        assert_eq!(roles(&form(&schema)), vec![
            (Role::Q, "Pick one"), (Role::O, "a"), (Role::O, "b"), (Role::O, "c"), (Role::O, "d"),
            (Role::Q, "Why?"), (Role::Q, "How sure"), (Role::Q, "Any"), (Role::O, "x"), (Role::Q, "Ship it"),
        ]);
    }

    #[test]
    fn diff_gives_the_first_hunk_with_its_spaces() {
        let diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n     four\n-old\n+new\n\
            @@ -10 +10 @@\n-second hunk\n";
        assert_eq!(roles(&diff_hunk(diff.as_bytes())), vec![
            (Role::Ctx, "    four"), (Role::Del, "old"), (Role::Add, "new"),
        ]);
        assert!(diff_hunk(b"not a diff").is_empty());
    }

    #[test]
    fn dashboard_gives_label_and_value_of_each_metric() {
        let payload: DashboardPayload = serde_json::from_value(serde_json::json!({
            "title": "Ops",
            "kpis": [
                { "id": "l", "label": "Latency", "value": 12.5, "unit": "ms" },
                { "id": "e", "label": "Errors", "value": 3.0 },
                { "id": "u", "label": "Uptime", "value": 99.9, "unit": "%" },
            ],
        })).unwrap();
        assert_eq!(roles(&dashboard(&payload)), vec![
            (Role::M, "Latency\t12.5 ms"), (Role::M, "Errors\t3"), (Role::M, "Uptime\t99.9%"),
        ]);
    }

    #[test]
    fn text_and_table_files_give_their_first_lines() {
        assert_eq!(roles(&text_file(b"line one\n  indented\n\nlast")), vec![
            (Role::Code, "line one"), (Role::Code, "  indented"), (Role::Code, "last"),
        ]);
        assert_eq!(roles(&table_file(b"name,note\r\nA,\"x, \"\"y\"\"\"\n", ',')), vec![
            (Role::Tr, "name | note"), (Role::Tr, "A | x, \"y\""),
        ]);
        assert_eq!(roles(&table_file(b"a\tb\n", '\t')), vec![(Role::Tr, "a | b")]);
    }

    #[test]
    fn a_preview_stops_at_fourteen_blocks_and_seven_hundred_characters() {
        let many = "word ".repeat(20) + "\n\n";
        let preview = markdown(many.repeat(40).as_bytes(), "");
        assert!(preview.len() <= MAX_BLOCKS && total_chars(&preview) <= MAX_CHARS, "{preview:?}");
        let short = "- x\n".repeat(40);
        assert_eq!(markdown(short.as_bytes(), "").len(), MAX_BLOCKS);
    }

    #[test]
    fn a_long_block_is_cut_at_a_word() {
        let long = "alpha beta gamma ".repeat(100);
        let preview = markdown(long.as_bytes(), "");
        let text = &preview[0].text;
        assert!(text.ends_with("a…") && text.chars().count() <= MAX_BLOCK_CHARS, "{text}");
    }

    #[test]
    fn a_large_body_is_read_only_to_eight_kilobytes() {
        let mut body = "\n".repeat(SOURCE_BYTES);
        body.push_str("# Late heading\n");
        body.push_str(&"x".repeat(5 * 1024 * 1024));
        assert!(markdown(body.as_bytes(), "").is_empty());
        assert!(diff_hunk(body.as_bytes()).is_empty());
    }

    #[test]
    fn a_cut_in_the_middle_of_a_character_is_dropped() {
        assert_eq!(utf8_prefix(b"ab\xC3\xA9", 3), "ab");
        assert_eq!(utf8_prefix(b"ab\xC3\xA9", 9), "ab\u{e9}");
        let body = format!("a{}", "\u{e9}".repeat(5000));
        let preview = markdown(body.as_bytes(), "");
        assert!(preview[0].text.trim_end_matches('…').chars().skip(1).all(|c| c == '\u{e9}'));
        assert_eq!(roles(&text_file(b"ok\n\xFF\xFEbad")), vec![(Role::Code, "ok")]);
    }

    #[test]
    fn deeply_nested_quotes_give_one_plain_quote() {
        let deep = format!("{} deep", ">".repeat(8_000));
        assert_eq!(roles(&markdown(deep.as_bytes(), "")), vec![(Role::Q, "deep")]);
        let deeper = format!("{} deep", ">".repeat(10_000));
        assert!(markdown(deeper.as_bytes(), "").is_empty());
        let spaced = format!("{}deep", "> ".repeat(3_000));
        assert_eq!(roles(&markdown(spaced.as_bytes(), "")), vec![(Role::Q, "deep")]);
        let lines = "> x\n".repeat(10_000);
        assert_eq!(markdown(lines.as_bytes(), "").len(), 1);
    }

    #[test]
    fn a_table_with_a_thousand_columns_gives_short_rows() {
        let row = format!("|{}\n", "cell|".repeat(1000));
        let rule = format!("|{}\n", "-|".repeat(1000));
        let preview = markdown(format!("{row}{rule}{row}").as_bytes(), "");
        assert_eq!(preview[0].role, Role::Tr);
        assert!(preview.iter().all(|b| b.text.chars().count() <= MAX_BLOCK_CHARS));
        assert!(preview[0].text.starts_with("cell | cell | "));
    }

    #[test]
    fn control_and_direction_characters_are_removed() {
        let md = "a\u{0}b\u{7}c \u{202E}evil\u{202C} \u{2066}x\u{2069}\u{200F}y\u{feff}";
        assert_eq!(roles(&markdown(md.as_bytes(), "")), vec![(Role::P, "a b c evil xy")]);
        let code = "\u{202E}\tkeep\u{1b}[31m";
        assert_eq!(roles(&text_file(code.as_bytes())), vec![(Role::Code, "\tkeep[31m")]);
        let schema: FormSchema = serde_json::from_value(serde_json::json!({ "fields": [
            { "type": "text", "id": "t", "label": "\u{202E}  Name \n\u{0}" },
        ]})).unwrap();
        assert_eq!(roles(&form(&schema)), vec![(Role::Q, "Name")]);
    }
}
