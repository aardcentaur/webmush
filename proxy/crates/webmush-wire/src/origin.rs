// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The origin check made before a WebSocket upgrade.

/// Puts an origin in the form browsers send: lower case, no trailing slash,
/// no default port. `None` when `s` is not `http(s)://host[:port]`.
#[must_use]
pub fn normalise_origin(s: &str) -> Option<String> {
    let lower = s.trim().to_ascii_lowercase();
    let lower = lower.strip_suffix('/').unwrap_or(&lower);
    let (scheme, rest) = lower.split_once("://")?;
    let default_port = match scheme {
        "http" => "80",
        "https" => "443",
        _ => return None,
    };
    if rest.is_empty() || rest.contains(['/', '?', '#', '@', ' ']) {
        return None;
    }
    // Split off a port, taking care of IPv6 brackets.
    let (host, port) = match rest.rfind(':') {
        Some(i) if !rest[i..].contains(']') => (&rest[..i], Some(&rest[i + 1..])),
        _ => (rest, None),
    };
    if host.is_empty() {
        return None;
    }
    if host.starts_with('[') != host.ends_with(']') {
        return None;
    }
    match port {
        None => Some(format!("{scheme}://{host}")),
        Some(p) if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) => None,
        Some(p) if p.parse::<u16>().is_err() => None,
        Some(p) if p == default_port => Some(format!("{scheme}://{host}")),
        Some(p) => Some(format!("{scheme}://{host}:{p}")),
    }
}

/// May a request with this `Origin` header open a WebSocket?
///
/// `origin` is the raw header value, `None` when the header is absent.
/// `allowed` holds normalised origins (see [`normalise_origin`]).
#[must_use]
pub fn origin_allowed(origin: Option<&[u8]>, allowed: &[String], allow_no_origin: bool) -> bool {
    let Some(raw) = origin else {
        return allow_no_origin;
    };
    let Ok(text) = std::str::from_utf8(raw) else {
        return false;
    };
    // Compare in the same normal form; "null" and anything malformed fail.
    normalise_origin(text).is_some_and(|o| allowed.contains(&o))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_normalised() {
        let n = |s| normalise_origin(s);
        assert_eq!(
            n("https://WebMUSH.Example.NET/").as_deref(),
            Some("https://webmush.example.net")
        );
        assert_eq!(n("https://x.net:443").as_deref(), Some("https://x.net"));
        assert_eq!(n("http://x.net:80").as_deref(), Some("http://x.net"));
        assert_eq!(n("http://x.net:443").as_deref(), Some("http://x.net:443"));
        assert_eq!(
            n("http://127.0.0.1:8740").as_deref(),
            Some("http://127.0.0.1:8740")
        );
        assert_eq!(n("http://[::1]:8740").as_deref(), Some("http://[::1]:8740"));
        assert_eq!(n("http://[::1]").as_deref(), Some("http://[::1]"));
        for bad in [
            "x.net",
            "ftp://x.net",
            "https://",
            "https://x.net/path",
            "https://x.net?q",
            "https://u@x.net",
            "https://x.net:",
            "https://x.net:99999",
            "https://x.net:8a",
            "https://[::1",
            "null",
            "",
        ] {
            assert_eq!(n(bad), None, "{bad}");
        }
    }

    #[test]
    fn allowed_foreign_and_missing_origins() {
        let allowed = vec!["https://webmush.example.net".to_string()];
        let ok = |o: Option<&str>, no| origin_allowed(o.map(str::as_bytes), &allowed, no);
        assert!(ok(Some("https://webmush.example.net"), false));
        assert!(ok(Some("https://WEBMUSH.example.net"), false));
        assert!(!ok(Some("https://evil.example.net"), false));
        assert!(!ok(Some("http://webmush.example.net"), false));
        assert!(!ok(Some("https://webmush.example.net:8443"), false));
        assert!(!ok(Some("null"), true));
        assert!(!ok(None, false));
        assert!(ok(None, true));
        assert!(!origin_allowed(Some(&[0xff, 0xfe]), &allowed, true));
    }
}
