// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Builds two tables into the binary:
//!
//! - every file of the client's folder (`WEBMUSH_SINGLE_WEB_DIR`): the page,
//!   the preloaded bundle and the license notices, with gzip copies made
//!   here where they pay (see `webmush-embed`);
//! - the built-in settings, read from a defaults file
//!   (`WEBMUSH_SINGLE_DEFAULTS`) that a release build writes from the
//!   bundle's rules file (tools/release/defaults.mjs), so the values are
//!   never typed twice.
//!
//! Without the two variables both come from `testdata/`, an invented MUD
//! with a few small files, which is what the gate builds and tests.
//!
//! The defaults are of one of two kinds. A named edition's `[binary]`
//! section has its license, its source address and the size and SHA-256 of
//! its license text (`license`, `source`, `license_text_bytes`,
//! `license_text_sha256`); `WebMUSH` itself, under its own license
//! (`LICENSE`), has none of the four and the product `WebMUSH`. A file with
//! some of the four but not all is refused.
//!
//! The build stops, naming the file, when a file the binary must carry is
//! missing: the About box's files (`build.json`, `LICENSE`,
//! `THIRD_PARTY_NOTICES.txt`, `bundle/NOTICES.txt`), for an edition the
//! license text of the build as a whole (`bundle/COPYING.txt`, non-empty, of
//! the size the defaults give), the page (`ui/index.html`), and the bundle
//! itself when the defaults give its size. A folder for `WebMUSH` itself
//! that holds a `bundle/COPYING.txt` is refused: that text is some other
//! build's. It also stops on a defaults file with an unknown key or a value
//! of the wrong kind, and on a built-in MUD address (`[relay] address`) that
//! is the example configuration's placeholder.
//!
//! `[relay] web_access`, when present, is the list of sites scripts may
//! request that the binary has built in, as the rules file gives them;
//! absent means none. The relay checks and normalizes the entries when it
//! reads its configuration, as it does a configuration file's.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// Files every build must carry, relative to the client's folder.
const REQUIRED: &[&str] = &[
    "ui/index.html",
    "build.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.txt",
    "bundle/NOTICES.txt",
];
const BUNDLE: &str = "bundle/webmush.bundle";
/// The license of a named edition as a whole, printed by `--licenses`.
const LICENSE_TEXT: &str = "bundle/COPYING.txt";

fn main() {
    let manifest = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("set by cargo"));
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("set by cargo"));
    let from_env = |var: &str, fallback: &str| {
        println!("cargo:rerun-if-env-changed={var}");
        let p = std::env::var_os(var).map_or_else(|| manifest.join(fallback), PathBuf::from);
        println!("cargo:rerun-if-changed={}", p.display());
        p
    };
    let web = from_env("WEBMUSH_SINGLE_WEB_DIR", "testdata/web");
    let defaults_file = from_env("WEBMUSH_SINGLE_DEFAULTS", "testdata/defaults.toml");

    let text = std::fs::read_to_string(&defaults_file)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", defaults_file.display()));
    let defaults: toml::Table = text
        .parse()
        .unwrap_or_else(|e| panic!("{}: {e}", defaults_file.display()));
    let d = Defaults::read(&defaults, &defaults_file);

    assert!(web.is_dir(), "{}: no such folder to embed", web.display());
    let mut required: Vec<&str> = REQUIRED.to_vec();
    if d.bundle_bytes > 0 {
        required.push(BUNDLE);
    }
    if d.edition.is_some() {
        required.push(LICENSE_TEXT);
    }
    for rel in required {
        let p = web.join(rel);
        assert!(
            p.is_file(),
            "{} has no {rel}, which the binary must carry",
            web.display()
        );
    }
    if d.bundle_bytes > 0 {
        let len = std::fs::metadata(web.join(BUNDLE))
            .expect("checked above")
            .len();
        assert!(
            len == d.bundle_bytes,
            "{}: bundle_bytes is {} but {BUNDLE} has {len} bytes; the defaults were made \
             for another bundle",
            defaults_file.display(),
            d.bundle_bytes
        );
    }

    if let Some(e) = &d.edition {
        let license_len = std::fs::metadata(web.join(LICENSE_TEXT))
            .expect("checked above")
            .len();
        assert!(
            license_len > 0 && license_len == e.license_text_bytes,
            "{}: {LICENSE_TEXT} has {license_len} bytes but the defaults say {}; it must be the \
             build's license text, not empty",
            web.display(),
            e.license_text_bytes
        );
    } else {
        assert!(
            !web.join(LICENSE_TEXT).exists(),
            "{} has {LICENSE_TEXT}, but the defaults are for WebMUSH under its own license, \
             which carries no license text of a whole; the folder is another build's",
            web.display()
        );
    }

    let table = webmush_embed::write_table(&web, &out, "embedded").expect("embed the web folder");
    for p in &table.skipped {
        println!(
            "cargo:warning=not embedded (name is not UTF-8): {}",
            p.display()
        );
    }
    let triple = std::env::var("TARGET").expect("set by cargo");
    std::fs::write(out.join("defaults.rs"), d.rust(&triple)).expect("write defaults.rs");
}

