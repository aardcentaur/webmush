// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The client's files: embedded at build time from
//! `dist/web/`, or read from a folder on disk with `--static DIR`.

use std::path::PathBuf;

use hyper::StatusCode;
use hyper::body::Bytes;
use hyper::header::{self, HeaderMap, HeaderValue};
use webmush_wire::statics::{
    CACHE_NONE, CACHE_REVALIDATE, accepts_gzip, cache_control, content_type, gzip_etag,
    if_none_match_hits,
};

use crate::server::{Response, refuse, response};

/// One embedded file. A binary's build script writes a sorted table of these
/// (see the `webmush-embed` crate) and the binary includes it.
#[derive(Debug)]
pub struct Embedded {
    /// Relative to the embedded folder, with `/` separators.
    pub path: &'static str,
    /// The bytes, in the binary's read-only data: served without a copy.
    pub body: &'static [u8],
    /// A gzip copy made at build time, when it is worth serving.
    pub gzip: Option<&'static [u8]>,
    /// A quoted strong `ETag` value.
    pub etag: &'static str,
}

/// Where the client's files come from.
#[derive(Debug, Clone)]
pub enum Files {
    /// Built into the binary: a table sorted by path.
    Embedded(&'static [Embedded]),
    /// Read from this folder on every request (development).
    Disk(PathBuf),
}

/// Number of files in a table and their total size, for the start-up line.
#[must_use]
pub fn embedded_summary(table: &[Embedded]) -> (usize, usize) {
    (table.len(), table.iter().map(|f| f.body.len()).sum())
}

/// The file at `path` in a table sorted by path.
#[must_use]
pub fn find(table: &'static [Embedded], path: &str) -> Option<&'static Embedded> {
    table
        .binary_search_by(|f| f.path.cmp(path))
        .ok()
        .map(|i| &table[i])
}

/// The response for `file` (already checked by `statics::file_for_path`).
pub async fn respond(files: &Files, file: &str, req: &HeaderMap) -> Response {
    match files {
        Files::Embedded(table) => embedded(table, file, req),
        Files::Disk(dir) => disk(&dir.join(file), file, req).await,
    }
}

/// Does any `If-None-Match` header of the request match `etag`?
fn not_modified(req: &HeaderMap, etag: &str) -> bool {
    req.get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| if_none_match_hits(v, etag))
}

fn embedded(table: &'static [Embedded], file: &str, req: &HeaderMap) -> Response {
    let Some(f) = find(table, file) else {
        return not_found();
    };
    // The representation is chosen first (gzip or plain), and the validator
    // belongs to that representation.
    let gzip = f.gzip.filter(|_| {
        req.get_all(header::ACCEPT_ENCODING)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .any(accepts_gzip)
    });
    let etag = if gzip.is_some() {
        gzip_etag(f.etag)
    } else {
        f.etag.to_string()
    };
    let mut res = if not_modified(req, &etag) {
        response(StatusCode::NOT_MODIFIED, Bytes::new())
    } else {
        let mut res = response(StatusCode::OK, Bytes::from_static(gzip.unwrap_or(f.body)));
        let h = res.headers_mut();
        h.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(content_type(f.path)),
        );
        if gzip.is_some() {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        res
    };
    let h = res.headers_mut();
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(cache_control(f.path)),
    );
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    if f.gzip.is_some() {
        h.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    }
    res
}

/// A weak validator for a file on disk: its size and modification time.
/// Weak because it says "the same file", not "the same bytes".
fn disk_etag(m: &std::fs::Metadata) -> Option<String> {
    let nanos = m
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(format!("W/\"{:x}-{nanos:x}\"", m.len()))
}

async fn disk(full: &std::path::Path, file: &str, req: &HeaderMap) -> Response {
    let meta = match tokio::fs::metadata(full).await {
        Ok(m) if m.is_file() => m,
        _ => return not_found(),
    };
    let etag = disk_etag(&meta).and_then(|e| HeaderValue::from_str(&e).ok());
    let mut res = if etag
        .as_ref()
        .and_then(|e| e.to_str().ok())
        .is_some_and(|e| not_modified(req, e))
    {
        response(StatusCode::NOT_MODIFIED, Bytes::new())
    } else {
        match tokio::fs::read(full).await {
            Ok(bytes) => {
                let mut res = response(StatusCode::OK, bytes);
                res.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static(content_type(file)),
                );
                res
            }
            Err(_) => return not_found(),
        }
    };
    let h = res.headers_mut();
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(CACHE_REVALIDATE),
    );
    if let Some(e) = etag {
        h.insert(header::ETAG, e);
    }
    res
}

/// A 404 that is never cached.
#[must_use]
pub fn not_found() -> Response {
    let mut res = refuse(StatusCode::NOT_FOUND, "not found\n");
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_NONE));
    res
}

#[cfg(test)]
mod tests {
    use super::{Embedded, embedded_summary, find};

    static TABLE: &[Embedded] = &[
        Embedded {
            path: "a.js",
            body: b"one",
            gzip: None,
            etag: "\"1\"",
        },
        Embedded {
            path: "ui/index.html",
            body: b"<!doctype html>",
            gzip: None,
            etag: "\"2\"",
        },
    ];

    #[test]
    fn files_are_found_by_path_in_a_sorted_table() {
        assert_eq!(find(TABLE, "ui/index.html").map(|f| f.body.len()), Some(15));
        assert_eq!(find(TABLE, "a.js").map(|f| f.etag), Some("\"1\""));
        assert!(find(TABLE, "b.js").is_none());
        assert!(find(&[], "a.js").is_none());
        assert_eq!(embedded_summary(TABLE), (2, 18));
    }
}
