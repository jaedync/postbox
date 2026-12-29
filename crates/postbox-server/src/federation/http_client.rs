//! Minimal zero-dependency HTTP/1.1 client for federation forwarding and CLI requests.

use std::collections::HashMap;
use std::io::Read;
use std::net::SocketAddr;
use std::time::Duration;

use flate2::read::MultiGzDecoder;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::validation::parse_port;

/// Maximum bytes read from a remote HTTP response (1 MiB) to bound memory usage (H6/M5).
pub const MAX_HTTP_RESPONSE_BYTES: u64 = 1024 * 1024;
pub(super) const HEADER_FORWARD_TIMESTAMP: &str = "x-postbox-timestamp";
pub(super) const HEADER_FORWARD_NONCE: &str = "x-postbox-nonce";

#[derive(Debug, Error)]
pub enum HttpClientError {
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("request timed out")]
    Timeout,
    #[error("malformed HTTP response: {0}")]
    MalformedResponse(String),
}

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

pub(super) fn parse_http_url(url: &str) -> Result<(String, u16, String), HttpClientError> {
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(HttpClientError::InvalidUrl(
            "URL must not contain whitespace or control characters".into(),
        ));
    }
    let rest = if let Some(r) = url.strip_prefix("http://") {
        r
    } else if url.starts_with("https://") {
        return Err(HttpClientError::InvalidUrl(
            "plain HTTP/1.1 client requires http:// (terminate TLS at a reverse proxy or loopback tunnel)".into(),
        ));
    } else {
        return Err(HttpClientError::InvalidUrl(format!(
            "unsupported scheme in `{url}`"
        )));
    };

    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    if authority.contains('@') || authority.contains('\\') {
        return Err(HttpClientError::InvalidUrl(
            "URL authority must not contain credentials or a backslash".into(),
        ));
    }

    let (host, port) = parse_host_port(authority)?;
    Ok((host, port, path_and_query.to_string()))
}

fn parse_host_port(authority: &str) -> Result<(String, u16), HttpClientError> {
    let invalid = |reason: &str| HttpClientError::InvalidUrl(reason.into());
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let (host, after) = rest
            .split_once(']')
            .ok_or_else(|| invalid("unclosed IPv6 host"))?;
        let port = match after.strip_prefix(':') {
            Some(port) => parse_port(port).ok_or_else(|| invalid("invalid port"))?,
            None if after.is_empty() => 80,
            None => return Err(invalid("invalid IPv6 authority")),
        };
        (host, port)
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.contains(':') {
            return Err(invalid("an IPv6 host must be in brackets"));
        }
        (host, parse_port(port).ok_or_else(|| invalid("invalid port"))?)
    } else {
        (authority, 80)
    };
    if host.is_empty() {
        return Err(invalid("empty host"));
    }
    if host.contains(['[', ']']) {
        return Err(invalid("invalid bracket in host"));
    }
    Ok((host.to_string(), port))
}

/// The `host:port` form of a URL authority, with an IPv6 host in brackets.
fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn malformed(reason: impl Into<String>) -> HttpClientError {
    HttpClientError::MalformedResponse(reason.into())
}

/// Split `raw` at the first CRLF from `pos`: the line before it and the position after it.
fn take_crlf_line(raw: &[u8], pos: usize) -> Option<(&[u8], usize)> {
    let rest = raw.get(pos..)?;
    let len = rest.windows(2).position(|w| w == b"\r\n")?;
    let next = pos.checked_add(len)?.checked_add(2)?;
    Some((&rest[..len], next))
}

