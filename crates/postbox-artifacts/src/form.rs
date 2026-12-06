//! Interactive Form schema, answer validation, optimistic `server_rev` concurrency,
//! and strict human-only authority boundary (`via: "human"`).

use std::collections::{BTreeMap, HashSet};

use postbox_core::Principal;
use serde::{Deserialize, Serialize};

use crate::ArtifactError;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FormField {
    Choice {
        id: String,
        label: String,
        #[serde(default)]
        required: bool,
        options: Vec<String>,
    },
    Multi {
        id: String,
        label: String,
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
        #[serde(default)]
        required: bool,
        #[serde(default)]
        max_length: Option<usize>,
    },
    Confirm {
        id: String,
        label: String,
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
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FormSchema {
    #[serde(default)]
    pub description: Option<String>,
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
        let mut seen = HashSet::new();
        for field in &self.fields {
            if field.id().trim().is_empty() || field.label().trim().is_empty() {
                return Err(ArtifactError::Validation(
                    "form field id and label must be non-empty".into(),
                ));
            }
            if !seen.insert(field.id().to_string()) {
                return Err(ArtifactError::Validation(format!(
                    "duplicate form field id `{}`",
                    field.id()
                )));
            }
            validate_field_definition(field)?;
        }
        Ok(())
    }

    pub fn validate_answers(
        &self,
        answers: &BTreeMap<String, serde_json::Value>,
    ) -> Result<(), ArtifactError> {
        let known: HashSet<&str> = self.fields.iter().map(FormField::id).collect();
        for key in answers.keys() {
            if !known.contains(key.as_str()) {
                return Err(ArtifactError::Validation(format!(
                    "unknown form field `{key}`"
                )));
            }
        }
        for field in &self.fields {
            match answers.get(field.id()) {
                None | Some(serde_json::Value::Null) => {
                    if field.required() {
                        return Err(ArtifactError::Validation(format!(
                            "missing required field `{}`",
                            field.id()
                        )));
                    }
                }
                Some(val) => validate_field_value(field, val)?,
            }
        }
        Ok(())
    }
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
        FormField::Confirm { .. } => {}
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
            if (n - *min) % st != 0 {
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
            fields: vec![
                FormField::Choice {
                    id: "env".into(),
                    label: "Environment".into(),
                    required: true,
                    options: vec!["staging".into(), "prod".into()],
                },
                FormField::Multi {
                    id: "checks".into(),
                    label: "Checks".into(),
                    required: true,
                    options: vec!["unit".into(), "fuzz".into(), "lint".into()],
                    min_select: Some(1),
                    max_select: Some(2),
                },
                FormField::Scale {
                    id: "confidence".into(),
                    label: "Confidence".into(),
                    required: true,
                    min: 1,
                    max: 5,
                    step: Some(1),
                },
                FormField::Text {
                    id: "notes".into(),
                    label: "Notes".into(),
                    required: false,
                    max_length: Some(50),
                },
                FormField::Confirm {
                    id: "proceed".into(),
                    label: "Proceed?".into(),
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
}
