//! Image Gallery model with closed human-only decision state and automatic pagination (>450 items).

use std::collections::HashSet;

use postbox_core::Principal;
use postbox_core::text::is_broken_id;
use serde::{Deserialize, Serialize};

use crate::form::require_human_principal;
use crate::media::is_safe_image_src;
use crate::ArtifactError;

pub const DEFAULT_AUTO_PAGINATE_THRESHOLD: usize = 450;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GalleryDecision {
    #[default]
    Unreviewed,
    Picked,
    Removed,
}

impl GalleryDecision {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Unreviewed => "unreviewed",
            Self::Picked => "picked",
            Self::Removed => "removed",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, ArtifactError> {
        match raw {
            "unreviewed" => Ok(Self::Unreviewed),
            "picked" => Ok(Self::Picked),
            "removed" => Ok(Self::Removed),
            other => Err(ArtifactError::Validation(format!(
                "invalid gallery decision `{other}`"
            ))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GalleryAction {
    Pick,
    Remove,
    Reset,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GalleryItem {
    pub id: String,
    pub title: String,
    pub src: String,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub decision: GalleryDecision,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GalleryPayload {
    pub items: Vec<GalleryItem>,
    #[serde(default)]
    pub page_size: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GalleryPage {
    pub items: Vec<GalleryItem>,
    pub page: usize,
    pub page_size: usize,
    pub total_items: usize,
    pub total_pages: usize,
    pub paginated: bool,
}

impl GalleryPayload {
    pub fn validate(&self) -> Result<(), ArtifactError> {
        if self.items.is_empty() {
            return Err(ArtifactError::Validation(
                "gallery must contain at least one item".into(),
            ));
        }
        if let Some(ps) = self.page_size
            && ps == 0
        {
            return Err(ArtifactError::Validation(
                "gallery page_size must be at least 1".into(),
            ));
        }
        let mut seen = HashSet::new();
        for item in &self.items {
            if item.id.trim().is_empty() || item.src.trim().is_empty() {
                return Err(ArtifactError::Validation(
                    "gallery item id and src must be non-empty".into(),
                ));
            }
            if is_broken_id(&item.id) {
                return Err(ArtifactError::Validation("gallery item id must be on one line".into()));
            }
            if !is_safe_image_src(&item.src) {
                return Err(ArtifactError::Validation(format!(
                    "unsafe gallery item src for `{}`",
                    item.id
                )));
            }
            if !seen.insert(item.id.as_str()) {
                return Err(ArtifactError::Validation(format!(
                    "duplicate gallery item id `{}`",
                    item.id
                )));
            }
        }
        Ok(())
    }

    pub fn contains_item(&self, item_id: &str) -> bool {
        self.items.iter().any(|i| i.id == item_id)
    }

    /// Paginate gallery items; automatically activates pagination when items exceed 450.
    pub fn paginate(&self, page: usize, override_page_size: Option<usize>) -> GalleryPage {
        let total_items = self.items.len();
        let configured = override_page_size.or(self.page_size);
        let (effective_size, paginated) = match configured {
            Some(ps) => {
                let eff = ps.clamp(1, DEFAULT_AUTO_PAGINATE_THRESHOLD);
                (eff, total_items > eff)
            }
            None if total_items > DEFAULT_AUTO_PAGINATE_THRESHOLD => {
                (DEFAULT_AUTO_PAGINATE_THRESHOLD, true)
            }
            None => (total_items.max(1), false),
        };

        let total_pages = if total_items == 0 {
            1
        } else {
            total_items.div_ceil(effective_size)
        };
        let clamped_page = page.clamp(1, total_pages);
        let start = (clamped_page - 1) * effective_size;
        let end = (start + effective_size).min(total_items);

        GalleryPage {
            items: self.items[start..end].to_vec(),
            page: clamped_page,
            page_size: effective_size,
            total_items,
            total_pages,
            paginated,
        }
    }
}

/// Single closed transition function for gallery decisions, enforcing human authority.
pub fn transition_gallery_decision(
    _current: GalleryDecision,
    action: GalleryAction,
    principal: &Principal,
) -> Result<GalleryDecision, ArtifactError> {
    require_human_principal(principal)?;
    let next = match action {
        GalleryAction::Pick => GalleryDecision::Picked,
        GalleryAction::Remove => GalleryDecision::Removed,
        GalleryAction::Reset => GalleryDecision::Unreviewed,
    };
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_items(n: usize) -> Vec<GalleryItem> {
        (0..n)
            .map(|i| GalleryItem {
                id: format!("img-{i}"),
                title: format!("Frame {i}"),
                src: format!("https://example.org/frames/{i}.png"),
                caption: None,
                width: Some(640),
                height: Some(480),
                decision: GalleryDecision::Unreviewed,
            })
            .collect()
    }

    #[test]
    fn gallery_auto_paginates_over_450_items_and_respects_custom_page_size() {
        let small = GalleryPayload {
            items: make_items(20),
            page_size: None,
        };
        small.validate().unwrap();
        let p_small = small.paginate(1, None);
        assert!(!p_small.paginated);
        assert_eq!(p_small.items.len(), 20);
        assert_eq!(p_small.total_pages, 1);

        let large = GalleryPayload {
            items: make_items(500),
            page_size: None,
        };
        large.validate().unwrap();
        let p1 = large.paginate(1, None);
        assert!(p1.paginated);
        assert_eq!(p1.items.len(), 450);
        assert_eq!(p1.total_pages, 2);
        assert_eq!(p1.total_items, 500);

        let p2 = large.paginate(2, None);
        assert_eq!(p2.items.len(), 50);
        assert_eq!(p2.items[0].id, "img-450");

        let custom = large.paginate(3, Some(100));
        assert!(custom.paginated);
        assert_eq!(custom.items.len(), 100);
        assert_eq!(custom.total_pages, 5);
        assert_eq!(custom.items[0].id, "img-200");
    }

    #[test]
    fn gallery_decisions_require_human_authority() {
        let human = Principal::Human { id: "owner".into() };
        let agent = Principal::Agent { id: "a1".into() };
        assert!(matches!(
            transition_gallery_decision(GalleryDecision::Unreviewed, GalleryAction::Pick, &agent),
            Err(ArtifactError::HumanAuthorityRequired("agent"))
        ));
        let picked =
            transition_gallery_decision(GalleryDecision::Unreviewed, GalleryAction::Pick, &human)
                .unwrap();
        assert_eq!(picked, GalleryDecision::Picked);
        let removed =
            transition_gallery_decision(picked, GalleryAction::Remove, &human).unwrap();
        assert_eq!(removed, GalleryDecision::Removed);
    }
}