/// Every section of the defaults file and the keys it may hold.
const KEYS: &[(&str, &[&str])] = &[
    (
        "binary",
        &[
            "name",
            "product",
            "license",
            "source",
            "lead",
            "placeholder_address",
            "page_built",
            "bundle_bytes",
            "bundle_sha256",
            "license_text_bytes",
            "license_text_sha256",
        ],
    ),
    (
        "client",
        &[
            "target",
            "title",
            "world",
            "skip_plugins",
            "mask_typing_default",
        ],
    ),
    ("relay", &["listen", "address", "web_access"]),
];

/// The `[binary]` keys only a named edition has, all or none of them.
const EDITION_KEYS: &[&str] = &[
    "license",
    "source",
    "license_text_bytes",
    "license_text_sha256",
];

/// The product a build without an edition is: `WebMUSH` itself.
const STOCK_PRODUCT: &str = "WebMUSH";

/// What only a named edition's defaults have.
struct Edition {
    license: String,
    source: String,
    license_text_bytes: u64,
}

/// The defaults file, checked.
struct Defaults {
    name: String,
    product: String,
    /// `None` for `WebMUSH` itself.
    edition: Option<Edition>,
    lead: Vec<String>,
    placeholder_address: String,
    page_built: String,
    bundle_bytes: u64,
    bundle_sha256: String,
    target: String,
    title: String,
    world: String,
    skip_plugins: Vec<String>,
    mask_typing_default: bool,
    listen: String,
    address: Option<String>,
    web_access: Vec<String>,
}

/// The `[relay]` section, checked.
struct Relay {
    listen: String,
    address: Option<String>,
    web_access: Vec<String>,
}

/// Whether `s` is a `host:port` address, as the rules file's check has it:
/// something before the last colon and a port number after it.
fn host_and_port(s: &str) -> bool {
    s.rsplit_once(':')
        .is_some_and(|(host, port)| !host.is_empty() && port.parse::<u16>().is_ok())
}

/// The `[relay]` section: where the relay listens, the MUD's address when
/// the rules give one (never the example's placeholder), and the sites
/// scripts may request (empty when absent).
fn read_relay(relay: &toml::Table, placeholder_address: &str, file: &Path) -> Relay {
    let listen = relay
        .get("listen")
        .and_then(toml::Value::as_str)
        .unwrap_or_else(|| panic!("{}: relay.listen must be a string", file.display()))
        .to_string();
    assert!(
        host_and_port(&listen),
        "{}: relay.listen must be a host and port, not {listen:?}",
        file.display()
    );
    // Absent means the binary has no MUD address of its own and needs
    // one in every configuration file.
    let address = relay.get("address").map(|v| {
        let a = v
            .as_str()
            .unwrap_or_else(|| panic!("{}: relay.address must be a string", file.display()));
        assert!(
            host_and_port(a),
            "{}: relay.address must be the MUD's host and port, not {a:?}",
            file.display()
        );
        assert!(
            a != placeholder_address,
            "{}: relay.address is the example configuration's placeholder {a:?}, not a MUD",
            file.display()
        );
        a.to_string()
    });
    let web_access = relay.get("web_access").map_or_else(Vec::new, |v| {
        v.as_array()
            .unwrap_or_else(|| panic!("{}: relay.web_access must be a list", file.display()))
            .iter()
            .map(|e| {
                e.as_str()
                    .unwrap_or_else(|| {
                        panic!("{}: relay.web_access holds a non-string", file.display())
                    })
                    .to_string()
            })
            .collect()
    });
    Relay {
        listen,
        address,
        web_access,
    }
}

/// The kind of build the `[binary]` section is for: a named edition has
/// every one of `EDITION_KEYS`, `WebMUSH` itself none of them and the product
/// `WebMUSH`. `None` for `WebMUSH` itself.
fn read_edition(binary: &toml::Table, product: &str, file: &Path) -> Option<Edition> {
    let (has, lacks): (Vec<&str>, Vec<&str>) =
        EDITION_KEYS.iter().partition(|k| binary.contains_key(**k));
    if lacks.is_empty() {
        let text = |key: &str| -> String {
            binary
                .get(key)
                .and_then(toml::Value::as_str)
                .unwrap_or_else(|| panic!("{}: binary.{key} must be a string", file.display()))
                .to_string()
        };
        text("license_text_sha256");
        let license_text_bytes = binary
            .get("license_text_bytes")
            .and_then(toml::Value::as_integer)
            .and_then(|n| u64::try_from(n).ok())
            .unwrap_or_else(|| {
                panic!(
                    "{}: binary.license_text_bytes must be a whole number",
                    file.display()
                )
            });
        return Some(Edition {
            license: text("license"),
            source: text("source"),
            license_text_bytes,
        });
    }
    assert!(
        has.is_empty(),
        "{}: binary has {} but not {}; a named edition's defaults have all four, \
         WebMUSH's own none",
        file.display(),
        has.join(", "),
        lacks.join(", ")
    );
    assert!(
        product == STOCK_PRODUCT,
        "{}: binary.product is {product:?}, but defaults without an edition's license \
         are for {STOCK_PRODUCT} itself",
        file.display()
    );
    None
}

