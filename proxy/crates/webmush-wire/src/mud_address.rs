// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Telling the client the address its MUD connection reached, and warning
//! the operator when that address is in a private network.
//!
//! `MUSHclient` shows the address it resolved a world's site to, and scripts
//! read it; a browser connecting through the relay by a target name never
//! learns it unless the relay says. The relay says so in the `connected`
//! message while `send_mud_address` is on (the default). An address in a
//! private network says something about where the relay runs, so the
//! operator is warned once per target that clients are told it.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use crate::CONNECTED_MESSAGE;
use crate::client::canonical;
use crate::config::{Config, Target};

/// The `connected` control message: with the address the connection reached
/// when there is one to tell, otherwise exactly [`CONNECTED_MESSAGE`].
///
/// The address is written without a port; an IPv4 address mapped into IPv6
/// is written as the IPv4 address, IPv6 in its usual text form without
/// brackets.
#[must_use]
pub fn connected_message(address: Option<IpAddr>) -> String {
    match address {
        // An address's text is digits, dots, hex letters and colons, none of
        // which JSON escapes.
        Some(ip) => format!(r#"{{"t":"connected","address":"{}"}}"#, canonical(ip)),
        None => CONNECTED_MESSAGE.to_string(),
    }
}

/// Is this address in a private network: IPv4 10/8, 172.16/12, 192.168/16,
/// shared address space 100.64/10, loopback 127/8, link-local 169.254/16;
/// IPv6 loopback `::1`, unique local `fc00::/7`, link-local `fe80::/10`; and the
/// IPv4 ranges' IPv4-mapped forms.
#[must_use]
pub fn is_private(ip: IpAddr) -> bool {
    match canonical(ip) {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    let first = ip.segments()[0];
    ip == Ipv6Addr::LOCALHOST || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
}

/// What a target's configured host shows before any lookup: `Some(text)`
/// when it is a literal private address or `localhost`, the text being the
/// host as configured; `None` for any other host, including every other
/// host name, which can only be judged once it is resolved.
#[must_use]
pub fn private_by_configuration(target: &Target) -> Option<String> {
    let (host, _port) = target.address.rsplit_once(':')?;
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    if host.eq_ignore_ascii_case("localhost") {
        return Some(host.to_string());
    }
    let ip: IpAddr = host.parse().ok()?;
    is_private(ip).then(|| canonical(ip).to_string())
}

/// The targets warned of at start, with the host each was judged by, while
/// the setting is on; none while it is off.
#[must_use]
pub fn private_at_start(config: &Config) -> Vec<(String, String)> {
    if !config.send_mud_address {
        return Vec::new();
    }
    config
        .targets
        .iter()
        .filter_map(|(name, t)| private_by_configuration(t).map(|h| (name.clone(), h)))
        .collect()
}

/// The operator's warning for a target at a private address.
#[must_use]
pub fn private_warning(target: &str, address: &str) -> String {
    format!(
        "warning: target {target:?} is at a private address ({address}), and clients are told \
         the address their connection reaches; send_mud_address = false stops that"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn the_message_with_and_without_an_address() {
        assert_eq!(connected_message(None), r#"{"t":"connected"}"#);
        assert_eq!(
            connected_message(Some(ip("198.51.100.202"))),
            r#"{"t":"connected","address":"198.51.100.202"}"#
        );
        assert_eq!(
            connected_message(Some(ip("2001:db8::1"))),
            r#"{"t":"connected","address":"2001:db8::1"}"#
        );
        assert_eq!(
            connected_message(Some(ip("::ffff:192.0.2.7"))),
            r#"{"t":"connected","address":"192.0.2.7"}"#
        );
    }

    #[test]
    fn private_ranges_and_their_edges() {
        let private = [
            "10.0.0.0",
            "10.255.255.255",
            "172.16.0.0",
            "172.31.255.255",
            "192.168.0.1",
            "100.64.0.0",
            "100.127.255.255",
            "127.0.0.1",
            "127.255.255.254",
            "169.254.1.1",
            "::1",
            "fc00::1",
            "fdff:ffff::1",
            "fe80::1",
            "febf::1",
            "::ffff:10.1.2.3",
            "::ffff:127.0.0.1",
            "::ffff:192.168.9.9",
        ];
        for a in private {
            assert!(is_private(ip(a)), "{a} should be private");
        }
        let public = [
            "9.255.255.255",
            "11.0.0.0",
            "172.15.255.255",
            "172.32.0.0",
            "192.167.255.255",
            "192.169.0.0",
            "100.63.255.255",
            "100.128.0.0",
            "128.0.0.1",
            "169.253.255.255",
            "169.255.0.0",
            "198.51.100.202",
            "8.8.8.8",
            "0.0.0.0",
            "::",
            "::2",
            "2001:db8::1",
            "fbff::1",
            "fec0::1",
            "::ffff:8.8.8.8",
        ];
        for a in public {
            assert!(!is_private(ip(a)), "{a} should not be private");
        }
    }

    #[test]
    fn hosts_judged_before_a_lookup() {
        let t = |address: &str| Target {
            address: address.to_string(),
            title: String::new(),
        };
        assert_eq!(
            private_by_configuration(&t("127.0.0.1:4000")),
            Some("127.0.0.1".into())
        );
        assert_eq!(
            private_by_configuration(&t("LocalHost:23")),
            Some("LocalHost".into())
        );
        assert_eq!(private_by_configuration(&t("[::1]:23")), Some("::1".into()));
        assert_eq!(
            private_by_configuration(&t("[::ffff:10.0.0.1]:23")),
            Some("10.0.0.1".into())
        );
        assert_eq!(private_by_configuration(&t("192.0.2.1:23")), None);
        assert_eq!(private_by_configuration(&t("[2001:db8::1]:23")), None);
        assert_eq!(
            private_by_configuration(&t("amethystmud.example:4000")),
            None
        );
        assert_eq!(private_by_configuration(&t("mud.localhost:4000")), None);
    }

    #[test]
    fn targets_warned_of_at_start_follow_the_setting() {
        let text = "[targets.a]\naddress = \"10.1.1.1:23\"\n\
                    [targets.b]\naddress = \"mud.example.org:23\"\n\
                    [targets.c]\naddress = \"localhost:23\"\n";
        let on = parse(text).unwrap();
        assert_eq!(
            private_at_start(&on),
            vec![
                ("a".to_string(), "10.1.1.1".to_string()),
                ("c".to_string(), "localhost".to_string())
            ]
        );
        let off = parse(&format!("send_mud_address = false\n{text}")).unwrap();
        assert!(private_at_start(&off).is_empty());
    }

    #[test]
    fn the_warning_names_the_target_the_address_and_the_setting() {
        assert_eq!(
            private_warning("hold", "127.0.0.1"),
            "warning: target \"hold\" is at a private address (127.0.0.1), and clients are told \
             the address their connection reaches; send_mud_address = false stops that"
        );
    }
}
