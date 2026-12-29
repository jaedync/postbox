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

use postbox_artifacts::bundle::{validate_paths, viewer_for, BundleFile, Viewer, INDEX_HTML};
use postbox_artifacts::content_hash_hex;
use postbox_core::Principal;

use super::types::{principal_identity, ArtifactStoreError, BundleInput, PublishArtifactInput};

#[cfg(test)]
thread_local! {
    static TEST_SCAN_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    static TEST_PREPARE_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(super) fn test_scan_and_prepare_counts() -> (u64, u64) {
    (
        TEST_SCAN_CALLS.with(std::cell::Cell::get),
        TEST_PREPARE_CALLS.with(std::cell::Cell::get),
    )
}

#[cfg(test)]
pub(super) fn reset_test_scan_and_prepare_counts() {
    TEST_SCAN_CALLS.with(|c| c.set(0));
    TEST_PREPARE_CALLS.with(|c| c.set(0));
}

pub(super) struct PreparedContent {
    pub(super) body_text: String,
    pub(super) payload: serde_json::Value,
    pub(super) rendered_html: Option<String>,
    pub(super) fts_body: String,
    /// File that opens first.
    pub(super) entry: Option<String>,
}

pub(super) struct FinalizedPayload {
    pub(super) payload_json: String,
    pub(super) content_hash: String,
}

/// Scanned, validated, and pre-rendered artifact publish payload computed outside
/// `state.store` and SQLite `BEGIN IMMEDIATE` (PB-M3).
pub struct PreparedPublish {
    pub(super) input: PublishArtifactInput,
    pub(super) bundle: BundleInput,
    pub(super) warnings: Vec<ScanFinding>,
    pub(super) prepared: PreparedContent,
    /// Pre-serialized payload and content hash for all non-`Card` kinds.
    /// `ArtifactKind::Card` embeds the authoritative `(artifact_id, rev)` and finalizes
    /// those fields inside `commit_prepared_publish` after `resolve_target_revision`.
    pub(super) finalized: Option<FinalizedPayload>,
}

pub(super) fn compute_content_hash(
    title: &str,
    body_text: &str,
    payload_json: &str,
    files: &[BundleFile],
) -> String {
    let mut hash_material = format!("{title}|{body_text}|{payload_json}");
    for file in files {
        hash_material.push_str(&format!("|{}\0{}", file.path, file.sha256));
    }
    content_hash_hex(hash_material.as_bytes())
}

/// Validate input, run `PublishScanner`, sanitize/render content, and compute the content hash
/// before acquiring `state.store` or opening SQLite `BEGIN IMMEDIATE` (PB-M3).
pub fn prepare_publish(
    input: PublishArtifactInput,
    bundle: BundleInput,
    principal: &Principal,
) -> Result<PreparedPublish, ArtifactStoreError> {
    let (author, _via) = principal_identity(principal)?;
    if input.title.trim().is_empty() || input.slug.trim().is_empty() {
        return Err(
            ArtifactError::Validation("slug and title must be non-empty".into()).into(),
        );
    }
    let warnings = scan_publish_input(&input, &bundle)?;
    if input.kind == ArtifactKind::Card {
        // Validate bundle constraints and card metadata before any transaction; defer only
        // stamping the authoritative `(artifact_id, rev)` until `commit_prepared_publish`.
        let validated = prepare_artifact_content("pending", 1, author, &input, &bundle)?;
        let raw_payload = input
            .payload
            .clone()
            .unwrap_or_else(|| serde_json::json!({}));
        return Ok(PreparedPublish {
            input,
            bundle,
            warnings,
            prepared: PreparedContent {
                body_text: validated.body_text,
                payload: raw_payload,
                rendered_html: None,
                fts_body: validated.fts_body,
                entry: validated.entry,
            },
            finalized: None,
        });
    }
    let prepared = prepare_artifact_content("", 1, author, &input, &bundle)?;
    let payload_json = serde_json::to_string(&prepared.payload)?;
    let content_hash = compute_content_hash(
        &input.title,
        &prepared.body_text,
        &payload_json,
        &bundle.files,
    );
    Ok(PreparedPublish {
        input,
        bundle,
        warnings,
        prepared,
        finalized: Some(FinalizedPayload {
            payload_json,
            content_hash,
        }),
    })
}

pub(super) fn finalize_card_content(
    artifact_id: &str,
    rev: u64,
    author: &str,
    input: &PublishArtifactInput,
    raw_body: String,
    raw_payload: serde_json::Value,
) -> Result<PreparedContent, ArtifactStoreError> {
    prepare_card(artifact_id, rev, author, input, raw_body, raw_payload)
}

pub(super) fn prepare_artifact_content(
    artifact_id: &str,
    rev: u64,
    author: &str,
    input: &PublishArtifactInput,
    bundle: &BundleInput,
) -> Result<PreparedContent, ArtifactStoreError> {
    #[cfg(test)]
    TEST_PREPARE_CALLS.with(|c| c.set(c.get() + 1));
    if !bundle.files.is_empty() && !input.kind.is_document() {
        return Err(ArtifactError::Validation(format!(
            "kind `{}` cannot have files; use markdown, html or files",
            input.kind.as_str()
        ))
        .into());
    }
    if bundle.files.is_empty() && bundle.entry.is_some() {
        return Err(ArtifactError::Validation("entry needs a list of files".into()).into());
    }
    if !bundle.files.is_empty() {
        validate_paths(bundle.files.iter().map(|file| file.path.as_str()))?;
    }
    let mut prepared = prepare_kind(artifact_id, rev, author, input, bundle)?;
    if !bundle.files.is_empty() {
        prepared.entry = resolve_revision_entry(input, bundle)?;
        for text in bundle.files.iter().map(|f| f.path.as_str()).chain([bundle.search_text.as_str()]) {
            prepared.fts_body.push('\n');
            prepared.fts_body.push_str(text);
        }
    }
    Ok(prepared)
}

/// The inline body is the entry when an HTML or Markdown revision has one.
fn resolve_revision_entry(
    input: &PublishArtifactInput,
    bundle: &BundleInput,
) -> Result<Option<String>, ArtifactError> {
    let paths: Vec<&str> = bundle.files.iter().map(|f| f.path.as_str()).collect();
    let entry = bundle.entry.as_deref();
    match input.kind {
        ArtifactKind::Html if input.visible_body().is_some() => {
            if paths.iter().any(|path| path.eq_ignore_ascii_case(INDEX_HTML)) {
                return Err(ArtifactError::Validation(
                    "body and the file index.html are both the page; send only one".into(),
                ));
            }
            if paths.iter().any(|path| {
                path.split_once('/').is_some_and(|(top, _)| top.eq_ignore_ascii_case(INDEX_HTML))
            }) {
                return Err(ArtifactError::Validation(
                    "an html body is served as index.html; no file may use index.html as a folder".into(),
                ));
            }
            if entry.is_some_and(|e| e != INDEX_HTML) {
                return Err(ArtifactError::Validation(
                    "an html body is served as index.html; remove entry or body".into(),
                ));
            }
            Ok(Some(INDEX_HTML.into()))
        }
        ArtifactKind::Html => {
            let resolved = postbox_artifacts::bundle::resolve_entry(entry, &paths)?;
            match resolved {
                Some(e) if viewer_for(&e) == Viewer::Page => Ok(Some(e)),
                _ => Err(ArtifactError::Validation(
                    "html artifact requires a body or an HTML entry file".into(),
                )),
            }
        }
        ArtifactKind::Markdown => {
            if entry.is_some() {
                return Err(ArtifactError::Validation(
                    "a markdown artifact opens its body; remove entry or use kind files".into(),
                ));
            }
            Ok(None)
        }
        _ => postbox_artifacts::bundle::resolve_entry(entry, &paths),
    }
}

fn prepare_kind(
    artifact_id: &str,
    rev: u64,
    author: &str,
    input: &PublishArtifactInput,
    bundle: &BundleInput,
) -> Result<PreparedContent, ArtifactStoreError> {
    let raw_body = input.body.clone().unwrap_or_default();
    let raw_payload = input
        .payload
        .clone()
        .unwrap_or_else(|| serde_json::json!({}));

    match input.kind {
        ArtifactKind::Markdown => prepare_markdown(raw_body, raw_payload),
        // Store no body here: `has_inline_page` reads its size.
        ArtifactKind::Html if input.visible_body().is_none() && !bundle.files.is_empty() => {
            Ok(prepare_files(String::new(), raw_payload, bundle))
        }
        ArtifactKind::Html => prepare_html(raw_body, raw_payload),
        ArtifactKind::Files => {
            if bundle.files.is_empty() {
                return Err(ArtifactError::Validation(
                    "files artifact requires at least one file".into(),
                )
                .into());
            }
            Ok(prepare_files(raw_body, raw_payload, bundle))
        }
        ArtifactKind::Form => prepare_form(raw_body, raw_payload),
        ArtifactKind::Diff => prepare_diff(raw_body, raw_payload),
        ArtifactKind::Gallery => prepare_gallery(raw_body, raw_payload),
        ArtifactKind::Dashboard => prepare_dashboard(raw_body, raw_payload),
        ArtifactKind::Motion => prepare_motion(raw_body, raw_payload),
        ArtifactKind::Card => prepare_card(artifact_id, rev, author, input, raw_body, raw_payload),
    }
}

/// The bytes are in the blob store. The rendered list is the view of an older
/// release after a rollback; this release builds its view from the files.
fn prepare_files(
    raw_body: String,
    raw_payload: serde_json::Value,
    bundle: &BundleInput,
) -> PreparedContent {
    let mut rendered = String::from("<ul>\n");
    for file in &bundle.files {
        rendered.push_str(&format!(
            "<li><code>{}</code> ({} bytes)</li>\n",
            postbox_artifacts::markdown::escape_html(&file.path),
            file.size
        ));
    }
    rendered.push_str("</ul>\n");
    PreparedContent {
        fts_body: raw_body.clone(),
        body_text: raw_body,
        payload: raw_payload,
        rendered_html: Some(rendered),
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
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
        entry: None,
    })
}

