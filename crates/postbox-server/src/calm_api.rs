//! Server-universal Inbox Zero museum watercolor schedule (`GET /api/calm/current`).
//!
//! Uses a configured timezone (default `America/Chicago` — US Central Time with exact DST)
//! and a pure deterministic cycle permutation over matching `(period, season)` paintings so
//! every user sees the same quiet watercolor for the same time of day and season without
//! relying on per-browser `localStorage`.

use std::collections::HashSet;
use std::sync::{Arc, OnceLock};

use axum::extract::State;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde::{Deserialize, Serialize};

use crate::web_assets::is_valid_painting_filename;
use crate::{now_secs, AppState};

const PAINTINGS_JS: &str = include_str!("../../../web/src/paintings.js");
const DEFAULT_TIMEZONE: &str = "America/Chicago";
const MIN_POOL_SIZE: usize = 24;

#[derive(Debug, Clone, Deserialize)]
struct CatalogPainting {
    id: String,
    period: String,
    season: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    artist: Option<String>,
    #[serde(default)]
    date: Option<String>,
    #[serde(default)]
    museum: Option<String>,
    #[serde(default)]
    page: Option<String>,
    #[serde(default)]
    w: Option<u32>,
    #[serde(default)]
    h: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CalmPaintingDto {
    pub id: String,
    pub title: String,
    pub artist: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    pub museum: String,
    pub museum_name: String,
    pub page: String,
    pub w: u32,
    pub h: u32,
    pub url: String,
    pub period: String,
    pub season: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CalmCurrentResponse {
    pub available: bool,
    pub timezone: String,
    pub date: String,
    pub period: String,
    pub season: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub painting: Option<CalmPaintingDto>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalCivilTime {
    pub year: i32,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub days_since_epoch: i64,
}

fn catalog() -> &'static [CatalogPainting] {
    static CATALOG: OnceLock<Vec<CatalogPainting>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let Some(start) = PAINTINGS_JS.find('[') else {
            return Vec::new();
        };
        let Some(end) = PAINTINGS_JS.rfind(']') else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<CatalogPainting>>(&PAINTINGS_JS[start..=end]).unwrap_or_default()
    })
}

fn museum_full_name(code: &str) -> &'static str {
    match code {
        "aic" => "Art Institute of Chicago",
        "cma" => "Cleveland Museum of Art",
        "met" => "The Met",
        "nga" => "National Gallery of Art",
        "ycba" => "Yale Center for British Art",
        _ => "",
    }
}

/// Howard Hinnant's civil-from-days algorithm (UTC days since 1970-01-01 -> Y-M-D).
fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m as u32, d as u32)
}

/// Howard Hinnant's days-from-civil algorithm (Y-M-D -> UTC days since 1970-01-01).
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let y = i64::from(year) - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Day of week where 0 = Sunday, 1 = Monday, ..., 6 = Saturday.
fn weekday_from_days(days_since_epoch: i64) -> u32 {
    ((days_since_epoch + 4).rem_euclid(7)) as u32
}

/// Find the Nth Sunday (1-indexed) of a given year/month.
fn nth_sunday_of_month(year: i32, month: u32, nth: u32) -> u32 {
    let first_dow = weekday_from_days(days_from_civil(year, month, 1));
    let first_sunday = 1 + ((7 - first_dow) % 7);
    first_sunday + (nth - 1) * 7
}

/// Compute UTC offset in seconds for supported timezones (exact US DST rules since 2007).
pub fn timezone_offset_secs(tz: &str, unix_secs: u64) -> i64 {
    let (std_hours, uses_us_dst) = match tz.trim() {
        "UTC" | "Etc/UTC" | "GMT" => (0, false),
        "America/New_York" | "US/Eastern" => (-5, true),
        "America/Chicago" | "US/Central" => (-6, true),
        "America/Denver" | "US/Mountain" => (-7, true),
        "America/Los_Angeles" | "US/Pacific" => (-8, true),
        "America/Phoenix" => (-7, false),
        _ => (-6, true), // Default to US Central Time.
    };
    let std_offset = std_hours * 3600;
    if !uses_us_dst {
        return std_offset;
    }

    let std_local_days = (unix_secs as i64 + std_offset).div_euclid(86_400);
    let (year, _, _) = civil_from_days(std_local_days);

    // US DST starts 2nd Sunday of March at 02:00 standard time.
    let dst_start_day = nth_sunday_of_month(year, 3, 2);
    let dst_start_utc = days_from_civil(year, 3, dst_start_day) * 86_400 + 2 * 3600 - std_offset;

    // US DST ends 1st Sunday of November at 02:00 daylight time (= 01:00 standard time).
    let dst_end_day = nth_sunday_of_month(year, 11, 1);
    let dst_offset = std_offset + 3600;
    let dst_end_utc = days_from_civil(year, 11, dst_end_day) * 86_400 + 2 * 3600 - dst_offset;

    let ts = unix_secs as i64;
    if ts >= dst_start_utc && ts < dst_end_utc {
        dst_offset
    } else {
        std_offset
    }
}

