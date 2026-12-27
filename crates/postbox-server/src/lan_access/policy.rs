//! Only explicit TCP peers may supply a LAN client address. Rate limits use a separate list.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv6Addr};

use axum::http::{HeaderMap, HeaderValue, header, uri::Authority};
use ipnet::IpNet;

use super::{LAN_HOST_SUFFIXES, PROXY_HEADERS, is_lan_ip};
use crate::password_auth::normalize_ip;

#[derive(Default)]
pub struct LanPolicy {
    proxies: Vec<IpNet>,
    hosts: HashSet<String>,
}

impl LanPolicy {
    /// Validate both lists before opening the database or binding a socket.
    pub fn parse(cidrs: Option<&str>, hosts: Option<&str>) -> Result<Self, String> {
        let mut policy = Self::default();
        for entry in entries(cidrs) {
            let net = proxy_network(entry).ok_or(
                "Invalid --passwordless-lan-trust-proxy-cidrs. Use comma-separated IP addresses or CIDR networks.",
            )?;
            policy.proxies.push(net);
        }
        for entry in entries(hosts) {
            let name = entry.strip_suffix('.').unwrap_or(entry);
            if !valid_hostname(name) {
                return Err("Invalid --passwordless-lan-hosts. Use lowercase hostnames without ports or wildcards.".into());
            }
            policy.hosts.insert(name.to_owned());
        }
        Ok(policy)
    }

    pub(crate) fn trusts(&self, ip: IpAddr) -> bool {
        let ip = normalize_ip(ip);
        self.proxies.iter().any(|net| net.contains(&ip))
    }

    pub(super) fn allows(&self, peer: Option<IpAddr>, headers: &HeaderMap) -> bool {
        let Some(ip) = peer else { return false };
        // A declared proxy must identify its client, even if the proxy itself is on the LAN.
        let client_on_lan = if self.trusts(ip) {
            final_forwarded_ip(headers).is_some_and(is_lan_ip)
        } else {
            !has_proxy_headers(headers) && is_lan_ip(ip)
        };
        client_on_lan && self.allows_host(headers)
    }

    pub(super) fn allows_host(&self, headers: &HeaderMap) -> bool {
        let mut hosts = headers.get_all(header::HOST).iter();
        let (Some(name), None) = (hosts.next().and_then(host_name), hosts.next()) else {
            return false;
        };
        // One authority per header. A list or a second line is ambiguous.
        let mut forwarded = headers.get_all("x-forwarded-host").iter();
        if let Some(raw) = forwarded.next()
            && (forwarded.next().is_some() || host_name(raw).as_ref() != Some(&name))
        {
            return false;
        }
        if let Ok(ip) = name.trim_matches(['[', ']']).parse::<IpAddr>() {
            return is_lan_ip(ip);
        }
        !name.contains('.')
            || LAN_HOST_SUFFIXES
                .iter()
                .any(|suffix| name.ends_with(suffix))
            || self.hosts.contains(&name)
    }
}

/// Only the proxy's final field can establish LAN access. Earlier fields may come from the client.
fn final_forwarded_ip(headers: &HeaderMap) -> Option<IpAddr> {
    let last = headers.get_all("x-forwarded-for").iter().next_back()?;
    last.to_str().ok()?.rsplit(',').next()?.trim().parse().ok()
}

fn entries(list: Option<&str>) -> impl Iterator<Item = &str> {
    list.into_iter()
        .flat_map(|raw| raw.split(','))
        .map(str::trim)
}

fn proxy_network(entry: &str) -> Option<IpNet> {
    if let Ok(ip) = entry.parse::<IpAddr>() {
        return Some(normalize_ip(ip).into());
    }
    let net = entry.parse::<IpNet>().ok()?;
    // Mapped addresses have 96 extra bits. Never interpret their prefix as an IPv4 prefix.
    if let IpAddr::V6(ip) = net.addr()
        && let Some(v4) = ip.to_ipv4_mapped()
    {
        return IpNet::new(v4.into(), net.prefix_len().checked_sub(96)?).ok();
    }
    Some(net)
}

