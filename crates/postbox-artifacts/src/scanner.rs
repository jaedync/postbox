//! Two-tier publish security scanner:
//! - `Secret` (non-overridable): refuses all publishes even with `private: true` and `allow_infra: true`.
//! - `PrivateInfra` (`outside-reference`): refuses public publish unless `private: true` or `allow_infra: true`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::ArtifactError;
use crate::encoding::{Encoding, ascii_part, decode_utf16, detect, raw_text_for_scan};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingTier {
    Secret,
    PrivateInfra,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanFinding {
    pub tier: FindingTier,
    pub rule: String,
    pub snippet: String,
    pub line: usize,
    /// Path of the bundle file with the finding. Absent for the title, body and payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishPolicy {
    #[serde(default = "default_private_true")]
    pub private: bool,
    #[serde(default)]
    pub allow_infra: bool,
}

fn default_private_true() -> bool {
    true
}

impl Default for PublishPolicy {
    fn default() -> Self {
        Self {
            private: true,
            allow_infra: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ScanDecision {
    Allow { warnings: Vec<ScanFinding> },
    Refuse { findings: Vec<ScanFinding> },
}

const PRIVATE_KEY_RULE: &str = "private-key-block";
/// A line of this length is minified code or data, not a line that a person wrote.
const LONG_LINE_BYTES: usize = 1000;
const ASSIGNMENT: &str = r"(?i)\b[a-z0-9_]*(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*";
/// OpenSSH names of security keys. They start like a token of another service.
const SSH_KEY_TYPES: [&str; 2] = ["sk-ssh-ed25519", "sk-ecdsa-sha2-nistp256"];

struct BuiltinPatterns {
    secrets: Vec<(&'static str, Regex)>,
    /// The marker of a private key with a key behind it, not only its name in a program.
    private_key_data: Regex,
    secret_assignment: Regex,
    /// The same rule for a long line, where a value without quotes ends at a code sign.
    long_line_assignment: Regex,
    /// A call, an index or a member at the start of a value.
    code_expression: Regex,
    shell_assignment: Regex,
    ipv4: Regex,
    private_host: Regex,
    user_path: Regex,
}

/// Only an ASCII letter continues a word here: a token after an accented letter counts, and
/// the regex engine leaves its fast path when a Unicode word boundary meets other bytes.
fn rule(pattern: &str) -> Regex {
    Regex::new(&pattern.replace(r"\b", r"(?-u:\b)")).expect("valid regex")
}

fn builtin_patterns() -> &'static BuiltinPatterns {
    static PATTERNS: OnceLock<BuiltinPatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let secrets = vec![
            (
                PRIVATE_KEY_RULE,
                rule(r"-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----"),
            ),
            (
                "aws-access-key",
                rule(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b"),
            ),
            (
                "github-token",
                rule(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b"),
            ),
            (
                "anthropic-key",
                rule(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b"),
            ),
            (
                "openai-key",
                rule(r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b"),
            ),
            (
                "stripe-key",
                rule(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b"),
            ),
            (
                "slack-token",
                rule(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b"),
            ),
            (
                "jwt-token",
                rule(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
            ),
            (
                "postbox-token",
                rule(r"\bpbx_[A-Za-z0-9_-]{16,}\b"),
            ),
        ];

        BuiltinPatterns {
            secrets,
            private_key_data: rule(
                r"-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----(?:\s|\\[rn])*(?:Proc-Type:[^\n]*\s+DEK-Info:[^\n]*\s+)?[A-Za-z0-9+/=]{16}",
            ),
            secret_assignment: rule(&format!(
                r#"{ASSIGNMENT}(?:["']([^\s"']{{8,}})["']|([A-Za-z_$.]{{1,64}}\([^)\n]{{0,200}}\))|([^\s"']{{8,}}))"#
            )),
            long_line_assignment: rule(&format!(
                r#"{ASSIGNMENT}(?:["']([^\s"']{{8,}})["']?|([A-Za-z_$.]{{1,64}}\([^)\n]{{0,200}}\))|([^\s"',;:(){{}}\[\]<>=&|?!+*]{{8,}}))"#
            )),
            code_expression: rule(
                r"^(?:[A-Za-z_$]+(?:\?\.|\.|::))*[A-Za-z_$]+(?:\((?:[^)]*\)|\s*$)|\[[^\]]*\])|^(?:[A-Za-z_$]+(?:\?\.|\.))+[A-Za-z_$]+\s*[;,)}]|^(?:self|this|settings|config|args|process|os|env|request|req|form|props|state|options)(?:\??\.[A-Za-z_$]+)+\s*$",
            ),
            shell_assignment: rule(r"(?:^|\s)(?:[A-Z][A-Z0-9_]*|export\s+[A-Za-z0-9_]+)=$"),
            ipv4: rule(r"\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b"),
            private_host: rule(r"(?i)\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:local|internal|ts\.net)\b"),
            user_path: rule(r#"(?:/home/[A-Za-z0-9._-]+(?:/[^\s"'<>]*)?|/Users/[A-Za-z0-9._-]+(?:/[^\s"'<>]*)?)"#),
        }
    })
}

/// Maximum UTF-8 byte length kept for `PrivateInfra` finding snippets before appending `...` (R2 H-1).
pub const MAX_INFRA_SNIPPET_BYTES: usize = 160;

fn truncate_infra_snippet(raw: &str) -> String {
    if raw.len() <= MAX_INFRA_SNIPPET_BYTES {
        return raw.to_string();
    }
    let mut end = MAX_INFRA_SNIPPET_BYTES;
    while !raw.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + 3);
    out.push_str(&raw[..end]);
    out.push_str("...");
    out
}

fn redact_secret(raw: &str) -> String {
    let mut chars = raw.chars();
    let mut head = String::with_capacity(16);
    for _ in 0..4 {
        match chars.next() {
            Some(c) => head.push(c),
            None => return "<redacted>".to_string(),
        }
    }
    // Require more than 8 characters before revealing a short prefix and suffix.
    if chars.clone().take(5).count() < 5 {
        return "<redacted>".to_string();
    }
    let mut tail_rev = raw.chars().rev();
    let last = tail_rev.next();
    let prev = tail_rev.next();
    match (prev, last) {
        (Some(a), Some(b)) => format!("{head}...{a}{b}"),
        _ => "<redacted>".to_string(),
    }
}

fn is_placeholder_value(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    lower.starts_with("your_")
        || lower.starts_with("<")
        || lower.contains("example")
        || lower.contains("placeholder")
        || lower.contains("changeme")
        || lower.contains("redacted")
        || lower.chars().all(|c| c == 'x' || c == '*')
}

/// Minified code has `password:userPassword,limit:9` in one long line. A word without quotes
/// before a code sign is a name there, unless it has a digit.
fn is_code_name(line: &str, word: regex::Match<'_>) -> bool {
    let ends_at_code =
        line[word.end()..].starts_with(|c: char| !c.is_whitespace() && c != '"' && c != '\'');
    ends_at_code && !word.as_str().contains(|c: char| c.is_ascii_digit())
}

/// Slice a single assignment RHS expression up to the first top-level `,` or `;` (or unmatched
/// closing delimiter) while preserving quotes and balanced `()[]{}` nesting.
fn slice_single_expression(rest: &str) -> &str {
    let mut depth = 0_i32;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (at, c) in rest.char_indices() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => quote = Some(c),
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => {
                if depth == 0 {
                    return &rest[..at + c.len_utf8()];
                }
                depth -= 1;
            }
            ',' | ';' if depth == 0 => return &rest[..at + c.len_utf8()],
            _ => {}
        }
    }
    rest
}

fn is_safe_lookup_literal(text: &str) -> bool {
    let is_env_var = !text.is_empty()
        && text
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        && text.bytes().any(|b| b.is_ascii_uppercase());
    is_env_var
        || text.starts_with('/')
        || text.starts_with("./")
        || text.starts_with('#')
        || text.starts_with('.')
        || text.starts_with('[')
        || text.contains(char::is_whitespace)
}

/// Detect quoted secret literals inside a code expression (including single-argument calls such
/// as `decode("correct-horse-battery")` or `atob("SuperSecretAllLetters")` with no digits).
fn has_suspicious_quoted_literal(expr: &str) -> bool {
    let mixed = |text: &str| {
        text.contains(|c: char| c.is_ascii_digit())
            && text.contains(|c: char| c.is_ascii_alphabetic())
    };
    let mut brace_depth = 0_i32;
    let mut quote: Option<(char, usize)> = None;
    let mut escaped = false;
    for (at, c) in expr.char_indices() {
        if let Some((q, start)) = quote {
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == q {
                let text = &expr[start..at];
                if !is_placeholder_value(text) {
                    if text.len() >= 10 && mixed(text) {
                        return true;
                    }
                    if brace_depth == 0 && text.len() >= 8 && !is_safe_lookup_literal(text) {
                        return true;
                    }
                }
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => quote = Some((c, at + 1)),
            '{' => brace_depth += 1,
            '}' => brace_depth = (brace_depth - 1).max(0),
            _ => {}
        }
    }
    false
}

/// `password = form.password.value;` and `token = os.environ["TOKEN"]` read a secret and do not
/// hold it. Quoted secret literals (including all-letter/base64 literals in calls) and default
/// values still count as secrets. `DB_PASSWORD=a.b;` in a shell or .env file is never code.
fn reads_a_value(patterns: &BuiltinPatterns, line: &str, value: regex::Match<'_>) -> bool {
    let (before, rest) = line.split_at(value.start());
    let expr = slice_single_expression(rest);
    !before.ends_with(['"', '\''])
        && !patterns.shell_assignment.is_match(before)
        && patterns.code_expression.is_match(expr)
        && !has_suspicious_quoted_literal(expr)
        && !has_default_text(expr)
}

/// `get("NAME", "text")` and `env.NAME || "text"`: a text that is not the first argument of a call
/// is the value itself. The first argument, `["NAME"]` and the options in `{}` are names.
fn has_default_text(expression: &str) -> bool {
    let (mut depth, mut before) = (0_i32, ' ');
    let mut quote: Option<(char, usize, bool)> = None;
    for (at, c) in expression.char_indices() {
        if let Some((mark, start, is_name)) = quote {
            if c == mark {
                let text: &str = &expression[start..at];
                if !is_name && text.len() >= 8 && !text.contains(char::is_whitespace) && !is_placeholder_value(text) {
                    return true;
                }
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => quote = Some((c, at + 1, depth > 1 || matches!(before, '(' | '['))),
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            ',' | ';' if depth == 0 => return false,
            _ => {}
        }
        if depth < 0 {
            return false;
        }
        if !c.is_whitespace() {
            before = c;
        }
    }
    false
}

fn is_private_ipv4(a: u8, b: u8) -> bool {
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
}

/// Maximum number of user-supplied `custom_infra_patterns` per publish (H3).
pub const MAX_CUSTOM_INFRA_PATTERNS: usize = 32;
/// Maximum UTF-8 byte length of one user-supplied `custom_infra_patterns` regex (H3).
pub const MAX_CUSTOM_INFRA_PATTERN_BYTES: usize = 256;
/// Maximum compiled regex NFA size for one custom pattern (64 KiB, H3).
pub const MAX_CUSTOM_REGEX_SIZE_BYTES: usize = 64 * 1024;
/// Maximum compiled regex DFA cache size for one custom pattern (64 KiB, H3).
pub const MAX_CUSTOM_REGEX_DFA_SIZE_BYTES: usize = 64 * 1024;
/// Maximum compiled custom regexes retained in the bounded LRU cache.
const MAX_CUSTOM_REGEX_CACHE_ENTRIES: usize = 512;
/// Maximum findings emitted per tier (`Secret` or `PrivateInfra`) in one `scan` call (H-1).
pub const MAX_SCAN_FINDINGS_PER_TIER: usize = 200;
/// Monotonic version of built-in scanner rules for scan-result cache keys (H4 / PB-H2).
pub const SCANNER_RULE_VERSION: u32 = 3;

struct CachedCustomRegex {
    regex: Regex,
    last_used: u64,
    compilations: u64,
}

struct CustomRegexCache {
    tick: u64,
    entries: HashMap<String, CachedCustomRegex>,
    lru: BTreeMap<u64, String>,
}

impl CustomRegexCache {
    fn new() -> Self {
        Self {
            tick: 0,
            entries: HashMap::new(),
            lru: BTreeMap::new(),
        }
    }

    fn get(&mut self, pat: &str) -> Option<Regex> {
        let entry = self.entries.get_mut(pat)?;
        self.lru.remove(&entry.last_used);
        self.tick = self.tick.saturating_add(1);
        entry.last_used = self.tick;
        self.lru.insert(self.tick, pat.to_string());
        Some(entry.regex.clone())
    }

    fn insert(&mut self, pat: String, regex: Regex) {
        let prev_compilations = if let Some(old) = self.entries.remove(&pat) {
            self.lru.remove(&old.last_used);
            old.compilations
        } else {
            0
        };
        while self.entries.len() >= MAX_CUSTOM_REGEX_CACHE_ENTRIES {
            let Some((_, oldest_key)) = self.lru.pop_first() else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        self.tick = self.tick.saturating_add(1);
        let tick = self.tick;
        self.lru.insert(tick, pat.clone());
        self.entries.insert(
            pat,
            CachedCustomRegex {
                regex,
                last_used: tick,
                compilations: prev_compilations.saturating_add(1),
            },
        );
    }

    fn compilations_for(&self, pat: &str) -> u64 {
        self.entries.get(pat).map_or(0, |entry| entry.compilations)
    }
}

fn custom_regex_cache() -> &'static Mutex<CustomRegexCache> {
    static CACHE: OnceLock<Mutex<CustomRegexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CustomRegexCache::new()))
}

fn compile_or_get_custom_regex(pat: &str) -> Result<Regex, ArtifactError> {
    {
        let mut cache = custom_regex_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(re) = cache.get(pat) {
            return Ok(re);
        }
    }
    let re = RegexBuilder::new(pat)
        .size_limit(MAX_CUSTOM_REGEX_SIZE_BYTES)
        .dfa_size_limit(MAX_CUSTOM_REGEX_DFA_SIZE_BYTES)
        .build()
        .map_err(|e| ArtifactError::InvalidPattern(e.to_string()))?;
    if re.is_match("") {
        return Err(ArtifactError::InvalidPattern(
            "custom_infra_patterns entry must not match the empty string".into(),
        ));
    }
    let mut cache = custom_regex_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.insert(pat.to_string(), re.clone());
    Ok(re)
}

/// Configurable scanner supporting built-in rules and custom private-infra regexes.
#[derive(Debug)]
pub struct PublishScanner {
    custom_infra: Vec<Regex>,
}

impl PublishScanner {
    /// Construct a scanner using only the compiled-once built-in rules.
    pub fn builtin() -> Self {
        Self {
            custom_infra: Vec::new(),
        }
    }

    /// True when this scanner includes any caller-supplied `custom_infra_patterns`.
    pub fn has_custom_infra(&self) -> bool {
        !self.custom_infra.is_empty()
    }

    /// Number of times `pattern` was compiled into the custom regex cache (diagnostic/test helper).
    pub fn custom_pattern_compilations(pattern: &str) -> u64 {
        let cache = custom_regex_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cache.compilations_for(pattern)
    }

    /// Build a scanner enforcing H3 bounds (`<= 32` patterns, `<= 256` bytes each, `64 KiB` NFA/DFA).
    /// Compiled custom `Regex` handles are reused from a bounded LRU cache so pre-compilation on
    /// the blocking pool avoids recompiling under the global store write lock.
    pub fn new(custom_infra_patterns: &[String]) -> Result<Self, ArtifactError> {
        if custom_infra_patterns.is_empty() {
            return Ok(Self::builtin());
        }
        if custom_infra_patterns.len() > MAX_CUSTOM_INFRA_PATTERNS {
            return Err(ArtifactError::InvalidPattern(format!(
                "at most {MAX_CUSTOM_INFRA_PATTERNS} custom_infra_patterns are allowed (got {})",
                custom_infra_patterns.len()
            )));
        }
        for pat in custom_infra_patterns {
            if pat.is_empty() {
                return Err(ArtifactError::InvalidPattern(
                    "custom_infra_patterns entry must not be empty".into(),
                ));
            }
            if pat.len() > MAX_CUSTOM_INFRA_PATTERN_BYTES {
                return Err(ArtifactError::InvalidPattern(format!(
                    "custom_infra_patterns entry exceeds {MAX_CUSTOM_INFRA_PATTERN_BYTES} bytes (got {})",
                    pat.len()
                )));
            }
        }
        let mut custom_infra = Vec::with_capacity(custom_infra_patterns.len());
        for pat in custom_infra_patterns {
            custom_infra.push(compile_or_get_custom_regex(pat)?);
        }
        Ok(Self { custom_infra })
    }

    /// Scan arbitrary text and return findings in line order, capped per tier so a
    /// `PrivateInfra` match flood cannot exhaust memory or mask a later `Secret` (H-1).
    pub fn scan(&self, text: &str) -> Vec<ScanFinding> {
        let patterns = builtin_patterns();
        let mut findings = Vec::new();
        let mut secret_count = 0usize;
        let mut infra_count = 0usize;
        for (idx, line_str) in text.lines().enumerate() {
            let line = idx + 1;
            if secret_count < MAX_SCAN_FINDINGS_PER_TIER {
                self.scan_secrets_line(patterns, line_str, line, &mut findings, &mut secret_count);
            }
            if infra_count < MAX_SCAN_FINDINGS_PER_TIER {
                self.scan_infra_line(patterns, line_str, line, &mut findings, &mut infra_count);
            }
            if secret_count >= MAX_SCAN_FINDINGS_PER_TIER
                && infra_count >= MAX_SCAN_FINDINGS_PER_TIER
            {
                break;
            }
        }
        findings
    }

    /// Evaluate text against `PublishPolicy`.
    /// `Secret` findings are non-overridable; `PrivateInfra` findings allow `private` or `allow_infra`.
    pub fn evaluate(&self, text: &str, policy: PublishPolicy) -> ScanDecision {
        decide(self.scan(text), policy)
    }

    /// Scan the start of one file of a bundle. Each finding names the file.
    /// Text-typed paths containing NUL bytes are scanned with NUL replacement instead of
    /// downgrading to `Encoding::Binary` (PB-B06).
    pub fn scan_file(&self, path: &str, head: &[u8]) -> FileScan {
        let mut scan = self.scan_bytes_for_path(path, head);
        for finding in &mut scan.findings {
            finding.file = Some(path.to_string());
        }
        scan
    }

    /// Scan one streaming chunk (chunk 2+) using `initial_encoding` detected from chunk 1.
    /// Avoids synthetic BOM prepending and prevents chunk-boundary NUL or BOM bytes from
    /// downgrading UTF-8 or single-byte streams to `Encoding::Binary`.
    pub fn scan_file_chunk(
        &self,
        path: &str,
        chunk: &[u8],
        initial_encoding: Encoding,
    ) -> FileScan {
        let mut scan = match initial_encoding {
            Encoding::Utf16Le => self.scan_utf16_and_raw(chunk, u16::from_le_bytes),
            Encoding::Utf16Be => self.scan_utf16_and_raw(chunk, u16::from_be_bytes),
            Encoding::Utf8 | Encoding::SingleByte => match detect(chunk) {
                Encoding::Utf16Le => self.scan_utf16_and_raw(chunk, u16::from_le_bytes),
                Encoding::Utf16Be => self.scan_utf16_and_raw(chunk, u16::from_be_bytes),
                Encoding::Utf8 | Encoding::SingleByte | Encoding::Binary => {
                    let text = raw_text_for_scan(chunk);
                    FileScan {
                        findings: self.scan(&text),
                        text: None,
                    }
                }
            },
            Encoding::Binary => self.scan_bytes_for_path(path, chunk),
        };
        scan.text = None;
        for finding in &mut scan.findings {
            finding.file = Some(path.to_string());
        }
        scan
    }

    fn scan_utf16_and_raw(&self, bytes: &[u8], unit: fn([u8; 2]) -> u16) -> FileScan {
        // Drop the temporary raw buffer before decoding UTF-16 so peak extra RAM stays bounded.
        let raw_findings = {
            let raw = raw_text_for_scan(bytes);
            self.scan(&raw)
        };
        let (text, clean) = decode_utf16(bytes, unit);
        let utf16_findings = if clean {
            self.scan(&text)
        } else {
            let sanitized = sanitize_control_chars(&text);
            self.scan(&sanitized)
        };
        let findings = merge_capped_findings(utf16_findings, raw_findings);
        FileScan {
            findings,
            text: clean.then_some(text),
        }
    }

    fn scan_bytes_for_path(&self, path: &str, head: &[u8]) -> FileScan {
        match detect(head) {
            Encoding::Utf8 => {
                let text = String::from_utf8_lossy(head).into_owned();
                FileScan {
                    findings: self.scan(&text),
                    text: Some(text),
                }
            }
            Encoding::SingleByte => FileScan {
                findings: self.scan(&String::from_utf8_lossy(head)),
                text: None,
            },
            Encoding::Binary => {
                if is_text_typed_path(path) {
                    let text = raw_text_for_scan(head);
                    FileScan {
                        findings: self.scan(&text),
                        text: None,
                    }
                } else {
                    FileScan {
                        findings: scan_tokens(&ascii_part(head)),
                        text: None,
                    }
                }
            }
            Encoding::Utf16Le => self.scan_utf16_and_raw(head, u16::from_le_bytes),
            Encoding::Utf16Be => self.scan_utf16_and_raw(head, u16::from_be_bytes),
        }
    }
}

fn sanitize_control_chars(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_control() && !matches!(c, '\t' | '\n' | '\r') {
                ' '
            } else {
                c
            }
        })
        .collect()
}

fn merge_capped_findings(
    primary: Vec<ScanFinding>,
    secondary: Vec<ScanFinding>,
) -> Vec<ScanFinding> {
    let mut merged =
        Vec::with_capacity((primary.len() + secondary.len()).min(MAX_SCAN_FINDINGS_PER_TIER * 2));
    let mut secret_count = 0usize;
    let mut infra_count = 0usize;
    let mut seen: HashSet<(u8, usize, String, String)> = HashSet::new();
    for finding in primary.into_iter().chain(secondary) {
        let (tier_tag, count) = match finding.tier {
            FindingTier::Secret => (0u8, &mut secret_count),
            FindingTier::PrivateInfra => (1u8, &mut infra_count),
        };
        if *count >= MAX_SCAN_FINDINGS_PER_TIER {
            continue;
        }
        let key = (
            tier_tag,
            finding.line,
            finding.rule.clone(),
            finding.snippet.clone(),
        );
        if seen.insert(key) {
            *count += 1;
            merged.push(finding);
        }
    }
    merged
}

/// True when `path` has a text, markup, script, or config filename/extension that must never
/// downgrade to `Encoding::Binary` on stray NUL bytes (PB-B06 / PB-H2).
///
/// Delegates to [`crate::bundle::is_text_typed_path`] so bundle serving and publish scanning
/// share one source of truth.
pub fn is_text_typed_path(path: &str) -> bool {
    crate::bundle::is_text_typed_path(path)
}

/// Result of the scan of one file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileScan {
    pub findings: Vec<ScanFinding>,
    /// Text for the search. Absent for binary data and for legacy encodings.
    pub text: Option<String>,
}

fn is_token(raw: &str) -> bool {
    !SSH_KEY_TYPES.iter().any(|name| raw.starts_with(name))
}

/// Scan data that is not text for the exact token formats only. The rules for assignments,
/// addresses and paths need words around them, and match by chance in compiled data.
fn scan_tokens(data: &str) -> Vec<ScanFinding> {
    let mut findings = Vec::new();
    let patterns = builtin_patterns();
    for (rule, re) in &patterns.secrets {
        if findings.len() >= MAX_SCAN_FINDINGS_PER_TIER {
            break;
        }
        let re = if *rule == PRIVATE_KEY_RULE {
            &patterns.private_key_data
        } else {
            re
        };
        let remaining = MAX_SCAN_FINDINGS_PER_TIER - findings.len();
        findings.extend(
            re.find_iter(data)
                .filter(|m| is_token(m.as_str()))
                .take(remaining)
                .map(|m| ScanFinding {
                    tier: FindingTier::Secret,
                    rule: (*rule).to_string(),
                    snippet: redact_secret(m.as_str()),
                    line: data[..m.start()].matches('\n').count() + 1,
                    file: None,
                }),
        );
    }
    findings
}

/// Apply `PublishPolicy` to findings from any number of texts.
pub fn decide(findings: Vec<ScanFinding>, policy: PublishPolicy) -> ScanDecision {
    let has_secret = findings.iter().any(|f| f.tier == FindingTier::Secret);
    let allowed = findings.is_empty() || (!has_secret && (policy.private || policy.allow_infra));
    if allowed {
        ScanDecision::Allow { warnings: findings }
    } else {
        ScanDecision::Refuse { findings }
    }
}

impl PublishScanner {
    fn scan_secrets_line(
        &self,
        patterns: &BuiltinPatterns,
        line_str: &str,
        line: usize,
        out: &mut Vec<ScanFinding>,
        secret_count: &mut usize,
    ) {
        for (rule, re) in &patterns.secrets {
            for m in re.find_iter(line_str).filter(|m| is_token(m.as_str())) {
                if *secret_count >= MAX_SCAN_FINDINGS_PER_TIER {
                    return;
                }
                *secret_count += 1;
                out.push(ScanFinding {
                    tier: FindingTier::Secret,
                    rule: (*rule).to_string(),
                    snippet: redact_secret(m.as_str()),
                    line,
                    file: None,
                });
            }
        }
        if line_str.len() < LONG_LINE_BYTES {
            for caps in patterns.secret_assignment.captures_iter(line_str) {
                if *secret_count >= MAX_SCAN_FINDINGS_PER_TIER {
                    return;
                }
                if let Some(val) = caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3))
                    && !is_placeholder_value(val.as_str())
                    && !reads_a_value(patterns, line_str, val)
                {
                    *secret_count += 1;
                    out.push(ScanFinding {
                        tier: FindingTier::Secret,
                        rule: "secret-assignment".to_string(),
                        snippet: redact_secret(val.as_str()),
                        line,
                        file: None,
                    });
                }
            }
        } else {
            for caps in patterns.long_line_assignment.captures_iter(line_str) {
                if *secret_count >= MAX_SCAN_FINDINGS_PER_TIER {
                    return;
                }
                let word = caps.get(3).filter(|word| !is_code_name(line_str, *word));
                if let Some(val) = caps.get(1).or_else(|| caps.get(2)).or(word)
                    && !is_placeholder_value(val.as_str())
                    && !reads_a_value(patterns, line_str, val)
                {
                    *secret_count += 1;
                    out.push(ScanFinding {
                        tier: FindingTier::Secret,
                        rule: "secret-assignment".to_string(),
                        snippet: redact_secret(val.as_str()),
                        line,
                        file: None,
                    });
                }
            }
        }
    }

    fn scan_infra_line(
        &self,
        patterns: &BuiltinPatterns,
        line_str: &str,
        line: usize,
        out: &mut Vec<ScanFinding>,
        infra_count: &mut usize,
    ) {
        for caps in patterns.ipv4.captures_iter(line_str) {
            if *infra_count >= MAX_SCAN_FINDINGS_PER_TIER {
                return;
            }
            let parsed = (
                caps[1].parse::<u8>(),
                caps[2].parse::<u8>(),
                caps[3].parse::<u8>(),
                caps[4].parse::<u8>(),
            );
            if let (Ok(a), Ok(b), Ok(_), Ok(_)) = parsed
                && is_private_ipv4(a, b)
            {
                *infra_count += 1;
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: truncate_infra_snippet(&caps[0]),
                    line,
                    file: None,
                });
            }
        }
        for re in [&patterns.private_host, &patterns.user_path] {
            for m in re.find_iter(line_str) {
                if *infra_count >= MAX_SCAN_FINDINGS_PER_TIER {
                    return;
                }
                *infra_count += 1;
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: truncate_infra_snippet(m.as_str()),
                    line,
                    file: None,
                });
            }
        }
        for re in &self.custom_infra {
            for m in re.find_iter(line_str) {
                if *infra_count >= MAX_SCAN_FINDINGS_PER_TIER {
                    return;
                }
                *infra_count += 1;
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: truncate_infra_snippet(m.as_str()),
                    line,
                    file: None,
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_pem() -> String {
        format!(
            "{}{}\nMIIEpAIBAAKCAQEAtest\n{}{}",
            "-----BEGIN RSA ", "PRIVATE KEY-----", "-----END RSA ", "PRIVATE KEY-----"
        )
    }

    fn synthetic_tokens() -> Vec<(&'static str, String)> {
        vec![
            ("aws", format!("{}{}", "AKIA", "IOSFODNN7EXAMPLE")),
            (
                "github",
                format!("{}{}", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz"),
            ),
            (
                "anthropic",
                format!("{}{}", "sk-ant-", "api03-abcdefghijklmnopqrstuvwx"),
            ),
            (
                "openai",
                format!("{}{}", "sk-proj-", "abcdefghijklmnopqrstuvwxyz1234"),
            ),
            (
                "stripe",
                format!("{}{}", "sk_live_", "1234567890abcdefghijklmn"),
            ),
            ("slack", format!("{}{}", "xoxb-", "1234567890-abcdef123456")),
            (
                "jwt",
                format!(
                    "{}.{}.{}",
                    "eyJhbGciOiJIUzI1NiJ9",
                    "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
                    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
                ),
            ),
            (
                "postbox",
                format!("{}{}", "pbx_", "01950000111122223333444455556666"),
            ),
            (
                "password",
                format!("{} = \"{}\"", "db_password", "Sup3rS3cretValue99"),
            ),
        ]
    }

    #[test]
    fn secret_tier_is_non_overridable_even_when_private_and_allow_infra() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let permissive = PublishPolicy {
            private: true,
            allow_infra: true,
        };

        let pem_decision = scanner.evaluate(&synthetic_pem(), permissive);
        assert!(
            matches!(pem_decision, ScanDecision::Refuse { ref findings } if findings.iter().any(|f| f.tier == FindingTier::Secret)),
            "PEM private key must always be refused"
        );

        for (label, tok) in synthetic_tokens() {
            let dec = scanner.evaluate(&format!("line 1\nfound {tok} here"), permissive);
            match dec {
                ScanDecision::Refuse { findings } => {
                    assert!(
                        findings
                            .iter()
                            .any(|f| f.tier == FindingTier::Secret && f.line == 2),
                        "{label} must trigger Secret tier on line 2, got {findings:?}"
                    );
                    // Ensure raw token is redacted in snippets.
                    assert!(
                        findings.iter().all(|f| !f.snippet.contains(&tok)),
                        "{label} snippet must be redacted"
                    );
                }
                ScanDecision::Allow { .. } => {
                    panic!("{label} token was allowed despite permissive policy");
                }
            }
        }
    }

    #[test]
    fn private_infra_blocks_public_and_allows_private_or_allow_infra() {
        let scanner = PublishScanner::new(&[r"\bcorp-vault\.example\b".to_string()]).unwrap();
        let samples = [
            "connect to 100.64.1.5:8080",
            "host 192.168.1.10 is up",
            "subnet 10.20.30.40",
            "cidr 172.16.5.9",
            "box.local endpoint",
            "db.internal:5432",
            "node.tailnet.ts.net",
            "file at /home/alice/secret",
            "file at /Users/bob/notes.txt",
            "custom corp-vault.example host",
        ];

        for sample in samples {
            let pub_dec = scanner.evaluate(
                sample,
                PublishPolicy {
                    private: false,
                    allow_infra: false,
                },
            );
            assert!(
                matches!(pub_dec, ScanDecision::Refuse { ref findings } if findings.iter().all(|f| f.tier == FindingTier::PrivateInfra && f.rule == "outside-reference")),
                "public publish must refuse `{sample}`, got {pub_dec:?}"
            );

            let priv_dec = scanner.evaluate(
                sample,
                PublishPolicy {
                    private: true,
                    allow_infra: false,
                },
            );
            assert!(
                matches!(priv_dec, ScanDecision::Allow { ref warnings } if !warnings.is_empty()),
                "private publish must allow with warning for `{sample}`"
            );

            let infra_dec = scanner.evaluate(
                sample,
                PublishPolicy {
                    private: false,
                    allow_infra: true,
                },
            );
            assert!(
                matches!(infra_dec, ScanDecision::Allow { ref warnings } if !warnings.is_empty()),
                "allow_infra publish must allow with warning for `{sample}`"
            );
        }
    }

    fn rules(scan: &FileScan) -> Vec<&str> {
        scan.findings.iter().map(|f| f.rule.as_str()).collect()
    }

    #[test]
    fn programs_that_name_key_formats_are_not_keys() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let marker = synthetic_pem().lines().next().unwrap().to_string();
        let names = "ssk-ed25519 sk-ssh-ed25519-cert-v01@openssh.com sk-ecdsa-sha2-nistp256-cert-v01@openssh.com";
        let program = format!("\u{7f}ELF\0{marker}\0{marker}\n\0{names}\0");
        assert_eq!(
            rules(&scanner.scan_file("lib.so", program.as_bytes())),
            Vec::<&str>::new()
        );

        let body = "MIIEpAIBAAKCAQEAtest0123456789abcdefghijklmnop";
        for gap in [
            "\n",
            "\r\n",
            "\\n",
            "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00FF\n\n",
        ] {
            let key = format!("\0\u{1}{marker}{gap}{body}");
            assert_eq!(
                rules(&scanner.scan_file("a.bin", key.as_bytes())),
                ["private-key-block"],
                "{gap:?}"
            );
        }
    }

    #[test]
    fn minified_code_is_not_a_password_but_its_literals_are() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let filler = "function a(b){return b}".repeat(60);
        let code = "x={NEED_PASSWORD:1,INCORRECT_PASSWORD:2},{password:a.password??null,limit:9}),onPassword=null;f({password:s,disableFetch:v1})";
        let line = |tail: &str| format!("{filler};{code};{tail}").into_bytes();
        assert_eq!(
            rules(&scanner.scan_file("app.js", &line(""))),
            Vec::<&str>::new()
        );
        for literal in [
            "Sup3rS3cretValue99",
            "\"correct-horse-battery\"",
            "'Sup3r,S3cret'",
            "hunter2xyz, more",
        ] {
            let found = scanner.scan_file("app.js", &line(&format!("{}{literal}", "password: ")));
            assert_eq!(rules(&found), ["secret-assignment"], "{literal}");
        }
        assert_eq!(
            rules(&scanner.scan_file(".env", b"DB_PASSWORD=ab,cd(ef,gh")),
            ["secret-assignment"]
        );
    }

    #[test]
    fn code_that_reads_a_secret_is_not_a_secret() {
        let scanner = PublishScanner::new(&[]).unwrap();
        for code in [
            "const password = document.querySelector('#pw').value;",
            "password = os.environ[\"DB_PASSWORD\"]",
            "let token = getAccessToken(user);",
            "const apiKey = form.elements.key.value;",
            "login({ password: this.password, token: props.token })",
            "api_key = settings.api_key",
            "secret = Secrets::load(path)?;",
            "connect(user=args.user, password=args.password)",
            "this.password=event.target.value;",
            "const password = data.login.password;",
            "password = os.environ.get('POSTBOX_PASSWORD', '')",
            "api_key = os.getenv(\"SERVICE_API_KEY\") or prompt()",
            "send({ password: form.password.value, type: 'application/json' })",
            "const access_token = request('/session', { method: 'POST', cache: 'no-store-at-all' });",
        ] {
            assert_eq!(rules(&scanner.scan_file("a.js", code.as_bytes())), Vec::<&str>::new(), "{code}");
        }
        for held in [
            "password = 'Sup3rS3cret(value)'",
            "password = decodeBase64(\"SHVudGVyMjIyMg9\")",
            "DB_PASSWORD=correct-horse-battery",
            "DB_PASSWORD=Hunter2.something.long",
            "password: hunter(two-and-more",
            "password=correct.horse.battery",
            "export DB_PASSWORD=correct.horse.battery;",
            "export db_password=correct.horse.battery;",
            "DB_PASSWORD=Correct(horse)battery",
            "password = os.environ.get('DB_PASSWORD', 'TrustNoOne!')",
            "password = os.getenv(\"DB_PASSWORD\") or \"TrustNoOne\"",
            "const password = process.env.DB_PASSWORD || 'correct-horse';",
        ] {
            assert_eq!(rules(&scanner.scan_file(".env", held.as_bytes())), ["secret-assignment"], "{held}");
        }
    }

    #[test]
    fn a_token_after_a_letter_outside_ascii_is_found() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let token = format!("{}{}", "ghp_", "1234567890abcdefghijklmnopqrstuvwxyz");
        assert_eq!(scanner.scan(&format!("cl\u{e9}{token}\u{e9}")).len(), 1);
    }

    #[test]
    fn clean_public_content_passes_and_invalid_regex_errors() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let dec = scanner.evaluate(
            "Public release notes for v0.1 at https://example.org (IP 203.0.113.10).",
            PublishPolicy::default(),
        );
        assert_eq!(dec, ScanDecision::Allow { warnings: vec![] });

        let bad = PublishScanner::new(&["[unclosed".to_string()]);
        assert!(bad.is_err());
    }

    #[test]
    fn default_policy_is_private_allowing_infra_and_still_refusing_secrets() {
        let scanner = PublishScanner::new(&[]).unwrap();
        let def = PublishPolicy::default();
        assert!(def.private);
        assert!(!def.allow_infra);

        let infra = scanner.evaluate("connect to 100.64.1.5 and /home/alice/dev", def);
        assert!(matches!(infra, ScanDecision::Allow { ref warnings } if !warnings.is_empty()));

        let secret = scanner.evaluate(&synthetic_pem(), def);
        assert!(matches!(secret, ScanDecision::Refuse { .. }));
    }

    #[test]
    fn h3_custom_infra_patterns_enforce_count_length_and_regex_size_caps() {
        let ok_32: Vec<String> = (0..32).map(|i| format!(r"\bhost-{i}\.corp\b")).collect();
        assert!(PublishScanner::new(&ok_32).is_ok());

        let too_many: Vec<String> = (0..33).map(|i| format!(r"\bhost-{i}\.corp\b")).collect();
        assert!(
            PublishScanner::new(&too_many).is_err(),
            "more than 32 custom patterns must be rejected"
        );

        let exact_256 = "a".repeat(256);
        assert!(PublishScanner::new(&[exact_256]).is_ok());

        let too_long = "a".repeat(257);
        assert!(
            PublishScanner::new(&[too_long]).is_err(),
            "patterns longer than 256 bytes must be rejected"
        );

        let huge_nfa = r"(a{100}){100}".to_string();
        assert!(huge_nfa.len() <= 256);
        assert!(
            PublishScanner::new(&[huge_nfa]).is_err(),
            "regex exceeding 64 KiB NFA size must be rejected"
        );
    }

    #[test]
    fn h1_rejects_empty_matching_patterns_and_bounds_findings_without_masking_secrets() {
        for bad in ["", "a?", "b*", "^", "$", "(?:)", "foo|"] {
            assert!(
                PublishScanner::new(&[bad.to_string()]).is_err(),
                "empty-matching pattern {bad:?} must be rejected"
            );
        }

        // 32 x "." over a multi-KB text must cap PrivateInfra findings without masking a
        // Secret on a later line.
        let dot_patterns: Vec<String> = (0..32).map(|_| ".".to_string()).collect();
        let scanner = PublishScanner::new(&dot_patterns).unwrap();
        let mut text = "x".repeat(4096);
        text.push_str("\ndb_password = \"Sup3rS3cretAfterInfraFlood99\"\n");
        let findings = scanner.scan(&text);
        let infra_count = findings
            .iter()
            .filter(|f| f.tier == FindingTier::PrivateInfra)
            .count();
        let secret_count = findings
            .iter()
            .filter(|f| f.tier == FindingTier::Secret)
            .count();
        assert!(
            infra_count <= 200,
            "PrivateInfra findings must be capped at 200, got {infra_count}"
        );
        assert_eq!(
            secret_count, 1,
            "PrivateInfra flood must never mask a Secret on a later line"
        );
        assert!(
            matches!(
                scanner.evaluate(&text, PublishPolicy { private: true, allow_infra: true }),
                ScanDecision::Refuse { .. }
            ),
            "Secret after PrivateInfra flood must still refuse even when private=true"
        );
    }

    #[test]
    fn r2_h1_truncates_oversized_infra_snippets_on_utf8_boundaries() {
        let max_with_ellipsis = 160 + 3;

        // 1. Multi-KB custom_infra match (`0.+`).
        let custom_scanner = PublishScanner::new(&["0.+".to_string()]).unwrap();
        let long_custom = format!("0{}", "x".repeat(8_192));
        let custom_findings = custom_scanner.scan(&long_custom);
        assert_eq!(custom_findings.len(), 1);
        assert!(
            custom_findings[0].snippet.len() <= max_with_ellipsis,
            "custom_infra snippet must be bounded, got {} bytes",
            custom_findings[0].snippet.len()
        );
        assert!(custom_findings[0].snippet.ends_with("..."));

        // 2. Multi-KB built-in user_path match.
        let builtin_scanner = PublishScanner::new(&[]).unwrap();
        let long_path = format!("/home/alice/{}", "p".repeat(8_192));
        let path_findings = builtin_scanner.scan(&long_path);
        assert_eq!(path_findings.len(), 1);
        assert!(
            path_findings[0].snippet.len() <= max_with_ellipsis,
            "user_path snippet must be bounded, got {} bytes",
            path_findings[0].snippet.len()
        );
        assert!(path_findings[0].snippet.ends_with("..."));

        // 3. Multi-KB built-in private_host match.
        let long_host = format!("{}box.internal", "sub.".repeat(2_000));
        let host_findings = builtin_scanner.scan(&long_host);
        assert_eq!(host_findings.len(), 1);
        assert!(
            host_findings[0].snippet.len() <= max_with_ellipsis,
            "private_host snippet must be bounded, got {} bytes",
            host_findings[0].snippet.len()
        );
        assert!(host_findings[0].snippet.ends_with("..."));

        // 4. Multi-byte UTF-8 straddling byte 160 must truncate cleanly without panicking.
        for (pad_len, ch) in [(158, "😀"), (159, "😀"), (159, "é")] {
            let line = format!("0{}{}{}", "a".repeat(pad_len - 1), ch, "z".repeat(500));
            let findings = custom_scanner.scan(&line);
            assert_eq!(findings.len(), 1);
            assert!(
                findings[0].snippet.len() <= max_with_ellipsis,
                "UTF-8 custom_infra snippet must be bounded, got {} bytes",
                findings[0].snippet.len()
            );
            assert!(findings[0].snippet.ends_with("..."));
        }

        // 5. Exact 160-byte snippet stays untruncated, and redact_secret stays O(1) and exact.
        let exact_160 = format!("0{}", "a".repeat(MAX_INFRA_SNIPPET_BYTES - 1));
        assert_eq!(custom_scanner.scan(&exact_160)[0].snippet, exact_160);
        assert_eq!(redact_secret("12345678"), "<redacted>");
        assert_eq!(redact_secret("123456789"), "1234...89");
        let huge_secret = format!("abcd{}yz", "x".repeat(16_384));
        assert_eq!(redact_secret(&huge_secret), "abcd...yz");
    }

    #[test]
    fn f2_2_blocks_utf16_bom_and_mixed_prefix_scanner_bypass() {
        let scanner = PublishScanner::new(&[r"\bcorp-vault\.example\b".to_string()]).unwrap();
        let secret_val = format!("{}{}", "Sup3rS3c", "ret99");
        let accented_val = format!("{}{}", "caf\u{e9}12", "345");
        let shell_val = format!("{}{}{}", "correct.", "horse.", "battery");

        let body = format!(
            "db_password = \"{secret_val}\"\n192.168.1.10\ndb.internal\n/home/alice/creds\ncorp-vault.example\ndb_password = \"{accented_val}\"\n"
        );

        for (label, bom) in [("le", [0xFFu8, 0xFE]), ("be", [0xFEu8, 0xFF])] {
            let mut bytes = Vec::with_capacity(2 + body.len());
            bytes.extend_from_slice(&bom);
            bytes.extend_from_slice(body.as_bytes());

            for path in ["secrets.env", "index.html", "notes", "data.bin"] {
                let scanned = scanner.scan_file(path, &bytes);
                let secret_lines: Vec<usize> = scanned
                    .findings
                    .iter()
                    .filter(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment")
                    .map(|f| f.line)
                    .collect();
                assert!(
                    secret_lines.contains(&1) && secret_lines.contains(&6),
                    "{label}/{path}: missing secret-assignment on lines 1 and 6: {:?}",
                    scanned.findings
                );
                let infra_snippets: Vec<&str> = scanned
                    .findings
                    .iter()
                    .filter(|f| f.tier == FindingTier::PrivateInfra)
                    .map(|f| f.snippet.as_str())
                    .collect();
                for expected in ["192.168.1.10", "db.internal", "/home/alice/creds", "corp-vault.example"] {
                    assert!(
                        infra_snippets.contains(&expected),
                        "{label}/{path}: missing PrivateInfra `{expected}` in {infra_snippets:?}"
                    );
                }
            }
        }

        // Double fake BOM before a shell assignment must still anchor `shell_assignment`.
        let mut double_bom = vec![0xFFu8, 0xFE, 0xFF, 0xFE];
        double_bom.extend_from_slice(format!("DB_PASSWORD={shell_val};").as_bytes());
        let db_scan = scanner.scan_file(".env", &double_bom);
        assert!(
            db_scan
                .findings
                .iter()
                .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
            "double fake BOM must not bypass shell_assignment: {:?}",
            db_scan.findings
        );

        // BOM-less UTF-16LE prefix followed by raw UTF-8 secret and private IP.
        let mut mixed = b"a\0".repeat(2048);
        mixed.extend_from_slice(
            format!("\ndb_password = \"{secret_val}\"\n192.168.1.10\n").as_bytes(),
        );
        let mixed_scan = scanner.scan_file("notes", &mixed);
        assert!(
            mixed_scan
                .findings
                .iter()
                .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
            "BOM-less UTF-16 prefix + raw UTF-8 secret bypassed scanner: {:?}",
            mixed_scan.findings
        );
        assert!(
            mixed_scan
                .findings
                .iter()
                .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "192.168.1.10"),
            "BOM-less UTF-16 prefix + raw UTF-8 IP bypassed scanner: {:?}",
            mixed_scan.findings
        );

        // 32x `.` flood under fake BOM caps PrivateInfra at 200 without masking a Secret.
        let dot_patterns: Vec<String> = (0..32).map(|_| ".".to_string()).collect();
        let flood_scanner = PublishScanner::new(&dot_patterns).unwrap();
        let mut flooded = vec![0xFFu8, 0xFE];
        flooded.extend_from_slice("x".repeat(4096).as_bytes());
        flooded.extend_from_slice(format!("\ndb_password = \"{secret_val}\"\n").as_bytes());
        let flood_scan = flood_scanner.scan_file("notes", &flooded);
        let infra_count = flood_scan
            .findings
            .iter()
            .filter(|f| f.tier == FindingTier::PrivateInfra)
            .count();
        let secret_count = flood_scan
            .findings
            .iter()
            .filter(|f| f.tier == FindingTier::Secret)
            .count();
        assert!(
            infra_count <= MAX_SCAN_FINDINGS_PER_TIER,
            "fake-BOM PrivateInfra findings must stay <= {MAX_SCAN_FINDINGS_PER_TIER}, got {infra_count}"
        );
        assert!(
            secret_count >= 1,
            "fake-BOM PrivateInfra flood must never mask a Secret"
        );

        // Genuine binary keeps zero PrivateInfra warnings.
        let binary = b"\0\x01\xff /home/builder/src 192.168.7.7 password=abcdefghij \0";
        let bin_scan = scanner.scan_file("tool.bin", binary);
        assert!(
            bin_scan.findings.is_empty(),
            "genuine binary tool.bin must have zero findings: {:?}",
            bin_scan.findings
        );
    }

    #[test]
    fn pb_h2_every_viewer_text_type_is_text_typed_and_scans_nul_prefixed_blobs() {
        use crate::bundle::{
            FILE_TYPES, TEXT_EXTENSIONS, TEXT_NAMES, Viewer, viewer_for,
        };

        let scanner = PublishScanner::new(&[r"\bcorp-vault\.example\b".to_string()]).unwrap();
        let secret_val = format!("{}{}", "Sup3rS3c", "ret99");
        let mut nul_payload = vec![0x00u8, b'\n'];
        nul_payload.extend_from_slice(
            format!(
                "db_password = \"{secret_val}\"\n192.168.42.10\ncorp-vault.example\n"
            )
            .as_bytes(),
        );

        let assert_scans_nul = |path: &str| {
            assert!(
                is_text_typed_path(path),
                "PB-H2: `{path}` must be classified as text-typed"
            );
            let scanned = scanner.scan_file(path, &nul_payload);
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::Secret && f.rule == "secret-assignment"),
                "PB-H2: `{path}` missed secret-assignment on NUL-prefixed blob: {:?}",
                scanned.findings
            );
            assert!(
                scanned
                    .findings
                    .iter()
                    .any(|f| f.tier == FindingTier::PrivateInfra && f.snippet == "192.168.42.10"),
                "PB-H2: `{path}` missed private IPv4 on NUL-prefixed blob: {:?}",
                scanned.findings
            );
            assert!(
                scanned.findings.iter().any(
                    |f| f.tier == FindingTier::PrivateInfra && f.snippet == "corp-vault.example"
                ),
                "PB-H2: `{path}` missed custom_infra_patterns on NUL-prefixed blob: {:?}",
                scanned.findings
            );
        };

        // 1. Every entry in bundle::FILE_TYPES must match text vs binary parity.
        for (ext, mime, viewer) in FILE_TYPES {
            let lower_path = format!("nested/sample.{ext}");
            let upper_path = format!("NESTED\\SAMPLE.{}", ext.to_ascii_uppercase());
            let should_be_text = matches!(
                viewer,
                Viewer::Text | Viewer::Page | Viewer::Markdown | Viewer::Table
            ) || *mime == "image/svg+xml; charset=utf-8"
                || *mime == "model/gltf+json";
            if should_be_text {
                assert_scans_nul(&lower_path);
                assert!(
                    is_text_typed_path(&upper_path),
                    "PB-H2: uppercase/backslash `{upper_path}` must be text-typed"
                );
            } else {
                assert!(
                    !is_text_typed_path(&lower_path),
                    "PB-H2: binary FILE_TYPES entry `{lower_path}` ({viewer:?}) must stay non-text"
                );
            }
        }

        // 2. Every extension in bundle::TEXT_EXTENSIONS must be Viewer::Text and text-typed.
        for ext in TEXT_EXTENSIONS {
            let lower_path = format!("src/file.{ext}");
            let upper_path = format!("SRC\\FILE.{}", ext.to_ascii_uppercase());
            assert_eq!(viewer_for(&lower_path), Viewer::Text, "{lower_path}");
            assert_scans_nul(&lower_path);
            assert!(
                is_text_typed_path(&upper_path),
                "PB-H2: uppercase/backslash `{upper_path}` must be text-typed"
            );
        }

        // 3. Every extensionless/dotfile name in bundle::TEXT_NAMES must be Viewer::Text and text-typed.
        for name in TEXT_NAMES {
            let lower_path = format!("dir/{name}");
            let upper_path = format!("DIR\\{}", name.to_ascii_uppercase());
            assert_eq!(viewer_for(&lower_path), Viewer::Text, "{lower_path}");
            assert_scans_nul(&lower_path);
            assert!(
                is_text_typed_path(&upper_path),
                "PB-H2: uppercase/backslash `{upper_path}` must be text-typed"
            );
        }

        // 4. Dotenv variants and tfvars stay text-typed.
        for extra in [".env.local", "deploy/.env.production", "infra/prod.tfvars"] {
            assert_scans_nul(extra);
        }
    }
}
