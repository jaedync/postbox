//! HTTP API router for Postbox Artifacts, interactive forms, diff hunk reviews,
//! image gallery decisions, anchored inline comments, link-preview cards,
//! offline HTML export, FTS5 search, and Web Push subscriptions.

use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use postbox_artifacts::diff::{DiffDocument, HunkReviewAction};
use postbox_artifacts::form::{FormField, FormSchema};
use postbox_core::text::one_line;
use postbox_artifacts::gallery::{GalleryAction, GalleryPayload};
use postbox_artifacts::markdown::{escape_html, export_offline_html};
use postbox_artifacts::scanner::PublishPolicy;
use postbox_artifacts::structured::{render_card_html, render_card_svg, CardMetadata};
use postbox_artifacts::{AnchorKind, ArtifactError, ArtifactKind};
use postbox_core::{Command, DeliveryEvent, Principal, Target, ThreadState, TransitionError};
use postbox_store::artifacts::{
    AddCommentInput, ArtifactReadReceipt, ArtifactRecord, ArtifactStoreError, ArtifactWithRevision, InitialThreadPhase, PublishArtifactInput, ReviewHunkInput,
    StoredFormAnswer, SubmitAnswerInput,
};
use postbox_store::{
    form_consent, ActivityKind, ActivityStatus, FormConsent, NewActivity,
    StoreError,
};
use serde::Deserialize;

use crate::artifact_files::intake::{self, FileRef};
use crate::artifact_files::view::{full_view, records_with_views, ViewError};
use crate::events::{GateDecision, ResponseEventKind};
use crate::{now_secs, AppState, HubEvent};

pub(crate) type ApiError = (StatusCode, Json<serde_json::Value>);

pub(crate) fn err_json(status: StatusCode, msg: impl Into<String>) -> ApiError {
    (status, Json(serde_json::json!({ "error": msg.into() })))
}

pub(crate) fn map_artifact_err(err: ArtifactStoreError) -> ApiError {
    match err {
        ArtifactStoreError::Unauthorized => err_json(StatusCode::UNAUTHORIZED, err.to_string()),
        ArtifactStoreError::Forbidden(msg) => err_json(StatusCode::FORBIDDEN, msg),
        ArtifactStoreError::Artifact(ArtifactError::HumanAuthorityRequired(via)) => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": format!("human authority required; principal via `{via}` rejected"),
                "code": "human_authority_required",
                "via": via,
            })),
        ),
        ArtifactStoreError::Artifact(ArtifactError::RevConflict { expected, actual }) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": format!("stale server_rev: expected {expected}, current {actual}"),
                "code": "rev_conflict",
                "expected_rev": expected,
                "current_rev": actual,
                "server_rev": actual,
            })),
        ),
        ArtifactStoreError::ArtifactRevConflict { expected, actual } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": format!("stale artifact_rev: expected {expected}, current {actual}"),
                "code": "rev_conflict",
                "expected_artifact_rev": expected,
                "current_artifact_rev": actual,
                "artifact_rev": actual,
            })),
        ),
        ArtifactStoreError::MissingBlobs(ref missing) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({
                "error": format!("{err}; upload them with PUT /api/blobs/{{sha256}}, then publish again"),
                "code": "missing_blobs",
                "missing": missing,
            })),
        ),
        ArtifactStoreError::Trash(err) => err_json(StatusCode::CONFLICT, err.to_string()),
        ArtifactStoreError::ScanRefused {
            secret_blocked,
            findings,
        } => {
            let code = if secret_blocked {
                "secret_detected"
            } else {
                "private_infra_detected"
            };
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(serde_json::json!({
                    "error": "publish refused by security scanner",
                    "code": code,
                    "secret_blocked": secret_blocked,
                    "findings": findings,
                })),
            )
        }
        ArtifactStoreError::NotFound(_)
        | ArtifactStoreError::TargetNotFound(_, _)
        | ArtifactStoreError::SubscriptionNotFound(_) => {
            err_json(StatusCode::NOT_FOUND, err.to_string())
        }
        ArtifactStoreError::WrongKind(..)
        | ArtifactStoreError::Artifact(_)
        | ArtifactStoreError::Json(_) => err_json(StatusCode::BAD_REQUEST, err.to_string()),
        ArtifactStoreError::Sql(_) => {
            err_json(StatusCode::INTERNAL_SERVER_ERROR, "storage error")
        }
    }
}

pub(crate) fn map_view_err(err: ViewError) -> ApiError {
    match err {
        ViewError::Store(err) => map_artifact_err(err),
        ViewError::Key(err) => {
            tracing::error!(error = %err, "cannot sign artifact links");
            err_json(StatusCode::INTERNAL_SERVER_ERROR, "the hub cannot sign artifact links; see its log")
        }
    }
}

pub(crate) fn auth_principal(state: &AppState, headers: &HeaderMap) -> Result<Principal, ApiError> {
    auth_principal_with(state, headers, None)
}

pub(crate) fn auth_principal_with(
    state: &AppState,
    headers: &HeaderMap,
    cached: Option<&crate::federation::AuthContext>,
) -> Result<Principal, ApiError> {
    let auth = state
        .federation
        .resolve_auth_with(&state.store, headers, cached)
        .map_err(|_| err_json(StatusCode::UNAUTHORIZED, "invalid or revoked token"))?;
    match auth {
        crate::federation::AuthContext::Public => Ok(Principal::Public),
        crate::federation::AuthContext::Scoped {
            scope: crate::federation::TokenScope::Human,
            principal_id,
            ..
        } => Ok(Principal::Human { id: principal_id }),
        crate::federation::AuthContext::Scoped { principal_id, .. } => {
            Ok(Principal::Agent { id: principal_id })
        }
    }
}