fn valid_hostname(name: &str) -> bool {
    name.len() <= 253
        && name.parse::<IpAddr>().is_err()
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn host_name(value: &HeaderValue) -> Option<String> {
    let raw = value.to_str().ok()?.trim();
    // Authority also accepts user information and nonnumeric ports. Host permits neither.
    if raw.contains('@') {
        return None;
    }
    let authority = raw.parse::<Authority>().ok()?;
    let name = authority.host();
    // Authority checks bracket pairing but permits non-IP text and zone identifiers.
    if let Some(address) = name.strip_prefix('[') {
        address.strip_suffix(']')?.parse::<Ipv6Addr>().ok()?;
    } else if name.contains(['[', ']']) {
        return None;
    }
    let rest = raw.strip_prefix(name)?;
    if !rest.is_empty() {
        let port = rest.strip_prefix(':')?;
        if !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().ok()? == 0 {
            return None;
        }
    }
    let name = name.strip_suffix('.').unwrap_or(name);
    (!name.is_empty() && !name.contains(',')).then(|| name.to_ascii_lowercase())
}

pub(super) fn has_proxy_headers(headers: &HeaderMap) -> bool {
    headers.keys().any(|name| {
        name.as_str().starts_with("x-forwarded") || PROXY_HEADERS.contains(&name.as_str())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_every_proxy_and_host_entry() {
        for invalid in [
            "",
            "1.2.3",
            "192.0.2.1/33",
            "::1/129",
            "127.0.0.1,",
            "::ffff:192.0.2.1/24",
            "127.0.0.1:443",
        ] {
            assert!(LanPolicy::parse(Some(invalid), None).is_err(), "{invalid}");
        }
        for invalid in [
            "",
            "*.example.com",
            "https://postbox.example.com",
            "hub/path",
            "hub:443",
            "127.0.0.1",
            "Hub.example.com",
            "hub..example.com",
            "-hub.example.com",
            "hub-,other",
            "hub,",
            &"a".repeat(64),
        ] {
            assert!(LanPolicy::parse(None, Some(invalid)).is_err(), "{invalid}");
        }
        let policy = LanPolicy::parse(
            Some("::ffff:172.21.0.0/120, 2001:db8::/64"),
            Some("hub.example.com."),
        )
        .unwrap();
        assert!(policy.trusts("172.21.0.2".parse().unwrap()));
        assert!(!policy.trusts("172.21.1.2".parse().unwrap()));
        assert!(policy.trusts("2001:db8::1".parse().unwrap()));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::HOST,
            HeaderValue::from_static("HUB.example.com.:443"),
        );
        assert!(policy.allows(Some("100.64.0.1".parse().unwrap()), &headers));
        assert!(!policy.allows(Some("2001:db8::1".parse().unwrap()), &headers));
    }

    #[test]
    fn bracketed_hosts_require_an_ipv6_literal() {
        for raw in [
            "[]",
            "[invalid]",
            "[2001:db8::1%25eth0]",
            "a[b]",
            "[127.0.0.1]",
        ] {
            assert_eq!(host_name(&HeaderValue::from_static(raw)), None, "{raw}");
        }
        for name in ["[::1]", "[fd7a:115c:a1e0::1]", "[2001:db8::1]"] {
            let header = HeaderValue::from_str(&format!("{name}:443")).unwrap();
            assert_eq!(host_name(&header).as_deref(), Some(name));
        }
    }

    #[test]
    fn forwarding_order_depends_only_on_the_final_field() {
        let policy = LanPolicy::parse(Some("172.21.0.2"), None).unwrap();
        let peer = Some("172.21.0.2".parse().unwrap());
        // Every sequence of four fields, split across one to four header lines.
        let fields = [
            ("100.64.0.10", true),
            ("198.51.100.9", false),
            ("unknown", false),
            ("", false),
        ];
        for mut sequence in 0..fields.len().pow(4) {
            let values: [_; 4] = std::array::from_fn(|_| {
                let field = fields[sequence % fields.len()];
                sequence /= fields.len();
                field
            });
            let expected = values[3].1;
            for breaks in 0..8 {
                let mut headers = HeaderMap::new();
                headers.insert(header::HOST, HeaderValue::from_static("hub.local"));
                let mut line = String::new();
                for (i, (field, _)) in values.iter().enumerate() {
                    line.push_str(field);
                    if i == 3 || breaks & (1 << i) != 0 {
                        headers.append("x-forwarded-for", HeaderValue::from_str(&line).unwrap());
                        line.clear();
                    } else {
                        line.push_str(", ");
                    }
                }
                assert_eq!(policy.allows(peer, &headers), expected, "{headers:?}");
            }
        }
    }
}
