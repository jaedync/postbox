//! Unified & Side-by-Side Diff parser with closed per-hunk review state machine.

use std::sync::OnceLock;

use postbox_core::Principal;
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::form::require_human_principal;
use crate::markdown::escape_html;
use crate::ArtifactError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<usize>,
    pub new_line: Option<usize>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HunkReviewState {
    #[default]
    Pending,
    Accepted,
    Rejected,
}

impl HunkReviewState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Accepted => "accepted",
            Self::Rejected => "rejected",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ArtifactError> {
        match raw {
            "pending" => Ok(Self::Pending),
            "accepted" => Ok(Self::Accepted),
            "rejected" => Ok(Self::Rejected),
            other => Err(ArtifactError::Validation(format!(
                "invalid hunk review state `{other}`"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HunkReviewAction {
    Accept,
    Reject,
    Reset,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub id: String,
    pub header: String,
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub lines: Vec<DiffLine>,
    #[serde(default)]
    pub review_state: HunkReviewState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffFile {
    pub old_path: String,
    pub new_path: String,
    pub hunks: Vec<DiffHunk>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SideBySideRow {
    pub left: Option<DiffLine>,
    pub right: Option<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffDocument {
    pub files: Vec<DiffFile>,
}

impl DiffDocument {
    pub fn contains_hunk(&self, hunk_id: &str) -> bool {
        self.files
            .iter()
            .any(|f| f.hunks.iter().any(|h| h.id == hunk_id))
    }

    pub fn render_html(&self) -> String {
        let mut out = String::new();
        for file in &self.files {
            out.push_str(&format!(
                "<section class=\"diff-file\"><h3>{} &rarr; {}</h3>",
                escape_html(&file.old_path),
                escape_html(&file.new_path)
            ));
            for hunk in &file.hunks {
                out.push_str(&format!(
                    "<div class=\"diff-hunk\" data-hunk=\"{}\" data-state=\"{}\"><pre><code>{}\n",
                    escape_html(&hunk.id),
                    hunk.review_state.as_str(),
                    escape_html(&hunk.header)
                ));
                for line in &hunk.lines {
                    let prefix = match line.kind {
                        DiffLineKind::Context => ' ',
                        DiffLineKind::Added => '+',
                        DiffLineKind::Removed => '-',
                    };
                    out.push(prefix);
                    out.push_str(&escape_html(&line.text));
                    out.push('\n');
                }
                out.push_str("</code></pre></div>");
            }
            out.push_str("</section>\n");
        }
        out
    }
}

fn strip_diff_path(raw: &str) -> String {
    let trimmed = raw.split('\t').next().unwrap_or(raw).trim();
    trimmed
        .strip_prefix("a/")
        .or_else(|| trimmed.strip_prefix("b/"))
        .unwrap_or(trimmed)
        .to_string()
}

fn parse_hunk_header(line: &str) -> Option<(usize, usize, usize, usize)> {
    static HUNK_RE: OnceLock<Regex> = OnceLock::new();
    let re = HUNK_RE.get_or_init(|| {
        Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").expect("valid regex")
    });
    let caps = re.captures(line)?;
    let old_start = caps[1].parse().ok()?;
    let old_count = match caps.get(2) {
        Some(m) => m.as_str().parse().ok()?,
        None => 1,
    };
    let new_start = caps[3].parse().ok()?;
    let new_count = match caps.get(4) {
        Some(m) => m.as_str().parse().ok()?,
        None => 1,
    };
    Some((old_start, old_count, new_start, new_count))
}

/// Parse standard unified diff text into structured files, hunks, and numbered lines.
pub fn parse_unified_diff(input: &str) -> Result<DiffDocument, ArtifactError> {
    let lines: Vec<&str> = input.lines().collect();
    let mut files: Vec<DiffFile> = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("diff --git ")
            || line.starts_with("index ")
            || line.starts_with("new file mode")
            || line.starts_with("deleted file mode")
        {
            i += 1;
            continue;
        }
        if let Some(old_raw) = line.strip_prefix("--- ") {
            let old_path = strip_diff_path(old_raw);
            i += 1;
            let new_path = if i < lines.len() {
                lines[i]
                    .strip_prefix("+++ ")
                    .map(strip_diff_path)
                    .ok_or_else(|| {
                        ArtifactError::Validation("expected `+++ ` header after `--- `".into())
                    })?
            } else {
                return Err(ArtifactError::Validation(
                    "unexpected end of diff after `--- ` header".into(),
                ));
            };
            i += 1;
            let file_idx = files.len();
            let mut hunks = Vec::new();
            while i < lines.len() && lines[i].starts_with("@@ ") {
                let hunk = parse_single_hunk(&lines, &mut i, file_idx, hunks.len())?;
                hunks.push(hunk);
            }
            files.push(DiffFile {
                old_path,
                new_path,
                hunks,
            });
            continue;
        }
        i += 1;
    }

    if files.is_empty() || files.iter().all(|f| f.hunks.is_empty()) {
        return Err(ArtifactError::Validation(
            "unified diff must contain at least one file with one hunk".into(),
        ));
    }
    Ok(DiffDocument { files })
}

/// The first hunk of the first file, read from the start of a diff. A cut diff still gives it.
pub fn first_hunk(input: &str) -> Option<DiffHunk> {
    let lines: Vec<&str> = input.lines().collect();
    let header = lines
        .windows(2)
        .position(|pair| pair[0].starts_with("--- ") && pair[1].starts_with("+++ "))?;
    let mut i = header + 2;
    if !lines.get(i)?.starts_with("@@ ") {
        return None;
    }
    parse_single_hunk(&lines, &mut i, 0, 0).ok()
}

fn parse_single_hunk(
    lines: &[&str],
    idx: &mut usize,
    file_idx: usize,
    hunk_idx: usize,
) -> Result<DiffHunk, ArtifactError> {
    let header = lines[*idx].to_string();
    let (old_start, old_count, new_start, new_count) = parse_hunk_header(&header)
        .ok_or_else(|| ArtifactError::Validation(format!("invalid hunk header `{header}`")))?;
    *idx += 1;

    let mut old_ln = old_start;
    let mut new_ln = new_start;
    let mut diff_lines = Vec::new();

    while *idx < lines.len() {
        let cur = lines[*idx];
        if cur.starts_with("@@ ") || cur.starts_with("diff --git ") || cur.starts_with("--- ") {
            break;
        }
        if cur.starts_with("\\ No newline") {
            *idx += 1;
            continue;
        }
        if let Some(rest) = cur.strip_prefix('+') {
            let next_new = new_ln.checked_add(1).ok_or_else(|| {
                ArtifactError::Validation("diff hunk new line number overflow".into())
            })?;
            diff_lines.push(DiffLine {
                kind: DiffLineKind::Added,
                old_line: None,
                new_line: Some(new_ln),
                text: rest.to_string(),
            });
            new_ln = next_new;
        } else if let Some(rest) = cur.strip_prefix('-') {
            let next_old = old_ln.checked_add(1).ok_or_else(|| {
                ArtifactError::Validation("diff hunk old line number overflow".into())
            })?;
            diff_lines.push(DiffLine {
                kind: DiffLineKind::Removed,
                old_line: Some(old_ln),
                new_line: None,
                text: rest.to_string(),
            });
            old_ln = next_old;
        } else if let Some(rest) = cur.strip_prefix(' ') {
            let next_old = old_ln.checked_add(1).ok_or_else(|| {
                ArtifactError::Validation("diff hunk old line number overflow".into())
            })?;
            let next_new = new_ln.checked_add(1).ok_or_else(|| {
                ArtifactError::Validation("diff hunk new line number overflow".into())
            })?;
            diff_lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(old_ln),
                new_line: Some(new_ln),
                text: rest.to_string(),
            });
            old_ln = next_old;
            new_ln = next_new;
        } else {
            break;
        }
        *idx += 1;
    }

    Ok(DiffHunk {
        id: format!("f{file_idx}-h{hunk_idx}"),
        header,
        old_start,
        old_count,
        new_start,
        new_count,
        lines: diff_lines,
        review_state: HunkReviewState::Pending,
    })
}

/// Single closed transition function for per-hunk review state, requiring human authority.
pub fn transition_hunk_review(
    _current: HunkReviewState,
    action: HunkReviewAction,
    principal: &Principal,
) -> Result<HunkReviewState, ArtifactError> {
    require_human_principal(principal)?;
    let next = match action {
        HunkReviewAction::Accept => HunkReviewState::Accepted,
        HunkReviewAction::Reject => HunkReviewState::Rejected,
        HunkReviewAction::Reset => HunkReviewState::Pending,
    };
    Ok(next)
}

impl DiffHunk {
    /// Pair contiguous removed/added lines into side-by-side rows.
    pub fn side_by_side(&self) -> Vec<SideBySideRow> {
        let mut rows = Vec::new();
        let mut i = 0usize;
        while i < self.lines.len() {
            if self.lines[i].kind == DiffLineKind::Context {
                rows.push(SideBySideRow {
                    left: Some(self.lines[i].clone()),
                    right: Some(self.lines[i].clone()),
                });
                i += 1;
                continue;
            }
            let mut removed = Vec::new();
            let mut added = Vec::new();
            while i < self.lines.len() && self.lines[i].kind != DiffLineKind::Context {
                match self.lines[i].kind {
                    DiffLineKind::Removed => removed.push(self.lines[i].clone()),
                    DiffLineKind::Added => added.push(self.lines[i].clone()),
                    DiffLineKind::Context => break,
                }
                i += 1;
            }
            let pairs = removed.len().max(added.len());
            for p in 0..pairs {
                rows.push(SideBySideRow {
                    left: removed.get(p).cloned(),
                    right: added.get(p).cloned(),
                });
            }
        }
        rows
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_DIFF: &str = r#"diff --git a/src/lib.rs b/src/lib.rs
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1,4 +1,5 @@
 fn alpha() {
-    println!("old");
+    println!("new");
+    println!("extra");
 }
@@ -10,2 +11,2 @@
-const X: u32 = 1;
+const X: u32 = 2;
"#;

    #[test]
    fn parses_unified_diff_into_files_hunks_lines_and_side_by_side() {
        let doc = parse_unified_diff(SAMPLE_DIFF).unwrap();
        assert_eq!(doc.files.len(), 1);
        assert_eq!(doc.files[0].old_path, "src/lib.rs");
        assert_eq!(doc.files[0].new_path, "src/lib.rs");
        assert_eq!(doc.files[0].hunks.len(), 2);

        let h0 = &doc.files[0].hunks[0];
        assert_eq!(h0.id, "f0-h0");
        assert_eq!(h0.review_state, HunkReviewState::Pending);
        assert_eq!(h0.lines.len(), 5);
        assert_eq!(h0.lines[1].kind, DiffLineKind::Removed);
        assert_eq!(h0.lines[1].old_line, Some(2));
        assert_eq!(h0.lines[2].kind, DiffLineKind::Added);
        assert_eq!(h0.lines[2].new_line, Some(2));

        let sbs = h0.side_by_side();
        assert_eq!(sbs.len(), 4);
        assert!(sbs[1].left.is_some() && sbs[1].right.is_some());
        assert!(sbs[2].left.is_none() && sbs[2].right.is_some());
    }

    #[test]
    fn hunk_review_transitions_require_human_authority() {
        let human = Principal::Human { id: "owner".into() };
        let agent = Principal::Agent { id: "a1".into() };

        assert!(matches!(
            transition_hunk_review(HunkReviewState::Pending, HunkReviewAction::Accept, &agent),
            Err(ArtifactError::HumanAuthorityRequired("agent"))
        ));
        let acc = transition_hunk_review(HunkReviewState::Pending, HunkReviewAction::Accept, &human)
            .unwrap();
        assert_eq!(acc, HunkReviewState::Accepted);
        let rej = transition_hunk_review(acc, HunkReviewAction::Reject, &human).unwrap();
        assert_eq!(rej, HunkReviewState::Rejected);
        let rst = transition_hunk_review(rej, HunkReviewAction::Reset, &human).unwrap();
        assert_eq!(rst, HunkReviewState::Pending);
    }

    #[test]
    fn pb_aud_12_hunk_line_number_overflow_returns_validation_error() {
        let max = usize::MAX;
        for diff in [
            format!("--- a/x\n+++ b/x\n@@ -{max},1 +{max},1 @@\n-old\n+new\n"),
            format!("--- a/x\n+++ b/x\n@@ -{max},1 +1,1 @@\n-old\n"),
            format!("--- a/x\n+++ b/x\n@@ -1,1 +{max},1 @@\n+new\n"),
            format!("--- a/x\n+++ b/x\n@@ -{max},1 +1,1 @@\n ctx\n"),
            format!("--- a/x\n+++ b/x\n@@ -1,1 +{max},1 @@\n ctx\n"),
        ] {
            let res = parse_unified_diff(&diff);
            assert!(
                matches!(res, Err(ArtifactError::Validation(_))),
                "expected Validation error on overflow for `{diff}`, got: {res:?}"
            );
            assert!(
                first_hunk(&diff).is_none(),
                "first_hunk must return None on overflow for `{diff}`"
            );
        }

        // One line starting at usize::MAX - 1 fits; a second line overflows cleanly.
        let near = usize::MAX - 1;
        let fits = format!("--- a/x\n+++ b/x\n@@ -{near},1 +{near},1 @@\n-old\n+new\n");
        let parsed = parse_unified_diff(&fits).unwrap();
        assert_eq!(parsed.files[0].hunks[0].lines[0].old_line, Some(near));
        assert_eq!(parsed.files[0].hunks[0].lines[1].new_line, Some(near));

        let two_lines = format!("--- a/x\n+++ b/x\n@@ -{near},2 +{near},2 @@\n-a\n-b\n");
        assert!(matches!(
            parse_unified_diff(&two_lines),
            Err(ArtifactError::Validation(_))
        ));

        // Overflowing hunk header counts are rejected instead of defaulting to 1.
        let huge_count = "--- a/x\n+++ b/x\n@@ -1,99999999999999999999999999999 +1,1 @@\n-a\n+b\n";
        assert!(matches!(
            parse_unified_diff(huge_count),
            Err(ArtifactError::Validation(_))
        ));

        // Omitted counts default to 1 as required by unified diff syntax.
        let omitted = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";
        let omitted_doc = parse_unified_diff(omitted).unwrap();
        assert_eq!(omitted_doc.files[0].hunks[0].old_count, 1);
        assert_eq!(omitted_doc.files[0].hunks[0].new_count, 1);
    }
}