pub(crate) fn lock_store(state: &AppState) -> Result<std::sync::MutexGuard<'_, postbox_store::Store>, ApiError> {
    state
        .store
        .lock()
        .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "lock poisoned"))
}

/// A caller without a token sees the token of an artifact, as before, and not the name of the session.
pub(crate) fn hide_session(principal: &Principal, artifact: &mut ArtifactRecord) {
    if matches!(principal, Principal::Public) {
        artifact.author_handle.clear();
    }
}

/// `401` and not `403`: the caller has no session yet. A browser then asks for a LAN session or shows
/// the sign-in screen, and opens the link after that.
fn check_private_access(private: bool, principal: &Principal) -> Result<(), ApiError> {
    if private && matches!(principal, Principal::Public) {
        return Err(err_json(
            StatusCode::UNAUTHORIZED,
            "private artifact requires authentication",
        ));
    }
    Ok(())
}

fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "artifact".to_string()
    } else {
        trimmed
    }
}

fn default_private_true() -> bool {
    true
}

#[derive(Deserialize)]
pub(crate) struct PublishArtifactBody {
    artifact_id: Option<String>,
    slug: Option<String>,
    title: String,
    kind: ArtifactKind,
    body: Option<String>,
    payload: Option<serde_json::Value>,
    thread_id: Option<String>,
    #[serde(default)]
    create_thread: bool,
    thread_slug: Option<String>,
    #[serde(default)]
    initial_phase: InitialThreadPhase,
    #[serde(default = "default_private_true")]
    private: bool,
    #[serde(default)]
    allow_infra: bool,
    #[serde(default)]
    custom_infra_patterns: Vec<String>,
    #[serde(default)]
    #[allow(dead_code)]
    expires_secs: Option<u64>,
    /// Files in the blob store, for the kinds files, html and markdown.
    #[serde(default)]
    files: Vec<FileRef>,
    entry: Option<String>,
}

#[derive(Deserialize)]
struct ListArtifactsQuery {
    kind: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
    /// Only the artifacts linked to this thread: its attachments.
    thread_id: Option<String>,
}

#[derive(Deserialize)]
struct GetArtifactQuery {
    rev: Option<u64>,
    page: Option<usize>,
    page_size: Option<usize>,
}

#[derive(Deserialize)]
struct CreateCommentBody {
    anchor_kind: AnchorKind,
    anchor_target: String,
    body: String,
    #[serde(default)]
    allow_infra: bool,
}

#[derive(Deserialize)]
struct ListCommentsQuery {
    anchor_kind: Option<String>,
    anchor_target: Option<String>,
}

#[derive(Deserialize)]
struct HunkReviewBody {
    action: HunkReviewAction,
    note: Option<String>,
    #[serde(default, alias = "expected_artifact_rev")]
    artifact_rev: Option<u64>,
}

#[derive(Deserialize)]
struct GalleryDecideBody {
    action: GalleryAction,
    #[serde(default, alias = "expected_artifact_rev")]
    artifact_rev: Option<u64>,
}

#[derive(Deserialize)]
struct CardQuery {
    format: Option<String>,
}

async fn publish_artifact(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    Json(body): Json<PublishArtifactBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    publish_with_auth(&state, &headers, cached.as_ref(), body).await
}

pub(crate) async fn publish(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    body: PublishArtifactBody,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    publish_with_auth(state, headers, None, body).await
}

