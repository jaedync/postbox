use postbox_artifacts::diff::parse_unified_diff;
use postbox_artifacts::form::FormSchema;
use postbox_artifacts::gallery::GalleryPayload;
use postbox_artifacts::html::sanitize_document;
use postbox_artifacts::markdown::render_markdown_safe;
use postbox_artifacts::scanner::{FindingTier, PublishScanner, ScanDecision, ScanFinding};
use postbox_artifacts::structured::{
    render_card_html, CardMetadata, DashboardPayload, MotionPayload,
};
use postbox_artifacts::{ArtifactError, ArtifactKind};

use super::types::{ArtifactStoreError, PublishArtifactInput};

pub(super) struct PreparedContent {
    pub(super) body_text: String,
    pub(super) payload: serde_json::Value,
    pub(super) rendered_html: Option<String>,
    pub(super) fts_body: String,
}

pub(super) fn prepare_artifact_content(
    artifact_id: &str,
    rev: u64,
    author: &str,
    input: &PublishArtifactInput,
) -> Result<PreparedContent, ArtifactStoreError> {
    let raw_body = input.body.clone().unwrap_or_default();
    let raw_payload = input
        .payload
        .clone()
        .unwrap_or_else(|| serde_json::json!({}));

    match input.kind {
        ArtifactKind::Markdown => prepare_markdown(raw_body, raw_payload),
        ArtifactKind::Html => prepare_html(raw_body, raw_payload),
        ArtifactKind::Form => prepare_form(raw_body, raw_payload),
        ArtifactKind::Diff => prepare_diff(raw_body, raw_payload),
        ArtifactKind::Gallery => prepare_gallery(raw_body, raw_payload),
        ArtifactKind::Dashboard => prepare_dashboard(raw_body, raw_payload),
        ArtifactKind::Motion => prepare_motion(raw_body, raw_payload),
        ArtifactKind::Card => prepare_card(artifact_id, rev, author, input, raw_body, raw_payload),
    }
}

fn prepare_markdown(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    if raw_body.trim().is_empty() {
        return Err(
            ArtifactError::Validation("markdown artifact requires non-empty body".into()).into(),
        );
    }
    let rendered = render_markdown_safe(&raw_body);
    Ok(PreparedContent {
        fts_body: raw_body.clone(),
        body_text: raw_body,
        payload: raw_payload,
        rendered_html: Some(rendered),
    })
}

fn prepare_html(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    if raw_body.trim().is_empty() {
        return Err(
            ArtifactError::Validation("html artifact requires non-empty body".into()).into(),
        );
    }
    let clean = sanitize_document(&raw_body);
    Ok(PreparedContent {
        fts_body: clean.clone(),
        body_text: raw_body,
        payload: raw_payload,
        rendered_html: Some(clean),
    })
}

fn prepare_form(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let schema: FormSchema = serde_json::from_value(raw_payload)?;
    schema.validate()?;
    let mut terms = Vec::new();
    if let Some(ref d) = schema.description {
        terms.push(d.clone());
    }
    for m in &schema.media {
        if let Some(cap) = m.caption() {
            terms.push(cap.to_string());
        }
    }
    for f in &schema.fields {
        terms.push(f.label().to_string());
        if let Some(desc) = f.description() {
            terms.push(desc.to_string());
        }
        for m in f.media() {
            if let Some(cap) = m.caption() {
                terms.push(cap.to_string());
            }
        }
    }
    Ok(PreparedContent {
        body_text: raw_body,
        payload: serde_json::to_value(&schema)?,
        rendered_html: None,
        fts_body: terms.join(" "),
    })
}

fn prepare_diff(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let diff_text = if !raw_body.trim().is_empty() {
        raw_body
    } else {
        raw_payload
            .get("diff")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    let doc = parse_unified_diff(&diff_text)?;
    let rendered = doc.render_html();
    Ok(PreparedContent {
        fts_body: diff_text.clone(),
        body_text: diff_text,
        payload: serde_json::to_value(&doc)?,
        rendered_html: Some(rendered),
    })
}

fn prepare_gallery(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let gallery: GalleryPayload = serde_json::from_value(raw_payload)?;
    gallery.validate()?;
    let terms: Vec<String> = gallery
        .items
        .iter()
        .map(|i| format!("{} {}", i.title, i.caption.as_deref().unwrap_or_default()))
        .collect();
    Ok(PreparedContent {
        body_text: raw_body,
        payload: serde_json::to_value(&gallery)?,
        rendered_html: None,
        fts_body: terms.join(" "),
    })
}

fn prepare_dashboard(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let dash: DashboardPayload = serde_json::from_value(raw_payload)?;
    dash.validate()?;
    let mut terms = vec![dash.title.clone()];
    terms.extend(dash.kpis.iter().map(|k| k.label.clone()));
    terms.extend(dash.tables.iter().map(|t| t.title.clone()));
    terms.extend(dash.series.iter().map(|s| s.title.clone()));
    Ok(PreparedContent {
        body_text: raw_body,
        payload: serde_json::to_value(&dash)?,
        rendered_html: None,
        fts_body: terms.join(" "),
    })
}

fn prepare_motion(
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let motion: MotionPayload = serde_json::from_value(raw_payload)?;
    motion.validate()?;
    let mut terms = vec![motion.title.clone()];
    terms.extend(motion.tracks.iter().map(|t| t.target.clone()));
    Ok(PreparedContent {
        body_text: raw_body,
        payload: serde_json::to_value(&motion)?,
        rendered_html: None,
        fts_body: terms.join(" "),
    })
}

fn prepare_card(
    artifact_id: &str,
    rev: u64,
    author: &str,
    input: &PublishArtifactInput,
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    let description = raw_payload
        .get("description")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| raw_body.clone());
    let tags: Vec<String> = raw_payload
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let meta = CardMetadata {
        id: artifact_id.to_string(),
        title: input.title.clone(),
        description: description.clone(),
        kind: ArtifactKind::Card,
        rev,
        author: author.to_string(),
        tags,
        private: input.policy.private,
    };
    meta.validate()?;
    let rendered = render_card_html(&meta);
    Ok(PreparedContent {
        body_text: raw_body,
        payload: serde_json::to_value(&meta)?,
        rendered_html: Some(rendered),
        fts_body: description,
    })
}

pub(super) fn scan_publish_input(
    input: &PublishArtifactInput,
) -> Result<Vec<ScanFinding>, ArtifactStoreError> {
    let scanner = PublishScanner::new(&input.custom_infra_patterns)?;
    let mut combined = String::new();
    combined.push_str(&input.title);
    combined.push('\n');
    if let Some(ref b) = input.body {
        combined.push_str(b);
        combined.push('\n');
    }
    if let Some(ref p) = input.payload {
        combined.push_str(&serde_json::to_string(p)?);
    }

    match scanner.evaluate(&combined, input.policy) {
        ScanDecision::Allow { warnings } => Ok(warnings),
        ScanDecision::Refuse { findings } => {
            let secret_blocked = findings.iter().any(|f| f.tier == FindingTier::Secret);
            Err(ArtifactStoreError::ScanRefused {
                secret_blocked,
                findings,
            })
        }
    }
}
