use std::collections::BTreeMap;
use std::sync::Arc;

use postbox_artifacts::bundle::BundleFile;
use postbox_artifacts::diff::HunkReviewState;
use postbox_artifacts::gallery::GalleryDecision;
use postbox_artifacts::scanner::{PublishPolicy, PublishScanner, ScanFinding};
use postbox_artifacts::{AnchorKind, ArtifactError, ArtifactKind};
use postbox_core::Principal;
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ArtifactStoreError {
    #[error("sqlite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("artifact error: {0}")]
    Artifact(#[from] ArtifactError),
    #[error("artifact `{0}` not found")]
    NotFound(String),
    #[error("artifact `{0}` has wrong kind: expected `{1}`, got `{2}`")]
    WrongKind(String, &'static str, String),
    #[error("target `{0}` not found in artifact `{1}`")]
    TargetNotFound(String, String),
    #[error("push subscription `{0}` not found")]
    SubscriptionNotFound(String),
    #[error("publish refused by security scanner")]
    ScanRefused {
        secret_blocked: bool,
        findings: Vec<ScanFinding>,
    },
    #[error("authentication required")]
    Unauthorized,
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("artifact revision conflict: expected {expected}, current {actual}")]
    ArtifactRevConflict { expected: u64, actual: u64 },
    #[error("{} file(s) are not in the blob store", .0.len())]
    MissingBlobs(Vec<String>),
    #[error("trash error: {0}")]
    Trash(#[from] crate::TrashTransitionError),
}

/// Closed initial phase enum for threads created atomically by `publish_artifact`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InitialThreadPhase {
    #[default]
    WaitingAgent,
    Inbox,
}

impl InitialThreadPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            InitialThreadPhase::WaitingAgent => "waiting_agent",
            InitialThreadPhase::Inbox => "inbox",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishArtifactInput {
    pub artifact_id: Option<String>,
    pub slug: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub body: Option<String>,
    pub payload: Option<serde_json::Value>,
    pub thread_id: Option<String>,
    #[serde(default)]
    pub create_thread: bool,
    #[serde(default)]
    pub thread_slug: Option<String>,
    #[serde(default)]
    pub initial_phase: InitialThreadPhase,
    pub policy: PublishPolicy,
    pub custom_infra_patterns: Vec<String>,
}

impl PublishArtifactInput {
    /// The body, when it has more than spaces. Only such a body can be a page.
    pub(super) fn visible_body(&self) -> Option<&str> {
        self.body.as_deref().filter(|body| !body.trim().is_empty())
    }
}

/// Files that come with a publish. The server has scanned them and holds their bytes.
#[derive(Debug, Clone, Default)]
pub struct BundleInput {
    pub files: Vec<BundleFile>,
    /// Requested entry; the store applies the default when it is absent.
    pub entry: Option<String>,
    /// Text of the files for the search index.
    pub search_text: String,
    /// Findings that the publish policy allows.
    pub warnings: Vec<ScanFinding>,
    /// Pre-compiled scanner from intake so `scan_publish_input` never compiles regexes
    /// under the global store write lock (H3 / M-1).
    pub scanner: Option<Arc<PublishScanner>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactRecord {
    pub id: String,
    pub slug: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub private: bool,
    pub current_rev: u64,
    pub server_rev: u64,
    pub thread_id: Option<String>,
    /// The token that published first. It has the rights to update.
    pub author: String,
    /// Name of the session that published first. Empty for a caller without a token.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author_handle: String,
    pub via: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactRevision {
    pub artifact_id: String,
    pub rev: u64,
    pub title: String,
    pub body_text: String,
    pub payload: serde_json::Value,
    pub rendered_html: Option<String>,
    pub content_hash: String,
    pub author: String,
    pub via: String,
    pub created_at: u64,
    pub private: bool,
    /// Kind of this revision. A document can change its kind between revisions.
    pub kind: ArtifactKind,
    /// File that opens first, when the revision has files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishArtifactResult {
    pub artifact: ArtifactRecord,
    pub revision: ArtifactRevision,
    pub warnings: Vec<ScanFinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactWithRevision {
    pub artifact: ArtifactRecord,
    pub revision: ArtifactRevision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactMeta {
    pub artifact: ArtifactRecord,
    pub revision_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtifactSearchHit {
    pub artifact_id: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub source_kind: String,
    pub snippet: String,
}

#[derive(Debug, Deserialize)]
pub struct SubmitAnswerInput {
    #[serde(alias = "server_rev")]
    pub expected_rev: u64,
    #[serde(default, alias = "artifact_rev")]
    pub expected_artifact_rev: Option<u64>,
    pub answers: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub feedback: String,
    #[serde(default)]
    pub allow_partial: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredFormAnswer {
    pub id: i64,
    pub artifact_id: String,
    pub artifact_rev: u64,
    pub server_rev: u64,
    pub via: String,
    pub principal_id: String,
    pub answers: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub unanswered: Vec<String>,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormAnswersEnvelope {
    pub artifact_id: String,
    pub server_rev: u64,
    pub answers: Vec<StoredFormAnswer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredHunkReview {
    pub artifact_id: String,
    pub artifact_rev: u64,
    pub hunk_id: String,
    pub state: HunkReviewState,
    pub note: Option<String>,
    pub via: String,
    pub principal_id: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredGalleryDecision {
    pub artifact_id: String,
    pub artifact_rev: u64,
    pub item_id: String,
    pub decision: GalleryDecision,
    pub via: String,
    pub principal_id: String,
    pub updated_at: u64,
}

#[derive(Debug, Clone)]
pub struct ReviewHunkInput<'a> {
    pub artifact_id: &'a str,
    pub hunk_id: &'a str,
    pub action: postbox_artifacts::diff::HunkReviewAction,
    pub note: Option<String>,
    pub expected_artifact_rev: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredComment {
    pub id: String,
    pub artifact_id: String,
    pub artifact_rev: u64,
    pub anchor_kind: AnchorKind,
    pub anchor_target: String,
    pub body: String,
    pub author: String,
    pub via: String,
    pub created_at: u64,
}

#[derive(Debug, Clone)]
pub struct AddCommentInput<'a> {
    pub artifact_id: &'a str,
    pub anchor_kind: AnchorKind,
    pub anchor_target: &'a str,
    pub body: &'a str,
    pub allow_infra: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredPushSubscription {
    pub id: String,
    pub principal_id: String,
    pub via: String,
    pub endpoint: String,
    pub p256dh: String,
    pub auth_key: String,
    pub user_agent: Option<String>,
    pub created_at: u64,
}

pub(super) fn principal_identity(
    principal: &Principal,
) -> Result<(&str, &'static str), ArtifactStoreError> {
    match principal {
        Principal::Human { id } => Ok((id.as_str(), "human")),
        Principal::Agent { id } => Ok((id.as_str(), "agent")),
        Principal::Public => Err(ArtifactStoreError::Unauthorized),
    }
}