async fn publish_with_auth(
    state: &Arc<AppState>,
    headers: &HeaderMap,
    cached: Option<&crate::federation::AuthContext>,
    body: PublishArtifactBody,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let principal = auth_principal_with(state, headers, cached)?;
    let effective = crate::forum_api::effective_message_principal(&principal, headers);
    let preferred_name = crate::extract_preferred_name(headers, None);
    let policy = PublishPolicy {
        private: body.private,
        allow_infra: body.allow_infra,
    };
    let (bundle, pins) =
        intake::prepare(state, body.files, body.entry, policy, &body.custom_infra_patterns).await?;
    let slug = body.slug.unwrap_or_else(|| slugify(&body.title));
    let create_thread = body.create_thread;
    let initial_phase = body.initial_phase;
    let had_thread_id = body.thread_id.is_some();
    let had_artifact_id = body.artifact_id.is_some();
    let had_files = !bundle.files.is_empty();
    let input = PublishArtifactInput {
        artifact_id: body.artifact_id,
        slug,
        title: body.title,
        kind: body.kind,
        body: body.body,
        payload: body.payload,
        thread_id: body.thread_id,
        create_thread,
        thread_slug: body.thread_slug,
        initial_phase,
        policy,
        custom_infra_patterns: body.custom_infra_patterns,
    };
    // Run regex scanning, HTML/Markdown sanitization, schema validation, and hashing off
    // Tokio worker threads before acquiring `state.store` or `BEGIN IMMEDIATE` (PB-M3).
    let principal_for_prep = principal.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        postbox_store::artifacts::prepare_publish(input, bundle, &principal_for_prep)
    })
    .await
    .map_err(|e| {
        tracing::error!(error = %e, "publish preparation stopped");
        err_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "the hub cannot prepare this artifact",
        )
    })?
    .map_err(map_artifact_err)?;

    let at = now_secs();
    let state_c = Arc::clone(state);
    let principal_c = principal.clone();
    let effective_c = effective.clone();
    let (mut res, activity_handle, event_seq) =
        tokio::task::spawn_blocking(move || -> Result<_, ApiError> {
            let mut store = lock_store(&state_c)?;
            let session = match (&principal_c, &effective_c) {
                (Principal::Agent { id: token }, Principal::Agent { id }) if id != token => {
                    Some(id.as_str())
                }
                _ => None,
            };
            let mut res = store
                .commit_prepared_publish(prepared, &principal_c, session, at)
                .map_err(map_artifact_err)?;
            // This transaction can outlive the HTTP future that started it.
            drop(pins);
            if let (Some(key), Some(name)) = (session, &preferred_name) {
                // The artifact exists now. An error here would make the client publish it again.
                match store.upsert_agent_handle(key, Some(name), at) {
                    Ok(_) => {
                        res.artifact.author_handle = store
                            .artifact_author_handle(&res.artifact.id)
                            .map_err(map_artifact_err)?;
                    }
                    Err(err) => {
                        tracing::warn!(error = %err, "could not store the name of a session")
                    }
                }
            }
            if res.artifact.kind == ArtifactKind::Form
                && res.artifact.thread_id.is_some()
                && let Some(push) = state_c.push.as_ref()
            {
                push.notify(&state_c, &mut store, crate::push::Trigger::Form(&res.artifact));
            }
            let activity_handle = if let Principal::Agent { ref id } = effective_c {
                let _ = store.record_principal_activity(id, at);
                store.lookup_handle(id).ok().flatten()
            } else {
                None
            };
            // A reader can answer as soon as we release the store. Sampling the
            // head after notification could exclude that answer from replay.
            Ok((res, activity_handle, state_c.event_journal.head_seq()))
        })
        .await
        .map_err(|e| {
            tracing::error!(error = %e, "publish commit stopped");
            err_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                "the hub cannot save this artifact",
            )
        })??;

    if let (1, Some(thread_id)) = (res.artifact.current_rev, &res.artifact.thread_id) {
        state.notify_post(&principal, thread_id);
    }
    // Build document views (including Markdown file-link rendering) after releasing `state.store`.
    let needs_view =
        res.artifact.kind.is_document() && (had_files || res.artifact.kind == ArtifactKind::Html);
    let view = if needs_view {
        let state_c = Arc::clone(state);
        let mut fetched = ArtifactWithRevision {
            artifact: res.artifact,
            revision: res.revision,
        };
        let (fetched, view) = state
            .run_read(
                |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
                move |store| {
                    let view = full_view(&state_c, store, &mut fetched).map_err(map_view_err)?;
                    Ok((fetched, view))
                },
            )
            .await?;
        (res.artifact, res.revision) = (fetched.artifact, fetched.revision);
        view
    } else {
        None
    };
    if create_thread
        && !had_thread_id
        && !had_artifact_id
        && let Some(ref tid) = res.artifact.thread_id
    {
        let _ = state.events.send(HubEvent {
            kind: "thread_created".into(),
            thread_id: Some(tid.clone()),
            phase: Some(initial_phase.as_str().into()),
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }
    if matches!(effective, Principal::Agent { .. }) {
        state.broadcast_peer_activity_for(res.artifact.thread_id.clone(), activity_handle, at);
        if had_artifact_id && let Some(tid) = &res.artifact.thread_id {
            notify_thread_changed(state, tid.clone(), at);
        }
    } else if (had_artifact_id || had_thread_id) && let Some(tid) = &res.artifact.thread_id {
        notify_thread_changed(state, tid.clone(), at);
    }
    if res.artifact.thread_id.is_none() {
        // A screen can show an artifact without a thread. No other event tells it to look again.
        let _ = state.events.send(HubEvent {
            kind: "artifact_updated".into(),
            thread_id: None,
            phase: None,
            actor_handle: None,
            deliveries: Vec::new(),
            at,
        });
    }
    let mut out = serde_json::to_value(res).unwrap_or_default();
    if let Some(obj) = out.as_object_mut() {
        obj.insert("event_seq".into(), serde_json::json!(event_seq));
        if let Some(view) = view {
            obj.insert("view".into(), serde_json::json!(view));
        }
    }
    Ok((StatusCode::CREATED, Json(out)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ArtifactReadBody {
    artifact_rev: u64,
}

async fn mark_artifact_read(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<ArtifactReadBody>,
) -> Result<Json<ArtifactReadReceipt>, ApiError> {
    let principal = auth_principal(&state, &headers)?;
    let (receipt, changed_thread) = lock_store(&state)?
        .mark_artifact_read(&id, body.artifact_rev, &principal)
        .map_err(map_artifact_err)?;
    if let Some(tid) = changed_thread {
        notify_thread_changed(&state, tid, now_secs());
    }
    Ok(Json(receipt))
}

// Other devices reload their own summaries. Never broadcast a personal marker.
pub(crate) fn notify_thread_changed(state: &AppState, thread_id: String, at: u64) {
    let event = HubEvent {
        kind: "thread_updated".into(),
        thread_id: Some(thread_id),
        phase: None,
        actor_handle: None,
        deliveries: Vec::new(),
        at,
    };
    if state.events.send(event).is_err() {
        tracing::debug!("no active event subscribers");
    }
}

async fn list_artifacts(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    Query(q): Query<ListArtifactsQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let include_private = !matches!(principal, Principal::Public);
    let limit = q.limit.unwrap_or(50).min(200);
    let offset = q.offset.unwrap_or(0);
    // Validate FTS5 queries before acquiring a ReadPool connection so malformed or abusive
    // queries fail fast with HTTP 400 without touching SQLite.
    let thread_filter_pre = q.thread_id.as_deref().map(str::trim).filter(|t| !t.is_empty());
    if let Some(ref query) = q.q
        && !query.trim().is_empty()
    {
        if thread_filter_pre.is_some() {
            return Err(err_json(
                StatusCode::BAD_REQUEST,
                "q and thread_id cannot be combined".to_string(),
            ));
        }
        postbox_store::validate_fts5_artifact_query(query)
            .map_err(|e| map_artifact_err(e.into()))?;
    }
    let state_c = Arc::clone(&state);
    let out = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let thread_filter = q.thread_id.as_deref().map(str::trim).filter(|t| !t.is_empty());

                if let Some(ref query) = q.q
                    && !query.trim().is_empty()
                {
                    if thread_filter.is_some() {
                        return Err(err_json(
                            StatusCode::BAD_REQUEST,
                            "q and thread_id cannot be combined".to_string(),
                        ));
                    }
                    let (hits, has_more) = store
                        .search_artifacts_page(query, include_private, limit, offset)
                        .map_err(map_artifact_err)?;
                    let next_offset = if has_more {
                        offset.checked_add(hits.len())
                    } else {
                        None
                    };
                    return Ok(serde_json::json!({
                        "hits": hits,
                        "has_more": has_more,
                        "next_offset": next_offset,
                    }));
                }

                let kind = match q.kind.as_deref() {
                    Some(raw) => Some(ArtifactKind::parse(raw).map_err(|e| map_artifact_err(e.into()))?),
                    None => None,
                };
                if let Some(thread_id) = thread_filter {
                    let (mut items, has_more) = store
                        .list_thread_artifacts_page(thread_id, kind, include_private, limit, offset)
                        .map_err(map_artifact_err)?;
                    items.iter_mut().for_each(|item| hide_session(&principal, item));
                    let next_offset = if has_more {
                        offset.checked_add(items.len())
                    } else {
                        None
                    };
                    let items = records_with_views(&state_c, store, items).map_err(map_view_err)?;
                    return Ok(serde_json::json!({
                        "artifacts": items,
                        "has_more": has_more,
                        "next_offset": next_offset,
                    }));
                }
                let (mut items, has_more) = store
                    .list_artifacts_page(kind, include_private, limit, offset)
                    .map_err(map_artifact_err)?;
                items.iter_mut().for_each(|item| hide_session(&principal, item));
                let next_offset = if has_more {
                    offset.checked_add(items.len())
                } else {
                    None
                };
                let items = records_with_views(&state_c, store, items).map_err(map_view_err)?;
                Ok(serde_json::json!({
                    "artifacts": items,
                    "has_more": has_more,
                    "next_offset": next_offset,
                }))
            },
        )
        .await?;
    Ok(Json(out))
}

async fn get_artifact(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<GetArtifactQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let state_c = Arc::clone(&state);
    let out = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let mut fetched = store.get_artifact(&id, q.rev).map_err(map_artifact_err)?;
                check_private_access(fetched.artifact.private || fetched.revision.private, &principal)?;
                hide_session(&principal, &mut fetched.artifact);

                let mut extra = serde_json::Map::new();
                if let Some(view) = full_view(&state_c, store, &mut fetched).map_err(map_view_err)? {
                    extra.insert("view".into(), serde_json::json!(view));
                }
                if let Principal::Human { id: viewer } = &principal
                    && fetched.artifact.kind != ArtifactKind::Form
                    && fetched.revision.rev == fetched.artifact.current_rev
                {
                    let unread = store
                        .artifact_unread_for(viewer, &id, fetched.revision.rev)
                        .map_err(map_artifact_err)?;
                    extra.insert("artifact_unread".into(), unread.into());
                }
                match fetched.artifact.kind {
                    ArtifactKind::Diff => {
                        let reviews = store
                            .list_hunk_reviews(&id, fetched.revision.rev)
                            .map_err(map_artifact_err)?;
                        if let Ok(mut doc) =
                            serde_json::from_value::<DiffDocument>(fetched.revision.payload.clone())
                        {
                            for file in &mut doc.files {
                                for hunk in &mut file.hunks {
                                    if let Some(r) = reviews.get(&hunk.id) {
                                        hunk.review_state = r.state;
                                    }
                                }
                            }
                            fetched.revision.payload =
                                serde_json::to_value(&doc).unwrap_or(fetched.revision.payload);
                        }
                        extra.insert(
                            "hunk_reviews".into(),
                            serde_json::to_value(reviews).unwrap_or_default(),
                        );
                    }
                    ArtifactKind::Gallery => {
                        let decisions = store
                            .list_gallery_decisions(&id, fetched.revision.rev)
                            .map_err(map_artifact_err)?;
                        if let Ok(mut gallery) =
                            serde_json::from_value::<GalleryPayload>(fetched.revision.payload.clone())
                        {
                            for item in &mut gallery.items {
                                if let Some(d) = decisions.get(&item.id) {
                                    item.decision = d.decision;
                                }
                            }
                            let page_view = gallery.paginate(q.page.unwrap_or(1), q.page_size);
                            fetched.revision.payload =
                                serde_json::to_value(&gallery).unwrap_or(fetched.revision.payload);
                            extra.insert(
                                "gallery_page".into(),
                                serde_json::to_value(page_view).unwrap_or_default(),
                            );
                        }
                    }
                    _ => {}
                }

                let mut out = serde_json::to_value(&fetched).unwrap_or_default();
                if let Some(obj) = out.as_object_mut() {
                    for (k, v) in extra {
                        obj.insert(k, v);
                    }
                }
                Ok(out)
            },
        )
        .await?;
    Ok(Json(out))
}