impl Defaults {
    fn read(t: &toml::Table, file: &Path) -> Self {
        let section = |name: &str| -> &toml::Table {
            t.get(name)
                .and_then(toml::Value::as_table)
                .unwrap_or_else(|| panic!("{}: no [{name}] section", file.display()))
        };
        let binary = section("binary");
        let client = section("client");
        let relay = section("relay");
        let text = |s: &toml::Table, sec: &str, key: &str| -> String {
            s.get(key)
                .and_then(toml::Value::as_str)
                .unwrap_or_else(|| panic!("{}: {sec}.{key} must be a string", file.display()))
                .to_string()
        };
        let count = |key: &str| {
            binary
                .get(key)
                .and_then(toml::Value::as_integer)
                .and_then(|n| u64::try_from(n).ok())
                .unwrap_or_else(|| {
                    panic!("{}: binary.{key} must be a whole number", file.display())
                })
        };
        let bundle_bytes = count("bundle_bytes");
        let strings = |s: &toml::Table, sec: &str, key: &str| -> Vec<String> {
            s.get(key)
                .and_then(toml::Value::as_array)
                .unwrap_or_else(|| panic!("{}: {sec}.{key} must be a list", file.display()))
                .iter()
                .map(|v| {
                    v.as_str()
                        .unwrap_or_else(|| {
                            panic!("{}: {sec}.{key} holds a non-string", file.display())
                        })
                        .to_string()
                })
                .collect()
        };
        let skip_plugins = strings(client, "client", "skip_plugins");
        // Absent is false, as in the proxy's configuration.
        let mask_typing_default = match client.get("mask_typing_default") {
            None => false,
            Some(v) => v.as_bool().unwrap_or_else(|| {
                panic!(
                    "{}: client.mask_typing_default must be true or false",
                    file.display()
                )
            }),
        };
        let placeholder_address = text(binary, "binary", "placeholder_address");
        let Relay {
            listen,
            address,
            web_access,
        } = read_relay(relay, &placeholder_address, file);
        for (sec, keys) in KEYS {
            if let Some(k) = section(sec).keys().find(|k| !keys.contains(&k.as_str())) {
                panic!("{}: unknown key {sec}.{k}", file.display());
            }
        }
        let product = text(binary, "binary", "product");
        let edition = read_edition(binary, &product, file);
        let lead = strings(binary, "binary", "lead");
        assert!(
            !lead.is_empty(),
            "{}: binary.lead must not be empty",
            file.display()
        );
        Self {
            name: text(binary, "binary", "name"),
            product,
            edition,
            lead,
            placeholder_address,
            page_built: text(binary, "binary", "page_built"),
            bundle_bytes,
            bundle_sha256: text(binary, "binary", "bundle_sha256"),
            target: text(client, "client", "target"),
            title: text(client, "client", "title"),
            world: text(client, "client", "world"),
            skip_plugins,
            mask_typing_default,
            listen,
            address,
            web_access,
        }
    }

    fn rust(&self, triple: &str) -> String {
        let mut s = String::from("/// The settings built into this binary.\n");
        s.push_str("pub static DEFAULTS: Defaults = Defaults {\n");
        for (k, v) in [
            ("name", &self.name),
            ("product", &self.product),
            ("placeholder_address", &self.placeholder_address),
            ("page_built", &self.page_built),
            ("bundle_sha256", &self.bundle_sha256),
            ("target", &self.target),
            ("title", &self.title),
            ("world", &self.world),
            ("listen", &self.listen),
        ] {
            writeln!(s, "    {k}: {v:?},").expect("writing to a String");
        }
        match &self.edition {
            Some(e) => writeln!(
                s,
                "    kind: Kind::Edition {{ license: {:?}, source: {:?} }},",
                e.license, e.source
            ),
            None => writeln!(s, "    kind: Kind::Stock,"),
        }
        .expect("writing to a String");
        writeln!(s, "    platform: {triple:?},").expect("writing to a String");
        writeln!(s, "    bundle_bytes: {},", self.bundle_bytes).expect("writing to a String");
        writeln!(s, "    skip_plugins: &{:?},", self.skip_plugins).expect("writing to a String");
        writeln!(s, "    mask_typing_default: {},", self.mask_typing_default)
            .expect("writing to a String");
        writeln!(s, "    lead: &{:?},", self.lead).expect("writing to a String");
        writeln!(s, "    address: {:?},", self.address).expect("writing to a String");
        writeln!(s, "    web_access: &{:?},", self.web_access).expect("writing to a String");
        s.push_str("};\n");
        s
    }
}
