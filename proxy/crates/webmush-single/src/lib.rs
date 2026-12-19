// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! A client for one MUD in one file: the proxy with the client's page, its
//! preloaded bundle and the license notices built in, and the single-MUD
//! settings fixed when it was built. What differs between installations
//! (where it listens, the public address, the MUD's address, limits,
//! recording) comes from a configuration file at run time.
//!
//! A binary built from rules that name the MUD's address carries that
//! address too: a configuration file may then leave it out, and when the
//! built-in listening address is a loopback one the binary also runs with
//! no arguments at all, for the computer it is on only. Sites that scripts
//! may request can be built in the same way, for a configuration file that
//! lists none of its own.
//!
//! A binary is one of two kinds (`Kind`): a named edition, distributed as a
//! whole under a license of its own whose full text it carries
//! (`bundle/COPYING.txt`), with an address for its source code; or `WebMUSH`
//! itself, under `WebMUSH`'s own license (`LICENSE`), which carries no other
//! license text and names no source address.

pub mod settings;
pub mod texts;

use webmush_proxy::assets::Embedded;

/// Which kind of build the binary is, and what only a named edition has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A named edition, distributed as a whole under its own license; its
    /// full text is the embedded `bundle/COPYING.txt`.
    Edition {
        /// Under which license the binary as a whole is distributed, as a
        /// phrase that follows "licensed under".
        license: &'static str,
        /// Where the build's source code is published (an https:// address).
        source: &'static str,
    },
    /// `WebMUSH` itself, under `WebMUSH`'s own license (the embedded
    /// `LICENSE`), with the lead its rules give and no source address.
    Stock,
}

/// The settings fixed when the binary was built, from the bundle's rules.
#[derive(Debug)]
pub struct Defaults {
    /// The program's name, such as `webmush-examplemud`.
    pub name: &'static str,
    /// The build's name, such as `WebMUSH Amethyst Edition`; `WebMUSH` for
    /// the stock kind.
    pub product: &'static str,
    /// A named edition, or `WebMUSH` itself.
    pub kind: Kind,
    /// The lines `--licenses` leads with, in order, word for word. For an
    /// edition: its license, what it is based on, `WebMUSH`'s own license,
    /// the warranty and redistribution line, and where its source code is.
    /// For `WebMUSH` itself: the one text its rules give.
    pub lead: &'static [&'static str],
    /// The placeholder address of the example configuration, refused as a
    /// real one.
    pub placeholder_address: &'static str,
    /// When the client page was built (from its `build.json`).
    pub page_built: &'static str,
    /// The preloaded bundle's size and SHA-256; 0 and empty for a build
    /// without a bundle.
    pub bundle_bytes: u64,
    pub bundle_sha256: &'static str,
    /// The target name the page asks for and the relay accepts.
    pub target: &'static str,
    /// Shown to the player.
    pub title: &'static str,
    /// The world file opened at start, in the install folder.
    pub world: &'static str,
    /// Plugin files of that world not loaded, by default.
    pub skip_plugins: &'static [&'static str],
    /// Whether the page masks what is typed while the MUD has echo off, for
    /// a player who has made no choice of their own, by default.
    pub mask_typing_default: bool,
    /// The platform the binary was built for, such as `x86_64-unknown-linux-musl`.
    pub platform: &'static str,
    /// Where the relay listens when run with no configuration file, such as
    /// `127.0.0.1:8740` (the rules' `proxy.listen`).
    pub listen: &'static str,
    /// The MUD's host and telnet port, when the rules give one; a
    /// configuration file may then leave its `[targets]` section out. `None`
    /// for a build whose every configuration must name the MUD.
    pub address: Option<&'static str>,
    /// The sites scripts may request (the rules' `proxy.webAccess`, as
    /// written there), used when a configuration file has no `web_access`
    /// of its own; empty for a build that allows none.
    pub web_access: &'static [&'static str],
}

include!(concat!(env!("OUT_DIR"), "/defaults.rs"));

// Every file of the client's folder, written by build.rs.
include!(concat!(env!("OUT_DIR"), "/embedded.rs"));

/// The text of an embedded file, if it is there and is UTF-8.
#[must_use]
pub fn embedded_text(path: &str) -> Option<&'static str> {
    webmush_proxy::assets::find(FILES, path).and_then(|f| std::str::from_utf8(f.body).ok())
}

#[cfg(test)]
mod tests {
    use super::{DEFAULTS, FILES, Kind, embedded_text};

    #[test]
    fn the_table_is_sorted_and_holds_what_the_about_box_reads() {
        assert!(FILES.windows(2).all(|w| w[0].path < w[1].path));
        for f in [
            "build.json",
            "LICENSE",
            "THIRD_PARTY_NOTICES.txt",
            "bundle/NOTICES.txt",
            "ui/index.html",
        ] {
            assert!(embedded_text(f).is_some_and(|t| !t.is_empty()), "{f}");
        }
        // Only a named edition carries a license text of the whole.
        let copying = embedded_text("bundle/COPYING.txt");
        match DEFAULTS.kind {
            Kind::Edition { .. } => assert!(copying.is_some_and(|t| !t.is_empty())),
            Kind::Stock => assert!(copying.is_none()),
        }
        assert!(embedded_text("no/such/file").is_none());
    }

    #[test]
    fn every_embedded_file_keeps_its_bytes_and_a_strong_tag() {
        for f in FILES {
            assert!(
                f.etag.starts_with('"') && f.etag.ends_with('"'),
                "{}",
                f.path
            );
            if let Some(gz) = f.gzip {
                assert!(gz.len() * 10 < f.body.len() * 9, "{}", f.path);
                assert_eq!(&gz[..2], &[0x1f, 0x8b], "{} gzip magic", f.path);
            }
        }
    }

    #[test]
    fn the_defaults_are_complete() {
        let d = &DEFAULTS;
        for (k, v) in [
            ("name", d.name),
            ("product", d.product),
            ("placeholder_address", d.placeholder_address),
            ("page_built", d.page_built),
            ("target", d.target),
            ("title", d.title),
            ("world", d.world),
            ("platform", d.platform),
            ("listen", d.listen),
        ] {
            assert!(!v.trim().is_empty(), "{k} is empty");
        }
        match d.kind {
            Kind::Edition { license, source } => {
                assert!(!license.trim().is_empty(), "license is empty");
                assert!(source.starts_with("https://"), "{source}");
            }
            Kind::Stock => assert_eq!(d.product, "WebMUSH"),
        }
        assert!(!d.lead.is_empty());
        assert!(d.name.starts_with("webmush-"));
        assert_eq!(d.bundle_sha256.is_empty(), d.bundle_bytes == 0);
        // The test build's rules name no MUD address, so it keeps a build
        // whose configuration must name one under test.
        assert_eq!(d.address, None);
        // Nor any site for scripts, so a build without one is under test too.
        assert!(d.web_access.is_empty());
    }
}
