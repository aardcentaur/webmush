// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The operator's configuration file combined with the settings built into
//! the binary, then checked as a whole by the proxy's own rules.
//!
//! The file is the proxy's configuration format with three differences:
//!
//! - `listen`, `allowed_origins` and the one target's `address` are
//!   required: a binary copied to a server has no sensible default for
//!   where it listens, which public address players open, or where the MUD
//!   is, and a guessed one would fail late and obscurely. A binary built
//!   with the MUD's address is the exception for the address: there the
//!   `[targets.*]` section and its `address` may be left out, which means
//!   the built-in address, and an address given in the file replaces it.
//! - A binary built with a list of sites scripts may request uses it for a
//!   file that has no `web_access`. A file that has the key, even an empty
//!   list, gives the whole list in place of the built-in one, so an
//!   operator can narrow it or allow no site at all. The built-in entries
//!   are checked and normalized as a file's are.
//! - The only target is the one built in. Another `[targets.*]` is refused,
//!   so no configuration can make the binary relay to a second host.
//! - In `[client]`, `mode`, `target` and `world` are fixed by the build: a
//!   value equal to the built-in one is accepted (so a configuration written
//!   for the development build works unchanged) and any other is refused.
//!   `title`, `known_sites`, `skip_plugins` and `mask_typing_default` may be
//!   set; each replaces the built-in value.
//!
//! [`built_in`] is the configuration such a binary runs with when it is
//! given no file: the same as a file holding only `listen` and
//! `allowed_origins` for this computer, so the built-in sites apply to it.

use std::net::IpAddr;

use toml::{Table, Value};
use webmush_wire::config::{self, Config};
use webmush_wire::page::Mode;

use crate::Defaults;
use crate::texts::toml_str;

/// Reads `text`, adds the built-in settings, and checks the whole.
///
/// # Errors
/// One line for the operator, starting with the field's name.
pub fn configure(text: &str, d: &Defaults) -> Result<Config, String> {
    let mut table: Table = text
        .parse()
        .map_err(|e: toml::de::Error| e.to_string().trim_end().replace('\n', "\n    "))?;
    require(
        &table,
        "listen",
        "where this program listens, such as \"127.0.0.1:8740\"",
    )?;
    require(
        &table,
        "allowed_origins",
        "the address players open in the browser, such as [\"https://client.example.net\"]",
    )?;
    if table
        .get("allowed_origins")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty)
    {
        return Err(
            "allowed_origins: empty; give the address players open in the browser, such as \
             [\"https://client.example.net\"]"
                .to_string(),
        );
    }
    if !d.web_access.is_empty() {
        table.entry("web_access").or_insert_with(|| {
            Value::Array(
                d.web_access
                    .iter()
                    .map(|s| Value::String((*s).to_string()))
                    .collect(),
            )
        });
    }
    let address = target_section(&mut table, d)?;
    client_section(&mut table, d, &address)?;
    let config = config::parse_table(table).map_err(|e| e.0)?;
    // What the rules above guarantee, checked once more on the result.
    let one = config.targets.len() == 1 && config.targets.contains_key(d.target);
    let single = config.client.mode == Mode::Single
        && config.client.target.as_deref() == Some(d.target)
        && config.client.world.as_deref() == Some(d.world);
    if !(one && single) {
        return Err(format!(
            "the configuration does not hold this binary to its one MUD ({})",
            d.target
        ));
    }
    Ok(config)
}

