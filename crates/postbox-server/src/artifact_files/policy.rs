//! Response headers of artifact files. A page of an agent runs its scripts, but in a
//! sandbox with an opaque origin: it cannot read the hub, its cookies or other artifacts.

use std::net::IpAddr;

use axum::http::{header, HeaderMap, HeaderName, HeaderValue};

/// Script, style and font hosts that a page can use. The list is fixed.
const CDN_HOSTS: &str = "https://cdn.jsdelivr.net https://unpkg.com https://esm.sh \
     https://cdnjs.cloudflare.com https://fonts.googleapis.com https://fonts.gstatic.com";

/// Never add allow-same-origin or allow-popups-to-escape-sandbox: untrusted pages stay
/// inside an opaque sandboxed origin.
const SANDBOX: &str = "sandbox allow-scripts allow-forms allow-popups \
     allow-modals allow-downloads allow-pointer-lock";

const MAX_HOST_BYTES: usize = 255;

fn is_port(raw: &str) -> bool {
    raw.parse::<u16>().is_ok_and(|port| port > 0) && raw.bytes().all(|b| b.is_ascii_digit())
}

/// Accept a host name, an IPv4 address or a bracketed IPv6 address, with an optional port.
/// The value goes into a header, so no other character may pass.
fn valid_host(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > MAX_HOST_BYTES {
        return None;
    }
    let (name, port) = if let Some(rest) = raw.strip_prefix('[') {
        let (address, after) = rest.split_once(']')?;
        address.parse::<std::net::Ipv6Addr>().ok()?;
        (address, after.strip_prefix(':').or(after.is_empty().then_some("80"))?)
    } else {
        let (name, port) = raw.split_once(':').unwrap_or((raw, "80"));
        let labels_ok = name.split('.').all(|label| {
            !label.is_empty()
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        });
        (labels_ok.then_some(name)?, port)
    };
    (!name.is_empty() && is_port(port)).then(|| raw.to_ascii_lowercase())
}

/// Scheme and host of this request, for example `https://hub.example`.
pub fn request_origin(state: &crate::AppState, headers: &HeaderMap, peer_ip: Option<IpAddr>) -> Option<String> {
    let mut hosts = headers.get_all(header::HOST).iter();
    let host = valid_host(hosts.next()?.to_str().ok()?)?;
    if hosts.next().is_some() {
        return None;
    }
    let scheme = if crate::password_auth::forwarded_https(state, headers, peer_ip) { "https" } else { "http" };
    Some(format!("{scheme}://{host}"))
}

/// `'self'` never occurs here: WebKit compares it with the opaque origin of the sandbox,
/// and then nothing matches. Each source names the folder of this one artifact.
pub fn content_security_policy(origin: &str, cap: &str, mime: &str) -> String {
    // PB-W01: PDF bytes are loaded via fetch() inside `/viewer/pdf.html`. Never strip `sandbox`
    // or grant permissive script execution on `application/pdf` responses.
    if mime == "application/pdf" {
        return format!(
            "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {origin}"
        );
    }
    let own = format!("{origin}/a/{cap}/");
    format!(
        "{SANDBOX}; default-src {own} data: blob:; \
         script-src {own} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data: {CDN_HOSTS}; \
         style-src {own} 'unsafe-inline' data: blob: {CDN_HOSTS}; \
         img-src {own} data: blob:; \
         media-src {own} data: blob:; \
         font-src {own} data: blob: {CDN_HOSTS}; \
         worker-src {own} data: blob:; \
         frame-src {own} data: blob:; \
         connect-src {own} data: blob: {CDN_HOSTS}; \
         base-uri {own}; form-action 'none'; frame-ancestors {origin}"
    )
}

/// Headers of every response below `/a/{cap}/`, also of errors.
pub fn apply(headers: &mut HeaderMap, origin: &str, cap: &str, mime: &str) {
    if let Ok(value) = HeaderValue::from_str(&content_security_policy(origin, cap, mime)) {
        headers.insert(header::CONTENT_SECURITY_POLICY, value);
    }
    for (name, value) in [
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::X_FRAME_OPTIONS, "SAMEORIGIN"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*"),
        (header::ACCESS_CONTROL_EXPOSE_HEADERS, "Accept-Ranges, Content-Length, Content-Range, ETag"),
        (HeaderName::from_static("cross-origin-resource-policy"), "cross-origin"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
}

fn is_attr_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte)
}

/// `Content-Disposition` with an ASCII fallback and the RFC 5987 name.
pub fn attachment(name: &str) -> String {
    let plain: String = name
        .chars()
        .map(|c| if c.is_ascii_graphic() && !matches!(c, '"' | '\\' | '%') || c == ' ' { c } else { '_' })
        .collect();
    let encoded: String = name
        .bytes()
        .map(|b| if is_attr_char(b) { char::from(b).to_string() } else { format!("%{b:02X}") })
        .collect();
    format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_accepts_only_a_plain_authority() {
        for good in ["hub.example", "HUB.example:8443", "localhost:7740", "127.0.0.1:1", "[::1]:7740", "[::1]", "my_hub"] {
            assert_eq!(valid_host(good), Some(good.to_ascii_lowercase()));
        }
        for bad in [
            "", "a b", "a;script-src *", "a, b", "a\"b", "'self'", "*", "*.example", "a/b", "a:0",
            "a:99999", "a:", "a:80:80", ":80", "[::1", "[x]", "[::1]x", "a..b", "a@b", "é.example",
        ] {
            assert_eq!(valid_host(bad), None, "{bad:?}");
        }
        assert_eq!(valid_host(&"a".repeat(256)), None);
    }

    #[test]
    fn policy_keeps_the_sandbox_and_names_only_the_own_folder() {
        let csp = content_security_policy("https://hub.example", "CAP", "text/html");
        assert!(csp.starts_with(
            "sandbox allow-scripts allow-forms allow-popups \
             allow-modals allow-downloads allow-pointer-lock; \
             default-src https://hub.example/a/CAP/ data: blob:; script-src https://hub.example/a/CAP/ "
        ));
        assert!(csp.ends_with("form-action 'none'; frame-ancestors https://hub.example"));
        assert!(!csp.contains("allow-same-origin"));
        assert!(!csp.contains("allow-popups-to-escape-sandbox"));
        assert!(!csp.contains("'self'"));
        assert!(!csp.contains("  "));
        for directive in csp.split("; ").filter(|d| d.contains("-src ")) {
            assert!(directive.contains(" https://hub.example/a/CAP/ "), "{directive}");
            assert!(!directive.contains(" https://hub.example "), "{directive}");
        }
        let pdf = content_security_policy("https://hub.example", "CAP", "application/pdf");
        assert_eq!(
            pdf,
            "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors https://hub.example"
        );
    }

    #[test]
    fn attachment_name_cannot_leave_its_quotes() {
        assert_eq!(attachment("a b.glb"), "attachment; filename=\"a b.glb\"; filename*=UTF-8''a%20b.glb");
        assert_eq!(
            attachment("ü\"\r\n.png"),
            "attachment; filename=\"____.png\"; filename*=UTF-8''%C3%BC%22%0D%0A.png"
        );
    }
}
