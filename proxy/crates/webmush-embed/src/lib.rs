// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Used by build scripts only: writes Rust source that embeds every file of a
//! folder in the binary with `include_bytes!`, so a file is served from the
//! binary's own read-only data and never copied per request.
//!
//! For each file the table records its path (relative, `/`-separated), the
//! bytes, a strong `ETag` made from the bytes, and a gzip copy made here, at
//! build time, when the file is large enough and the copy saves at least a
//! tenth. Entries are sorted by path, so the server finds a file by binary
//! search. The generated code names a type `Embedded` with the fields
//! `path`, `body`, `gzip` and `etag`; the including file brings it into
//! scope.

use std::fmt::Write as _;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

/// Below this a gzip copy saves too little to be worth a second body.
pub const GZIP_MIN_BYTES: usize = 1024;
/// Formats that are compressed already.
const NO_GZIP_EXT: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "woff2", "gz", "br", "zip",
];

/// What a table holds.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Table {
    /// Relative paths, `/`-separated, sorted.
    pub paths: Vec<String>,
    /// The plain bytes of every file together.
    pub bytes: u64,
    /// How many files have a gzip copy.
    pub gzipped: usize,
    /// Files left out because their names are not UTF-8.
    pub skipped: Vec<PathBuf>,
}

/// Writes `<out_dir>/<stem>.rs`, the table of every file under `web`, and the
/// gzip copies it names into `<out_dir>/<stem>-gz/`. A missing folder gives an
/// empty table.
///
/// # Errors
/// Any error reading the folder or writing the output.
pub fn write_table(web: &Path, out_dir: &Path, stem: &str) -> io::Result<Table> {
    let gz_dir = out_dir.join(format!("{stem}-gz"));
    std::fs::create_dir_all(&gz_dir)?;
    let mut table = Table::default();
    let mut files = Vec::new();
    if web.is_dir() {
        walk(web, web, &mut files, &mut table.skipped)?;
    }
    files.sort();

    let mut code = String::from("pub static FILES: &[Embedded] = &[\n");
    for (i, (rel, abs)) in files.iter().enumerate() {
        let body = std::fs::read(abs)?;
        table.bytes += body.len() as u64;
        let gzip = match gzip_copy(rel, &body)? {
            Some(gz) => {
                let p = gz_dir.join(format!("{i}.gz"));
                std::fs::write(&p, gz)?;
                table.gzipped += 1;
                format!("Some(include_bytes!({:?}))", p.display().to_string())
            }
            None => "None".to_string(),
        };
        writeln!(
            code,
            "    Embedded {{ path: {rel:?}, body: include_bytes!({:?}), gzip: {gzip}, etag: {:?} }},",
            abs.display().to_string(),
            strong_etag(&body),
        )
        .expect("writing to a String");
        table.paths.push(rel.clone());
    }
    code.push_str("];\n");
    std::fs::write(out_dir.join(format!("{stem}.rs")), code)?;
    Ok(table)
}

/// A gzip copy of `body` when it is worth serving: large enough, not of a
/// format that is compressed already, and at least a tenth smaller.
///
/// # Errors
/// Only if compressing in memory fails.
pub fn gzip_copy(path: &str, body: &[u8]) -> io::Result<Option<Vec<u8>>> {
    let ext = path
        .rsplit('/')
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .map_or(String::new(), |(_, e)| e.to_ascii_lowercase());
    if body.len() < GZIP_MIN_BYTES || NO_GZIP_EXT.contains(&ext.as_str()) {
        return Ok(None);
    }
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::best());
    enc.write_all(body)?;
    let gz = enc.finish()?;
    Ok((gz.len() * 10 < body.len() * 9).then_some(gz))
}

/// A quoted strong entity tag for `body`: FNV-1a over the bytes, 64 bits. A
/// cheap content tag, not a security hash.
#[must_use]
pub fn strong_etag(body: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in body {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("\"{h:016x}\"")
}

fn walk(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf)>,
    skipped: &mut Vec<PathBuf>,
) -> io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        if kind.is_dir() {
            walk(root, &path, out, skipped)?;
        } else if kind.is_file() {
            let rel = path
                .strip_prefix(root)
                .expect("a walked path is below its root");
            match rel.to_str() {
                Some(rel) => out.push((rel.replace('\\', "/"), path)),
                None => skipped.push(path),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("webmush-embed-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_table_lists_every_file_sorted_with_gzip_copies_where_they_pay() {
        let d = scratch("table");
        let web = d.join("web");
        std::fs::create_dir_all(web.join("b/c")).unwrap();
        std::fs::write(web.join("z.js"), "x".repeat(4000)).unwrap();
        std::fs::write(web.join("a.txt"), "short").unwrap();
        std::fs::write(web.join("b/c/pic.png"), vec![b'p'; 5000]).unwrap();
        let out = d.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let t = write_table(&web, &out, "files").unwrap();
        assert_eq!(t.paths, vec!["a.txt", "b/c/pic.png", "z.js"]);
        assert_eq!(t.bytes, 9005);
        assert_eq!(
            t.gzipped, 1,
            "only z.js: a.txt is short, a .png is compressed"
        );
        let code = std::fs::read_to_string(out.join("files.rs")).unwrap();
        assert!(code.starts_with("pub static FILES: &[Embedded] = &[\n"));
        assert_eq!(code.matches("Embedded {").count(), 3);
        assert_eq!(code.matches("gzip: Some(").count(), 1);
        assert!(code.contains(&strong_etag(b"short").replace('"', "\\\"")));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_missing_folder_gives_an_empty_table() {
        let d = scratch("missing");
        let t = write_table(&d.join("absent"), &d, "files").unwrap();
        assert_eq!(t, Table::default());
        let code = std::fs::read_to_string(d.join("files.rs")).unwrap();
        assert_eq!(code, "pub static FILES: &[Embedded] = &[\n];\n");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn gzip_copies_only_when_they_save_a_tenth() {
        assert!(gzip_copy("a.js", &[b'a'; 2000]).unwrap().is_some());
        assert!(gzip_copy("a.js", &[b'a'; 100]).unwrap().is_none());
        assert!(gzip_copy("dir.v/a.WOFF2", &[b'a'; 2000]).unwrap().is_none());
        // Bytes that do not compress.
        let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
        let noise: Vec<u8> = (0..4000)
            .map(|_| {
                // xorshift64: bytes with no pattern for gzip to find.
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x.to_le_bytes()[3]
            })
            .collect();
        assert!(gzip_copy("noise.bin", &noise).unwrap().is_none());
    }

    #[test]
    fn etags_are_quoted_and_follow_the_bytes() {
        let a = strong_etag(b"one");
        assert!(a.starts_with('"') && a.ends_with('"') && a.len() == 18);
        assert_ne!(a, strong_etag(b"two"));
        assert_eq!(strong_etag(b""), "\"cbf29ce484222325\"");
    }
}
