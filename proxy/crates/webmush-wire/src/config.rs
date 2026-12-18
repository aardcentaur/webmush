// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The operator's configuration file: TOML, read once at start.
//!
//! Durations are numbers of seconds (fractions allowed). Unknown fields are
//! errors, so a misspelt field is not silently ignored.

use std::collections::BTreeMap;
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;

use crate::names::is_valid_target_name;
use crate::origin::normalise_origin;
use crate::page::{ClientSettings, RawClient, parse_client};
use crate::web_access::{parse_dev_connect_src, parse_web_access};

/// One configured MUD.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    /// `host:port`, resolved when a client connects. Never sent to clients.
    pub address: String,
    /// Shown to the player; the target's name when not configured.
    pub title: String,
}

/// The whole configuration, with defaults applied and every value checked.
#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub listen: SocketAddr,
    /// Normalised origins (lower case, no trailing slash).
    pub allowed_origins: Vec<String>,
    pub allow_no_origin: bool,
    pub ping_interval: Duration,
    pub ping_timeout: Duration,
    pub connect_timeout: Duration,
    pub max_connections: usize,
    pub max_connections_per_client: usize,
    pub trusted_proxies: Vec<IpAddr>,
    /// As written in the file; the binary resolves a relative path against
    /// the configuration file's folder.
    pub record_dir: Option<PathBuf>,
    /// Whether the `connected` message tells the client the address its MUD
    /// connection reached. On by default.
    pub send_mud_address: bool,
    pub targets: BTreeMap<String, Target>,
    /// The `[client]` section: what the page is told by `GET client`, and in
    /// single mode the one target the relay accepts.
    pub client: ClientSettings,
    /// Normalised HTTPS URL prefixes scripts may request.
    pub web_access: Vec<String>,
    /// Loopback origins added to the content security policy only.
    pub dev_connect_src: Vec<String>,
}

impl Config {
    /// The targets a client may use: all of them, or in single mode the one.
    #[must_use]
    pub fn offered_targets(&self) -> BTreeMap<String, Target> {
        self.targets
            .iter()
            .filter(|(name, _)| self.client.offers(name))
            .map(|(n, t)| (n.clone(), t.clone()))
            .collect()
    }
}

/// A configuration that cannot be used, with a message for the operator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

fn err<T>(msg: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError(msg.into()))
}

pub const DEFAULT_LISTEN: &str = "127.0.0.1:8740";
pub const DEFAULT_PING_INTERVAL: f64 = 30.0;
pub const DEFAULT_PING_TIMEOUT: f64 = 120.0;
pub const DEFAULT_CONNECT_TIMEOUT: f64 = 10.0;
pub const DEFAULT_MAX_CONNECTIONS: usize = 200;
pub const DEFAULT_MAX_CONNECTIONS_PER_CLIENT: usize = 4;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    listen: Option<String>,
    allow_public_listen: Option<bool>,
    allowed_origins: Option<Vec<String>>,
    allow_no_origin: Option<bool>,
    ping_interval: Option<f64>,
    ping_timeout: Option<f64>,
    connect_timeout: Option<f64>,
    max_connections: Option<i64>,
    max_connections_per_client: Option<i64>,
    trusted_proxies: Option<Vec<String>>,
    record_dir: Option<String>,
    send_mud_address: Option<bool>,
    targets: Option<BTreeMap<String, RawTarget>>,
    client: Option<RawClient>,
    web_access: Option<Vec<String>>,
    dev_connect_src: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTarget {
    address: String,
    title: Option<String>,
    /// Reserved for a later version; only `false` is accepted in version 1.
    tls: Option<bool>,
}

impl Default for Config {
    fn default() -> Self {
        parse("").expect("the empty configuration is valid")
    }
}

/// Parses and checks a configuration file's text.
///
/// # Errors
/// A [`ConfigError`] naming the field and the problem.
pub fn parse(text: &str) -> Result<Config, ConfigError> {
    let raw: RawConfig = toml::from_str(text).map_err(|e| ConfigError(e.to_string()))?;
    check(raw)
}

/// Checks a configuration already read as a TOML table, by the same rules as
/// [`parse`]. For a binary that combines the operator's file with settings
/// built into it before checking the whole.
///
/// # Errors
/// A [`ConfigError`] naming the field and the problem.
pub fn parse_table(table: toml::Table) -> Result<Config, ConfigError> {
    let raw: RawConfig = table
        .try_into()
        .map_err(|e: toml::de::Error| ConfigError(e.message().trim().to_string()))?;
    check(raw)
}

