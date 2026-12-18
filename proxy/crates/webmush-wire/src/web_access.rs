// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

use std::net::Ipv4Addr;

use crate::config::ConfigError;

fn err<T>(msg: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError(msg.into()))
}

const EXAMPLE: &str = "\"https://raw.githubusercontent.com/owner/repo/\"";

/// The entry that allows every HTTPS site, as `connect-src` writes it.
pub const ANY_HTTPS_SITE: &str = "https:";

pub(crate) fn parse_web_access(list: Vec<String>) -> Result<Vec<String>, ConfigError> {
    let mut out: Vec<String> = Vec::with_capacity(list.len());
    let mut any = false;
    for s in list {
        if s.eq_ignore_ascii_case(ANY_HTTPS_SITE) {
            any = true;
            continue;
        }
        let entry = check_entry(&s)?;
        if !out.contains(&entry) {
            out.push(entry);
        }
    }
    Ok(if any {
        vec![ANY_HTTPS_SITE.to_string()]
    } else {
        out
    })
}

fn check_entry(s: &str) -> Result<String, ConfigError> {
    let bad = |why: &str| {
        err(format!(
            "web_access: {s:?} {why}; give an HTTPS address such as {EXAMPLE}"
        ))
    };
    if s.chars().any(char::is_whitespace) {
        return bad("has whitespace");
    }
    if s.contains(',') || s.contains(';') {
        return bad("has a comma or semicolon");
    }
    if s.contains(['"', '\'']) {
        return bad("has a quote");
    }
    if s.chars().any(|c| !c.is_ascii() || c.is_ascii_control()) {
        return bad("has a character that is not printable ASCII");
    }
    if s.contains('\\') {
        return bad("has a backslash");
    }
    let Some((scheme, rest)) = s.split_at_checked(8) else {
        return bad("does not start with https://");
    };
    if !scheme.eq_ignore_ascii_case("https://") {
        return bad("does not start with https://");
    }
    if rest.contains('?') {
        return bad("has a query");
    }
    if rest.contains('#') {
        return bad("has a fragment");
    }
    let (authority, path) = rest.find('/').map_or((rest, ""), |i| rest.split_at(i));
    if authority.contains('@') {
        return bad("has credentials");
    }
    if authority.starts_with('[') {
        return bad("is an IP address, not a host name");
    }
    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if host.is_empty() {
        return bad("has no host");
    }
    let port = match port {
        None => None,
        Some(p) => match p.parse::<u16>() {
            Ok(443) if p.bytes().all(|b| b.is_ascii_digit()) => None,
            Ok(n) if n != 0 && p.bytes().all(|b| b.is_ascii_digit()) => Some(n),
            _ => return bad("has a port that is not a number from 1 to 65535"),
        },
    };
    let host = host.to_ascii_lowercase();
    if host.parse::<Ipv4Addr>().is_ok() {
        return bad("is an IP address, not a host name");
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return bad("is localhost");
    }
    if !is_dns_name(&host) {
        return bad("does not have a host name in it");
    }
    let path = if path.is_empty() { "/" } else { path };
    Ok(match port {
        Some(n) => format!("https://{host}:{n}{path}"),
        None => format!("https://{host}{path}"),
    })
}

// The last label must start with a letter, so a numeric form such as
// `2130706433` or `0x7f.1` that a browser reads as an address is refused.
fn is_dns_name(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && host
            .rsplit('.')
            .next()
            .is_some_and(|last| last.starts_with(|c: char| c.is_ascii_alphabetic()))
}

pub(crate) fn parse_dev_connect_src(list: Vec<String>) -> Result<Vec<String>, ConfigError> {
    let mut out: Vec<String> = Vec::with_capacity(list.len());
    for s in list {
        let Some(origin) = loopback_origin(&s) else {
            return err(format!(
                "dev_connect_src: {s:?} is not a loopback origin such as \"http://127.0.0.1:8741\" \
                 (http, 127.0.0.1 or localhost, a port, nothing else)"
            ));
        };
        if !out.contains(&origin) {
            out.push(origin);
        }
    }
    Ok(out)
}