pub(super) fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, HttpClientError> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let (size_line, data_start) = take_crlf_line(raw, pos)
            .ok_or_else(|| malformed("missing chunk size terminator"))?;
        let size_line =
            std::str::from_utf8(size_line).map_err(|_| malformed("non-UTF-8 chunk size"))?;
        let hex_size = size_line.split(';').next().unwrap_or("").trim();
        // `from_str_radix` also takes a leading `+`, which a proxy in front can read differently.
        if hex_size.is_empty() || !hex_size.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(malformed("bad chunk size"));
        }
        let size = usize::from_str_radix(hex_size, 16).map_err(|_| malformed("bad chunk size"))?;
        if size == 0 {
            check_chunked_trailers(raw, data_start)?;
            return Ok(out);
        }
        if (out.len() as u64).saturating_add(size as u64) > MAX_HTTP_RESPONSE_BYTES {
            return Err(malformed(format!(
                "chunked response exceeded {MAX_HTTP_RESPONSE_BYTES} byte limit"
            )));
        }
        let (chunk_end, next_pos) = data_start
            .checked_add(size)
            .and_then(|end| Some((end, end.checked_add(2)?)))
            .ok_or_else(|| malformed("chunk size overflow"))?;
        if next_pos > raw.len() {
            return Err(malformed("truncated chunk body"));
        }
        if &raw[chunk_end..next_pos] != b"\r\n" {
            return Err(malformed("missing CRLF after chunk data"));
        }
        out.extend_from_slice(&raw[data_start..chunk_end]);
        pos = next_pos;
    }
    Err(malformed("missing terminating 0 chunk"))
}

/// Check the optional trailer lines after the zero chunk. The empty line that ends them must be the
/// end of the response.
fn check_chunked_trailers(raw: &[u8], mut pos: usize) -> Result<(), HttpClientError> {
    loop {
        let (line, next) = take_crlf_line(raw, pos)
            .ok_or_else(|| malformed("missing terminating CRLF after zero chunk"))?;
        if line.is_empty() {
            return if next == raw.len() {
                Ok(())
            } else {
                Err(malformed("unexpected trailing bytes after chunked terminator"))
            };
        }
        if !std::str::from_utf8(line).is_ok_and(|text| text.contains(':')) {
            return Err(malformed("malformed chunk trailer line"));
        }
        pos = next;
    }
}

fn build_http_request(
    method: &str,
    host: &str,
    port: u16,
    path: &str,
    bearer_token: Option<&str>,
    headers: &[(String, String)],
    body_len: usize,
) -> String {
    let host = format_host_port(host, port);
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
    if let Some(tok) = bearer_token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    let mut has_accept_encoding = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("accept-encoding") {
            has_accept_encoding = true;
        }
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if !has_accept_encoding {
        req.push_str("Accept-Encoding: gzip\r\n");
    }
    if body_len > 0 {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {body_len}\r\n"));
    } else if matches!(method, "POST" | "PUT" | "PATCH") {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    req
}

fn parse_http_response(raw_response: &[u8]) -> Result<HttpResponse, HttpClientError> {
    let Some(split_idx) = raw_response.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err(HttpClientError::MalformedResponse(
            "missing HTTP header separator".into(),
        ));
    };
    let head_str = std::str::from_utf8(&raw_response[..split_idx])
        .map_err(|_| HttpClientError::MalformedResponse("non-UTF-8 headers".into()))?;
    let mut lines = head_str.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| HttpClientError::MalformedResponse("empty response".into()))?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| HttpClientError::MalformedResponse(format!("bad status `{status_line}`")))?;

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-encoding" {
                headers
                    .entry(key)
                    .and_modify(|cur: &mut String| {
                        cur.push_str(", ");
                        cur.push_str(val);
                    })
                    .or_insert_with(|| val.to_string());
            } else {
                headers.insert(key, val.to_string());
            }
        }
    }

    let raw_body = &raw_response[split_idx + 4..];
    let unchunked = if headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        decode_chunked_body(raw_body)?
    } else {
        raw_body.to_vec()
    };

    let body = decode_response_body(&headers, unchunked)?;

    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}

fn is_federation_forward_path(path: &str) -> bool {
    path.split('?')
        .next()
        .is_some_and(|p| p == "/api/federation/forward" || p.ends_with("/api/federation/forward"))
}

