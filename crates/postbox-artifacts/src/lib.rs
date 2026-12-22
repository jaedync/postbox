//! Typed Artifact Engine and Publish Security Scanner for Postbox.
//!
//! Provides:
//! - File bundles: path rules, media types, viewers and the entry file (`bundle`)
//! - Encoding of file bytes for the scanner and the search (`encoding`)
//! - Two-tier secret and private-infrastructure scanning (`scanner`)
//! - Pure-Rust JPEG APP1/EXIF/GPS segment stripping (`exif`)
//! - Safe Markdown-to-HTML rendering, image bundling, and offline HTML export (`markdown`)
//! - Interactive form schema validation and human-only answer boundary (`form`)
//! - Unified and side-by-side diff parser with closed hunk review state (`diff`)
//! - Image galleries with closed human-only decisions and automatic pagination (`gallery`)
//! - Validated Dashboard, Motion, and Link-Preview Card models (`structured`)
//! - Short plain-text previews for the library list (`preview`)

pub mod bundle;
pub mod diff;
pub mod encoding;
pub mod exif;
pub mod form;
pub mod gallery;
pub mod html;
pub mod markdown;
mod media;
pub mod preview;
pub mod scanner;
pub mod structured;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Compute canonical lowercase SHA-256 hex digest of artifact bytes.
pub fn content_hash_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

/// Closed enum of supported Postbox artifact kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Markdown,
    Html,
    Form,
    Diff,
    Gallery,
    Dashboard,
    Motion,
    Card,
    Files,
}

impl ArtifactKind {
    /// True when a new revision can replace this kind with `next`. Documents can
    /// change form (Markdown, HTML, files); a kind with recorded decisions cannot.
    pub fn can_become(self, next: Self) -> bool {
        self == next || (self.is_document() && next.is_document())
    }

    /// Kinds that can carry files.
    pub fn is_document(self) -> bool {
        matches!(self, Self::Markdown | Self::Html | Self::Files)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Markdown => "markdown",
            Self::Html => "html",
            Self::Form => "form",
            Self::Diff => "diff",
            Self::Gallery => "gallery",
            Self::Dashboard => "dashboard",
            Self::Motion => "motion",
            Self::Card => "card",
            Self::Files => "files",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ArtifactError> {
        match raw {
            "markdown" => Ok(Self::Markdown),
            "html" => Ok(Self::Html),
            "form" => Ok(Self::Form),
            "diff" => Ok(Self::Diff),
            "gallery" => Ok(Self::Gallery),
            "dashboard" => Ok(Self::Dashboard),
            "motion" => Ok(Self::Motion),
            "card" => Ok(Self::Card),
            "files" => Ok(Self::Files),
            other => Err(ArtifactError::InvalidKind(other.to_string())),
        }
    }
}

/// Closed enum of inline comment anchor kinds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnchorKind {
    Artifact,
    Line,
    Hunk,
    Field,
    Item,
    Heading,
    Selection,
}

impl AnchorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Artifact => "artifact",
            Self::Line => "line",
            Self::Hunk => "hunk",
            Self::Field => "field",
            Self::Item => "item",
            Self::Heading => "heading",
            Self::Selection => "selection",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ArtifactError> {
        match raw {
            "artifact" => Ok(Self::Artifact),
            "line" => Ok(Self::Line),
            "hunk" => Ok(Self::Hunk),
            "field" => Ok(Self::Field),
            "item" => Ok(Self::Item),
            "heading" => Ok(Self::Heading),
            "selection" => Ok(Self::Selection),
            other => Err(ArtifactError::InvalidAnchorKind(other.to_string())),
        }
    }
}

#[derive(Debug, Error)]
pub enum ArtifactError {
    #[error("invalid artifact kind `{0}`")]
    InvalidKind(String),
    #[error("invalid anchor kind `{0}`")]
    InvalidAnchorKind(String),
    #[error("invalid scanner pattern: {0}")]
    InvalidPattern(String),
    #[error("exif error: {0}")]
    Exif(#[from] exif::ExifError),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("path traversal rejected: {0}")]
    PathTraversal(String),
    #[error("unsupported image format: {0}")]
    UnsupportedImage(String),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("human authority required; principal via `{0}` cannot perform this action")]
    HumanAuthorityRequired(&'static str),
    #[error("revision conflict: expected {expected}, current {actual}")]
    RevConflict { expected: u64, actual: u64 },
}
