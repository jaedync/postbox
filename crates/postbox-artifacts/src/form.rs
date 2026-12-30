//! Interactive Form schema, answer validation, optimistic `server_rev` concurrency,
//! and strict human-only authority boundary (`via: "human"`).

use std::collections::{BTreeMap, HashSet};

use postbox_core::Principal;
use postbox_core::text::is_broken_id;
use serde::{Deserialize, Serialize};

use crate::ArtifactError;
use crate::media::is_safe_image_src;
pub use crate::media::is_safe_media_url;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FormMedia {
    Image {
        url: String,
        alt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        caption: Option<String>,
    },
    Video {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        poster: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        caption: Option<String>,
        #[serde(default)]
        autoplay_muted: bool,
    },
    Diagram {
        format: String,
        source: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        caption: Option<String>,
    },
}

impl FormMedia {
    pub fn caption(&self) -> Option<&str> {
        match self {
            Self::Image { caption, .. }
            | Self::Video { caption, .. }
            | Self::Diagram { caption, .. } => caption.as_deref(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FormField {
    Choice {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        media: Vec<FormMedia>,
        #[serde(default)]
        required: bool,
        options: Vec<String>,
    },
    Multi {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        media: Vec<FormMedia>,
        #[serde(default)]
        required: bool,
        options: Vec<String>,
        #[serde(default)]
        min_select: Option<usize>,
        #[serde(default)]
        max_select: Option<usize>,
    },
    Scale {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        media: Vec<FormMedia>,
        #[serde(default)]
        required: bool,
        min: i64,
        max: i64,
        #[serde(default)]
        step: Option<i64>,
    },
    Text {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        media: Vec<FormMedia>,
        #[serde(default)]
        required: bool,
        #[serde(default)]
        max_length: Option<usize>,
    },
    Confirm {
        id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        statement: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        media: Vec<FormMedia>,
        #[serde(default)]
        required: bool,
    },
}

impl FormField {
    pub fn id(&self) -> &str {
        match self {
            Self::Choice { id, .. }
            | Self::Multi { id, .. }
            | Self::Scale { id, .. }
            | Self::Text { id, .. }
            | Self::Confirm { id, .. } => id,
        }
    }

    pub fn label(&self) -> &str {
        match self {
            Self::Choice { label, .. }
            | Self::Multi { label, .. }
            | Self::Scale { label, .. }
            | Self::Text { label, .. }
            | Self::Confirm { label, .. } => label,
        }
    }

    pub fn required(&self) -> bool {
        match self {
            Self::Choice { required, .. }
            | Self::Multi { required, .. }
            | Self::Scale { required, .. }
            | Self::Text { required, .. }
            | Self::Confirm { required, .. } => *required,
        }
    }

    pub fn description(&self) -> Option<&str> {
        match self {
            Self::Choice { description, .. }
            | Self::Multi { description, .. }
            | Self::Scale { description, .. }
            | Self::Text { description, .. }
            | Self::Confirm { description, .. } => description.as_deref(),
        }
    }

    pub fn media(&self) -> &[FormMedia] {
        match self {
            Self::Choice { media, .. }
            | Self::Multi { media, .. }
            | Self::Scale { media, .. }
            | Self::Text { media, .. }
            | Self::Confirm { media, .. } => media,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FormSchema {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub media: Vec<FormMedia>,
    pub fields: Vec<FormField>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StampedHuman {
    pub principal_id: String,
    pub via: String,
}

impl FormSchema {
    pub fn validate(&self) -> Result<(), ArtifactError> {
        if self.fields.is_empty() {
            return Err(ArtifactError::Validation(
                "form schema must contain at least one field".into(),
            ));
        }
        validate_media_list(&self.media, "form")?;
        let mut seen = HashSet::new();
        for field in &self.fields {
            if field.id().trim().is_empty() || field.label().trim().is_empty() {
                return Err(ArtifactError::Validation(
                    "form field id and label must be non-empty".into(),
                ));
            }
            if is_broken_id(field.id()) {
                return Err(ArtifactError::Validation("form field id must be on one line".into()));
            }
            if !seen.insert(field.id().to_string()) {
                return Err(ArtifactError::Validation(format!(
                    "duplicate form field id `{}`",
                    field.id()
                )));
            }
            validate_media_list(field.media(), field.id())?;
            validate_field_definition(field)?;
        }
        Ok(())
    }

    pub fn validate_answers(
        &self,
        answers: &BTreeMap<String, serde_json::Value>,
    ) -> Result<(), ArtifactError> {
        self.validate_submission(answers, false).map(|_| ())
    }

    /// Validate supplied values even for a partial submission. Return the missing
    /// required field IDs in the order in which the human saw them.
    pub fn validate_submission(
        &self,
        answers: &BTreeMap<String, serde_json::Value>,
        allow_partial: bool,
    ) -> Result<Vec<String>, ArtifactError> {
        let known: HashSet<&str> = self.fields.iter().map(FormField::id).collect();
        for key in answers.keys() {
            if !known.contains(key.as_str()) {
                return Err(ArtifactError::Validation(format!(
                    "unknown form field `{key}`"
                )));
            }
        }
        let mut unanswered = Vec::new();
        for field in &self.fields {
            let answer = answers.get(field.id());
            if let Some(value) = answer.filter(|v| !v.is_null()) {
                validate_field_value(field, value)?;
            }
            if field.required() && is_unanswered(answer) {
                if !allow_partial {
                    return Err(ArtifactError::Validation(format!(
                        "missing required field `{}`",
                        field.id()
                    )));
                }
                unanswered.push(field.id().to_owned());
            }
        }
        Ok(unanswered)
    }
}

/// Only apply this after type validation. Explicit `false` and numeric zero are answers.
pub fn is_unanswered(answer: Option<&serde_json::Value>) -> bool {
    match answer {
        None | Some(serde_json::Value::Null) => true,
        Some(serde_json::Value::String(s)) => s.trim().is_empty(),
        Some(serde_json::Value::Array(items)) => items.iter().all(|v| {
            v.as_str().is_some_and(|s| s.trim().is_empty())
        }),
        _ => false,
    }
}

fn validate_media_list(media: &[FormMedia], owner: &str) -> Result<(), ArtifactError> {
    for item in media {
        match item {
            FormMedia::Image { url, .. } => {
                if !is_safe_image_src(url) {
                    return Err(ArtifactError::Validation(format!(
                        "form media image on `{owner}` has unsafe or empty url"
                    )));
                }
            }
            FormMedia::Video { url, poster, .. } => {
                if !is_safe_media_url(url) {
                    return Err(ArtifactError::Validation(format!(
                        "form media video on `{owner}` has unsafe or empty url `{url}`"
                    )));
                }
                if let Some(poster_url) = poster
                    && !is_safe_image_src(poster_url)
                {
                    return Err(ArtifactError::Validation(format!(
                        "form media video poster on `{owner}` has unsafe or empty url"
                    )));
                }
            }
            FormMedia::Diagram { format, source, .. } => {
                let fmt = format.trim();
                if fmt.is_empty()
                    || !fmt
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                {
                    return Err(ArtifactError::Validation(format!(
                        "form media diagram on `{owner}` requires valid non-empty format"
                    )));
                }
                if source.trim().is_empty() {
                    return Err(ArtifactError::Validation(format!(
                        "form media diagram on `{owner}` requires non-empty source"
                    )));
                }
            }
        }
    }
    Ok(())
}

fn validate_field_definition(field: &FormField) -> Result<(), ArtifactError> {
    match field {
        FormField::Choice { id, options, .. } => {
            if options.is_empty() {
                return Err(ArtifactError::Validation(format!(
                    "choice field `{id}` requires at least one option"
                )));
            }
        }
        FormField::Multi {
            id,
            options,
            min_select,
            max_select,
            ..
        } => {
            if options.is_empty() {
                return Err(ArtifactError::Validation(format!(
                    "multi field `{id}` requires at least one option"
                )));
            }
            if let (Some(lo), Some(hi)) = (min_select, max_select)
                && lo > hi
            {
                return Err(ArtifactError::Validation(format!(
                    "multi field `{id}` has min_select > max_select"
                )));
            }
            if let Some(hi) = max_select
                && *hi > options.len()
            {
                return Err(ArtifactError::Validation(format!(
                    "multi field `{id}` has max_select exceeding options count"
                )));
            }
        }
        FormField::Scale {
            id, min, max, step, ..
        } => {
            if min >= max {
                return Err(ArtifactError::Validation(format!(
                    "scale field `{id}` requires min < max"
                )));
            }
            if let Some(s) = step
                && *s <= 0
            {
                return Err(ArtifactError::Validation(format!(
                    "scale field `{id}` requires positive step"
                )));
            }
        }
        FormField::Text { id, max_length, .. } => {
            if let Some(max_len) = max_length
                && *max_len == 0
            {
                return Err(ArtifactError::Validation(format!(
                    "text field `{id}` requires max_length > 0"
                )));
            }
        }
        FormField::Confirm { id, statement, .. } => {
            if statement.as_deref().is_some_and(|text| text.trim().is_empty()) {
                return Err(ArtifactError::Validation(format!(
                    "confirm field `{id}` requires a non-empty statement when supplied"
                )));
            }
        }
    }
    Ok(())
}

fn validate_field_value(field: &FormField, val: &serde_json::Value) -> Result<(), ArtifactError> {
    match field {
        FormField::Choice { id, options, .. } => {
            let s = val.as_str().ok_or_else(|| {
                ArtifactError::Validation(format!("choice field `{id}` expects string"))
            })?;
            if !options.iter().any(|o| o == s) {
                return Err(ArtifactError::Validation(format!(
                    "choice field `{id}` received invalid option `{s}`"
                )));
            }
        }
        FormField::Multi {
            id,
            options,
            min_select,
            max_select,
            ..
        } => {
            let arr = val.as_array().ok_or_else(|| {
                ArtifactError::Validation(format!("multi field `{id}` expects string array"))
            })?;
            let mut uniq = HashSet::new();
            for item in arr {
                let s = item.as_str().ok_or_else(|| {
                    ArtifactError::Validation(format!(
                        "multi field `{id}` items must be strings"
                    ))
                })?;
                if !options.iter().any(|o| o == s) {
                    return Err(ArtifactError::Validation(format!(
                        "multi field `{id}` received invalid option `{s}`"
                    )));
                }
                if !uniq.insert(s) {
                    return Err(ArtifactError::Validation(format!(
                        "multi field `{id}` contains duplicate selection `{s}`"
                    )));
                }
            }
            if let Some(lo) = min_select
                && arr.len() < *lo
            {
                return Err(ArtifactError::Validation(format!(
                    "multi field `{id}` requires at least {lo} selections"
                )));
            }
            if let Some(hi) = max_select
                && arr.len() > *hi
            {
                return Err(ArtifactError::Validation(format!(
                    "multi field `{id}` allows at most {hi} selections"
                )));
            }
        }
        FormField::Scale {
            id, min, max, step, ..
        } => {
            let n = val.as_i64().ok_or_else(|| {
                ArtifactError::Validation(format!("scale field `{id}` expects integer"))
            })?;
            if n < *min || n > *max {
                return Err(ArtifactError::Validation(format!(
                    "scale field `{id}` value {n} out of range {min}..={max}"
                )));
            }
            let st = step.unwrap_or(1);
            if st <= 0 {
                return Err(ArtifactError::Validation(format!(
                    "scale field `{id}` requires positive step"
                )));
            }
            // Use unsigned distance so full-range i64 bounds cannot overflow subtraction.
            if !n.abs_diff(*min).is_multiple_of(st as u64) {
                return Err(ArtifactError::Validation(format!(
                    "scale field `{id}` value {n} does not match step {st}"
                )));
            }
        }
        FormField::Text { id, max_length, .. } => {
            let s = val.as_str().ok_or_else(|| {
                ArtifactError::Validation(format!("text field `{id}` expects string"))
            })?;
            if let Some(max_len) = max_length
                && s.chars().count() > *max_len
            {
                return Err(ArtifactError::Validation(format!(
                    "text field `{id}` exceeds max_length {max_len}"
                )));
            }
        }
        FormField::Confirm { id, .. } => {
            if !val.is_boolean() {
                return Err(ArtifactError::Validation(format!(
                    "confirm field `{id}` expects boolean"
                )));
            }
        }
    }
    Ok(())
}

/// Enforce the Postbox trust boundary: ONLY `Principal::Human` may submit human decisions.
pub fn require_human_principal(principal: &Principal) -> Result<StampedHuman, ArtifactError> {
    match principal {
        Principal::Human { id } => Ok(StampedHuman {
            principal_id: id.clone(),
            via: "human".to_string(),
        }),
        other => Err(ArtifactError::HumanAuthorityRequired(other.via_label())),
    }
}

/// Optimistic concurrency guard for interactive `server_rev`.
pub fn check_server_rev(expected: u64, current: u64) -> Result<u64, ArtifactError> {
    if expected != current {
        return Err(ArtifactError::RevConflict {
            expected,
            actual: current,
        });
    }
    Ok(current + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_schema() -> FormSchema {
        FormSchema {
            description: Some("Release decision".into()),
            media: Vec::new(),
            fields: vec![
                FormField::Choice {
                    id: "env".into(),
                    label: "Environment".into(),
                    description: None,
                    media: Vec::new(),
                    required: true,
                    options: vec!["staging".into(), "prod".into()],
                },
                FormField::Multi {
                    id: "checks".into(),
                    label: "Checks".into(),
                    description: None,
                    media: Vec::new(),
                    required: true,
                    options: vec!["unit".into(), "fuzz".into(), "lint".into()],
                    min_select: Some(1),
                    max_select: Some(2),
                },
                FormField::Scale {
                    id: "confidence".into(),
                    label: "Confidence".into(),
                    description: None,
                    media: Vec::new(),
                    required: true,
                    min: 1,
                    max: 5,
                    step: Some(1),
                },
                FormField::Text {
                    id: "notes".into(),
                    label: "Notes".into(),
                    description: None,
                    media: Vec::new(),
                    required: false,
                    max_length: Some(50),
                },
                FormField::Confirm {
                    id: "proceed".into(),
                    label: "Proceed?".into(),
                    statement: None,
                    description: None,
                    media: Vec::new(),
                    required: true,
                },
            ],
        }
    }

    #[test]
    fn enforces_human_only_trust_boundary_and_rev_cas() {
        assert!(matches!(
            require_human_principal(&Principal::Agent { id: "a1".into() }),
            Err(ArtifactError::HumanAuthorityRequired("agent"))
        ));
        assert!(matches!(
            require_human_principal(&Principal::Public),
            Err(ArtifactError::HumanAuthorityRequired("public"))
        ));
        let stamped = require_human_principal(&Principal::Human { id: "owner".into() }).unwrap();
        assert_eq!(stamped.via, "human");
        assert_eq!(stamped.principal_id, "owner");

        assert_eq!(check_server_rev(0, 0).unwrap(), 1);
        assert!(matches!(
            check_server_rev(0, 1),
            Err(ArtifactError::RevConflict {
                expected: 0,
                actual: 1
            })
        ));
    }

    #[test]
    fn validates_all_five_field_types_and_rejects_bad_answers() {
        let schema = sample_schema();
        schema.validate().unwrap();

        let mut good = BTreeMap::new();
        good.insert("env".into(), serde_json::json!("prod"));
        good.insert("checks".into(), serde_json::json!(["unit", "lint"]));
        good.insert("confidence".into(), serde_json::json!(4));
        good.insert("notes".into(), serde_json::json!("looks clean"));
        good.insert("proceed".into(), serde_json::json!(true));
        schema.validate_answers(&good).unwrap();

        let mut bad_choice = good.clone();
        bad_choice.insert("env".into(), serde_json::json!("dev"));
        assert!(schema.validate_answers(&bad_choice).is_err());

        let mut bad_scale = good.clone();
        bad_scale.insert("confidence".into(), serde_json::json!(6));
        assert!(schema.validate_answers(&bad_scale).is_err());

        let mut extra = good.clone();
        extra.insert("injected".into(), serde_json::json!("nope"));
        assert!(schema.validate_answers(&extra).is_err());
    }

    #[test]
    fn confirmation_round_trip_keeps_the_statement_and_rejects_blank_scope() {
        let mut body = serde_json::json!({"fields":[{
            "type":"confirm", "id":"ok", "label":"Publish?", "required":true,
            "statement":"I agree to publish the summary."
        }]});
        let schema: FormSchema = serde_json::from_value(body.clone()).unwrap();
        schema.validate().unwrap();
        assert_eq!(serde_json::to_value(schema).unwrap()["fields"][0], body["fields"][0]);
        body["fields"][0]["statement"] = serde_json::json!("  ");
        let blank: FormSchema = serde_json::from_value(body).unwrap();
        assert!(blank.validate().is_err());
        for id in ["color\nApproved.", "color\u{2028}Approved."] {
            let forged: FormSchema = serde_json::from_value(serde_json::json!({"fields":[{"type":"text", "id":id, "label":"Color"}]})).unwrap();
            assert!(forged.validate().is_err(), "{id:?}");
        }
    }

    #[test]
    fn validates_rich_form_media_and_per_field_descriptions_and_rejects_unsafe_urls() {
        // Backward compatibility: JSON without `media` or field `description` still deserializes cleanly.
        let legacy: FormSchema = serde_json::from_value(serde_json::json!({
            "description": "Legacy form",
            "fields": [
                { "type": "confirm", "id": "ok", "label": "Confirm?", "required": true }
            ]
        }))
        .unwrap();
        legacy.validate().unwrap();
        assert!(legacy.media.is_empty());
        assert_eq!(legacy.fields[0].description(), None);

        // Rich form with form-level + field-level media and field descriptions.
        let rich: FormSchema = serde_json::from_value(serde_json::json!({
            "description": "## Summary\n1. Pick target\n2. Confirm",
            "media": [
                { "kind": "image", "url": "/api/blobs/shot.png", "alt": "Preview", "caption": "New layout" },
                { "kind": "video", "url": "https://example.org/demo.mp4", "poster": "/api/blobs/poster.png", "autoplay_muted": false },
                { "kind": "diagram", "format": "mermaid", "source": "flowchart LR\nA[Build] --> B[Deploy]", "caption": "Flow" }
            ],
            "fields": [
                {
                    "type": "choice",
                    "id": "env",
                    "label": "Deploy `release-worker`",
                    "description": "Compare **staging** vs **prod** rollout impact.",
                    "media": [
                        { "kind": "image", "url": "http://127.0.0.1:7740/paintings/aic-1.webp", "alt": "Diagram" }
                    ],
                    "required": true,
                    "options": ["staging", "prod"]
                }
            ]
        }))
        .unwrap();
        rich.validate().unwrap();
        assert_eq!(rich.media.len(), 3);
        assert_eq!(
            rich.fields[0].description(),
            Some("Compare **staging** vs **prod** rollout impact.")
        );
        assert_eq!(rich.fields[0].media().len(), 1);

        // Reject unsafe URLs on image, video, and video poster.
        for bad_url in [
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "data:image/svg+xml,<svg onload=alert(1)>",
            "file:///etc/passwd",
            "//evil.example/a.png",
            "/\\evil.example/a.png",
            "relative/no-leading-slash.png",
        ] {
            let bad_img: FormSchema = serde_json::from_value(serde_json::json!({
                "media": [{ "kind": "image", "url": bad_url, "alt": "bad" }],
                "fields": [{ "type": "confirm", "id": "ok", "label": "Ok", "required": true }]
            }))
            .unwrap();
            assert!(bad_img.validate().is_err(), "image url `{bad_url}` must fail");

            let bad_vid: FormSchema = serde_json::from_value(serde_json::json!({
                "fields": [{
                    "type": "confirm",
                    "id": "ok",
                    "label": "Ok",
                    "media": [{ "kind": "video", "url": bad_url }]
                }]
            }))
            .unwrap();
            assert!(bad_vid.validate().is_err(), "video url `{bad_url}` must fail");

            let bad_poster: FormSchema = serde_json::from_value(serde_json::json!({
                "media": [{ "kind": "video", "url": "https://example.org/ok.mp4", "poster": bad_url }],
                "fields": [{ "type": "confirm", "id": "ok", "label": "Ok" }]
            }))
            .unwrap();
            assert!(
                bad_poster.validate().is_err(),
                "video poster `{bad_url}` must fail"
            );
        }

        // Reject empty diagram source or empty format.
        let empty_diag: FormSchema = serde_json::from_value(serde_json::json!({
            "media": [{ "kind": "diagram", "format": "mermaid", "source": "   " }],
            "fields": [{ "type": "confirm", "id": "ok", "label": "Ok" }]
        }))
        .unwrap();
        assert!(empty_diag.validate().is_err());
    }

    #[test]
    fn pb_aud_06_scale_step_validation_handles_full_i64_range_without_overflow() {
        let schema = FormSchema {
            description: None,
            media: Vec::new(),
            fields: vec![FormField::Scale {
                id: "s".into(),
                label: "S".into(),
                description: None,
                media: Vec::new(),
                required: true,
                min: i64::MIN,
                max: 100,
                step: Some(10),
            }],
        };
        schema.validate().unwrap();

        // 2 - i64::MIN == 2^63 + 2 == 9223372036854775810 (divisible by 10).
        let aligned = BTreeMap::from([("s".into(), serde_json::json!(2))]);
        schema.validate_answers(&aligned).unwrap();

        // 8 - i64::MIN == 2^63 + 8 == 9223372036854775816 (remainder 6 mod 10).
        let off_step = BTreeMap::from([("s".into(), serde_json::json!(8))]);
        assert!(schema.validate_answers(&off_step).is_err());

        // Full i64 span: i64::MAX - i64::MIN == u64::MAX (divisible by 3, not by 2).
        let span3 = FormSchema {
            description: None,
            media: Vec::new(),
            fields: vec![FormField::Scale {
                id: "s".into(),
                label: "S".into(),
                description: None,
                media: Vec::new(),
                required: true,
                min: i64::MIN,
                max: i64::MAX,
                step: Some(3),
            }],
        };
        span3
            .validate_answers(&BTreeMap::from([("s".into(), serde_json::json!(i64::MAX))]))
            .unwrap();

        let span2 = FormSchema {
            description: None,
            media: Vec::new(),
            fields: vec![FormField::Scale {
                id: "s".into(),
                label: "S".into(),
                description: None,
                media: Vec::new(),
                required: true,
                min: i64::MIN,
                max: i64::MAX,
                step: Some(2),
            }],
        };
        assert!(span2
            .validate_answers(&BTreeMap::from([("s".into(), serde_json::json!(i64::MAX))]))
            .is_err());

        // Non-positive steps must return Err cleanly even if validate() was not called first.
        for bad_step in [0, -1, i64::MIN] {
            let bad = FormSchema {
                description: None,
                media: Vec::new(),
                fields: vec![FormField::Scale {
                    id: "s".into(),
                    label: "S".into(),
                    description: None,
                    media: Vec::new(),
                    required: true,
                    min: 0,
                    max: 10,
                    step: Some(bad_step),
                }],
            };
            assert!(bad
                .validate_answers(&BTreeMap::from([("s".into(), serde_json::json!(0))]))
                .is_err());
        }

        // Property check: full-range i64 scale step validation matches exact i128 arithmetic.
        let mut seed: u64 = 0x1319_8a2e_0370_7344;
        let mut next_u64 = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            seed
        };
        let anchors = [i64::MIN, i64::MIN + 1, -1_000_000, -1, 0, 1, 1_000_000, i64::MAX - 1, i64::MAX];
        for i in 0..256 {
            let a = if i < 64 {
                anchors[i % anchors.len()]
            } else {
                next_u64() as i64
            };
            let b = if i < 64 {
                anchors[(i / anchors.len()) % anchors.len()]
            } else {
                next_u64() as i64
            };
            if a == b {
                continue;
            }
            let (min, max) = if a < b { (a, b) } else { (b, a) };
            let step = match i % 5 {
                0 => 1,
                1 => 2,
                2 => 10,
                3 => i64::MAX,
                _ => ((next_u64() % 1_000_000) as i64).max(1),
            };
            let span = max.abs_diff(min);
            let offset = if span == u64::MAX {
                next_u64()
            } else {
                next_u64() % (span + 1)
            };
            let n = min.wrapping_add_unsigned(offset);
            let expected_ok = (i128::from(n) - i128::from(min)) % i128::from(step) == 0;
            let s = FormSchema {
                description: None,
                media: Vec::new(),
                fields: vec![FormField::Scale {
                    id: "s".into(),
                    label: "S".into(),
                    description: None,
                    media: Vec::new(),
                    required: true,
                    min,
                    max,
                    step: Some(step),
                }],
            };
            let res = s.validate_answers(&BTreeMap::from([("s".into(), serde_json::json!(n))]));
            assert_eq!(
                res.is_ok(),
                expected_ok,
                "min={min} max={max} step={step} n={n}"
            );
        }
    }
}
