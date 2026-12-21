//! Single byte ranges and conditional requests (RFC 9110).

use axum::http::{header, HeaderMap};

/// Bytes to send for one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Selection {
    Full,
    /// Inclusive start, exclusive end.
    Partial { start: u64, end: u64 },
    Unsatisfiable,
    NotModified,
}

fn parse_number(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // A number past u64 is a position past the end of every file.
    Some(raw.parse().unwrap_or(u64::MAX))
}

/// A malformed header and a list of ranges both select the whole file, as the RFC permits.
fn parse_range(raw: &str, size: u64) -> Selection {
    let Some((unit, spec)) = raw.split_once('=') else {
        return Selection::Full;
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") || spec.contains(',') {
        return Selection::Full;
    }
    let Some((first, last)) = spec.trim().split_once('-') else {
        return Selection::Full;
    };
    match (parse_number(first), parse_number(last), first.is_empty(), last.is_empty()) {
        (Some(start), Some(last), _, _) if start <= last => {
            if start >= size {
                return Selection::Unsatisfiable;
            }
            Selection::Partial { start, end: last.saturating_add(1).min(size) }
        }
        (Some(start), None, _, true) => {
            if start >= size {
                return Selection::Unsatisfiable;
            }
            Selection::Partial { start, end: size }
        }
        (None, Some(suffix), true, _) => {
            if suffix == 0 || size == 0 {
                return Selection::Unsatisfiable;
            }
            Selection::Partial { start: size.saturating_sub(suffix), end: size }
        }
        _ => Selection::Full,
    }
}

fn header_text(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim)
}

fn etag_list_has(list: &str, etag: &str) -> bool {
    list == "*" || list.split(',').any(|item| item.trim().trim_start_matches("W/") == etag)
}

/// Decide what to send. `etag` has its quotation marks. A range needs the GET method.
pub fn select(headers: &HeaderMap, is_get: bool, etag: &str, size: u64) -> Selection {
    if header_text(headers, header::IF_NONE_MATCH).is_some_and(|list| etag_list_has(list, etag)) {
        return Selection::NotModified;
    }
    let Some(range) = header_text(headers, header::RANGE).filter(|_| is_get) else {
        return Selection::Full;
    };
    // If-Range needs a strong match. A date never matches: the files have no date.
    if header_text(headers, header::IF_RANGE).is_some_and(|expected| expected != etag) {
        return Selection::Full;
    }
    parse_range(range, size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn range_edge_cases() {
        let part = |start, end| Selection::Partial { start, end };
        for (raw, size, want) in [
            ("bytes=0-0", 10, part(0, 1)),
            ("bytes=0-1", 10, part(0, 2)),
            ("bytes=0-", 10, part(0, 10)),
            ("bytes=9-", 10, part(9, 10)),
            ("bytes=5-100", 10, part(5, 10)),
            ("bytes=-3", 10, part(7, 10)),
            ("bytes=-100", 10, part(0, 10)),
            ("bytes=0-18446744073709551615", 10, part(0, 10)),
            ("bytes=0-99999999999999999999999", 10, part(0, 10)),
            ("Bytes=1-2", 10, part(1, 3)),
            ("bytes=10-", 10, Selection::Unsatisfiable),
            ("bytes=10-12", 10, Selection::Unsatisfiable),
            ("bytes=99999999999999999999999-", 10, Selection::Unsatisfiable),
            ("bytes=-0", 10, Selection::Unsatisfiable),
            ("bytes=0-", 0, Selection::Unsatisfiable),
            ("bytes=-1", 0, Selection::Unsatisfiable),
            ("bytes=5-2", 10, Selection::Full),
            ("bytes=0-1,3-4", 10, Selection::Full),
            ("bytes=-", 10, Selection::Full),
            ("bytes=a-b", 10, Selection::Full),
            ("bytes=+1-2", 10, Selection::Full),
            ("items=0-1", 10, Selection::Full),
            ("bytes", 10, Selection::Full),
        ] {
            assert_eq!(parse_range(raw, size), want, "{raw} of {size}");
        }
    }

    #[test]
    fn conditions_come_before_the_range() {
        let with = |pairs: &[(header::HeaderName, &'static str)]| {
            let mut headers = HeaderMap::new();
            for (name, value) in pairs {
                headers.insert(name.clone(), HeaderValue::from_static(value));
            }
            headers
        };
        let range = (header::RANGE, "bytes=0-1");
        let part = Selection::Partial { start: 0, end: 2 };
        let pick = |headers: &HeaderMap| select(headers, true, "\"x\"", 10);
        assert_eq!(pick(&with(std::slice::from_ref(&range))), part);
        assert_eq!(select(&with(std::slice::from_ref(&range)), false, "\"x\"", 10), Selection::Full);
        assert_eq!(pick(&with(&[range.clone(), (header::IF_RANGE, "\"x\"")])), part);
        assert_eq!(pick(&with(&[range.clone(), (header::IF_RANGE, "\"y\"")])), Selection::Full);
        assert_eq!(pick(&with(&[range.clone(), (header::IF_RANGE, "W/\"x\"")])), Selection::Full);
        assert_eq!(
            pick(&with(&[range, (header::IF_NONE_MATCH, "\"y\", W/\"x\"")])),
            Selection::NotModified
        );
        assert_eq!(pick(&with(&[(header::IF_NONE_MATCH, "\"y\"")])), Selection::Full);
    }
}