fn enrich_forward_headers(
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = extra_headers
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    if method.eq_ignore_ascii_case("POST") && is_federation_forward_path(path) {
        if !out
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case(HEADER_FORWARD_TIMESTAMP))
        {
            out.push((
                "X-Postbox-Timestamp".to_string(),
                crate::now_secs().to_string(),
            ));
        }
        if !out
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case(HEADER_FORWARD_NONCE))
        {
            out.push((
                "X-Postbox-Nonce".to_string(),
                uuid::Uuid::now_v7().to_string(),
            ));
        }
    }
    out
}

fn decode_response_body(
    headers: &HashMap<String, String>,
    raw_body: Vec<u8>,
) -> Result<String, HttpClientError> {
    let is_gzip = headers.get("content-encoding").is_some_and(|v| {
        let tokens: Vec<&str> = v
            .split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        tokens.len() == 1
            && (tokens[0].eq_ignore_ascii_case("gzip") || tokens[0].eq_ignore_ascii_case("x-gzip"))
    });
    let decoded = if is_gzip && !raw_body.is_empty() {
        let mut decoder =
            MultiGzDecoder::new(raw_body.as_slice()).take(MAX_HTTP_RESPONSE_BYTES + 1);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out).map_err(|e| {
            HttpClientError::MalformedResponse(format!("invalid gzip body: {e}"))
        })?;
        if (out.len() as u64) > MAX_HTTP_RESPONSE_BYTES {
            return Err(HttpClientError::MalformedResponse(format!(
                "decompressed response exceeded {MAX_HTTP_RESPONSE_BYTES} byte limit"
            )));
        }
        out
    } else {
        raw_body
    };
    Ok(String::from_utf8_lossy(&decoded).to_string())
}

async fn http_request_pinned_https(
    method: &str,
    url: &str,
    pinned_addrs: &[SocketAddr],
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body_bytes: Vec<u8>,
    timeout: Duration,
) -> Result<HttpResponse, HttpClientError> {
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(HttpClientError::InvalidUrl(
            "URL must not contain whitespace or control characters".into(),
        ));
    }
    // `Url::parse` reads a backslash as a slash, so the host can differ from the validated one.
    if url.contains('\\') {
        return Err(HttpClientError::InvalidUrl(
            "URL must not contain a backslash".into(),
        ));
    }
    let parsed = reqwest::Url::parse(url)
        .map_err(|e| HttpClientError::InvalidUrl(format!("invalid HTTPS URL: {e}")))?;
    if parsed.scheme() != "https" {
        return Err(HttpClientError::InvalidUrl(format!(
            "unsupported scheme in `{url}`"
        )));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HttpClientError::InvalidUrl(
            "URL authority must not contain credentials".into(),
        ));
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| HttpClientError::InvalidUrl("empty host".into()))?;
    let path = parsed.path();
    let req_headers = enrich_forward_headers(method, path, extra_headers);

    let req_method = reqwest::Method::from_bytes(method.as_bytes())
        .map_err(|_| HttpClientError::InvalidUrl(format!("invalid HTTP method `{method}`")))?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .resolve_to_addrs(host, pinned_addrs)
        .build()
        .map_err(|e| HttpClientError::Io(std::io::Error::other(e.to_string())))?;

    let mut req = client.request(req_method, parsed);
    if let Some(tok) = bearer_token {
        req = req.header("Authorization", format!("Bearer {tok}"));
    }
    let mut has_accept_encoding = false;
    for (k, v) in &req_headers {
        if k.eq_ignore_ascii_case("accept-encoding") {
            has_accept_encoding = true;
        }
        req = req.header(k.as_str(), v.as_str());
    }
    if !has_accept_encoding {
        req = req.header("Accept-Encoding", "gzip");
    }
    if !body_bytes.is_empty() {
        req = req
            .header("Content-Type", "application/json")
            .body(body_bytes);
    }

    let mut resp = req.send().await.map_err(|e| {
        if e.is_timeout() {
            HttpClientError::Timeout
        } else {
            HttpClientError::Io(std::io::Error::other(e.to_string()))
        }
    })?;

    let status = resp.status().as_u16();
    let mut headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            let key = k.as_str().to_ascii_lowercase();
            let val = val.trim();
            if key == "content-encoding" {
                headers
                    .entry(key)
                    .and_modify(|cur: &mut String| {
                        cur.push_str(", ");
                        cur.push_str(val);
                    })
                    .or_insert_with(|| val.to_string());
            } else {
                headers.insert(key, val.to_string());
            }
        }
    }

    let mut raw_body = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        if e.is_timeout() {
            HttpClientError::Timeout
        } else {
            HttpClientError::Io(std::io::Error::other(e.to_string()))
        }
    })? {
        if (raw_body.len() as u64).saturating_add(chunk.len() as u64) > MAX_HTTP_RESPONSE_BYTES {
            return Err(HttpClientError::MalformedResponse(format!(
                "response exceeded {MAX_HTTP_RESPONSE_BYTES} byte limit"
            )));
        }
        raw_body.extend_from_slice(&chunk);
    }

    let body = decode_response_body(&headers, raw_body)?;
    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}

