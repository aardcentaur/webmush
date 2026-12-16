// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Rules for serving the client's files.

/// The file a request path names, relative to the client's folder: `/` is
/// `index.html`, and a path ending in `/` names that folder's `index.html`.
/// `None` for anything that could leave the folder or is not a plain path.
#[must_use]
pub fn file_for_path(path: &str) -> Option<String> {
    let rel = path.strip_prefix('/').unwrap_or(path);
    let mut out = String::with_capacity(rel.len() + 10);
    out.push_str(rel);
    if out.is_empty() || out.ends_with('/') {
        out.push_str("index.html");
    }
    let plain = out.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && !seg
                .bytes()
                .any(|b| b == b'\\' || b == b'%' || b == 0 || b == b':')
    });
    plain.then_some(out)
}

/// The address of the client's page, relative to the client's root: its
/// folder, which `file_for_path` serves as `ui/index.html`.
pub const CLIENT_PAGE: &str = "ui/";

/// The relative address a request path is sent on to, for the paths that
/// mean "the client" without naming its page: the root (`/`) and `/ui`
/// (the page's folder without its slash; `/ui/` already names the page).
/// Relative, so that it holds under a path prefix: from `/` and `/ui` alike
/// it resolves to `ui/` beside them.
#[must_use]
pub fn redirect_for_path(path: &str) -> Option<&'static str> {
    matches!(path, "" | "/" | "/ui").then_some(CLIENT_PAGE)
}

/// The `Content-Type` for a file name.
#[must_use]
pub fn content_type(file: &str) -> &'static str {
    let ext = file.rsplit_once('.').map_or("", |(_, e)| e);
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "wasm" => "application/wasm",
        "json" | "map" => "application/json",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Does the file's name contain a content hash? That is, is one of the