async fn list_revisions(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let out = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let meta = store.get_artifact(&id, None).map_err(map_artifact_err)?;
                check_private_access(meta.artifact.private || meta.revision.private, &principal)?;
                let mut revisions = store
                    .list_artifact_revisions(&id)
                    .map_err(map_artifact_err)?;
                if matches!(principal, Principal::Public) {
                    revisions.retain(|r| !r.private);
                }
                Ok(serde_json::json!({
                    "artifact_id": id,
                    "current_rev": meta.artifact.current_rev,
                    "revisions": revisions,
                }))
            },
        )
        .await?;
    Ok(Json(out))
}

async fn export_artifact(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<GetArtifactQuery>,
) -> Result<Response, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let (filename, doc) = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let fetched = store.get_artifact(&id, q.rev).map_err(map_artifact_err)?;
                check_private_access(fetched.artifact.private || fetched.revision.private, &principal)?;

                let body_html = match fetched.revision.rendered_html {
                    Some(ref html) => html.clone(),
                    None if fetched.revision.kind.is_document() => {
                        return Err(err_json(
                            StatusCode::BAD_REQUEST,
                            "this artifact has files; download them from the path ~download below view.base_url",
                        ));
                    }
                    None => {
                        let pretty = serde_json::to_string_pretty(&fetched.revision.payload)
                            .unwrap_or_default();
                        format!("<pre><code>{}</code></pre>", escape_html(&pretty))
                    }
                };
                let doc = export_offline_html(&fetched.artifact.title, fetched.artifact.kind, &body_html);
                let safe_slug: String = fetched
                    .artifact
                    .slug
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect();
                let filename = format!("{}-rev{}.html", safe_slug, fetched.revision.rev);
                Ok((filename, doc))
            },
        )
        .await?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::X_FRAME_OPTIONS, "DENY".to_string()),
            (header::REFERRER_POLICY, "no-referrer".to_string()),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'".to_string(),
            ),
        ],
        doc,
    )
        .into_response())
}