/// Perform one HTTP/1.1 or HTTPS JSON request connecting directly to pre-verified `SocketAddr`
/// entries (preventing DNS rebinding TOCTOU) while preserving the original `Host` header from `url`.
pub async fn http_request_pinned(
    method: &str,
    url: &str,
    pinned_addrs: &[SocketAddr],
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
    json_body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<HttpResponse, HttpClientError> {
    if pinned_addrs.is_empty() {
        return Err(HttpClientError::InvalidUrl(
            "pinned_addrs must contain at least one verified socket address".into(),
        ));
    }
    if let Some(tok) = bearer_token
        && tok.chars().any(|c| c.is_control())
    {
        return Err(HttpClientError::InvalidUrl(
            "bearer token must not contain control characters".into(),
        ));
    }
    for (k, v) in extra_headers {
        if k.is_empty()
            || k.chars().any(|c| c.is_control() || c == ':' || c.is_whitespace())
            || v.chars().any(|c| c.is_control())
        {
            return Err(HttpClientError::InvalidUrl(
                "extra HTTP header contains disallowed characters".into(),
            ));
        }
    }
    let body_bytes = match json_body {
        Some(v) => serde_json::to_vec(&v)
            .map_err(|e| HttpClientError::MalformedResponse(e.to_string()))?,
        None => Vec::new(),
    };
    if url.starts_with("https://") {
        return http_request_pinned_https(
            method,
            url,
            pinned_addrs,
            bearer_token,
            extra_headers,
            body_bytes,
            timeout,
        )
        .await;
    }

    let (host, port, path) = parse_http_url(url)?;
    let req = build_http_request(
        method,
        &host,
        port,
        &path,
        bearer_token,
        &enrich_forward_headers(method, &path, extra_headers),
        body_bytes.len(),
    );
    let addrs = pinned_addrs.to_vec();

    let raw_response = tokio::time::timeout(timeout, async move {
        let mut last_err = None;
        let mut connected = None;
        for addr in addrs {
            match TcpStream::connect(addr).await {
                Ok(s) => {
                    connected = Some(s);
                    break;
                }
                Err(e) => last_err = Some(e),
            }
        }
        let mut stream = match connected {
            Some(s) => s,
            None => {
                return Err(last_err.unwrap_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::AddrNotAvailable,
                        "no pinned address available",
                    )
                }));
            }
        };
        stream.write_all(req.as_bytes()).await?;
        if !body_bytes.is_empty() {
            stream.write_all(&body_bytes).await?;
        }
        stream.flush().await?;

        let mut buf = Vec::new();
        let mut limited = stream.take(MAX_HTTP_RESPONSE_BYTES + 1);
        limited.read_to_end(&mut buf).await?;
        Ok::<Vec<u8>, std::io::Error>(buf)
    })
    .await
    .map_err(|_| HttpClientError::Timeout)??;

    if raw_response.len() as u64 > MAX_HTTP_RESPONSE_BYTES {
        return Err(HttpClientError::MalformedResponse(format!(
            "response exceeded {MAX_HTTP_RESPONSE_BYTES} byte limit"
        )));
    }

    parse_http_response(&raw_response)
}

