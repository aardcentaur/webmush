// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The client's address: the TCP peer, or the last address
//! in `X-Forwarded-For` when the peer is a trusted reverse proxy.

use std::net::{IpAddr, SocketAddr};

/// The address a connection is counted and logged under.
///
/// `forwarded_for` holds every `X-Forwarded-For` header value in the order
/// received. The last address of the last value is the one the trusted proxy
/// itself added; earlier ones were written by the client and are not
/// believed. A value that does not parse falls back to the peer.
#[must_use]
pub fn client_address<'a>(
    peer: IpAddr,
    forwarded_for: impl IntoIterator<Item = &'a [u8]>,
    trusted_proxies: &[IpAddr],
) -> IpAddr {
    if !trusted_proxies.contains(&canonical(peer)) && !trusted_proxies.contains(&peer) {
        return peer;
    }
    let last = forwarded_for
        .into_iter()
        .filter_map(|v| std::str::from_utf8(v).ok())
        .filter_map(|v| v.rsplit(',').next())
        .last();
    last.and_then(parse_one).unwrap_or(peer)
}

/// An IPv4 address mapped into IPv6 (`::ffff:1.2.3.4`) as plain IPv4.
#[must_use]
pub fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        IpAddr::V4(_) => ip,
    }
}

fn parse_one(s: &str) -> Option<IpAddr> {
    let s = s.trim();
    if let Ok(ip) = s.parse::<IpAddr>() {
        return Some(canonical(ip));
    }
    // Some proxies write "1.2.3.4:5678" or "[::1]:5678".
    s.parse::<SocketAddr>().ok().map(|a| canonical(a.ip()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn an_untrusted_peer_is_the_client() {
        let got = client_address(ip("10.0.0.9"), [b"1.2.3.4".as_slice()], &[ip("127.0.0.1")]);
        assert_eq!(got, ip("10.0.0.9"));
    }

    #[test]
    fn a_trusted_peer_passes_the_last_forwarded_address() {
        let trusted = [ip("127.0.0.1")];
        let got = client_address(
            ip("127.0.0.1"),
            [
                b"6.6.6.6, 1.1.1.1".as_slice(),
                b"9.9.9.9 , 2.2.2.2 ".as_slice(),
            ],
            &trusted,
        );
        assert_eq!(got, ip("2.2.2.2"));
        let got = client_address(ip("127.0.0.1"), [b"[2001:db8::1]:443".as_slice()], &trusted);
        assert_eq!(got, ip("2001:db8::1"));
        let got = client_address(ip("127.0.0.1"), [b"1.2.3.4:80".as_slice()], &trusted);
        assert_eq!(got, ip("1.2.3.4"));
    }

    #[test]
    fn a_trusted_peer_without_a_usable_header_is_the_client() {
        let trusted = [ip("127.0.0.1")];
        assert_eq!(
            client_address(ip("127.0.0.1"), [], &trusted),
            ip("127.0.0.1")
        );
        assert_eq!(
            client_address(ip("127.0.0.1"), [b"unknown".as_slice()], &trusted),
            ip("127.0.0.1")
        );
        assert_eq!(
            client_address(ip("127.0.0.1"), [b"1.2.3.4, ".as_slice()], &trusted),
            ip("127.0.0.1")
        );
    }

    #[test]
    fn mapped_addresses_match_plain_ones() {
        let got = client_address(
            ip("::ffff:127.0.0.1"),
            [b"5.5.5.5".as_slice()],
            &[ip("127.0.0.1")],
        );
        assert_eq!(got, ip("5.5.5.5"));
        assert_eq!(canonical(ip("::ffff:1.2.3.4")), ip("1.2.3.4"));
        assert_eq!(canonical(ip("::1")), ip("::1"));
    }
}
