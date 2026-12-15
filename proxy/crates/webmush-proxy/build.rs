// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Embeds the client's files (the output of `make build`, `dist/web/`) in the
//! `webmush-proxy` binary. For each file it records the bytes, an `ETag`, and
//! a gzip copy when that is worth serving. `WEBMUSH_WEB_DIR` overrides the
//! folder. A missing folder embeds nothing; the binary then serves only
//! `ws`, `targets` and 404s, or `--static DIR`.
//!
//! The table is included by the binary (`src/main.rs`), not by the library,
//! so a binary built on the library embeds only its own files.

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=WEBMUSH_WEB_DIR");
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("set by cargo"));
    let web = std::env::var_os("WEBMUSH_WEB_DIR")
        .map_or_else(|| manifest.join("../../../dist/web"), PathBuf::from);
    println!("cargo:rerun-if-changed={}", web.display());
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("set by cargo"));
    let table = webmush_embed::write_table(&web, &out, "embedded").expect("embed the web folder");
    for p in &table.skipped {
        println!(
            "cargo:warning=not embedded (name is not UTF-8): {}",
            p.display()
        );
    }
}