fn format_answer_value(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::Null => "(none)".to_string(),
        serde_json::Value::Bool(b) => b.to_string(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Array(items) => items
            .iter()
            .map(format_answer_value)
            .collect::<Vec<_>>()
            .join(", "),
        serde_json::Value::Object(_) => val.to_string(),
    }
}

fn format_form_answer_summary(
    title: &str,
    payload: &serde_json::Value,
    stored: &StoredFormAnswer,
) -> String {
    let answers = &stored.answers;
    // The agent wrote the questions and the options, and this message is one of the person.
    let mut lines = vec![format!("Submitted answers for \"{}\":", one_line(title))];
    let mut emitted = std::collections::HashSet::new();

    if let Ok(schema) = serde_json::from_value::<FormSchema>(payload.clone()) {
        for field in &schema.fields {
            if let Some(val) = answers.get(field.id()) {
                let value = format_answer_value(val);
                let value = if matches!(field, FormField::Text { .. }) { value } else { one_line(&value) };
                lines.push(format!("- {}: {value}", one_line(field.label())));
                emitted.insert(field.id().to_string());
            }
        }
    }
    for (key, val) in answers {
        if !emitted.contains(key) {
            lines.push(format!("- {}: {}", one_line(key), one_line(&format_answer_value(val))));
        }
    }
    if !stored.unanswered.is_empty() {
        lines.push(format!("Unanswered: {}", one_line(&stored.unanswered.join(", "))));
    }
    if let Some(feedback) = &stored.feedback {
        lines.push(format!("Feedback: {feedback}"));
    }
    lines.join("\n")
}

struct ThreadFormCompletion {
    thread: serde_json::Value,
    thread_id: String,
    phase: String,
    deliveries: Vec<DeliveryEvent>,
    state_changed: bool,
}