pub fn local_civil_time(unix_secs: u64, tz: &str) -> LocalCivilTime {
    let offset = timezone_offset_secs(tz, unix_secs);
    let local_secs = unix_secs as i64 + offset;
    let days_since_epoch = local_secs.div_euclid(86_400);
    let secs_in_day = local_secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days_since_epoch);
    let hour = secs_in_day / 3600;
    let minute = (secs_in_day % 3600) / 60;
    LocalCivilTime {
        year,
        month,
        day,
        hour,
        minute,
        days_since_epoch,
    }
}

pub fn period_of(hour: u32, minute: u32) -> (&'static str, u64) {
    let mins = hour * 60 + minute;
    if mins < 5 * 60 {
        ("night", 0)
    } else if mins < 8 * 60 + 30 {
        ("dawn", 1)
    } else if mins < 17 * 60 {
        ("day", 2)
    } else if mins < 20 * 60 + 30 {
        ("dusk", 3)
    } else {
        ("night", 0)
    }
}

pub fn season_of(month: u32) -> &'static str {
    match month {
        12 | 1 | 2 => "winter",
        3..=5 => "spring",
        6..=8 => "summer",
        _ => "autumn",
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Deterministic cycle-shuffled selection so every user sees the same painting for the slot
/// and consecutive slots never repeat within a full cycle of the pool.
fn select_universal<'a>(
    available: &'a [&'a CatalogPainting],
    days_since_epoch: i64,
    period: &str,
    period_idx: u64,
    season: &str,
) -> Option<&'a CatalogPainting> {
    if available.is_empty() {
        return None;
    }

    let tiers: [(Option<&str>, Option<&str>); 6] = [
        (Some(period), Some(season)),
        (Some(period), Some("any")),
        (Some("any"), Some(season)),
        (Some("any"), Some("any")),
        (None, Some(season)),
        (None, None),
    ];

    let mut seen: HashSet<&str> = HashSet::new();
    let mut pool: Vec<&CatalogPainting> = Vec::new();
    for (want_p, want_s) in tiers {
        for &p in available {
            if seen.contains(p.id.as_str()) {
                continue;
            }
            let p_ok = want_p.map(|wp| p.period == wp).unwrap_or(true);
            let s_ok = want_s.map(|ws| p.season == ws).unwrap_or(true);
            if p_ok && s_ok {
                seen.insert(p.id.as_str());
                pool.push(p);
            }
        }
        if pool.len() >= MIN_POOL_SIZE {
            break;
        }
    }
    if pool.is_empty() {
        pool.extend_from_slice(available);
    }

    // Advance by 1 per calendar day within this `(period, season)` pool so every painting
    // in the pool appears once before any repeats, with zero client state.
    let _ = period_idx;
    let slot = days_since_epoch.max(0) as u64;
    let len = pool.len() as u64;
    let cycle = slot / len;
    let pos = (slot % len) as usize;

    // Deterministic Fisher-Yates permutation of `0..pool.len()` for this cycle.
    let mut order: Vec<usize> = (0..pool.len()).collect();
    let seed_tag = format!("postbox-calm-v1|{period}|{season}|cycle-{cycle}");
    let mut rng = fnv1a_64(seed_tag.as_bytes());
    for i in (1..order.len()).rev() {
        rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let j = (rng as usize) % (i + 1);
        order.swap(i, j);
    }
    Some(pool[order[pos]])
}