/// Perform one HTTP/1.1 JSON request over `tokio::net::TcpStream` with a timeout.
pub async fn http_request(
    method: &str,
    url: &str,
    bearer_token: Option<&str>,
    json_body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<HttpResponse, HttpClientError> {
    http_request_with_headers(method, url, bearer_token, &[], json_body, timeout).await
}

/// Perform one HTTP/1.1 JSON request with optional extra request headers.
pub async fn http_request_with_headers(
    method: &str,
    url: &str,
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
    json_body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<HttpResponse, HttpClientError> {
    let (host, port, path) = parse_http_url(url)?;
    if let Some(tok) = bearer_token
        && tok.chars().any(|c| c.is_control())
    {
        return Err(HttpClientError::InvalidUrl(
            "bearer token must not contain control characters".into(),
        ));
    }
    for (k, v) in extra_headers {
        if k.is_empty()
            || k.chars().any(|c| c.is_control() || c == ':' || c.is_whitespace())
            || v.chars().any(|c| c.is_control())
        {
            return Err(HttpClientError::InvalidUrl(
                "extra HTTP header contains disallowed characters".into(),
            ));
        }
    }
    let body_bytes = match json_body {
        Some(v) => serde_json::to_vec(&v)
            .map_err(|e| HttpClientError::MalformedResponse(e.to_string()))?,
        None => Vec::new(),
    };
    let req = build_http_request(
        method,
        &host,
        port,
        &path,
        bearer_token,
        &enrich_forward_headers(method, &path, extra_headers),
        body_bytes.len(),
    );

    let raw_response = tokio::time::timeout(timeout, async move {
        let mut stream = TcpStream::connect(format_host_port(&host, port)).await?;
        stream.write_all(req.as_bytes()).await?;
        if !body_bytes.is_empty() {
            stream.write_all(&body_bytes).await?;
        }
        stream.flush().await?;

        let mut buf = Vec::new();
        let mut limited = stream.take(MAX_HTTP_RESPONSE_BYTES + 1);
        limited.read_to_end(&mut buf).await?;
        Ok::<Vec<u8>, std::io::Error>(buf)
    })
    .await
    .map_err(|_| HttpClientError::Timeout)??;

    if raw_response.len() as u64 > MAX_HTTP_RESPONSE_BYTES {
        return Err(HttpClientError::MalformedResponse(format!(
            "response exceeded {MAX_HTTP_RESPONSE_BYTES} byte limit"
        )));
    }

    parse_http_response(&raw_response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn w8_federation_http_client_sends_accept_encoding_gzip_and_guards_bombs() {
        let payload = serde_json::json!({"ok": true, "items": vec!["postbox-federation"; 200]}).to_string();
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(payload.as_bytes()).unwrap();
        let gz = enc.finish().unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let gz_clone = gz.clone();
        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(
                req.contains("accept-encoding: gzip"),
                "federation http_client must send Accept-Encoding: gzip, got:\n{req}"
            );
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                gz_clone.len()
            );
            sock.write_all(hdr.as_bytes()).await.unwrap();
            sock.write_all(&gz_clone).await.unwrap();
        });

        let resp = http_request("GET", &format!("http://{addr}/api/peers"), None, None, Duration::from_secs(2))
            .await
            .unwrap();
        srv.await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, payload);

        // Gzip bomb exceeding MAX_HTTP_RESPONSE_BYTES must return MalformedResponse.
        let mut bomb_enc = GzEncoder::new(Vec::new(), Compression::best());
        bomb_enc
            .write_all(&vec![b'Z'; (MAX_HTTP_RESPONSE_BYTES as usize) + 2048])
            .unwrap();
        let bomb = bomb_enc.finish().unwrap();
        let raw_bomb_resp = [
            format!(
                "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\n\r\n",
                bomb.len()
            )
            .into_bytes(),
            bomb,
        ]
        .concat();
        let err = parse_http_response(&raw_bomb_resp).unwrap_err();
        assert!(
            matches!(err, HttpClientError::MalformedResponse(_)),
            "expected MalformedResponse for gzip bomb, got: {err:?}"
        );
    }

    #[test]
    fn s7_f1_host_header_brackets_ipv6_hosts() {
        for (host, expected) in [
            ("::1", "\r\nHost: [::1]:7740\r\n"),
            ("127.0.0.1", "\r\nHost: 127.0.0.1:7740\r\n"),
            ("hub.example.com", "\r\nHost: hub.example.com:7740\r\n"),
        ] {
            let req = build_http_request("GET", host, 7740, "/x", None, &[], 0);
            assert!(req.contains(expected), "{host}: {req}");
        }
    }

    /// Answer one request with 200 and return its text.
    async fn capture_one_request(listener: tokio::net::TcpListener) -> String {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let n = sock.read(&mut buf).await.unwrap();
        sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await
            .unwrap();
        String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase()
    }

    #[tokio::test]
    async fn s7_f1_pinned_request_sends_a_bracketed_ipv6_host_header() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pinned = listener.local_addr().unwrap();
        let srv = tokio::spawn(capture_one_request(listener));
        let resp = http_request_pinned(
            "GET",
            "http://[::1]:7740/healthz",
            &[pinned],
            None,
            &[],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(resp.status, 200);
        let req = srv.await.unwrap();
        assert!(req.contains("\r\nhost: [::1]:7740\r\n"), "{req}");
    }

    #[tokio::test]
    async fn s7_f1_plain_client_attaches_replay_headers_only_to_federation_forward() {
        for (path, expected) in [("/api/federation/forward", true), ("/api/peers/send", false)] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}{path}", listener.local_addr().unwrap());
            let srv = tokio::spawn(capture_one_request(listener));
            http_request("POST", &url, None, None, Duration::from_secs(2))
                .await
                .unwrap();
            let req = srv.await.unwrap();
            for name in [HEADER_FORWARD_TIMESTAMP, HEADER_FORWARD_NONCE] {
                assert_eq!(req.contains(&format!("\r\n{name}: ")), expected, "{path} {name}: {req}");
            }
        }

        // A caller that sets the headers keeps its own values.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/federation/forward", listener.local_addr().unwrap());
        let srv = tokio::spawn(capture_one_request(listener));
        http_request_with_headers(
            "POST",
            &url,
            None,
            &[("X-Postbox-Timestamp", "7"), ("X-Postbox-Nonce", "own")],
            None,
            Duration::from_secs(2),
        )
        .await
        .unwrap();
        let req = srv.await.unwrap();
        assert_eq!(req.matches(HEADER_FORWARD_NONCE).count(), 1, "{req}");
        assert!(req.contains("\r\nx-postbox-nonce: own\r\n"), "{req}");
        assert!(req.contains("\r\nx-postbox-timestamp: 7\r\n"), "{req}");
    }

    #[tokio::test]
    async fn s7_f1_pinned_https_rejects_a_backslash_before_it_connects() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pinned = listener.local_addr().unwrap();
        drop(listener);
        for url in [
            r"https://hub.example.com\@evil.example.com/api/peers",
            r"https://hub.example.com\api/peers",
        ] {
            let err = http_request_pinned("GET", url, &[pinned], None, &[], None, Duration::from_secs(2))
                .await
                .unwrap_err();
            assert!(matches!(err, HttpClientError::InvalidUrl(_)), "{url}: {err:?}");
        }
    }
}