fn loopback_origin(s: &str) -> Option<String> {
    let (scheme, rest) = s.split_at_checked(7)?;
    if !scheme.eq_ignore_ascii_case("http://") {
        return None;
    }
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = rest.split_once(':')?;
    let host = host.to_ascii_lowercase();
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    if !port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = port.parse().ok().filter(|p| *p != 0)?;
    Some(format!("http://{host}:{port}"))
}

/// The `Content-Security-Policy` header value: `connect-src` only.
#[must_use]
pub fn content_security_policy(web_access: &[String], dev_connect_src: &[String]) -> String {
    let mut out = String::from("connect-src 'self'");
    for entry in web_access.iter().chain(dev_connect_src) {
        out.push(' ');
        out.push_str(entry);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse;

    fn entries(text: &str) -> Result<Vec<String>, ConfigError> {
        parse(&format!("web_access = [{text}]")).map(|c| c.web_access)
    }

    #[test]
    fn entries_are_normalised() {
        assert_eq!(
            entries(
                r#""HTTPS://Raw.GitHubUserContent.com/Owner/Repo/", "https://example.org", "https://Example.org/", "https://example.org:8443/x", "https://api.example.org/v1/exact", "https://example.org:443/""#
            )
            .unwrap(),
            vec![
                "https://raw.githubusercontent.com/Owner/Repo/",
                "https://example.org/",
                "https://example.org:8443/x",
                "https://api.example.org/v1/exact",
            ]
        );
        assert_eq!(entries("").unwrap(), Vec::<String>::new());
        assert!(parse("").unwrap().web_access.is_empty());
    }

    #[test]
    fn refusals_name_the_entry_and_the_reason() {
        let e = "give an HTTPS address such as \"https://raw.githubusercontent.com/owner/repo/\"";
        let cases = [
            ("http://example.org/", "does not start with https://"),
            ("example.org/", "does not start with https://"),
            ("", "does not start with https://"),
            ("https:/", "does not start with https://"),
            ("https://", "has no host"),
            ("https://*", "does not have a host name in it"),
            ("*", "does not start with https://"),
            ("https://127.0.0.1/", "is an IP address, not a host name"),
            ("https://[::1]/", "is an IP address, not a host name"),
            ("https://[::1]:8443/x", "is an IP address, not a host name"),
            ("https://2130706433/", "does not have a host name in it"),
            ("https://0x7f.1/", "does not have a host name in it"),
            ("https://localhost/", "is localhost"),
            ("https://LOCALHOST:8443/", "is localhost"),
            ("https://app.localhost/", "is localhost"),
            ("https://exa_mple.org/", "does not have a host name in it"),
            ("https://*.example.org/", "does not have a host name in it"),
            ("https://example..org/", "does not have a host name in it"),
            ("https://example.org./", "does not have a host name in it"),
            ("https://-a.example.org/", "does not have a host name in it"),
            ("https:///path", "has no host"),
            ("https://user@example.org/", "has credentials"),
            ("https://user:pw@example.org/", "has credentials"),
            ("https://example.org/?a=1", "has a query"),
            ("https://example.org?a=1", "has a query"),
            ("https://example.org/#top", "has a fragment"),
            ("https://example.org:/", "has a port that is not a number"),
            ("https://example.org:0/", "has a port that is not a number"),
            (
                "https://example.org:99999/",
                "has a port that is not a number",
            ),
            (
                "https://example.org:+80/",
                "has a port that is not a number",
            ),
            ("https://example.org:*/", "has a port that is not a number"),
            ("https://example.org/a b", "has whitespace"),
            (" https://example.org/", "has whitespace"),
            ("https://example.org/a,b", "has a comma or semicolon"),
            ("https://example.org/a;b", "has a comma or semicolon"),
            ("https://example.org/a\"b", "has a quote"),
            ("https://example.org/a'b", "has a quote"),
            ("https://example.org/\u{e9}", "not printable ASCII"),
            ("https://ex\u{e4}mple.org/", "not printable ASCII"),
            ("https://example.org/\u{7f}", "not printable ASCII"),
            ("https://example.org/a\\b", "has a backslash"),
        ];
        for (entry, why) in cases {
            let err = check_entry(entry).expect_err(entry);
            assert_eq!(
                err.0,
                format!("web_access: {entry:?} {}; {e}", expand(why)),
                "{entry:?}"
            );
        }
        let e = parse("web_access = [\"https://a.org/\", \"http://b.org/\"]").unwrap_err();
        assert!(e.0.starts_with("web_access: \"http://b.org/\" "), "{e}");
    }

    fn expand(why: &str) -> &str {
        match why {
            "not printable ASCII" => "has a character that is not printable ASCII",
            "has a port that is not a number" => "has a port that is not a number from 1 to 65535",
            other => other,
        }
    }

    #[test]
    fn https_colon_alone_allows_every_site_and_replaces_the_rest() {
        assert_eq!(entries(r#""https:""#).unwrap(), vec!["https:"]);
        assert_eq!(
            entries(r#""https://a.org/", "HTTPS:", "https://b.org/""#).unwrap(),
            vec!["https:"]
        );
        let e = entries(r#""https:", "http://b.org/""#).unwrap_err();
        assert!(e.0.starts_with("web_access: \"http://b.org/\" "), "{e}");
        assert_eq!(
            content_security_policy(&[ANY_HTTPS_SITE.to_string()], &[]),
            "connect-src 'self' https:"
        );
    }

    #[test]
    fn duplicates_are_dropped_keeping_order() {
        assert_eq!(
            entries(r#""https://b.org/", "https://a.org/", "HTTPS://B.ORG", "https://a.org/""#)
                .unwrap(),
            vec!["https://b.org/", "https://a.org/"]
        );
    }

    #[test]
    fn a_non_string_entry_is_refused() {
        assert!(parse("web_access = [1]").is_err());
        assert!(parse("web_access = \"https://a.org/\"").is_err());
    }

    #[test]
    fn dev_connect_src_takes_loopback_origins_only() {
        let c = parse(
            "dev_connect_src = [\"http://127.0.0.1:8741\", \"HTTP://LocalHost:9000/\", \
             \"http://127.0.0.1:8741/\"]",
        )
        .unwrap();
        assert_eq!(
            c.dev_connect_src,
            vec!["http://127.0.0.1:8741", "http://localhost:9000"]
        );
        assert!(parse("").unwrap().dev_connect_src.is_empty());
        for bad in [
            "http://127.0.0.1",
            "http://127.0.0.1:0",
            "http://127.0.0.1:8741/x",
            "http://127.0.0.1:8741?x",
            "https://127.0.0.1:8741",
            "http://example.org:8741",
            "http://[::1]:8741",
            "http://127.0.0.2:8741",
            "http://user@127.0.0.1:8741",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:80 http://x",
            "",
        ] {
            let e = parse(&format!("dev_connect_src = [{bad:?}]")).expect_err(bad);
            assert!(
                e.0.starts_with(&format!(
                    "dev_connect_src: {bad:?} is not a loopback origin"
                )),
                "{e}"
            );
        }
    }

    #[test]
    fn the_header_is_connect_src_alone() {
        assert_eq!(content_security_policy(&[], &[]), "connect-src 'self'");
        let web = vec![
            "https://a.org/".to_string(),
            "https://b.org:8443/x/".to_string(),
        ];
        let dev = vec!["http://127.0.0.1:8741".to_string()];
        assert_eq!(
            content_security_policy(&web, &dev),
            "connect-src 'self' https://a.org/ https://b.org:8443/x/ http://127.0.0.1:8741"
        );
        assert_eq!(
            content_security_policy(&[], &dev),
            "connect-src 'self' http://127.0.0.1:8741"
        );
    }
}