/// Whether a `host:port` listening address is this computer's own: an IP
/// address in 127.0.0.0/8, or `[::1]`. A name such as `localhost` is not
/// taken, because the relay listens on an IP address and port only.
#[must_use]
pub fn is_loopback_listen(listen: &str) -> bool {
    let Some((host, port)) = listen.rsplit_once(':') else {
        return false;
    };
    if port.parse::<u16>().is_err() {
        return false;
    }
    // An IPv6 address is written in brackets, so its colons are not taken
    // for the port's.
    let host = match host.strip_prefix('[') {
        Some(inner) => match inner.strip_suffix(']') {
            Some(v6) => v6,
            None => return false,
        },
        None if host.contains(':') => return false,
        None => host,
    };
    host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Whether the binary runs with no arguments: it has the MUD's address
/// built in and listens on a loopback address, so nobody but this computer
/// reaches it and nothing needs to be configured.
#[must_use]
pub fn runs_without_configuration(d: &Defaults) -> bool {
    d.address.is_some() && is_loopback_listen(d.listen)
}

/// The configuration file that running with no arguments stands for:
/// `listen` and `allowed_origins` for this computer, every other setting at
/// its default. `None` when the binary does not run without one.
#[must_use]
pub fn built_in_text(d: &Defaults) -> Option<String> {
    if !runs_without_configuration(d) {
        return None;
    }
    let listen = toml_str(d.listen);
    let origin = toml_str(&format!("http://{}", d.listen));
    Some(format!("listen = {listen}\nallowed_origins = [{origin}]\n"))
}

/// The configuration the binary runs with when given no arguments, checked
/// as a configuration file holding [`built_in_text`] is.
///
/// # Errors
/// When the binary has no built-in address, its listening address is not a
/// loopback one, or the proxy's own rules refuse the result.
pub fn built_in(d: &Defaults) -> Result<Config, String> {
    let text = built_in_text(d).ok_or_else(|| {
        "this program has no built-in MUD address and loopback listening address to run with"
            .to_string()
    })?;
    configure(&text, d)
}

fn require(table: &Table, key: &str, what: &str) -> Result<(), String> {
    if table.contains_key(key) {
        Ok(())
    } else {
        Err(format!("{key}: required: {what}"))
    }
}

/// Checks `[targets]`, fills in the built-in address when the binary has
/// one and the file gives none, adds the built-in title, returns the address.
fn target_section(table: &mut Table, d: &Defaults) -> Result<String, String> {
    let name = d.target;
    let required = || {
        format!(
            "targets.{name}.address: required: the MUD's host and telnet port, such as \
             \"{}\", in a [targets.{name}] section",
            d.placeholder_address
        )
    };
    if d.address.is_some() {
        table
            .entry("targets")
            .or_insert_with(|| Value::Table(Table::new()));
    }
    let targets = match table.get_mut("targets") {
        None => return Err(required()),
        Some(Value::Table(t)) => t,
        Some(_) => return Err(format!("targets: must be a [targets.{name}] section")),
    };
    if let Some(other) = targets.keys().find(|k| k.as_str() != name) {
        return Err(format!(
            "targets.{other}: this program is a client for one MUD and relays to \
             [targets.{name}] only; remove [targets.{other}]"
        ));
    }
    if d.address.is_some() {
        targets
            .entry(name)
            .or_insert_with(|| Value::Table(Table::new()));
    }
    let t = match targets.get_mut(name) {
        None => return Err(required()),
        Some(Value::Table(t)) => t,
        Some(_) => return Err(format!("targets.{name}: must be a section")),
    };
    if let Some(built) = d.address {
        t.entry("address")
            .or_insert_with(|| Value::String(built.to_string()));
    }
    let address = match t.get("address") {
        None => return Err(required()),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err(format!("targets.{name}.address: must be a string")),
    };
    if address == d.placeholder_address {
        return Err(format!(
            "targets.{name}.address: {address:?} is the example's placeholder; give the MUD's \
             host and telnet port"
        ));
    }
    t.entry("title")
        .or_insert_with(|| Value::String(d.title.to_string()));
    Ok(address)
}

/// Checks `[client]` against the built-in settings and fills in the rest.
fn client_section(table: &mut Table, d: &Defaults, address: &str) -> Result<(), String> {
    let Value::Table(client) = table
        .entry("client")
        .or_insert_with(|| Value::Table(Table::new()))
    else {
        return Err("client: must be a [client] section".to_string());
    };
    let fixed = [
        ("mode", "single", "this program is a client for one MUD"),
        (
            "target",
            d.target,
            "the relay accepts this one target, so the configuration cannot point the \
             program at another MUD",
        ),
        (
            "world",
            d.world,
            "the world file is one of the files built into this program",
        ),
    ];
    for (key, built, why) in fixed {
        let same = |s: &str| {
            if key == "world" {
                s.replace('/', "\\") == built
            } else {
                s == built
            }
        };
        match client.get(key) {
            None => {
                client.insert(key.to_string(), Value::String(built.to_string()));
            }
            Some(Value::String(s)) if same(s) => {}
            Some(v) => {
                let given = match v {
                    Value::String(s) => format!("{s:?}"),
                    other => format!("a {}", other.type_str()),
                };
                return Err(format!(
                    "client.{key}: {given} cannot be set here: it is built in as {built:?} \
                     ({why}); remove the line"
                ));
            }
        }
    }
    client
        .entry("title")
        .or_insert_with(|| Value::String(d.title.to_string()));
    client
        .entry("known_sites")
        .or_insert_with(|| Value::Array(vec![Value::String(host_of(address).to_string())]));
    client.entry("skip_plugins").or_insert_with(|| {
        Value::Array(
            d.skip_plugins
                .iter()
                .map(|p| Value::String((*p).to_string()))
                .collect(),
        )
    });
    client
        .entry("mask_typing_default")
        .or_insert(Value::Boolean(d.mask_typing_default));
    Ok(())
}

/// The host part of a `host:port` address (`[v6]:port` gives the v6 address).
#[must_use]
pub fn host_of(address: &str) -> &str {
    if let Some(inner) = address
        .strip_prefix('[')
        .and_then(|r| r.split_once(']'))
        .map(|(h, _)| h)
    {
        return inner;
    }
    address.rsplit_once(':').map_or(address, |(h, _)| h)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DEFAULTS;
    use crate::texts::example_config;

    const BASE: &str =
        "listen = \"127.0.0.1:8740\"\nallowed_origins = [\"https://c.example.net\"]\n";

    fn with_target(extra: &str) -> String {
        format!(
            "{BASE}[targets.{}]\naddress = \"mud.test:4000\"\n{extra}",
            DEFAULTS.target
        )
    }

    #[test]
    fn the_built_in_settings_fill_the_client_section() {
        let c = configure(&with_target(""), &DEFAULTS).unwrap();
        assert_eq!(c.targets.len(), 1);
        let t = &c.targets[DEFAULTS.target];
        assert_eq!(t.address, "mud.test:4000");
        assert_eq!(t.title, DEFAULTS.title);
        assert_eq!(c.client.mode, Mode::Single);
        assert_eq!(c.client.target.as_deref(), Some(DEFAULTS.target));
        assert_eq!(c.client.world.as_deref(), Some(DEFAULTS.world));
        assert_eq!(c.client.title.as_deref(), Some(DEFAULTS.title));
        assert_eq!(c.client.known_sites, vec!["mud.test"]);
        assert_eq!(c.client.skip_plugins, DEFAULTS.skip_plugins);
        assert_eq!(c.client.mask_typing_default, DEFAULTS.mask_typing_default);
        assert!(
            c.client.mask_typing_default,
            "the test build's rules turn it on"
        );
        assert_eq!(c.allowed_origins, vec!["https://c.example.net"]);
    }

    #[test]
    fn title_known_sites_and_skipped_plugins_may_be_replaced() {
        let c = configure(
            &with_target(
                "[client]\ntitle = \"Mine\"\nknown_sites = [\"a.test\", \"B.test\"]\n\
                 skip_plugins = []\nmask_typing_default = false\n",
            ),
            &DEFAULTS,
        )
        .unwrap();
        assert_eq!(c.client.title.as_deref(), Some("Mine"));
        assert_eq!(c.client.known_sites, vec!["a.test", "b.test"]);
        assert!(c.client.skip_plugins.is_empty());
        assert!(!c.client.mask_typing_default);
    }

    #[test]
    fn fixed_values_equal_to_the_built_in_ones_are_accepted() {
        let world = DEFAULTS.world.replace('\\', "/");
        let text = with_target(&format!(
            "[client]\nmode = \"single\"\ntarget = \"{}\"\nworld = \"{world}\"\n",
            DEFAULTS.target
        ));
        let c = configure(&text, &DEFAULTS).unwrap();
        assert_eq!(c.client.world.as_deref(), Some(DEFAULTS.world));
    }

    #[test]
    fn the_binary_cannot_be_turned_into_a_relay_for_another_host() {
        let cases = [
            (
                format!(
                    "{}[targets.other]\naddress = \"h.test:23\"\n",
                    with_target("")
                ),
                "targets.other:",
            ),
            (
                format!("{BASE}[targets.other]\naddress = \"h.test:23\"\n"),
                "targets.other:",
            ),
            (with_target("[client]\nmode = \"many\"\n"), "client.mode:"),
            (
                with_target("[client]\ntarget = \"other\"\n"),
                "client.target:",
            ),
            (
                with_target("[client]\nworld = \"worlds\\\\Other.mcl\"\n"),
                "client.world:",
            ),
        ];
        for (text, want) in cases {
            let e = configure(&text, &DEFAULTS).expect_err(&text);
            assert!(e.starts_with(want), "{text:?}: {e}");
        }
    }

    #[test]
    fn missing_and_bad_values_name_the_field() {
        let target = DEFAULTS.target;
        let cases = [
            (String::new(), "listen: required".to_string()),
            (
                "listen = \"127.0.0.1:1\"\n".to_string(),
                "allowed_origins: required".to_string(),
            ),
            (
                "listen = \"127.0.0.1:1\"\nallowed_origins = []\n".to_string(),
                "allowed_origins: empty".to_string(),
            ),
            (
                BASE.to_string(),
                format!("targets.{target}.address: required"),
            ),
            (
                format!("{BASE}[targets.{target}]\ntitle = \"x\"\n"),
                format!("targets.{target}.address: required"),
            ),
            (
                format!(
                    "{BASE}[targets.{target}]\naddress = \"{}\"\n",
                    DEFAULTS.placeholder_address
                ),
                format!(
                    "targets.{target}.address: {:?}",
                    DEFAULTS.placeholder_address
                ),
            ),
            (with_target("max_connections = 0\n"), String::new()),
            (
                with_target("[client]\nknown_sites = [\"https://x\"]\n"),
                "client.known_sites".to_string(),
            ),
            (with_target("colour = 1\n"), String::new()),
            ("listen = \n".to_string(), String::new()),
        ];
        for (text, want) in cases {
            let e = configure(&text, &DEFAULTS).expect_err(&text);
            assert!(e.starts_with(&want), "{text:?}: {e}");
        }
        // Errors from the proxy's own rules still name the field.
        let e = configure(&with_target("max_connections = 0\n"), &DEFAULTS).unwrap_err();
        assert!(e.contains("max_connections"), "{e}");
        let e = configure(&format!("colour = 1\n{}", with_target("")), &DEFAULTS).unwrap_err();
        assert!(e.contains("colour"), "{e}");
    }

    #[test]
    fn the_example_configuration_is_complete_once_its_address_is_changed() {
        let example = example_config(&DEFAULTS);
        let e = configure(&example, &DEFAULTS).unwrap_err();
        assert!(e.contains("placeholder"), "{e}");
        let real = example.replace(DEFAULTS.placeholder_address, "mud.test:4000");
        let c = configure(&real, &DEFAULTS).unwrap();
        assert_eq!(c.listen.to_string(), "127.0.0.1:8740");
        assert_eq!(c.trusted_proxies.len(), 1);
        assert_eq!(c.client.skip_plugins, DEFAULTS.skip_plugins);
    }

    /// The test build's defaults with a built-in MUD address.
    fn with_address(address: &'static str) -> Defaults {
        Defaults {
            address: Some(address),
            ..DEFAULTS
        }
    }

    #[test]
    fn a_built_in_address_makes_the_targets_section_optional() {
        let d = with_address("mud.built.test:4000");
        let c = configure(BASE, &d).unwrap();
        assert_eq!(c.targets.len(), 1);
        let t = &c.targets[d.target];
        assert_eq!(t.address, "mud.built.test:4000");
        assert_eq!(t.title, d.title);
        assert_eq!(c.client.known_sites, vec!["mud.built.test"]);
        assert_eq!(c.client.target.as_deref(), Some(d.target));
        // A section without an address takes the built-in one too.
        let text = format!("{BASE}[targets.{}]\ntitle = \"Mine\"\n", d.target);
        let c = configure(&text, &d).unwrap();
        assert_eq!(c.targets[d.target].address, "mud.built.test:4000");
        assert_eq!(c.targets[d.target].title, "Mine");
        // An address in the file wins.
        let c = configure(&with_target(""), &d).unwrap();
        assert_eq!(c.targets[d.target].address, "mud.test:4000");
        assert_eq!(c.client.known_sites, vec!["mud.test"]);
    }

    #[test]
    fn a_built_in_address_leaves_the_other_rules_as_they_are() {
        let d = with_address("mud.built.test:4000");
        let target = d.target;
        let cases = [
            (String::new(), "listen: required".to_string()),
            (
                "listen = \"127.0.0.1:1\"\n".to_string(),
                "allowed_origins: required".to_string(),
            ),
            (
                format!("{BASE}[targets.other]\naddress = \"h.test:23\"\n"),
                "targets.other:".to_string(),
            ),
            (
                format!(
                    "{BASE}[targets.{target}]\naddress = \"{}\"\n",
                    d.placeholder_address
                ),
                format!("targets.{target}.address: {:?}", d.placeholder_address),
            ),
            (
                format!("{BASE}[targets.{target}]\naddress = 4000\n"),
                format!("targets.{target}.address: must be a string"),
            ),
            (
                format!("{BASE}targets = 1\n"),
                "targets: must be".to_string(),
            ),
            (
                format!("{BASE}[client]\ntarget = \"other\"\n"),
                "client.target:".to_string(),
            ),
        ];
        for (text, want) in cases {
            let e = configure(&text, &d).expect_err(&text);
            assert!(e.starts_with(&want), "{text:?}: {e}");
        }
    }

    #[test]
    fn without_a_built_in_address_the_file_must_name_the_mud() {
        assert_eq!(DEFAULTS.address, None);
        let e = configure(BASE, &DEFAULTS).unwrap_err();
        assert!(
            e.starts_with(&format!("targets.{}.address: required", DEFAULTS.target)),
            "{e}"
        );
        assert!(!runs_without_configuration(&DEFAULTS));
        assert_eq!(built_in_text(&DEFAULTS), None);
        assert!(built_in(&DEFAULTS).is_err());
    }

    #[test]
    fn loopback_listening_addresses() {
        for yes in ["127.0.0.1:8740", "127.1.2.3:1", "[::1]:8740"] {
            assert!(is_loopback_listen(yes), "{yes}");
        }
        for no in [
            "0.0.0.0:8740",
            "192.0.2.10:8740",
            "[::]:8740",
            "[2001:db8::1]:8740",
            "example.org:8740",
            "localhost:8740",
            "LocalHost:80",
            "::1:8740",
            "[::1:8740",
            "127.0.0.1",
            "localhost",
            "127.0.0.1:port",
            "127.0.0.1:70000",
            "",
        ] {
            assert!(!is_loopback_listen(no), "{no}");
        }
    }

    #[test]
    fn running_without_arguments_is_the_two_line_file_for_this_computer() {
        let d = Defaults {
            listen: "127.0.0.1:8742",
            ..with_address("mud.built.test:4000")
        };
        assert!(runs_without_configuration(&d));
        let text = built_in_text(&d).unwrap();
        assert_eq!(
            text,
            "listen = \"127.0.0.1:8742\"\nallowed_origins = [\"http://127.0.0.1:8742\"]\n"
        );
        let c = built_in(&d).unwrap();
        assert_eq!(c, configure(&text, &d).unwrap());
        assert_eq!(c.listen.to_string(), "127.0.0.1:8742");
        assert_eq!(c.allowed_origins, vec!["http://127.0.0.1:8742"]);
        assert_eq!(c.targets.len(), 1);
        assert_eq!(c.targets[d.target].address, "mud.built.test:4000");
        // Everything else is what a file without those settings gives.
        let bare = config::parse_table(
            format!(
                "listen = \"127.0.0.1:8742\"\nallowed_origins = [\"http://127.0.0.1:8742\"]\n\
                 [targets.{}]\naddress = \"mud.built.test:4000\"\n",
                d.target
            )
            .parse()
            .unwrap(),
        )
        .unwrap();
        assert_eq!(c.max_connections, bare.max_connections);
        assert_eq!(c.ping_interval, bare.ping_interval);
        assert_eq!(c.trusted_proxies, bare.trusted_proxies);
        assert_eq!(c.record_dir, None);
        assert_eq!(c.send_mud_address, bare.send_mud_address);

        let v6 = Defaults {
            listen: "[::1]:8742",
            ..with_address("mud.built.test:4000")
        };
        let c = built_in(&v6).unwrap();
        assert_eq!(c.allowed_origins, vec!["http://[::1]:8742"]);

        // A listening address other machines could reach is never used
        // without a file that says so.
        let public = Defaults {
            listen: "0.0.0.0:8742",
            ..with_address("mud.built.test:4000")
        };
        assert!(!runs_without_configuration(&public));
        assert_eq!(built_in_text(&public), None);
        assert!(built_in(&public).is_err());
    }

    #[test]
    fn the_example_of_a_build_with_an_address_works_as_printed() {
        let d = with_address("mud.built.test:4000");
        let example = example_config(&d);
        let c = configure(&example, &d).unwrap();
        assert_eq!(c.targets[d.target].address, "mud.built.test:4000");
        assert_eq!(c.allowed_origins, vec!["https://client.example.net"]);
        let mine = example.replace("https://client.example.net", "https://mud.example.net");
        let c = configure(&mine, &d).unwrap();
        assert_eq!(c.allowed_origins, vec!["https://mud.example.net"]);
        assert_eq!(c.targets[d.target].address, "mud.built.test:4000");
        assert_eq!(c.listen.to_string(), "127.0.0.1:8740");
    }

    /// The shape of the configuration a service folder holds
    /// (tools/release/service-files.mjs): the listening address, the public
    /// origin, the proxy in front, the limits, the MUD's address written out
    /// and the public host as the known site; nothing that is built in.
    #[test]
    fn a_service_folders_configuration_is_accepted_as_written() {
        let text = format!(
            "listen = \"127.0.0.1:8742\"\n\
             allowed_origins = [\"https://client.example.net\"]\n\
             trusted_proxies = [\"127.0.0.1\"]\n\
             max_connections = 512\n\
             max_connections_per_client = 8\n\
             send_mud_address = false\n\
             \n\
             [targets.{t}]\n\
             address = \"127.0.0.1:4000\"\n\
             \n\
             [client]\n\
             known_sites = [\"client.example.net\"]\n",
            t = DEFAULTS.target
        );
        let built_in = with_address("mud.built.test:4000");
        for d in [&DEFAULTS, &built_in] {
            let c = configure(&text, d).unwrap();
            assert_eq!(c.targets[d.target].address, "127.0.0.1:4000");
            assert_eq!(c.targets[d.target].title, d.title);
            assert_eq!(c.client.known_sites, vec!["client.example.net"]);
            assert_eq!(c.client.title.as_deref(), Some(d.title));
            assert_eq!(c.client.skip_plugins, d.skip_plugins);
            assert_eq!(c.client.mask_typing_default, d.mask_typing_default);
            assert_eq!(c.max_connections, 512);
            assert!(!c.send_mud_address);
        }
    }

    #[test]
    fn web_access_is_read_and_checked_like_the_proxys() {
        let c = configure(&with_target(""), &DEFAULTS).unwrap();
        assert!(c.web_access.is_empty() && c.dev_connect_src.is_empty());
        let text = format!(
            "web_access = [\"HTTPS://Api.Example.org\"]\n\
             dev_connect_src = [\"http://127.0.0.1:8741\"]\n{}",
            with_target("")
        );
        let c = configure(&text, &DEFAULTS).unwrap();
        assert_eq!(c.web_access, vec!["https://api.example.org/"]);
        assert_eq!(c.dev_connect_src, vec!["http://127.0.0.1:8741"]);
        let bad = format!("web_access = [\"http://x.org/\"]\n{}", with_target(""));
        assert!(
            configure(&bad, &DEFAULTS)
                .unwrap_err()
                .starts_with("web_access: ")
        );
    }

    /// The test build's defaults with sites built in, one of them written
    /// as the relay normalizes it.
    fn with_web_access() -> Defaults {
        Defaults {
            web_access: &[
                "HTTPS://Raw.Example.org/owner/repo/",
                "https://api.example.org/status",
            ],
            ..DEFAULTS
        }
    }

    const BUILT_IN_SITES: [&str; 2] = [
        "https://raw.example.org/owner/repo/",
        "https://api.example.org/status",
    ];

    #[test]
    fn built_in_web_access_applies_to_a_file_without_the_key() {
        assert!(DEFAULTS.web_access.is_empty());
        let d = with_web_access();
        let c = configure(&with_target(""), &d).unwrap();
        assert_eq!(c.web_access, BUILT_IN_SITES);
        // The other settings are as they are without a built-in list.
        let plain = configure(&with_target(""), &DEFAULTS).unwrap();
        assert_eq!(
            Config {
                web_access: Vec::new(),
                ..c
            },
            plain
        );
    }

    #[test]
    fn a_files_web_access_replaces_the_built_in_list_even_when_empty() {
        let d = with_web_access();
        let mine = format!(
            "web_access = [\"https://other.example.net/\"]\n{}",
            with_target("")
        );
        assert_eq!(
            configure(&mine, &d).unwrap().web_access,
            vec!["https://other.example.net/"]
        );
        let none = format!("web_access = []\n{}", with_target(""));
        assert!(configure(&none, &d).unwrap().web_access.is_empty());
        // A bad entry in the file is refused as before.
        let bad = format!("web_access = [\"http://x.org/\"]\n{}", with_target(""));
        assert!(configure(&bad, &d).unwrap_err().starts_with("web_access: "));
    }

    #[test]
    fn running_without_arguments_uses_the_built_in_web_access() {
        let d = Defaults {
            listen: "127.0.0.1:8742",
            address: Some("mud.built.test:4000"),
            ..with_web_access()
        };
        let text = built_in_text(&d).unwrap();
        assert!(!text.contains("web_access"), "{text}");
        let c = built_in(&d).unwrap();
        assert_eq!(c.web_access, BUILT_IN_SITES);
        assert!(c.dev_connect_src.is_empty());
        // The example configuration lists the built-in sites, so used as
        // printed it allows the same ones.
        let example = configure(&example_config(&d), &d).unwrap();
        assert_eq!(example.web_access, BUILT_IN_SITES);
    }

    #[test]
    fn hosts_of_addresses() {
        assert_eq!(host_of("mud.test:4000"), "mud.test");
        assert_eq!(host_of("[2001:db8::1]:23"), "2001:db8::1");
        assert_eq!(host_of("10.0.0.1:23"), "10.0.0.1");
    }
}