fn check(raw: RawConfig) -> Result<Config, ConfigError> {
    let listen_text = raw.listen.as_deref().unwrap_or(DEFAULT_LISTEN);
    let Ok(listen) = listen_text.parse::<SocketAddr>() else {
        return err(format!(
            "listen: {listen_text:?} is not an IP address and port, such as \"127.0.0.1:8740\""
        ));
    };
    if !listen.ip().is_loopback() && raw.allow_public_listen != Some(true) {
        return err(format!(
            "listen: {listen} is not a loopback address; put a reverse proxy with TLS in front \
             and listen on 127.0.0.1, or set allow_public_listen = true"
        ));
    }

    let allowed_origins = match raw.allowed_origins {
        None => default_origins(listen),
        Some(list) => {
            let mut out = Vec::with_capacity(list.len());
            for o in &list {
                let Some(n) = normalise_origin(o) else {
                    return err(format!(
                        "allowed_origins: {o:?} is not an origin such as \"https://webmush.example.net\" \
                         (scheme, host and optional port; no path)"
                    ));
                };
                out.push(n);
            }
            out
        }
    };

    let ping_interval = seconds("ping_interval", raw.ping_interval, DEFAULT_PING_INTERVAL)?;
    let ping_timeout = seconds("ping_timeout", raw.ping_timeout, DEFAULT_PING_TIMEOUT)?;
    if ping_timeout <= ping_interval {
        return err("ping_timeout must be longer than ping_interval");
    }
    let connect_timeout = seconds(
        "connect_timeout",
        raw.connect_timeout,
        DEFAULT_CONNECT_TIMEOUT,
    )?;
    let max_connections = count(
        "max_connections",
        raw.max_connections,
        DEFAULT_MAX_CONNECTIONS,
    )?;
    let max_connections_per_client = count(
        "max_connections_per_client",
        raw.max_connections_per_client,
        DEFAULT_MAX_CONNECTIONS_PER_CLIENT,
    )?;

    let mut trusted_proxies = Vec::new();
    for p in raw.trusted_proxies.unwrap_or_default() {
        let Ok(ip) = p.trim().parse::<IpAddr>() else {
            return err(format!(
                "trusted_proxies: {p:?} is not an IP address (ranges are not supported)"
            ));
        };
        trusted_proxies.push(ip);
    }

    let record_dir = match raw.record_dir {
        Some(d) if d.is_empty() => return err("record_dir: empty path"),
        Some(d) => Some(PathBuf::from(d)),
        None => None,
    };

    let targets = parse_targets(raw.targets.unwrap_or_default())?;
    let client = parse_client(raw.client, &targets)?;
    let web_access = parse_web_access(raw.web_access.unwrap_or_default())?;
    let dev_connect_src = parse_dev_connect_src(raw.dev_connect_src.unwrap_or_default())?;

    Ok(Config {
        listen,
        allowed_origins,
        allow_no_origin: raw.allow_no_origin.unwrap_or(false),
        ping_interval,
        ping_timeout,
        connect_timeout,
        max_connections,
        max_connections_per_client,
        trusted_proxies,
        record_dir,
        send_mud_address: raw.send_mud_address.unwrap_or(true),
        targets,
        client,
        web_access,
        dev_connect_src,
    })
}

fn parse_targets(
    raw: BTreeMap<String, RawTarget>,
) -> Result<BTreeMap<String, Target>, ConfigError> {
    let mut targets = BTreeMap::new();
    for (name, t) in raw {
        if !is_valid_target_name(&name) {
            return err(format!(
                "targets.{name}: a target name is 1 to 64 characters from A-Z a-z 0-9 . _ -"
            ));
        }
        if !is_host_port(&t.address) {
            return err(format!(
                "targets.{name}.address: {:?} is not \"host:port\"",
                t.address
            ));
        }
        if t.tls == Some(true) {
            return err(format!(
                "targets.{name}.tls: TLS to the MUD is reserved and not supported in version 1"
            ));
        }
        let title = t.title.unwrap_or_else(|| name.clone());
        targets.insert(
            name,
            Target {
                address: t.address,
                title,
            },
        );
    }
    Ok(targets)
}

/// The proxy's own `http://` addresses for a listening address: the address
/// itself and, for loopback, `localhost`. For an unspecified address
/// (`0.0.0.0` or `[::]`) the loopback forms only; the public name must be
/// configured.
#[must_use]
pub fn default_origins(listen: SocketAddr) -> Vec<String> {
    let port = listen.port();
    let with_port = |host: &str| {
        if port == 80 {
            format!("http://{host}")
        } else {
            format!("http://{host}:{port}")
        }
    };
    let ip = listen.ip();
    let mut out = Vec::new();
    if ip.is_unspecified() {
        out.push(with_port("127.0.0.1"));
        out.push(with_port("[::1]"));
    } else {
        out.push(with_port(&match ip {
            IpAddr::V4(v4) => v4.to_string(),
            IpAddr::V6(v6) => format!("[{v6}]"),
        }));
    }
    if ip.is_loopback() || ip.is_unspecified() {
        out.push(with_port("localhost"));
    }
    out
}

