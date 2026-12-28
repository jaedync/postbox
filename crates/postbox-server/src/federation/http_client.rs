//! Minimal zero-dependency HTTP/1.1 client for federation forwarding and CLI requests.

use std::collections::HashMap;
use std::io::Read;
use std::net::SocketAddr;
use std::time::Duration;

use flate2::read::MultiGzDecoder;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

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

    let (host, port) = parse_host_port(authority)?;
    if host.is_empty() {
        return Err(HttpClientError::InvalidUrl("empty host".into()));
    }
    Ok((host, port, path_and_query.to_string()))
}

fn parse_host_port(authority: &str) -> Result<(String, u16), HttpClientError> {
    if authority.starts_with('[') {
        let close = authority
            .find(']')
            .ok_or_else(|| HttpClientError::InvalidUrl("unclosed IPv6 host".into()))?;
        let host = &authority[1..close];
        let after = &authority[close + 1..];
        let port = if let Some(port_str) = after.strip_prefix(':') {
            port_str
                .parse::<u16>()
                .map_err(|_| HttpClientError::InvalidUrl("invalid port".into()))?
        } else {
            80
        };
        Ok((host.to_string(), port))
    } else if let Some((host, port_str)) = authority.rsplit_once(':') {
        let port = port_str
            .parse::<u16>()
            .map_err(|_| HttpClientError::InvalidUrl("invalid port".into()))?;
        Ok((host.to_string(), port))
    } else {
        Ok((authority.to_string(), 80))
    }
}

pub(super) fn decode_chunked_body(raw: &[u8]) -> Result<Vec<u8>, HttpClientError> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < raw.len() {
        let Some(rel_crlf) = raw[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err(HttpClientError::MalformedResponse(
                "missing chunk size terminator".into(),
            ));
        };
        let size_line = std::str::from_utf8(&raw[pos..pos + rel_crlf])
            .map_err(|_| HttpClientError::MalformedResponse("non-UTF-8 chunk size".into()))?;
        let hex_size = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex_size, 16)
            .map_err(|_| HttpClientError::MalformedResponse(format!("bad chunk size `{hex_size}`")))?;
        pos += rel_crlf + 2;
        if size == 0 {
            break;
        }
        if pos + size + 2 > raw.len() {
            return Err(HttpClientError::MalformedResponse(
                "truncated chunk body".into(),
            ));
        }
        out.extend_from_slice(&raw[pos..pos + size]);
        pos += size + 2;
    }
    Ok(out)
}

fn build_http_request(
    method: &str,
    host: &str,
    port: u16,
    path: &str,
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
    body_len: usize,
) -> String {
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n");
    if let Some(tok) = bearer_token {
        req.push_str(&format!("Authorization: Bearer {tok}\r\n"));
    }
    let mut has_accept_encoding = false;
    for (k, v) in extra_headers {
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
    let enriched = enrich_forward_headers(method, &path, extra_headers);
    let enriched_refs: Vec<(&str, &str)> = enriched
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let req = build_http_request(
        method,
        &host,
        port,
        &path,
        bearer_token,
        &enriched_refs,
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
        extra_headers,
        body_bytes.len(),
    );

    let raw_response = tokio::time::timeout(timeout, async move {
        let addr = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        let mut stream = TcpStream::connect(addr).await?;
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
}
