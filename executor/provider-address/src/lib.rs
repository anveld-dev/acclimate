use std::io::{Error, ErrorKind, Result};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

pub fn host_allowed(host: &str, allowlist: &str) -> bool {
    allowlist.split(',').any(|s| {
        !s.trim().is_empty()
            && s.trim()
                .eq_ignore_ascii_case(host.trim_matches(['[', ']']).trim_end_matches('.'))
    })
}

pub fn address_allowed(ip: IpAddr, allowed: bool) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => ipv4_allowed(v, allowed),
        IpAddr::V6(v) => {
            ipv6_allowed(v, allowed) && embedded_ipv4(v).is_none_or(|v| ipv4_allowed(v, allowed))
        }
    }
}

fn ipv4_allowed(v: Ipv4Addr, allowed: bool) -> bool {
    !v.is_unspecified()
        && !v.is_multicast()
        && (allowed || !v.is_loopback())
        && !v.is_link_local()
        && !v.is_broadcast()
        && !matches!(v.octets(), [100, 100, 100, 200] | [168, 63, 129, 16])
        && (allowed || !v.is_private() && !matches!(v.octets(), [100, 64..=127, _, _]))
}

fn ipv6_allowed(v: Ipv6Addr, allowed: bool) -> bool {
    !v.is_unspecified()
        && !v.is_multicast()
        && (allowed || !v.is_loopback())
        && !v.is_unicast_link_local()
        && v.segments() != [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254]
        && (allowed || !v.is_unique_local())
}

/// The IPv4 address a translator or tunnel would reach for this IPv6 address. An IPv4-mapped
/// address is already IPv4 after `to_canonical`.
fn embedded_ipv4(v: Ipv6Addr) -> Option<Ipv4Addr> {
    let [.., w, x, y, z] = v.octets();
    let last = Ipv4Addr::new(w, x, y, z);
    match v.segments() {
        // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052).
        [0x64, 0xff9b, 0, 0, 0, 0, _, _] => Some(last),
        // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215), read as the common /96 layout.
        [0x64, 0xff9b, 1, ..] => Some(last),
        // 6to4 2002::/16 (RFC 3056) carries the IPv4 address in bits 16 to 47.
        [0x2002, high, low, ..] => Some(Ipv4Addr::from((u32::from(high) << 16) | u32::from(low))),
        // SIIT IPv4-translated ::ffff:0:0/96 (RFC 2765).
        [0, 0, 0, 0, 0xffff, 0, _, _] => Some(last),
        // Deprecated IPv4-compatible ::/96 (RFC 4291). `::` and `::1` keep their IPv6 meaning.
        [0, 0, 0, 0, 0, 0, _, _] if u32::from(last) > 1 => Some(last),
        _ => None,
    }
}

pub const MALFORMED: &str = "The provider base URL is not a valid address. Enter a full URL such as https://api.example.com/v1.";
pub const HTTP_NOT_LISTED: &str = "Plain HTTP is allowed only for hosts listed in ACCLIMATE_PROVIDER_HTTP_HOSTS on the service and the executor. Use https, or ask an operator to list this host.";
pub const EXTRA_PARTS: &str =
    "Remove the user name, password, query or fragment from the provider base URL.";
pub const PRIVATE_NOT_LISTED: &str = "The provider base URL points to a private or local address. To allow it, an operator must list the host in ACCLIMATE_PROVIDER_HTTP_HOSTS on the service and the executor.";
pub const RESERVED: &str = "The provider base URL points to a reserved or cloud metadata address, which is never allowed. Use the provider's own address.";