pub fn configured_timezone() -> String {
    std::env::var("POSTBOX_TIMEZONE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("TZ")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or_else(|| DEFAULT_TIMEZONE.to_string())
}

pub fn compute_calm_current(
    paintings_dir: Option<&std::path::Path>,
    unix_secs: u64,
    tz: &str,
) -> CalmCurrentResponse {
    let civil = local_civil_time(unix_secs, tz);
    let date = format!("{:04}-{:02}-{:02}", civil.year, civil.month, civil.day);
    let (period, period_idx) = period_of(civil.hour, civil.minute);
    let season = season_of(civil.month);

    let on_disk: HashSet<String> = paintings_dir
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .filter_map(|e| {
                    let name = e.file_name().to_str()?.to_string();
                    if is_valid_painting_filename(&name) {
                        Some(name.trim_end_matches(".webp").to_string())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    if on_disk.is_empty() {
        return CalmCurrentResponse {
            available: false,
            timezone: tz.to_string(),
            date,
            period: period.to_string(),
            season: season.to_string(),
            painting: None,
        };
    }

    let available: Vec<&CatalogPainting> = catalog()
        .iter()
        .filter(|p| on_disk.contains(&p.id))
        .collect();

    let chosen = select_universal(&available, civil.days_since_epoch, period, period_idx, season);
    let painting = chosen.map(|p| {
        let museum_code = p.museum.clone().unwrap_or_default();
        CalmPaintingDto {
            id: p.id.clone(),
            title: p.title.clone().unwrap_or_else(|| "Untitled".into()),
            artist: p.artist.clone().unwrap_or_else(|| "Unknown artist".into()),
            date: p.date.clone(),
            museum_name: museum_full_name(&museum_code).to_string(),
            museum: museum_code,
            page: p.page.clone().unwrap_or_default(),
            w: p.w.unwrap_or(1400),
            h: p.h.unwrap_or(1000),
            url: format!("/paintings/{}.webp", p.id),
            period: p.period.clone(),
            season: p.season.clone(),
        }
    });

    CalmCurrentResponse {
        available: painting.is_some(),
        timezone: tz.to_string(),
        date,
        period: period.to_string(),
        season: season.to_string(),
        painting,
    }
}

async fn calm_current_handler(State(state): State<Arc<AppState>>) -> Response {
    let tz = configured_timezone();
    let payload = compute_calm_current(state.paintings_dir.as_deref(), now_secs(), &tz);
    let body = serde_json::to_string(&payload).unwrap_or_else(|_| r#"{"available":false}"#.into());
    let mut resp = (StatusCode::OK, body).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache"),
    );
    resp.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new().route("/api/calm/current", get(calm_current_handler))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn central_time_dst_boundaries_are_exact() {
        // 2026-01-15 18:00:00 UTC -> CST (-6h) = 12:00 local (winter day)
        let winter_utc = (days_from_civil(2026, 1, 15) * 86_400 + 18 * 3600) as u64;
        assert_eq!(timezone_offset_secs("America/Chicago", winter_utc), -6 * 3600);
        let c = local_civil_time(winter_utc, "America/Chicago");
        assert_eq!((c.year, c.month, c.day, c.hour), (2026, 1, 15, 12));
        assert_eq!(season_of(c.month), "winter");
        assert_eq!(period_of(c.hour, c.minute).0, "day");

        // 2026-07-15 18:00:00 UTC -> CDT (-5h) = 13:00 local (summer day)
        let summer_utc = (days_from_civil(2026, 7, 15) * 86_400 + 18 * 3600) as u64;
        assert_eq!(timezone_offset_secs("America/Chicago", summer_utc), -5 * 3600);
        let s = local_civil_time(summer_utc, "America/Chicago");
        assert_eq!((s.year, s.month, s.day, s.hour), (2026, 7, 15, 13));
        assert_eq!(season_of(s.month), "summer");

        // 2026-12-07 01:00:00 UTC -> CST (-6h) = 2026-12-06 19:00 local (winter dusk)
        let dusk_utc = (days_from_civil(2026, 12, 7) * 86_400 + 3600) as u64;
        let d = local_civil_time(dusk_utc, "America/Chicago");
        assert_eq!((d.year, d.month, d.day, d.hour), (2026, 12, 6, 19));
        assert_eq!(period_of(d.hour, d.minute).0, "dusk");
    }

    #[test]
    fn universal_selection_is_deterministic_and_non_repeating_across_days() {
        let all: Vec<&CatalogPainting> = catalog().iter().collect();
        assert!(all.len() > 800, "embedded catalog must load");

        let a = select_universal(&all, 20_793, "dusk", 3, "winter").unwrap();
        let b = select_universal(&all, 20_793, "dusk", 3, "winter").unwrap();
        assert_eq!(a.id, b.id, "same slot must always return the exact same painting");

        let mut seen = HashSet::new();
        for day in 20_790..20_810 {
            let p = select_universal(&all, day, "day", 2, "winter").unwrap();
            seen.insert(p.id.as_str());
        }
        assert_eq!(seen.len(), 20, "20 consecutive days should pick 20 distinct paintings");
    }
}