async fn post_answers(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<SubmitAnswerInput>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let at = now_secs();
    // Consent needs a revision binding: the client must name the revision it showed.
    let rev_bound = body.expected_artifact_rev.is_some();
    let state_c = Arc::clone(&state);
    let ((stored, gate_decision, completion), events) = tokio::task::spawn_blocking(move || {
        state_c
            .event_journal
            .commit_with_events(at, move |store| {
                let mut gate_decision = GateDecision::Unchanged;
                let stored = store
                    .submit_form_response(&id, body, &principal, at)
                    .map_err(map_artifact_err)?;
                let fetched = store.get_artifact(&id, None).map_err(map_artifact_err)?;
                let thread_id = fetched.artifact.thread_id;
                let consent = match form_consent(&fetched.revision.payload, &stored.answers) {
                    FormConsent::Approved if !stored.unanswered.is_empty() => {
                        FormConsent::NoConsent
                    }
                    decision => decision,
                };
                let mut completion = None;
                let before = match thread_id.as_deref() {
                    Some(tid) if matches!(principal, Principal::Human { .. }) => {
                        match store.get_thread(tid) {
                            Ok(thread) => Some(thread),
                            Err(StoreError::ThreadNotFound(_)) => {
                                if consent != FormConsent::Approved && store
                                    .revoke_trashed_form_approval(tid, &stored, &principal, at)
                                    .map_err(|e| err_json(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
                                {
                                    gate_decision = GateDecision::Withdrawn;
                                }
                                None
                            }
                            Err(e) => {
                                return Err(err_json(
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    e.to_string(),
                                ))
                            }
                        }
                    }
                    _ => None,
                };
                if let Some(before_thread) = before
                    && let Some(ref tid) = thread_id
                {
                    let title = fetched.artifact.title.as_str();
                    let payload = &fetched.revision.payload;
                    let internal =
                        |e: StoreError| err_json(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
                    // An answer decides the pending gate only when it is in the gate's scope: the
                    // newest live form of the thread, at a version that had no human answer before
                    // the gate opened. Consent requires a complete, revision-bound answer with
                    // `true` on every confirm field. Every other in-scope answer closes the gate as a
                    // plain answer or a decline. Out-of-scope answers leave the gate pending.
                    let gate_pending = before_thread.record.approval.pending;
                    let in_scope = store
                        .answer_in_gate_scope(
                            tid,
                            &stored.artifact_id,
                            stored.artifact_rev,
                            stored.id,
                        )
                        .map_err(internal)?;
                    let was_inbox = matches!(before_thread.record.state, ThreadState::Inbox);
                    let mut deliveries = Vec::new();
                    let mut state_changed = false;

                    if gate_pending && in_scope {
                        let explicit_consent = rev_bound && consent == FormConsent::Approved;
                        let gate_cmd = if explicit_consent {
                            Command::HumanApprove {
                                principal: principal.clone(),
                            }
                        } else {
                            Command::HumanAnswer {
                                principal: principal.clone(),
                            }
                        };
                        match store.apply_command(tid, &gate_cmd, &principal, at) {
                            Ok(out) => {
                                state_changed = true;
                                gate_decision = match consent {
                                    FormConsent::Approved if rev_bound => GateDecision::Approved,
                                    FormConsent::Declined => GateDecision::Declined,
                                    _ => GateDecision::Answered,
                                };
                                deliveries.extend(out.deliveries);
                                if explicit_consent {
                                    store
                                        .record_approval_scope(
                                            tid,
                                            &stored.artifact_id,
                                            stored.artifact_rev,
                                        )
                                        .map_err(internal)?;
                                }
                            }
                            Err(StoreError::Transition(TransitionError::InvalidState)) => {}
                            Err(e) => return Err(internal(e)),
                        }
                    } else if !gate_pending
                        && before_thread.record.approval.approved_by.is_some()
                        && consent != FormConsent::Approved
                        && store.approval_scope(tid).map_err(internal)?
                            == Some((stored.artifact_id.clone(), stored.artifact_rev))
                    {
                        // A later answer on the approved form version that is not explicit consent
                        // withdraws the earlier consent.
                        match store.apply_command(
                            tid,
                            &Command::HumanRevoke {
                                principal: principal.clone(),
                            },
                            &principal,
                            at,
                        ) {
                            Ok(out) => {
                                state_changed = true;
                                gate_decision = GateDecision::Withdrawn;
                                deliveries.extend(out.deliveries);
                            }
                            Err(StoreError::Transition(TransitionError::InvalidState)) => {}
                            Err(e) => return Err(internal(e)),
                        }
                    }
                    // Out of inbox only when the gate closed, or when no gate was pending.
                    let reopen = if gate_pending {
                        gate_decision != GateDecision::Unchanged
                    } else {
                        was_inbox
                            && before_thread
                                .delivery
                                .as_ref()
                                .is_none_or(|d| d.artifact_id == id)
                    };

                    if reopen {
                        match store.apply_command(
                            tid,
                            &Command::HumanHandoff {
                                principal: principal.clone(),
                                next_target: Target::Any,
                            },
                            &principal,
                            at,
                        ) {
                            Ok(out) => {
                                state_changed = true;
                                deliveries.extend(out.deliveries);
                            }
                            Err(StoreError::Transition(TransitionError::InvalidState)) => {}
                            Err(e) => {
                                return Err(err_json(
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    e.to_string(),
                                ));
                            }
                        }
                    }

                    let summary_body = format_form_answer_summary(title, payload, &stored);
                    if let Err(e) =
                        store.append_message(tid, &principal, "form_answer", &summary_body, at)
                        && !matches!(e, StoreError::ThreadNotFound(_))
                    {
                        return Err(err_json(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
                    }
                    if let Err(err) = store.record_activity(NewActivity {
                        kind: ActivityKind::FormAnswered,
                        correlation_id: Some(stored.artifact_id.clone()),
                        from_peer: stored.principal_id.clone(),
                        from_handle: "you".to_string(),
                        to_peer: None,
                        to_handle: None,
                        thread_id: Some(tid.clone()),
                        thread_title: Some(before_thread.title.clone()),
                        body: summary_body,
                        status: ActivityStatus::Sent,
                        latency_ms: None,
                        created_at: at,
                    }) {
                        tracing::warn!(error = %err, "could not record form activity");
                    }

                    // Return the committed state with the answer. A saved answer does not
                    // necessarily close the current gate (for example, an old form edit).
                    let thread = serde_json::to_value(store.get_thread(tid).map_err(internal)?)
                        .map_err(|_| {
                            err_json(StatusCode::INTERNAL_SERVER_ERROR, "thread encoding failed")
                        })?;
                    let phase = thread["record"]["state"]["phase"]
                        .as_str()
                        .ok_or_else(|| {
                            err_json(StatusCode::INTERNAL_SERVER_ERROR, "missing thread phase")
                        })?
                        .to_owned();

                    completion = Some(ThreadFormCompletion {
                        thread,
                        thread_id: tid.clone(),
                        phase,
                        deliveries,
                        state_changed,
                    });
                }

                // Publish FormAnswered FIRST so `/api/wait` on artifact_id or thread_id matches cleanly.
                let actor = stored.principal_id.clone();
                let mut kinds = Vec::with_capacity(2);
                kinds.push(ResponseEventKind::form_answered(
                    stored.clone(),
                    thread_id,
                    gate_decision,
                ));
                if let Some(ref comp) = completion
                    && comp.state_changed
                {
                    kinds.push(ResponseEventKind::ThreadStateChanged {
                        thread_id: comp.thread_id.clone(),
                        phase: comp.phase.clone(),
                        actor: Some(actor),
                        deliveries: comp.deliveries.clone(),
                    });
                }
                Ok(((stored, gate_decision, completion), kinds))
            })
            .map_err(|e| err_json(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    })
    .await
    .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "blocking write task failed"))??;

    let mut out = serde_json::to_value(&stored)
        .map_err(|_| err_json(StatusCode::INTERNAL_SERVER_ERROR, "answer encoding failed"))?;
    let ev_seq = events
        .first()
        .map(|ev| ev.seq)
        .unwrap_or_else(|| state.event_journal.head_seq());
    out["event_seq"] = serde_json::json!(ev_seq);
    out["gate_decision"] = serde_json::json!(gate_decision);
    if let Some(comp) = completion {
        out["delivery"] = comp.thread["delivery"].clone();
        out["thread"] = comp.thread;
        let _ = state.events.send(HubEvent {
            kind: "thread_updated".into(),
            thread_id: Some(comp.thread_id.clone()),
            phase: Some(comp.phase),
            actor_handle: None,
            deliveries: comp.deliveries,
            at,
        });
        state.broadcast_peer_activity(Some(comp.thread_id), at);
    }

    Ok(Json(out))
}

async fn get_answers(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let env = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let meta = store.get_artifact_meta(&id).map_err(map_artifact_err)?;
                check_private_access(meta.artifact.private || meta.revision_private, &principal)?;
                let include_private = !matches!(principal, Principal::Public);
                store
                    .list_form_answers(&id, include_private)
                    .map_err(map_artifact_err)
            },
        )
        .await?;
    Ok(Json(serde_json::to_value(env).unwrap_or_default()))
}

async fn post_comment(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<CreateCommentBody>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let at = now_secs();
    let (stored, thread_id) = {
        let mut store = lock_store(&state)?;
        let stored = store
            .add_artifact_comment(
                AddCommentInput {
                    artifact_id: &id,
                    anchor_kind: body.anchor_kind,
                    anchor_target: &body.anchor_target,
                    body: &body.body,
                    allow_infra: body.allow_infra,
                },
                &principal,
                at,
            )
            .map_err(map_artifact_err)?;
        let thread_id = store
            .get_artifact_meta(&id)
            .ok()
            .and_then(|a| a.artifact.thread_id);
        (stored, thread_id)
    };
    state.event_journal.publish(
        ResponseEventKind::ArtifactReviewed {
            artifact_id: stored.artifact_id.clone(),
            thread_id,
            action: "comment_added".into(),
            via: stored.via.clone(),
            actor: stored.author.clone(),
            summary: format!("comment on {}: {}", one_line(&stored.anchor_target), stored.body),
        },
        at,
    );
    Ok((
        StatusCode::CREATED,
        Json(serde_json::to_value(stored).unwrap_or_default()),
    ))
}

async fn get_comments(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<ListCommentsQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let kind = match q.anchor_kind.as_deref() {
        Some(raw) => Some(AnchorKind::parse(raw).map_err(|e| map_artifact_err(e.into()))?),
        None => None,
    };
    let anchor_target = q.anchor_target;
    let out = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let meta = store.get_artifact_meta(&id).map_err(map_artifact_err)?;
                check_private_access(meta.artifact.private || meta.revision_private, &principal)?;
                let include_private = !matches!(principal, Principal::Public);
                let comments = store
                    .list_artifact_comments(&id, kind, anchor_target.as_deref(), include_private)
                    .map_err(map_artifact_err)?;
                Ok(serde_json::json!({
                    "artifact_id": id,
                    "comments": comments,
                }))
            },
        )
        .await?;
    Ok(Json(out))
}

async fn post_hunk_review(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath((id, hunk_id)): AxumPath<(String, String)>,
    Json(body): Json<HunkReviewBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let at = now_secs();
    let (res, thread_id) = {
        let mut store = lock_store(&state)?;
        let res = store
            .review_diff_hunk(
                ReviewHunkInput {
                    artifact_id: &id,
                    hunk_id: &hunk_id,
                    action: body.action,
                    note: body.note,
                    expected_artifact_rev: body.artifact_rev,
                },
                &principal,
                at,
            )
            .map_err(map_artifact_err)?;
        let thread_id = store
            .get_artifact_meta(&id)
            .ok()
            .and_then(|a| a.artifact.thread_id);
        (res, thread_id)
    };
    state.event_journal.publish(
        ResponseEventKind::ArtifactReviewed {
            artifact_id: res.artifact_id.clone(),
            thread_id,
            action: "hunk_reviewed".into(),
            via: res.via.clone(),
            actor: res.principal_id.clone(),
            summary: format!("hunk {} {:?}", one_line(&res.hunk_id), res.state),
        },
        at,
    );
    Ok(Json(serde_json::to_value(res).unwrap_or_default()))
}

async fn post_gallery_decide(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath((id, item_id)): AxumPath<(String, String)>,
    Json(body): Json<GalleryDecideBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let at = now_secs();
    let (res, thread_id) = {
        let mut store = lock_store(&state)?;
        let res = store
            .decide_gallery_item(
                &id,
                &item_id,
                body.action,
                body.artifact_rev,
                &principal,
                at,
            )
            .map_err(map_artifact_err)?;
        let thread_id = store
            .get_artifact_meta(&id)
            .ok()
            .and_then(|a| a.artifact.thread_id);
        (res, thread_id)
    };
    state.event_journal.publish(
        ResponseEventKind::ArtifactReviewed {
            artifact_id: res.artifact_id.clone(),
            thread_id,
            action: "gallery_decided".into(),
            via: res.via.clone(),
            actor: res.principal_id.clone(),
            summary: format!("item {} {:?}", one_line(&res.item_id), res.decision),
        },
        at,
    );
    Ok(Json(serde_json::to_value(res).unwrap_or_default()))
}

#[derive(Clone, Copy)]
enum CardFormat {
    Svg,
    Html,
    Json,
}

impl CardFormat {
    fn parse(raw: Option<&str>) -> Result<Self, ApiError> {
        match raw.unwrap_or("svg") {
            "svg" => Ok(Self::Svg),
            "html" => Ok(Self::Html),
            "json" => Ok(Self::Json),
            other => Err(err_json(
                StatusCode::BAD_REQUEST,
                format!("unsupported card format `{other}`"),
            )),
        }
    }
}

async fn get_card(
    State(state): State<Arc<AppState>>,
    crate::federation::CachedAuth(cached): crate::federation::CachedAuth,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<CardQuery>,
) -> Result<Response, ApiError> {
    let principal = auth_principal_with(&state, &headers, cached.as_ref())?;
    let format = CardFormat::parse(q.format.as_deref())?;
    let card = state
        .run_read(
            |msg| err_json(StatusCode::INTERNAL_SERVER_ERROR, msg),
            move |store| {
                let card = store.get_artifact_card(&id).map_err(map_artifact_err)?;
                check_private_access(card.private || card.revision_private, &principal)?;
                Ok(card)
            },
        )
        .await?;

    let meta = CardMetadata {
        id: card.id,
        title: card.title,
        description: card.description,
        kind: card.kind,
        rev: card.rev,
        author: card.author,
        tags: card.tags,
        private: card.private,
    };

    match format {
        CardFormat::Svg => Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "image/svg+xml; charset=utf-8"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::X_FRAME_OPTIONS, "DENY"),
                (header::REFERRER_POLICY, "no-referrer"),
                (
                    header::CONTENT_SECURITY_POLICY,
                    "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                ),
            ],
            render_card_svg(&meta),
        )
            .into_response()),
        CardFormat::Html => Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
                (header::X_FRAME_OPTIONS, "DENY"),
                (header::REFERRER_POLICY, "no-referrer"),
                (
                    header::CONTENT_SECURITY_POLICY,
                    "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                ),
            ],
            render_card_html(&meta),
        )
            .into_response()),
        CardFormat::Json => Ok((
            StatusCode::OK,
            [(header::X_CONTENT_TYPE_OPTIONS, "nosniff")],
            Json(meta),
        )
            .into_response()),
    }
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/artifacts",
            get(list_artifacts)
                .post(publish_artifact)
                .layer(DefaultBodyLimit::max(crate::ARTIFACT_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/artifacts/{id}",
            get(get_artifact).delete(crate::trash_api::purge_artifact),
        )
        .route("/api/artifacts/{id}/revisions", get(list_revisions))
        .route("/api/artifacts/{id}/read", post(mark_artifact_read))
        .route("/api/artifacts/{id}/export", get(export_artifact))
        .route(
            "/api/artifacts/{id}/answers",
            get(get_answers)
                .post(post_answers)
                .layer(DefaultBodyLimit::max(crate::MESSAGE_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/artifacts/{id}/comments",
            get(get_comments)
                .post(post_comment)
                .layer(DefaultBodyLimit::max(crate::MESSAGE_JSON_BODY_LIMIT)),
        )
        .route(
            "/api/artifacts/{id}/hunks/{hunk_id}/review",
            post(post_hunk_review),
        )
        .route(
            "/api/artifacts/{id}/gallery/{item_id}/decide",
            post(post_gallery_decide),
        )
        .route("/api/artifacts/{id}/card", get(get_card))
        .route("/api/push/vapid-public-key", get(crate::push::get_vapid_public_key))
        .route("/api/push/subscriptions", post(crate::push::post_subscription))
        .route(
            "/api/push/subscriptions/{id}",
            delete(crate::push::delete_subscription),
        )
}
