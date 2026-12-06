//! Validated JSON payload models for Dashboards, Motion timelines, and Link-Preview Cards.

use serde::{Deserialize, Serialize};

use crate::markdown::escape_html;
use crate::{ArtifactError, ArtifactKind};

const MAX_FPS: u32 = 240;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KpiTrend {
    Up,
    Down,
    Flat,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KpiItem {
    pub id: String,
    pub label: String,
    pub value: f64,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub delta: Option<f64>,
    #[serde(default)]
    pub trend: Option<KpiTrend>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TableBlock {
    pub id: String,
    pub title: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeriesKind {
    Line,
    Bar,
    Area,
    Scatter,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeriesPoint {
    pub x: String,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeriesBlock {
    pub id: String,
    pub title: String,
    pub kind: SeriesKind,
    pub points: Vec<SeriesPoint>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DashboardPayload {
    pub title: String,
    #[serde(default)]
    pub kpis: Vec<KpiItem>,
    #[serde(default)]
    pub tables: Vec<TableBlock>,
    #[serde(default)]
    pub series: Vec<SeriesBlock>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Easing {
    Linear,
    EaseIn,
    EaseOut,
    EaseInOut,
    Step,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MotionKeyframe {
    pub time_ms: u64,
    pub value: serde_json::Value,
    #[serde(default = "default_easing")]
    pub easing: Easing,
}

fn default_easing() -> Easing {
    Easing::Linear
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MotionTrack {
    pub id: String,
    pub target: String,
    pub property: String,
    pub keyframes: Vec<MotionKeyframe>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MotionPayload {
    pub title: String,
    pub fps: u32,
    pub duration_ms: u64,
    pub width: u32,
    pub height: u32,
    pub tracks: Vec<MotionTrack>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardMetadata {
    pub id: String,
    pub title: String,
    pub description: String,
    pub kind: ArtifactKind,
    pub rev: u64,
    pub author: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub private: bool,
}

impl DashboardPayload {
    pub fn validate(&self) -> Result<(), ArtifactError> {
        if self.title.trim().is_empty() {
            return Err(ArtifactError::Validation(
                "dashboard title must be non-empty".into(),
            ));
        }
        if self.kpis.is_empty() && self.tables.is_empty() && self.series.is_empty() {
            return Err(ArtifactError::Validation(
                "dashboard must include at least one kpi, table, or series".into(),
            ));
        }
        for kpi in &self.kpis {
            if kpi.id.trim().is_empty() || kpi.label.trim().is_empty() {
                return Err(ArtifactError::Validation(
                    "kpi id and label must be non-empty".into(),
                ));
            }
            if !kpi.value.is_finite() || kpi.delta.is_some_and(|d| !d.is_finite()) {
                return Err(ArtifactError::Validation(format!(
                    "kpi `{}` values must be finite numbers",
                    kpi.id
                )));
            }
        }
        for table in &self.tables {
            if table.id.trim().is_empty() || table.columns.is_empty() {
                return Err(ArtifactError::Validation(
                    "table requires non-empty id and columns".into(),
                ));
            }
            for (r_idx, row) in table.rows.iter().enumerate() {
                if row.len() != table.columns.len() {
                    return Err(ArtifactError::Validation(format!(
                        "table `{}` row {r_idx} has {} cells, expected {}",
                        table.id,
                        row.len(),
                        table.columns.len()
                    )));
                }
            }
        }
        for series in &self.series {
            if series.id.trim().is_empty() || series.points.is_empty() {
                return Err(ArtifactError::Validation(
                    "series requires non-empty id and points".into(),
                ));
            }
            if series.points.iter().any(|p| !p.y.is_finite()) {
                return Err(ArtifactError::Validation(format!(
                    "series `{}` contains non-finite value",
                    series.id
                )));
            }
        }
        Ok(())
    }
}

impl MotionPayload {
    pub fn validate(&self) -> Result<(), ArtifactError> {
        if self.title.trim().is_empty() {
            return Err(ArtifactError::Validation(
                "motion title must be non-empty".into(),
            ));
        }
        if self.fps == 0 || self.fps > MAX_FPS {
            return Err(ArtifactError::Validation(format!(
                "motion fps must be in 1..={MAX_FPS}"
            )));
        }
        if self.duration_ms == 0 || self.width == 0 || self.height == 0 {
            return Err(ArtifactError::Validation(
                "motion duration_ms, width, and height must be positive".into(),
            ));
        }
        if self.tracks.is_empty() {
            return Err(ArtifactError::Validation(
                "motion timeline must contain at least one track".into(),
            ));
        }
        for track in &self.tracks {
            if track.id.trim().is_empty()
                || track.target.trim().is_empty()
                || track.property.trim().is_empty()
            {
                return Err(ArtifactError::Validation(
                    "motion track id, target, and property must be non-empty".into(),
                ));
            }
            if track.keyframes.is_empty() {
                return Err(ArtifactError::Validation(format!(
                    "motion track `{}` must have at least one keyframe",
                    track.id
                )));
            }
            let mut prev_t = 0u64;
            for (idx, kf) in track.keyframes.iter().enumerate() {
                if kf.time_ms > self.duration_ms {
                    return Err(ArtifactError::Validation(format!(
                        "track `{}` keyframe {idx} exceeds duration_ms",
                        track.id
                    )));
                }
                if idx > 0 && kf.time_ms < prev_t {
                    return Err(ArtifactError::Validation(format!(
                        "track `{}` keyframes must be sorted by time_ms",
                        track.id
                    )));
                }
                prev_t = kf.time_ms;
            }
        }
        Ok(())
    }
}

impl CardMetadata {
    pub fn validate(&self) -> Result<(), ArtifactError> {
        if self.id.trim().is_empty()
            || self.title.trim().is_empty()
            || self.author.trim().is_empty()
        {
            return Err(ArtifactError::Validation(
                "card id, title, and author must be non-empty".into(),
            ));
        }
        if self.rev == 0 {
            return Err(ArtifactError::Validation("card rev must be >= 1".into()));
        }
        Ok(())
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}...")
    } else {
        head
    }
}

/// Generate a safe, self-contained 1200x630 SVG link-preview card.
pub fn render_card_svg(meta: &CardMetadata) -> String {
    let title = escape_html(&truncate_chars(&meta.title, 72));
    let desc = escape_html(&truncate_chars(&meta.description, 140));
    let kind = escape_html(meta.kind.as_str());
    let author = escape_html(&meta.author);
    let visibility = if meta.private { "PRIVATE" } else { "PUBLIC" };
    let tags_line = escape_html(
        &meta
            .tags
            .iter()
            .take(5)
            .map(|t| format!("#{t}"))
            .collect::<Vec<_>>()
            .join("  "),
    );

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="{title}">
<rect width="1200" height="630" fill="#11161d"/>
<rect x="48" y="48" width="1104" height="534" rx="16" fill="#18202a" stroke="#2c3847" stroke-width="2"/>
<text x="96" y="128" fill="#8fa3b8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" letter-spacing="2">POSTBOX  ·  {kind}  ·  REV {rev}  ·  {visibility}</text>
<text x="96" y="236" fill="#f3f6fa" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="48" font-weight="700">{title}</text>
<text x="96" y="320" fill="#c2cedb" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="28">{desc}</text>
<text x="96" y="460" fill="#7aa2f7" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22">{tags_line}</text>
<text x="96" y="530" fill="#8fa3b8" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif" font-size="22">Author: {author}</text>
</svg>"##,
        rev = meta.rev,
    )
}

/// Generate a safe HTML link-preview card with OpenGraph metadata tags.
pub fn render_card_html(meta: &CardMetadata) -> String {
    let title = escape_html(&meta.title);
    let desc = escape_html(&meta.description);
    let kind = escape_html(meta.kind.as_str());
    let author = escape_html(&meta.author);
    let tags_html: String = meta
        .tags
        .iter()
        .take(8)
        .map(|t| format!("<span class=\"tag\">#{}</span>", escape_html(t)))
        .collect::<Vec<_>>()
        .join(" ");

    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta property="og:type" content="article">
<meta property="og:title" content="{title}">
<meta property="og:description" content="{desc}">
<title>{title}</title>
<style>
body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #11161d; color: #f3f6fa; display: grid; place-items: center; min-height: 100vh; margin: 0; }}
article {{ max-width: 44rem; width: 90%; background: #18202a; border: 1px solid #2c3847; border-radius: 12px; padding: 2rem; }}
.meta {{ font-size: 0.85rem; color: #8fa3b8; text-transform: uppercase; letter-spacing: 0.06em; }}
.tag {{ display: inline-block; margin-right: 0.5rem; color: #7aa2f7; font-size: 0.9rem; }}
</style>
</head>
<body>
<article>
<div class="meta">Postbox · {kind} · rev {rev}</div>
<h1>{title}</h1>
<p>{desc}</p>
<div>{tags_html}</div>
<p class="meta">Author: {author}</p>
</article>
</body>
</html>
"#,
        rev = meta.rev,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_dashboard_and_rejects_mismatched_table_rows() {
        let valid = DashboardPayload {
            title: "Benchmarks".into(),
            kpis: vec![KpiItem {
                id: "lat".into(),
                label: "p95 latency".into(),
                value: 4.2,
                unit: Some("ms".into()),
                delta: Some(-0.5),
                trend: Some(KpiTrend::Down),
            }],
            tables: vec![TableBlock {
                id: "runs".into(),
                title: "Runs".into(),
                columns: vec!["name".into(), "ms".into()],
                rows: vec![vec![serde_json::json!("run-1"), serde_json::json!(4.2)]],
            }],
            series: vec![SeriesBlock {
                id: "tput".into(),
                title: "Throughput".into(),
                kind: SeriesKind::Line,
                points: vec![SeriesPoint {
                    x: "t0".into(),
                    y: 120.0,
                }],
            }],
        };
        valid.validate().unwrap();

        let mut bad = valid;
        bad.tables[0].rows.push(vec![serde_json::json!("only-one")]);
        assert!(bad.validate().is_err());
    }

    #[test]
    fn validates_motion_timeline_and_rejects_out_of_order_keyframes() {
        let valid = MotionPayload {
            title: "Intro".into(),
            fps: 60,
            duration_ms: 2000,
            width: 1920,
            height: 1080,
            tracks: vec![MotionTrack {
                id: "t1".into(),
                target: "hero".into(),
                property: "opacity".into(),
                keyframes: vec![
                    MotionKeyframe {
                        time_ms: 0,
                        value: serde_json::json!(0.0),
                        easing: Easing::EaseOut,
                    },
                    MotionKeyframe {
                        time_ms: 1000,
                        value: serde_json::json!(1.0),
                        easing: Easing::Linear,
                    },
                ],
            }],
        };
        valid.validate().unwrap();

        let mut bad = valid;
        bad.tracks[0].keyframes[0].time_ms = 1500;
        assert!(bad.validate().is_err());
    }

    #[test]
    fn renders_safe_escaped_svg_and_html_cards() {
        let meta = CardMetadata {
            id: "art-1".into(),
            title: "Release <script>v1</script>".into(),
            description: "Summary & metrics for \"team\"".into(),
            kind: ArtifactKind::Dashboard,
            rev: 3,
            author: "owner".into(),
            tags: vec!["perf".into(), "v0.1".into()],
            private: false,
        };
        meta.validate().unwrap();

        let svg = render_card_svg(&meta);
        assert!(svg.starts_with("<svg "));
        assert!(svg.ends_with("</svg>"));
        assert!(!svg.contains("<script>"));
        assert!(svg.contains("&lt;script&gt;"));

        let html = render_card_html(&meta);
        assert!(html.contains("og:title"));
        assert!(!html.contains("<script>"));
        assert!(html.contains("&lt;script&gt;"));
    }
}
