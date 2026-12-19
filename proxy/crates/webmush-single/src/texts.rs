// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! What the program prints: the help text, the version line, the license
//! notices and the example configuration.

use std::fmt::Write as _;

use webmush_wire::config::{
    DEFAULT_CONNECT_TIMEOUT, DEFAULT_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS_PER_CLIENT,
    DEFAULT_PING_INTERVAL, DEFAULT_PING_TIMEOUT,
};

use crate::settings::runs_without_configuration;
use crate::{Defaults, Kind, embedded_text};

/// The files a named edition's `--licenses` prints after its lead, in order,
/// with a heading each: the license of this program as a whole in full,
/// `WebMUSH`'s own license, then the third-party copyright and license
/// notices.
pub const NOTICE_FILES: &[(&str, &str)] = &[
    (
        "bundle/COPYING.txt",
        "the license of this program as a whole, in full",
    ),
    ("LICENSE", "WebMUSH's license"),
    (
        "bundle/NOTICES.txt",
        "Third-party copyright and license notices: the preloaded files",
    ),
    (
        "THIRD_PARTY_NOTICES.txt",
        "Third-party copyright and license notices: WebMUSH's client",
    ),
];

/// The files `WebMUSH`'s own `--licenses` prints after its lead, in order,
/// with a heading each: `WebMUSH`'s license, then the third-party copyright
/// and license notices of the client and of the preloaded files, in the
/// order the page's About box shows them.
pub const STOCK_NOTICE_FILES: &[(&str, &str)] = &[
    ("LICENSE", "WebMUSH's license"),
    (
        "THIRD_PARTY_NOTICES.txt",
        "Third-party copyright and license notices: WebMUSH's client",
    ),
    (
        "bundle/NOTICES.txt",
        "Third-party copyright and license notices: the preloaded files",
    ),
];

/// The files `--licenses` prints after its lead, for this kind of build.
#[must_use]
pub fn notice_files(d: &Defaults) -> &'static [(&'static str, &'static str)] {
    match d.kind {
        Kind::Edition { .. } => NOTICE_FILES,
        Kind::Stock => STOCK_NOTICE_FILES,
    }
}