fn seconds(field: &str, value: Option<f64>, default: f64) -> Result<Duration, ConfigError> {
    let s = value.unwrap_or(default);
    if !(s.is_finite() && s > 0.0 && s <= 86_400.0) {
        return err(format!(
            "{field}: {s} is not a number of seconds between 0 and 86400"
        ));
    }
    Ok(Duration::from_secs_f64(s))
}

fn count(field: &str, value: Option<i64>, default: usize) -> Result<usize, ConfigError> {
    match value {
        None => Ok(default),
        Some(n) if (1..=1_000_000).contains(&n) => {
            Ok(usize::try_from(n).expect("checked range fits"))
        }
        Some(n) => err(format!("{field}: {n} is not between 1 and 1000000")),
    }
}

/// `host:port` or `[v6]:port`, with a non-empty host and a port from 1 up.
fn is_host_port(s: &str) -> bool {
    let Some((host, port)) = s.rsplit_once(':') else {
        return false;
    };
    let host_ok = if let Some(inner) = host.strip_prefix('[') {
        inner
            .strip_suffix(']')
            .is_some_and(|v6| v6.parse::<std::net::Ipv6Addr>().is_ok())
    } else {
        !host.is_empty()
            && !host.contains(':')
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    };
    host_ok && port.parse::<u16>().is_ok_and(|p| p != 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_example_file_parses_and_means_what_it_says() {
        let c = parse(include_str!("../../../webmush-proxy.example.toml")).unwrap();
        assert_eq!(c.allowed_origins, vec!["https://webmush.example.org"]);
        assert!(!c.allow_no_origin);
        assert_eq!(c.max_connections, 4);
        assert_eq!(c.max_connections_per_client, 2);
        assert_eq!(c.targets.len(), 1);
        assert_eq!(c.targets["mud"].address, "mud.example.org:4000");
        assert_eq!(c.targets["mud"].title, "Example MUD");
        assert_eq!(c.client.mode, crate::page::Mode::Single);
        assert_eq!(c.client.target.as_deref(), Some("mud"));
        assert_eq!(c.client.world.as_deref(), Some("worlds\\Example MUD.mcl"));
        assert_eq!(c.client.title.as_deref(), Some("Example MUD"));
        assert_eq!(c.client.known_sites, vec!["mud.example.org"]);
        assert!(c.client.skip_plugins.is_empty());
        assert!(!c.client.mask_typing_default);
        assert!(c.send_mud_address);
    }

    #[test]
    fn defaults_are_the_documented_ones() {
        let c = parse("").unwrap();
        assert_eq!(c.listen, "127.0.0.1:8740".parse().unwrap());
        assert_eq!(
            c.allowed_origins,
            vec!["http://127.0.0.1:8740", "http://localhost:8740"]
        );
        assert!(!c.allow_no_origin);
        assert_eq!(c.ping_interval, Duration::from_secs(30));
        assert_eq!(c.ping_timeout, Duration::from_mins(2));
        assert_eq!(c.connect_timeout, Duration::from_secs(10));
        assert_eq!(c.max_connections, 200);
        assert_eq!(c.max_connections_per_client, 4);
        assert!(c.trusted_proxies.is_empty());
        assert_eq!(c.record_dir, None);
        assert!(c.send_mud_address);
        assert!(c.targets.is_empty());
        assert_eq!(c.client, ClientSettings::default());
        assert!(c.web_access.is_empty() && c.dev_connect_src.is_empty());
    }

    #[test]
    fn every_field_is_read() {
        let c = parse(
            r#"
listen = "[::1]:8399"
allowed_origins = ["https://WebMUSH.Example.net/", "http://localhost:8399"]
allow_no_origin = true
ping_interval = 0.5
ping_timeout = 2
connect_timeout = 1.5
max_connections = 3
max_connections_per_client = 2
trusted_proxies = ["127.0.0.1", "::1"]
record_dir = "rec"
send_mud_address = false

[targets.amethyst]
address = "amethystmud.example:4000"
title = "Amethyst"

[targets.local]
address = "127.0.0.1:4000"
tls = false
"#,
        )
        .unwrap();
        assert_eq!(c.listen, "[::1]:8399".parse().unwrap());
        assert_eq!(
            c.allowed_origins,
            vec!["https://webmush.example.net", "http://localhost:8399"]
        );
        assert!(c.allow_no_origin);
        assert_eq!(c.ping_interval, Duration::from_millis(500));
        assert_eq!(c.ping_timeout, Duration::from_secs(2));
        assert_eq!(c.connect_timeout, Duration::from_millis(1500));
        assert_eq!(c.max_connections, 3);
        assert_eq!(c.max_connections_per_client, 2);
        assert_eq!(
            c.trusted_proxies,
            vec![
                "127.0.0.1".parse::<IpAddr>().unwrap(),
                "::1".parse().unwrap()
            ]
        );
        assert_eq!(c.record_dir, Some(PathBuf::from("rec")));
        assert!(!c.send_mud_address);
        assert_eq!(c.targets["amethyst"].address, "amethystmud.example:4000");
        assert_eq!(c.targets["amethyst"].title, "Amethyst");
        assert_eq!(c.targets["local"].title, "local");
    }

    #[test]
    fn a_public_listen_needs_the_switch() {
        let e = parse(r#"listen = "0.0.0.0:8740""#).unwrap_err();
        assert!(e.0.contains("allow_public_listen"), "{e}");
        let c = parse("listen = \"0.0.0.0:8740\"\nallow_public_listen = true").unwrap();
        assert_eq!(
            c.allowed_origins,
            vec![
                "http://127.0.0.1:8740",
                "http://[::1]:8740",
                "http://localhost:8740"
            ]
        );
    }

    #[test]
    fn default_origins_follow_the_listen_address() {
        assert_eq!(
            default_origins("[::1]:80".parse().unwrap()),
            vec!["http://[::1]", "http://localhost"]
        );
        assert_eq!(
            default_origins("192.168.1.5:8740".parse().unwrap()),
            vec!["http://192.168.1.5:8740"]
        );
    }

    #[test]
    fn bad_values_are_refused_with_the_field_named() {
        let cases = [
            ("listen = \"localhost:80\"", "listen"),
            (
                "allowed_origins = [\"https://x.net/path\"]",
                "allowed_origins",
            ),
            ("allowed_origins = [\"x.net\"]", "allowed_origins"),
            ("ping_interval = 0", "ping_interval"),
            ("ping_interval = -1", "ping_interval"),
            ("ping_interval = 200", "ping_timeout"),
            ("connect_timeout = 1e9", "connect_timeout"),
            ("max_connections = 0", "max_connections"),
            (
                "max_connections_per_client = -2",
                "max_connections_per_client",
            ),
            ("trusted_proxies = [\"10.0.0.0/8\"]", "trusted_proxies"),
            ("record_dir = \"\"", "record_dir"),
            ("send_mud_address = \"yes\"", "send_mud_address"),
            ("send_mud_address = 1", "send_mud_address"),
            (
                "[targets.\"bad name\"]\naddress = \"h:1\"",
                "targets.bad name",
            ),
            ("[targets.a]\naddress = \"nohost\"", "targets.a.address"),
            ("[targets.a]\naddress = \"h:0\"", "targets.a.address"),
            ("[targets.a]\naddress = \"h:99999\"", "targets.a.address"),
            ("[targets.a]\naddress = \"a b:23\"", "targets.a.address"),
            (
                "[targets.a]\naddress = \"h:23\"\ntls = true",
                "targets.a.tls",
            ),
            ("[targets.a]\ntitle = \"no address\"", "address"),
            ("pingInterval = 3", "pingInterval"),
            ("[targets.a]\naddress = \"h:23\"\nport = 3", "port"),
            ("listen = ", ""),
        ];
        for (text, needle) in cases {
            let e = parse(text).expect_err(text);
            assert!(e.0.contains(needle), "{text:?}: {e}");
        }
    }

    #[test]
    fn a_table_is_checked_by_the_same_rules_as_a_file() {
        let text = "listen = \"127.0.0.1:9000\"\n[targets.a]\naddress = \"h:23\"\n";
        let table: toml::Table = text.parse().unwrap();
        assert_eq!(parse_table(table).unwrap(), parse(text).unwrap());
        let bad: toml::Table = "max_connections = 0".parse().unwrap();
        assert!(parse_table(bad).unwrap_err().0.contains("max_connections"));
        let wrong: toml::Table = "send_mud_address = \"no\"".parse().unwrap();
        assert!(parse_table(wrong).is_err());
        let off: toml::Table = "send_mud_address = false".parse().unwrap();
        assert!(!parse_table(off).unwrap().send_mud_address);
        let unknown: toml::Table = "pingInterval = 3".parse().unwrap();
        assert!(parse_table(unknown).unwrap_err().0.contains("pingInterval"));
    }

    #[test]
    fn addresses_take_ipv6_brackets() {
        assert!(is_host_port("[::1]:4000"));
        assert!(is_host_port("amethystmud.example:4000"));
        assert!(!is_host_port("::1:4000"));
        assert!(!is_host_port("[nope]:4000"));
        assert!(!is_host_port(":4000"));
    }
}