/// Recursively extract unescaped JSON keys, string values, and `key = "value"` pairs
/// so escaped quotes/newlines in JSON payloads cannot evade `PublishScanner` (PB-B06).
fn collect_json_scan_text(val: &serde_json::Value, out: &mut String) {
    match val {
        serde_json::Value::String(s) => {
            out.push('\n');
            out.push_str(s);
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_json_scan_text(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                out.push('\n');
                out.push_str(k);
                if let serde_json::Value::String(s) = v {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        out.push('\n');
                        out.push_str(k);
                        out.push_str(" = \"");
                        out.push_str(trimmed);
                        out.push('"');
                    }
                }
                collect_json_scan_text(v, out);
            }
        }
        _ => {}
    }
}

pub(super) fn scan_publish_input(
    input: &PublishArtifactInput,
    bundle: &BundleInput,
) -> Result<Vec<ScanFinding>, ArtifactStoreError> {
    #[cfg(test)]
    TEST_SCAN_CALLS.with(|c| c.set(c.get() + 1));
    // M-1: Reuse the pre-compiled scanner passed from intake so regex compilation never runs
    // under the global store write lock, even if the bounded regex LRU cache evicted entries.
    let compiled;
    let scanner: &PublishScanner = match bundle.scanner.as_deref() {
        Some(precompiled) => precompiled,
        None => {
            compiled = PublishScanner::new(&input.custom_infra_patterns)?;
            &compiled
        }
    };
    let mut combined = String::new();
    combined.push_str(&input.title);
    combined.push('\n');
    if let Some(ref b) = input.body {
        combined.push_str(b);
        combined.push('\n');
    }
    if let Some(ref p) = input.payload {
        collect_json_scan_text(p, &mut combined);
    }
    for file in &bundle.files {
        combined.push('\n');
        combined.push_str(&file.path);
    }

    match scanner.evaluate(&combined, input.policy) {
        ScanDecision::Allow { mut warnings } => {
            warnings.extend(bundle.warnings.iter().cloned());
            Ok(warnings)
        }
        ScanDecision::Refuse { findings } => {
            let secret_blocked = findings.iter().any(|f| f.tier == FindingTier::Secret);
            Err(ArtifactStoreError::ScanRefused {
                secret_blocked,
                findings,
            })
        }
    }
}
