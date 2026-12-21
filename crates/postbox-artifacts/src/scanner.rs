//! Two-tier publish security scanner:
//! - `Secret` (non-overridable): refuses all publishes even with `private: true` and `allow_infra: true`.
//! - `PrivateInfra` (`outside-reference`): refuses public publish unless `private: true` or `allow_infra: true`.

use std::sync::OnceLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::ArtifactError;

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

struct BuiltinPatterns {
    secrets: Vec<(&'static str, Regex)>,
    secret_assignment: Regex,
    ipv4: Regex,
    private_host: Regex,
    user_path: Regex,
}

fn builtin_patterns() -> &'static BuiltinPatterns {
    static PATTERNS: OnceLock<BuiltinPatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let secrets = vec![
            (
                "private-key-block",
                Regex::new(r"-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----").expect("valid regex"),
            ),
            (
                "aws-access-key",
                Regex::new(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b")
                    .expect("valid regex"),
            ),
            (
                "github-token",
                Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b")
                    .expect("valid regex"),
            ),
            (
                "anthropic-key",
                Regex::new(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b").expect("valid regex"),
            ),
            (
                "openai-key",
                Regex::new(r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b").expect("valid regex"),
            ),
            (
                "stripe-key",
                Regex::new(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b").expect("valid regex"),
            ),
            (
                "slack-token",
                Regex::new(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b").expect("valid regex"),
            ),
            (
                "jwt-token",
                Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
                    .expect("valid regex"),
            ),
            (
                "postbox-token",
                Regex::new(r"\bpbx_[A-Za-z0-9_-]{16,}\b").expect("valid regex"),
            ),
        ];

        BuiltinPatterns {
            secrets,
            secret_assignment: Regex::new(
                r#"(?i)\b[a-z0-9_]*(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?([^\s"']{8,})["']?"#,
            )
            .expect("valid regex"),
            ipv4: Regex::new(r"\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b")
                .expect("valid regex"),
            private_host: Regex::new(
                r"(?i)\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:local|internal|ts\.net)\b",
            )
            .expect("valid regex"),
            user_path: Regex::new(
                r#"(?:/home/[A-Za-z0-9._-]+(?:/[^\s"'<>]*)?|/Users/[A-Za-z0-9._-]+(?:/[^\s"'<>]*)?)"#,
            )
            .expect("valid regex"),
        }
    })
}

fn redact_secret(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    if chars.len() <= 8 {
        return "<redacted>".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 2..].iter().collect();
    format!("{head}...{tail}")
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

fn is_private_ipv4(a: u8, b: u8) -> bool {
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
}

/// Configurable scanner supporting built-in rules and custom private-infra regexes.
pub struct PublishScanner {
    custom_infra: Vec<Regex>,
}

impl PublishScanner {
    pub fn new(custom_infra_patterns: &[String]) -> Result<Self, ArtifactError> {
        let mut custom_infra = Vec::with_capacity(custom_infra_patterns.len());
        for pat in custom_infra_patterns {
            let re = Regex::new(pat).map_err(|e| ArtifactError::InvalidPattern(e.to_string()))?;
            custom_infra.push(re);
        }
        Ok(Self { custom_infra })
    }

    /// Scan arbitrary text and return all findings in line order.
    pub fn scan(&self, text: &str) -> Vec<ScanFinding> {
        let patterns = builtin_patterns();
        let mut findings = Vec::new();
        for (idx, line_str) in text.lines().enumerate() {
            let line = idx + 1;
            self.scan_secrets_line(patterns, line_str, line, &mut findings);
            self.scan_infra_line(patterns, line_str, line, &mut findings);
        }
        findings
    }

    /// Evaluate text against `PublishPolicy`.
    /// `Secret` findings are non-overridable; `PrivateInfra` findings allow `private` or `allow_infra`.
    pub fn evaluate(&self, text: &str, policy: PublishPolicy) -> ScanDecision {
        decide(self.scan(text), policy)
    }

    /// Scan one file of a bundle. Each finding names the file.
    pub fn scan_file(&self, path: &str, text: &str) -> Vec<ScanFinding> {
        let mut findings = self.scan(text);
        for finding in &mut findings {
            finding.file = Some(path.to_string());
        }
        findings
    }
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
    ) {
        for (rule, re) in &patterns.secrets {
            for m in re.find_iter(line_str) {
                out.push(ScanFinding {
                    tier: FindingTier::Secret,
                    rule: (*rule).to_string(),
                    snippet: redact_secret(m.as_str()),
                    line,
                    file: None,
                });
            }
        }
        for caps in patterns.secret_assignment.captures_iter(line_str) {
            if let Some(val) = caps.get(1)
                && !is_placeholder_value(val.as_str())
            {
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

    fn scan_infra_line(
        &self,
        patterns: &BuiltinPatterns,
        line_str: &str,
        line: usize,
        out: &mut Vec<ScanFinding>,
    ) {
        for caps in patterns.ipv4.captures_iter(line_str) {
            let parsed = (
                caps[1].parse::<u8>(),
                caps[2].parse::<u8>(),
                caps[3].parse::<u8>(),
                caps[4].parse::<u8>(),
            );
            if let (Ok(a), Ok(b), Ok(_), Ok(_)) = parsed
                && is_private_ipv4(a, b)
            {
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: caps[0].to_string(),
                    line,
                    file: None,
                });
            }
        }
        for re in [&patterns.private_host, &patterns.user_path] {
            for m in re.find_iter(line_str) {
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: m.as_str().to_string(),
                    line,
                    file: None,
                });
            }
        }
        for re in &self.custom_infra {
            for m in re.find_iter(line_str) {
                out.push(ScanFinding {
                    tier: FindingTier::PrivateInfra,
                    rule: "outside-reference".to_string(),
                    snippet: m.as_str().to_string(),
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
                        findings.iter().any(|f| f.tier == FindingTier::Secret && f.line == 2),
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
}