/// The help text: what the program is, what it needs, and its flags.
#[must_use]
pub fn usage(d: &Defaults) -> String {
    let n = d.name;
    let t = d.target;
    let intro = wrap(&format!(
        "{n}: a client for {} that runs in the browser. This one file holds the client \
         page, its preloaded files and their license notices. It serves the page and relays \
         each player's connection to the MUD; a web server in front of it gives players HTTPS.",
        d.title
    ));
    // With a built-in MUD address the file may leave the address out.
    let address = match d.address {
        Some(a) => format!(
            "the MUD's host and telnet port; built in as\n                     {}, so it \
             may be left out",
            toml_str(a)
        ),
        None => "the MUD's host and telnet port".to_string(),
    };
    if !runs_without_configuration(d) {
        return format!(
            "\
{intro}

It needs a configuration file that says:
  listen             where it listens, such as \"127.0.0.1:8740\"
  allowed_origins    the address players open in the browser, such as
                     [\"https://client.example.net\"]
  [targets.{t}]
  address            {address}
Connection limits, keep-alive times, a recording folder and whether players
are told the MUD's address may be set in the same file. --print-example-config
prints a complete one with every setting explained.

usage:
  {n} --config FILE           run with the configuration in FILE
  {n} --print-example-config  print an example configuration
  {n} --version               print the version and what is built in
  {n} --licenses              print the license and the notices (or --notices)
  {n} --help                  print this text

To start:
  {n} --print-example-config > {n}.toml
  (change the lines marked CHANGE in {n}.toml)
  {n} --config {n}.toml"
        );
    }
    let listen = d.listen;
    let here = wrap(&format!(
        "Run with no arguments, it serves this computer only, with built-in settings: \
         open http://{listen}/ in the browser. On a server it needs a configuration file."
    ));
    format!(
        "\
{intro}

{here}

The configuration file says:
  listen             where it listens, such as \"127.0.0.1:8740\"
  allowed_origins    the address players open in the browser, such as
                     [\"https://client.example.net\"]
  [targets.{t}]
  address            {address}
Connection limits, keep-alive times, a recording folder and whether players
are told the MUD's address may be set in the same file. --print-example-config
prints a complete one with every setting explained.

usage:
  {n}                         run for this computer only, with built-in settings
  {n} --config FILE           run with the configuration in FILE
  {n} --print-example-config  print an example configuration
  {n} --version               print the version and what is built in
  {n} --licenses              print the license and the notices (or --notices)
  {n} --help                  print this text

To start on this computer:
  {n}
  (then open http://{listen}/ in the browser)

To start on a server:
  {n} --print-example-config > {n}.toml
  (change the lines marked CHANGE in {n}.toml)
  {n} --config {n}.toml"
    )
}

/// `text` as lines of at most 79 characters, broken at spaces.
#[must_use]
pub fn wrap(text: &str) -> String {
    wrap_to(text, 79)
}

/// `text` as lines of at most `width` characters, broken at spaces.
fn wrap_to(text: &str, width: usize) -> String {
    let mut out = String::new();
    let mut line = String::new();
    for word in text.split_whitespace() {
        if !line.is_empty() && line.chars().count() + 1 + word.chars().count() > width {
            out.push_str(&line);
            out.push('\n');
            line.clear();
        }
        if !line.is_empty() {
            line.push(' ');
        }
        line.push_str(word);
    }
    out.push_str(&line);
    out
}

/// One line: name, version, platform, when the page was built, the bundle,
/// and for a named edition where its source code is.
#[must_use]
pub fn version_line(d: &Defaults, version: &str) -> String {
    let bundle = if d.bundle_bytes == 0 {
        "no preloaded bundle".to_string()
    } else {
        format!(
            "bundle {} bytes, sha256 {}",
            d.bundle_bytes, d.bundle_sha256
        )
    };
    let line = format!(
        "{} {version} ({}); client page built {}; {bundle}",
        d.name, d.platform, d.page_built
    );
    match d.kind {
        Kind::Edition { source, .. } => format!("{line}; source code {source}"),
        Kind::Stock => line,
    }
}

/// Every notice the binary carries, as one text.
#[must_use]
pub fn notices(d: &Defaults) -> String {
    let mut s = String::new();
    let rule = "=".repeat(79);
    // The lead the build's rules give, word for word: for an edition its
    // license, what it is based on, WebMUSH's own license, the warranty line
    // and its source code; for WebMUSH itself the one text its rules give.
    for (i, p) in d.lead.iter().enumerate() {
        if i > 0 {
            s.push('\n');
        }
        writeln!(s, "{}", wrap(p)).expect("writing to a String");
    }
    for (path, what) in notice_files(d) {
        let text = embedded_text(path).unwrap_or("(missing from this build)\n");
        write!(s, "\n{rule}\n{path}: {what}\n{rule}\n\n{text}").expect("writing to a String");
        if !text.ends_with('\n') {
            s.push('\n');
        }
    }
    s
}

/// A TOML basic string.
pub(crate) fn toml_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c.is_control() => {
                write!(out, "\\u{:04X}", c as u32).expect("writing to a String");
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The example configuration's `[targets]` part. With a built-in MUD
/// address it is commented out, since leaving it out means that address;
/// without one it holds the placeholder, which the program refuses.
fn targets_block(d: &Defaults) -> String {
    let t = d.target;
    let title_s = toml_str(d.title);
    let Some(a) = d.address else {
        let address = toml_str(d.placeholder_address);
        return format!(
            "\
# REQUIRED. CHANGE: the MUD's host and telnet port. The page asks for it by
# the name {t}; the browser never supplies an address, and this program
# relays to this one MUD only.
[targets.{t}]
address = {address}
# title = {title_s}
"
        );
    };
    let address = toml_str(a);
    let about = wrap_to(
        &format!(
            "Optional. The MUD's host and telnet port are built into this program as \
             {address}, so this section may be left out; an address given here \
             replaces the built-in one. The page asks for the MUD by the name {t}; \
             the browser never supplies an address, and this program relays to this \
             one MUD only."
        ),
        77,
    );
    let mut s = String::new();
    for line in about.lines() {
        writeln!(s, "# {line}").expect("writing to a String");
    }
    write!(
        s,
        "\
# [targets.{t}]
# address = {address}
# title = {title_s}
"
    )
    .expect("writing to a String");
    s
}

/// The first paragraph of the `web_access` comment for a build without
/// built-in sites, as the proxy's example configuration words it.
const WEB_ACCESS_ABOUT: &str = "\
# Sites that plugins may request with socket.http and ssl.https: HTTPS
# addresses, each a prefix when it ends in \"/\" and one exact address when it
# does not. Empty, the default, lets scripts reach no site at all. The
# request leaves from the player's browser, so the site sees the player's
# address, and it must allow requests from web pages (CORS); the browser
# enforces this list as well, through a Content-Security-Policy header.
";

/// The same paragraph for a build with built-in sites, where an empty list
/// is not the default: the sentence saying so is left out.
const WEB_ACCESS_ABOUT_BUILT_IN: &str = "\
# Sites that plugins may request with socket.http and ssl.https: HTTPS
# addresses, each a prefix when it ends in \"/\" and one exact address when it
# does not. The request leaves from the player's browser, so the site sees
# the player's address, and it must allow requests from web pages (CORS); the
# browser enforces this list as well, through a Content-Security-Policy
# header.
";

/// The rest of the `web_access` comment, as the proxy's example
/// configuration words it.
const WEB_ACCESS_TRUST: &str = "\
#
# Listing a site trusts it with your players' sessions. A plugin that
# updates itself runs the code it downloads, with the world file and its
# saved password within reach: listing a code repository trusts its owner,
# so narrow such an entry to that one repository's path. Do not list a site
# where others can read what is sent to it.
#
# The entry \"https:\" allows every HTTPS site, and the other entries are then
# ignored. The page still refuses its own host, IP addresses and names on the
# player's network such as localhost or *.local, but any plugin can then send
# what it can read, saved passwords included, to any site.
";

/// The example configuration's `web_access` part. With built-in sites the
/// list holds them, so the example keeps what the program does without the
/// key; without, it is the proxy's example: empty, with a commented entry.
fn web_access_block(d: &Defaults) -> String {
    if d.web_access.is_empty() {
        return format!(
            "{WEB_ACCESS_ABOUT}{WEB_ACCESS_TRUST}web_access = [\n  \
             # \"https://raw.githubusercontent.com/fiendish/aardwolfclientpackage/\",\n]\n"
        );
    }
    let mut s = format!(
        "{WEB_ACCESS_ABOUT_BUILT_IN}{WEB_ACCESS_TRUST}\
         # The entries below are built in; a list given here replaces them.\n\
         web_access = [\n"
    );
    for entry in d.web_access {
        writeln!(s, "  {},", toml_str(entry)).expect("writing to a String");
    }
    s.push_str("]\n");
    s
}

/// A complete configuration, every setting explained. Without a built-in
/// MUD address its address is the placeholder, which the program refuses,
/// so it cannot be used unchanged; with one, only `allowed_origins` is left
/// to change for a server.
#[must_use]
pub fn example_config(d: &Defaults) -> String {
    let n = d.name;
    let plugins = d
        .skip_plugins
        .iter()
        .map(|p| toml_str(p))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "\
# Configuration for {n}, a client for {title}.
# Start it with:  {n} --config {n}.toml
# Change the lines marked CHANGE. A line that is missing keeps the default
# given in its comment; a field the program does not know is an error.

# REQUIRED. Where this program listens (plain HTTP). The web server in front
# connects here; nothing else should be able to. A non-loopback address also
# needs allow_public_listen = true, which a setup behind a web server does
# not want.
listen = \"127.0.0.1:8740\"

# REQUIRED. CHANGE: the address players open in the browser, written as the
# browser sends it in the Origin header: scheme and host, a port only when it
# is not the scheme's default, no path, no trailing slash. A page from any
# other address is refused (HTTP 403).
# Testing from other machines without a web server, with listen =
# \"0.0.0.0:PORT\" and allow_public_listen = true: list each address they open,
# such as \"http://192.0.2.10:PORT\". But browsers treat a plain-http page at a
# network address as not secure and give it no private file storage and no
# shared memory, so WebMUSH runs crippled there: nothing is saved and script
# dialogs fail. Only https:// pages and http://127.0.0.1 or localhost escape it.
allowed_origins = [\"https://client.example.net\"]

# Browsers always send an Origin header; a request without one is refused.
allow_no_origin = false

# The web server in front runs on this machine and sets X-Forwarded-For, so
# each player is counted under their own address. Exact addresses, no ranges.
trusted_proxies = [\"127.0.0.1\"]

# Connection limits: in all, and from one player's address.
max_connections = {max}
max_connections_per_client = {per}

# Seconds. Pings keep idle connections open through the web server; a client
# that answers none for ping_timeout is closed. connect_timeout is the time
# allowed to reach the MUD.
ping_interval = {pi}
ping_timeout = {pt}
connect_timeout = {ct}

# Recording, off unless set: one file per connection holding the bytes the
# MUD sent, never what the player typed, in this folder (relative to this
# file). The files hold what the MUD showed, character names among it: keep
# the folder private.
# record_dir = \"recordings\"

# The address of the MUD that a connection reached is sent to the player's
# page, which shows it on the world's Info page and gives it to scripts, as
# MUSHclient does with the address it looks up. Set false to keep it from
# players; a MUD at a private network address is warned of in the log.
# send_mud_address = true

# Logging: one line per connection and per refusal, on standard error. There
# is no log file setting; let the service manager keep it.

{web_access}
{targets}
# Optional. mode, target and world are built in and cannot be changed here;
# these four may be. Each line replaces the built-in value.
[client]
# title = {title_s}
# Host names a world file imported by a player may name without a warning.
# Default: the host of the address above.
# known_sites = [\"mud.example.org\"]
# Plugin files of the world that are not loaded, by file name.
# skip_plugins = [{plugins}]
# Whether what a player types while the MUD has echo off is masked, until the
# player chooses for themselves.
# mask_typing_default = {mask}
",
        title = d.title,
        title_s = toml_str(d.title),
        mask = d.mask_typing_default,
        web_access = web_access_block(d),
        targets = targets_block(d),
        max = DEFAULT_MAX_CONNECTIONS,
        per = DEFAULT_MAX_CONNECTIONS_PER_CLIENT,
        pi = DEFAULT_PING_INTERVAL,
        pt = DEFAULT_PING_TIMEOUT,
        ct = DEFAULT_CONNECT_TIMEOUT,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DEFAULTS;

    #[test]
    fn the_notices_hold_every_notice_file_whole() {
        let text = notices(&DEFAULTS);
        for (path, _) in NOTICE_FILES {
            let file = embedded_text(path).expect("embedded");
            assert!(text.contains(file), "{path} is not in the notices whole");
        }
    }

    #[test]
    fn the_notices_lead_with_the_lines_then_the_license_webmushs_and_the_notices() {
        let text = notices(&DEFAULTS);
        let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            DEFAULTS.lead,
            [
                "WebMUSH Test Edition is licensed under an invented test license.",
                "WebMUSH's own source code is under the MIT license.",
                "This program comes with no warranty. You may redistribute it under the terms \
                 of an invented test license, reproduced below.",
                "Source code: https://example.org/webmush-source",
            ]
        );
        let lead = DEFAULTS.lead.join(" ");
        assert!(flat.starts_with(&lead), "{}", &flat[..200]);
        let mut last = 0;
        for (path, _) in NOTICE_FILES {
            let heading = text
                .find(&format!("\n{path}: "))
                .unwrap_or_else(|| panic!("no heading for {path}"));
            assert!(heading > last, "{path} is out of order");
            last = heading;
        }
        let order: Vec<&str> = NOTICE_FILES.iter().map(|(p, _)| *p).collect();
        assert_eq!(
            order,
            [
                "bundle/COPYING.txt",
                "LICENSE",
                "bundle/NOTICES.txt",
                "THIRD_PARTY_NOTICES.txt"
            ]
        );
    }

    #[test]
    fn the_version_line_is_one_line_naming_the_build() {
        let v = version_line(&DEFAULTS, "9.9.9");
        assert!(!v.contains('\n'));
        assert!(v.starts_with(&format!("{} 9.9.9 ({})", DEFAULTS.name, DEFAULTS.platform)));
        assert!(v.contains(DEFAULTS.page_built));
        assert!(v.ends_with("; source code https://example.org/webmush-source"));
    }

    #[test]
    fn the_help_names_every_required_setting_and_flag() {
        let u = usage(&DEFAULTS);
        for s in [
            "listen",
            "allowed_origins",
            &format!("[targets.{}]", DEFAULTS.target),
            "address",
            "--config FILE",
            "--print-example-config",
            "--version",
            "--licenses",
            "--notices",
        ] {
            assert!(u.contains(s), "{s}");
        }
    }

    #[test]
    fn wrapped_lines_fit_79_columns() {
        let w = wrap(&"word ".repeat(100));
        assert!(w.lines().all(|l| l.len() <= 79));
        assert_eq!(w.split_whitespace().count(), 100);
        for text in [usage(&DEFAULTS), notices(&DEFAULTS)] {
            let head: Vec<&str> = text.lines().take(12).collect();
            assert!(head.iter().all(|l| l.chars().count() <= 79), "{head:?}");
        }
    }

    /// The test build's defaults with a built-in MUD address and loopback
    /// listening address, so it runs with no arguments.
    fn runs_bare() -> Defaults {
        Defaults {
            address: Some("mud.built.test:4000"),
            ..DEFAULTS
        }
    }

    #[test]
    fn without_a_built_in_address_the_texts_ask_for_one() {
        let u = usage(&DEFAULTS);
        assert!(!u.contains("this computer"), "{u}");
        assert!(u.contains("\nTo start:\n"));
        let e = example_config(&DEFAULTS);
        assert!(e.contains(&format!(
            "# REQUIRED. CHANGE: the MUD's host and telnet port. The page asks for it by\n\
             # the name {t};",
            t = DEFAULTS.target
        )));
        assert!(e.contains(&format!(
            "\n[targets.{}]\naddress = {}\n",
            DEFAULTS.target,
            toml_str(DEFAULTS.placeholder_address)
        )));
    }

    #[test]
    fn with_a_built_in_address_the_example_shows_it_and_marks_only_the_origin() {
        let d = runs_bare();
        let e = example_config(&d);
        assert!(e.contains("# Change the lines marked CHANGE."));
        assert!(e.contains("# REQUIRED. CHANGE: the address players open"));
        assert!(!e.contains("CHANGE: the MUD's"));
        assert!(!e.contains(d.placeholder_address));
        assert!(e.contains(&format!(
            "\n# [targets.{}]\n# address = \"mud.built.test:4000\"\n",
            d.target
        )));
        assert!(e.contains("so this section may be left out"));
        let block = targets_block(&d);
        assert!(e.contains(&block));
        assert!(block.lines().all(|l| l.chars().count() <= 79), "{block}");
    }

    #[test]
    fn with_a_built_in_address_and_loopback_listen_the_help_shows_both_ways() {
        let d = runs_bare();
        let u = usage(&d);
        let n = d.name;
        for s in [
            &format!(
                "\n  {n}                         run for this computer only, with built-in settings\n"
            ),
            &format!(
                "\nTo start on this computer:\n  {n}\n  (then open http://{}/ in the browser)\n",
                d.listen
            ),
            &format!("\nTo start on a server:\n  {n} --print-example-config > {n}.toml\n"),
            "\"mud.built.test:4000\", so it may be left out",
            "--config FILE",
        ] {
            assert!(u.contains(s), "{s}\n{u}");
        }
        let head: Vec<&str> = u.lines().take(12).collect();
        assert!(head.iter().all(|l| l.chars().count() <= 79), "{head:?}");
        // With the address but a listening address others could reach, it
        // does not offer to run without a file.
        let public = Defaults {
            listen: "0.0.0.0:8799",
            ..runs_bare()
        };
        let u = usage(&public);
        assert!(!u.contains("this computer"), "{u}");
        assert!(u.contains("so it may be left out"), "{u}");
    }

    /// The test build's defaults as `WebMUSH` itself, under its own license,
    /// with the one lead its rules give.
    fn stock() -> Defaults {
        Defaults {
            product: "WebMUSH",
            kind: Kind::Stock,
            lead: &["WebMUSH Test Client is an invented lead, the only text before the files."],
            ..DEFAULTS
        }
    }

    #[test]
    fn webmushs_own_notices_lead_with_its_text_alone_then_its_license_and_the_notices() {
        let d = stock();
        let text = notices(&d);
        let rule = "=".repeat(79);
        // The lead, word for word, and nothing else before the first file.
        let first = text.find(&format!("\n{rule}\n")).expect("a file's heading");
        assert_eq!(&text[..first], format!("{}\n", wrap(d.lead[0])));
        let mut last = 0;
        for (path, what) in STOCK_NOTICE_FILES {
            let file = embedded_text(path).expect("embedded");
            assert!(text.contains(file), "{path} is not in the notices whole");
            let heading = text
                .find(&format!("\n{rule}\n{path}: {what}\n{rule}\n"))
                .unwrap_or_else(|| panic!("no heading for {path}"));
            assert!(heading > last, "{path} is out of order");
            last = heading;
        }
        let order: Vec<&str> = notice_files(&d).iter().map(|(p, _)| *p).collect();
        assert_eq!(
            order,
            ["LICENSE", "THIRD_PARTY_NOTICES.txt", "bundle/NOTICES.txt"]
        );
        // No license text of a whole is printed, though this test build
        // embeds one.
        assert!(!text.contains("\nbundle/COPYING.txt: "), "{text}");
        assert!(text[..first].lines().all(|l| l.chars().count() <= 79));
    }

    #[test]
    fn an_editions_notices_keep_the_license_of_the_whole_first() {
        assert_eq!(notice_files(&DEFAULTS), NOTICE_FILES);
        assert!(matches!(DEFAULTS.kind, Kind::Edition { .. }));
    }

    #[test]
    fn webmushs_own_version_line_names_no_source_address() {
        let d = stock();
        let v = version_line(&d, "9.9.9");
        assert!(!v.contains('\n'));
        assert_eq!(
            v,
            format!(
                "{} 9.9.9 ({}); client page built {}; no preloaded bundle",
                d.name, d.platform, d.page_built
            )
        );
        let Kind::Edition { source, .. } = DEFAULTS.kind else {
            panic!("the test build is an edition");
        };
        assert_eq!(
            version_line(&DEFAULTS, "9.9.9"),
            format!("{v}; source code {source}")
        );
    }

    /// The proxy's example configuration, whose `web_access` comment the
    /// program's example repeats.
    const PROXY_EXAMPLE: &str = include_str!("../../../webmush-proxy.example.toml");

    #[test]
    fn without_built_in_sites_the_web_access_part_is_the_proxys_word_for_word() {
        assert!(DEFAULTS.web_access.is_empty());
        let block = web_access_block(&DEFAULTS);
        assert!(PROXY_EXAMPLE.contains(&block), "{block}");
        let e = example_config(&DEFAULTS);
        assert!(e.contains(&block));
        // A top-level key: before the first table.
        assert!(e.find("\nweb_access = [").unwrap() < e.find("[targets.").unwrap());
    }

    #[test]
    fn with_built_in_sites_the_example_lists_them_and_says_a_list_replaces_them() {
        let d = Defaults {
            web_access: &[
                "HTTPS://Raw.Example.org/owner/repo/",
                "https://api.example.org/status",
            ],
            ..runs_bare()
        };
        let block = web_access_block(&d);
        assert!(block.ends_with(
            "# The entries below are built in; a list given here replaces them.\n\
             web_access = [\n  \"HTTPS://Raw.Example.org/owner/repo/\",\n  \
             \"https://api.example.org/status\",\n]\n"
        ));
        // The explanation is the proxy's, but for the sentence about the
        // empty default, which is not this build's.
        assert!(PROXY_EXAMPLE.contains(WEB_ACCESS_TRUST));
        assert!(block.contains(WEB_ACCESS_TRUST));
        let flat = |t: &str| {
            t.lines()
                .map(|l| l.trim_start_matches('#').trim())
                .collect::<Vec<_>>()
                .join(" ")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(
            flat(WEB_ACCESS_ABOUT_BUILT_IN),
            flat(WEB_ACCESS_ABOUT).replace(
                " Empty, the default, lets scripts reach no site at all.",
                ""
            )
        );
        assert!(!block.contains("Empty, the default"));
        assert!(block.lines().all(|l| l.chars().count() <= 79), "{block}");
        let e = example_config(&d);
        assert!(e.contains(&block));
        assert!(e.find("\nweb_access = [").unwrap() < e.find("[targets.").unwrap());
    }

    #[test]
    fn toml_strings_are_escaped() {
        assert_eq!(
            toml_str("worlds\\A \"b\".mcl"),
            "\"worlds\\\\A \\\"b\\\".mcl\""
        );
        assert_eq!(toml_str("a\u{1}"), "\"a\\u0001\"");
    }
}