pub fn validate_endpoint(endpoint: &str, allowlist: &str) -> Result<()> {
    let refuse = |message: &str| Error::new(ErrorKind::InvalidInput, message.to_owned());
    let url = reqwest::Url::parse(endpoint).map_err(|_| refuse(MALFORMED))?;
    let host = url
        .host_str()
        .ok_or_else(|| refuse(MALFORMED))?
        .trim_matches(['[', ']'])
        .trim_end_matches('.');
    let allowed = host_allowed(host, allowlist);
    match url.scheme() {
        "https" => {}
        "http" if allowed => {}
        "http" => return Err(refuse(HTTP_NOT_LISTED)),
        _ => return Err(refuse(MALFORMED)),
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(refuse(EXTRA_PARTS));
    }
    let ip = host.parse::<IpAddr>().ok();
    if matches!(host, "metadata.google.internal" | "metadata.goog")
        || ip.is_some_and(|ip| !address_allowed(ip, true))
    {
        return Err(refuse(RESERVED));
    }
    if ip.is_some_and(|ip| !address_allowed(ip, allowed))
        || !allowed && (host == "localhost" || host.ends_with(".localhost"))
    {
        return Err(refuse(PRIVATE_NOT_LISTED));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn provider_addresses() {
        assert!(validate_endpoint("https://example.org", "").is_ok());
        assert!(validate_endpoint("http://127.0.0.1", "127.0.0.1").is_ok());
        let message =
            |url: &str, allowlist: &str| validate_endpoint(url, allowlist).unwrap_err().to_string();
        for (url, expected) in [
            ("https://10.0.0.1", PRIVATE_NOT_LISTED),
            ("https://100.64.0.1", PRIVATE_NOT_LISTED),
            ("https://[fe80::1]", RESERVED),
            ("http://example.org", HTTP_NOT_LISTED),
            ("https://localhost", PRIVATE_NOT_LISTED),
            ("https://[::ffff:127.0.0.1]", PRIVATE_NOT_LISTED),
            ("https://169.254.169.254", RESERVED),
            ("https://[fd00:ec2::254]", RESERVED),
            ("https://100.100.100.200", RESERVED),
            ("https://metadata.google.internal", RESERVED),
            ("not a url", MALFORMED),
            ("ftp://example.org", MALFORMED),
            ("https://user@example.org", EXTRA_PARTS),
            ("https://example.org/v1?x=1", EXTRA_PARTS),
        ] {
            assert_eq!(message(url, "169.254.169.254"), expected, "{url}");
        }
        assert!(validate_endpoint("http://cliproxy:8317/v1", "cliproxy").is_ok());
        // IPv4 addresses embedded in IPv6 follow the IPv4 rules.
        let message = |url: &str, allowlist: &str| {
            validate_endpoint(url, allowlist)
                .err()
                .map(|e| e.to_string())
        };
        for (url, expected) in [
            // NAT64 well-known prefix and local-use prefix.
            ("https://[64:ff9b::a9fe:a9fe]", Some(RESERVED)),
            ("https://[64:ff9b::10.0.0.1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[64:ff9b::127.0.0.1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[64:ff9b:1::169.254.169.254]", Some(RESERVED)),
            (
                "https://[64:ff9b:1:ab::192.168.1.1]",
                Some(PRIVATE_NOT_LISTED),
            ),
            ("https://[64:ff9b::8.8.8.8]", None),
            // 6to4 carries the IPv4 address in bits 16 to 47.
            ("https://[2002:a9fe:a9fe::1]", Some(RESERVED)),
            ("https://[2002:a00:1::1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[2002:6440:1::1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[2002:808:808::1]", None),
            // SIIT IPv4-translated and deprecated IPv4-compatible addresses.
            ("https://[::ffff:0:169.254.169.254]", Some(RESERVED)),
            ("https://[::ffff:0:10.0.0.1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[::169.254.169.254]", Some(RESERVED)),
            ("https://[::10.0.0.1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[::8.8.8.8]", None),
            ("https://[::ffff:169.254.169.254]", Some(RESERVED)),
            // Addresses without an embedded IPv4 address keep their meaning.
            ("https://[::1]", Some(PRIVATE_NOT_LISTED)),
            ("https://[::]", Some(RESERVED)),
            ("https://[2001:4860:4860::8888]", None),
            ("https://[fd00::1]", Some(PRIVATE_NOT_LISTED)),
        ] {
            assert_eq!(message(url, "").as_deref(), expected, "{url}");
        }
        // A listed host may use a private address but never a reserved one.
        for (host, expected) in [
            ("64:ff9b::a00:1", None),
            ("2002:a00:1::1", None),
            ("::1", None),
            ("64:ff9b::a9fe:a9fe", Some(RESERVED)),
            ("2002:a9fe:a9fe::1", Some(RESERVED)),
            ("::ffff:0:a9fe:a9fe", Some(RESERVED)),
        ] {
            let url = format!("http://[{host}]/v1");
            assert_eq!(message(&url, host).as_deref(), expected, "{url}");
        }
        assert!(!address_allowed(
            "64:ff9b::a9fe:a9fe".parse().unwrap(),
            true
        ));
        assert!(address_allowed("64:ff9b::808:808".parse().unwrap(), false));
    }
}
