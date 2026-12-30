//! Names and ids stay on one line, so that none of them can look like a line of Postbox or of the owner.

pub const LINE_BREAKS: [char; 7] = ['\n', '\u{b}', '\u{c}', '\r', '\u{85}', '\u{2028}', '\u{2029}'];

pub fn one_line(text: &str) -> String {
    text.replace("\r\n", " ").replace(LINE_BREAKS, " ")
}

/// Whether an id has a character that no id needs.
pub fn is_broken_id(id: &str) -> bool {
    id.contains(LINE_BREAKS) || id.chars().any(char::is_control)
}