/// `.`- or `-`-separated parts of its name (before the extension) 8 to 64
/// lower-case hexadecimal digits, as in `vm.3f9a01c2.wasm` or
/// `main-0123456789ab.js`?
#[must_use]
pub fn is_hashed_name(file: &str) -> bool {
    let base = file.rsplit('/').next().unwrap_or(file);
    let stem = base.rsplit_once('.').map_or(base, |(s, _)| s);
    stem.split(['.', '-']).any(|part| {
        (8..=64).contains(&part.len())
            && part
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// Long-lived for hashed names, revalidated every time otherwise.
pub const CACHE_HASHED: &str = "public, max-age=31536000, immutable";
pub const CACHE_REVALIDATE: &str = "no-cache";
/// For the WebSocket endpoint, `targets` and every error.
pub const CACHE_NONE: &str = "no-store";

/// The `Cache-Control` value for an embedded file.
#[must_use]
pub fn cache_control(file: &str) -> &'static str {
    if is_hashed_name(file) {
        CACHE_HASHED
    } else {
        CACHE_REVALIDATE
    }
}

/// Does an `Accept-Encoding` value allow gzip? (`gzip` or `*`, with a
/// quality above zero.)
#[must_use]
pub fn accepts_gzip(accept_encoding: &str) -> bool {
    accept_encoding.split(',').any(|item| {
        let mut parts = item.split(';');
        let coding = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        if coding != "gzip" && coding != "x-gzip" && coding != "*" {
            return false;
        }
        for p in parts {
            if let Some(q) = p.trim().strip_prefix("q=") {
                return q.trim().parse::<f32>().is_ok_and(|q| q > 0.0);
            }
        }
        true
    })
}

/// The entity tag of the gzip copy of a file whose plain copy has the quoted
/// tag `etag`. The two bodies differ, so their tags must too.
#[must_use]
pub fn gzip_etag(etag: &str) -> String {
    match etag.strip_suffix('"') {
        Some(open) => format!("{open}-gzip\""),
        None => format!("{etag}-gzip"),
    }
}

/// Does an `If-None-Match` header value (one or more tags, or `*`) match
/// `etag`? Weak comparison, as the standard prescribes for this header: a
/// `W/` prefix on either side is ignored.
#[must_use]
pub fn if_none_match_hits(header_value: &str, etag: &str) -> bool {
    let ours = etag.strip_prefix("W/").unwrap_or(etag);
    header_value.split(',').any(|t| {
        let t = t.trim();
        t == "*" || t.strip_prefix("W/").unwrap_or(t) == ours
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_paths_map_to_files() {
        assert_eq!(file_for_path("/").as_deref(), Some("index.html"));
        assert_eq!(file_for_path("").as_deref(), Some("index.html"));
        assert_eq!(file_for_path("/ui/").as_deref(), Some("ui/index.html"));
        assert_eq!(
            file_for_path("/engine/core/skeleton.js").as_deref(),
            Some("engine/core/skeleton.js")
        );
        for bad in [
            "/../x",
            "/a/../b",
            "/./a",
            "//a",
            "/a//b",
            "/a\\b",
            "/%2e%2e/x",
            "/c:x",
        ] {
            assert_eq!(file_for_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_root_and_the_page_folder_lead_to_the_page() {
        assert_eq!(redirect_for_path("/"), Some("ui/"));
        assert_eq!(redirect_for_path(""), Some("ui/"));
        assert_eq!(redirect_for_path("/ui"), Some("ui/"));
        for other in [
            "/ui/",
            "/ui/index.html",
            "/index.html",
            "/u",
            "/uix",
            "//",
            "/x/",
        ] {
            assert_eq!(redirect_for_path(other), None, "{other}");
        }
    }

    #[test]
    fn content_types_are_the_expected_ones() {
        assert_eq!(content_type("vm.wasm"), "application/wasm");
        assert!(content_type("a.js").starts_with("text/javascript"));
        assert!(content_type("a.mjs").starts_with("text/javascript"));
        assert!(content_type("index.html").starts_with("text/html"));
        assert_eq!(content_type("noext"), "application/octet-stream");
    }

    #[test]
    fn hashed_names() {
        assert!(is_hashed_name("vm.3f9a01c2.wasm"));
        assert!(is_hashed_name("dir/main-0123456789ab.js"));
        assert!(!is_hashed_name("index.html"));
        assert!(!is_hashed_name("engine/core/skeleton.js"));
        assert!(!is_hashed_name("vm.3F9A01C2.wasm"));
        assert!(!is_hashed_name("a.1234567.js"));
        assert!(!is_hashed_name("3f9a01c2/plain.js"));
        assert_eq!(cache_control("vm.3f9a01c2.wasm"), CACHE_HASHED);
        assert_eq!(cache_control("index.html"), CACHE_REVALIDATE);
    }

    #[test]
    fn accept_encoding() {
        assert!(accepts_gzip("gzip, deflate, br"));
        assert!(accepts_gzip("br;q=1.0, gzip;q=0.8"));
        assert!(accepts_gzip("*"));
        assert!(!accepts_gzip("gzip;q=0"));
        assert!(!accepts_gzip("br, deflate"));
        assert!(!accepts_gzip(""));
        assert!(!accepts_gzip("identity"));
    }

    #[test]
    fn entity_tags() {
        assert_eq!(gzip_etag("\"abc\""), "\"abc-gzip\"");
        assert!(if_none_match_hits("\"abc\"", "\"abc\""));
        assert!(if_none_match_hits("\"x\", W/\"abc\"", "\"abc\""));
        assert!(if_none_match_hits("\"abc\"", "W/\"abc\""));
        assert!(if_none_match_hits("*", "\"abc\""));
        assert!(!if_none_match_hits("\"abd\"", "\"abc\""));
        assert!(!if_none_match_hits("", "\"abc\""));
        assert!(!if_none_match_hits("\"abc-gzip\"", "\"abc\""));
    }
}
