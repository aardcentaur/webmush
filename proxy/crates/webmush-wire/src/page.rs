// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The optional `[client]` section of the configuration, which tells the page
//! how to behave, and the reply to `GET client` that carries it.
//!
//! In "single" mode a proxy serves one MUD: the page opens one world file by
//! itself and offers no world list, and the relay accepts only that MUD's
//! target. In "many" mode (the default) the page manages worlds itself.

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::config::{ConfigError, Target};
use crate::targets::json_string;

/// How the page manages worlds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// The page lists, makes and deletes worlds.
    Many,
    /// The page opens one configured world and connects to one target.
    Single,
}

impl Mode {
    #[must_use]
    pub fn word(self) -> &'static str {
        match self {
            Mode::Many => "many",
            Mode::Single => "single",
        }
    }
}

/// The checked `[client]` section. In "many" mode every other field is empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientSettings {
    pub mode: Mode,
    /// The one target the page connects to (single mode).
    pub target: Option<String>,
    /// The world file to open at start, a relative Windows path in the
    /// store's install folder, with `\` as the separator.
    pub world: Option<String>,
    /// The `title` given, or the target's own title.
    pub title: Option<String>,
    /// Host names or addresses, lower case, without duplicates.
    pub known_sites: Vec<String>,
    /// Plugin file names, as written.
    pub skip_plugins: Vec<String>,
    /// Whether the page masks what is typed while the MUD has echo off, for
    /// a player who has made no choice of their own (single mode; false
    /// otherwise).
    pub mask_typing_default: bool,
}

impl Default for ClientSettings {
    fn default() -> Self {
        Self {
            mode: Mode::Many,
            target: None,
            world: None,
            title: None,
            known_sites: Vec::new(),
            skip_plugins: Vec::new(),
            mask_typing_default: false,
        }
    }
}

impl ClientSettings {
    /// May a client connect to the configured target `name`? In single mode
    /// only the one target is offered.
    #[must_use]
    pub fn offers(&self, name: &str) -> bool {
        match self.mode {
            Mode::Many => true,
            Mode::Single => self.target.as_deref() == Some(name),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RawClient {
    mode: Option<String>,
    target: Option<String>,
    world: Option<String>,
    title: Option<String>,
    known_sites: Option<Vec<String>>,
    skip_plugins: Option<Vec<String>>,
    mask_typing_default: Option<bool>,
}

fn err<T>(msg: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError(msg.into()))
}

/// Checks the `[client]` section against the configured targets.
///
/// In "many" mode the single-mode fields are refused rather than ignored: a
/// setting that silently does nothing would let an operator believe the page
/// is locked to one MUD when it is not.
pub(crate) fn parse_client(
    raw: Option<RawClient>,
    targets: &BTreeMap<String, Target>,
) -> Result<ClientSettings, ConfigError> {
    let Some(raw) = raw else {
        return Ok(ClientSettings::default());
    };
    let mode = match raw.mode.as_deref() {
        None | Some("many") => Mode::Many,
        Some("single") => Mode::Single,
        Some(other) => {
            return err(format!(
                "client.mode: {other:?} is not \"single\" or \"many\""
            ));
        }
    };
    if mode == Mode::Many {
        let given = [
            ("target", raw.target.is_some()),
            ("world", raw.world.is_some()),
            ("title", raw.title.is_some()),
            ("known_sites", raw.known_sites.is_some()),
            ("skip_plugins", raw.skip_plugins.is_some()),
            ("mask_typing_default", raw.mask_typing_default.is_some()),
        ];
        if let Some((field, _)) = given.iter().find(|(_, set)| *set) {
            return err(format!(
                "client.{field}: only used when mode = \"single\"; set mode = \"single\" or \
                 remove it"
            ));
        }
        return Ok(ClientSettings::default());
    }

    let Some(target) = raw.target else {
        return err("client.target: required when mode = \"single\"; name one of [targets.*]");
    };
    let Some(t) = targets.get(&target) else {
        let known = if targets.is_empty() {
            "there are none".to_string()
        } else {
            format!(
                "the configured targets are {}",
                targets.keys().cloned().collect::<Vec<_>>().join(", ")
            )
        };
        return err(format!(
            "client.target: {target:?} is not one of the configured targets ({known})"
        ));
    };
    let Some(world) = raw.world else {
        return err(
            "client.world: required when mode = \"single\"; give the world file's path in the \
             install folder, such as \"worlds\\\\MyMud.mcl\"",
        );
    };
    let world = check_world(&world)?;
    let title = match raw.title {
        Some(s) if s.trim().is_empty() => return err("client.title: empty"),
        Some(s) => s,
        None => t.title.clone(),
    };
    let mut known_sites: Vec<String> = Vec::new();
    for s in raw.known_sites.unwrap_or_default() {
        let site = check_site(&s)?;
        if !known_sites.contains(&site) {
            known_sites.push(site);
        }
    }
    let mut skip_plugins = Vec::new();
    for p in raw.skip_plugins.unwrap_or_default() {
        if !is_bare_file_name(&p) {
            return err(format!(
                "client.skip_plugins: {p:?} is not a bare file name (no folder, no separator), \
                 such as \"Some_Plugin.xml\""
            ));
        }
        skip_plugins.push(p);
    }
    Ok(ClientSettings {
        mode,
        target: Some(target),
        world: Some(world),
        title: Some(title),
        known_sites,
        skip_plugins,
        mask_typing_default: raw.mask_typing_default.unwrap_or(false),
    })
}

/// A world file path relative to the install folder: Windows-style, `\` or
/// `/` between parts (returned with `\`), no drive, no leading separator, no
/// `.` or `..` part, and no character Windows refuses in a file name.
fn check_world(w: &str) -> Result<String, ConfigError> {
    let bad = |why: &str| {
        err(format!(
            "client.world: {w:?} {why}; give a path relative to the install folder, such as \
             \"worlds\\\\MyMud.mcl\""
        ))
    };
    if w.is_empty() {
        return bad("is empty");
    }
    let b = w.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return bad("names a drive");
    }
    if w.starts_with(['\\', '/']) {
        return bad("starts with a separator");
    }
    let mut parts = Vec::new();
    for part in w.split(['\\', '/']) {
        match part {
            "" => return bad("has an empty part (two separators together, or one at the end)"),
            ".." => return bad("contains \"..\""),
            "." => return bad("contains a \".\" part"),
            p if p
                .chars()
                .any(|c| (c as u32) < 0x20 || "<>:\"|?*".contains(c)) =>
            {
                return bad("contains a character not allowed in a Windows file name");
            }
            p => parts.push(p),
        }
    }
    Ok(parts.join("\\"))
}

/// A host name or IP address, lower-cased; no scheme, no port, no path.
fn check_site(s: &str) -> Result<String, ConfigError> {
    let bad = |why: &str| {
        err(format!(
            "client.known_sites: {s:?} {why}; give a host name or address alone, such as \
             \"mud.example.org\""
        ))
    };
    let lower = s.trim().to_ascii_lowercase();
    if lower.parse::<std::net::IpAddr>().is_ok() {
        return Ok(lower);
    }
    if lower.contains("://") {
        return bad("has a scheme");
    }
    if lower.contains('/') {
        return bad("has a path");
    }
    if lower.contains(':') || lower.starts_with('[') {
        return bad("has a port");
    }
    let name = lower.strip_suffix('.').unwrap_or(&lower);
    let ok = !name.is_empty()
        && name.len() <= 253
        && name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        });
    if !ok {
        return bad("is not a host name or IP address");
    }
    Ok(name.to_string())
}

/// A file name with no folder: not empty, not `.` or `..`, no separator, no
/// drive and no control character.
fn is_bare_file_name(p: &str) -> bool {
    !p.is_empty()
        && p != "."
        && p != ".."
        && !p
            .chars()
            .any(|c| (c as u32) < 0x20 || "\\/:<>\"|?*".contains(c))
}

/// The reply to `GET client`:
/// `{"mode":"single","target":"amethyst","world":"worlds\\Amethyst.mcl",
/// "title":"Amethyst","knownSites":["amethystmud.example"],"skipPlugins":[],
/// "maskTypingDefault":true,"webAccess":["https://example.org/"]}`.
/// Never holds a target's address.
#[must_use]
pub fn client_json(c: &ClientSettings, web_access: &[String]) -> String {
    let mut out = String::from("{\"mode\":");
    json_string(&mut out, c.mode.word());
    for (key, value) in [
        ("target", &c.target),
        ("world", &c.world),
        ("title", &c.title),
    ] {
        out.push_str(",\"");
        out.push_str(key);
        out.push_str("\":");
        match value {
            Some(v) => json_string(&mut out, v),
            None => out.push_str("null"),
        }
    }
    for (key, list) in [
        ("knownSites", &c.known_sites[..]),
        ("skipPlugins", &c.skip_plugins[..]),
        ("webAccess", web_access),
    ] {
        out.push_str(",\"");
        out.push_str(key);
        out.push_str("\":[");
        for (i, v) in list.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            json_string(&mut out, v);
        }
        out.push(']');
    }
    out.push_str(",\"maskTypingDefault\":");
    out.push_str(if c.mask_typing_default {
        "true"
    } else {
        "false"
    });
    out.push('}');
    out
}

#[cfg(test)]
mod tests {
    use crate::config::parse;

    use super::*;

    const TARGETS: &str = "
[targets.amethyst]
address = \"amethystmud.example:4000\"
title = \"Amethyst\"

[targets.other]
address = \"10.1.2.3:23\"
";

    fn with(section: &str) -> Result<ClientSettings, ConfigError> {
        parse(&format!("{TARGETS}\n[client]\n{section}")).map(|c| c.client)
    }

    #[test]
    fn no_section_is_many_mode() {
        let c = parse(TARGETS).unwrap().client;
        assert_eq!(c, ClientSettings::default());
        assert!(c.offers("amethyst") && c.offers("other"));
        assert_eq!(
            client_json(&c, &[]),
            r#"{"mode":"many","target":null,"world":null,"title":null,"knownSites":[],"skipPlugins":[],"webAccess":[],"maskTypingDefault":false}"#
        );
        assert_eq!(with("mode = \"many\"").unwrap(), ClientSettings::default());
        assert_eq!(with("").unwrap(), ClientSettings::default());
    }

    #[test]
    fn single_mode_reads_every_field() {
        let c = with(
            r#"mode = "single"
target = "amethyst"
world = "worlds/sub\\Amethyst.mcl"
title = "Amethyst MUD"
known_sites = ["AmethystMUD.example", "amethystmud.example.", "198.51.100.202", "::1", "amethystmud.example"]
skip_plugins = ["Automatic_Backup.xml", "x y.xml"]
mask_typing_default = true
"#,
        )
        .unwrap();
        assert_eq!(c.mode, Mode::Single);
        assert_eq!(c.target.as_deref(), Some("amethyst"));
        assert_eq!(c.world.as_deref(), Some("worlds\\sub\\Amethyst.mcl"));
        assert_eq!(c.title.as_deref(), Some("Amethyst MUD"));
        assert_eq!(
            c.known_sites,
            vec!["amethystmud.example", "198.51.100.202", "::1"]
        );
        assert_eq!(c.skip_plugins, vec!["Automatic_Backup.xml", "x y.xml"]);
        assert!(c.mask_typing_default);
        assert!(c.offers("amethyst"));
        assert!(!c.offers("other"));
        assert!(!c.offers("nope"));
        let j = client_json(&c, &[]);
        assert_eq!(
            j,
            r#"{"mode":"single","target":"amethyst","world":"worlds\\sub\\Amethyst.mcl","title":"Amethyst MUD","knownSites":["amethystmud.example","198.51.100.202","::1"],"skipPlugins":["Automatic_Backup.xml","x y.xml"],"webAccess":[],"maskTypingDefault":true}"#
        );
        assert!(!j.contains("4000") && !j.contains("10.1.2.3"));
    }

    #[test]
    fn the_title_falls_back_to_the_targets_own() {
        let c = with("mode = \"single\"\ntarget = \"amethyst\"\nworld = \"a.mcl\"").unwrap();
        assert_eq!(c.title.as_deref(), Some("Amethyst"));
        assert!(c.known_sites.is_empty() && c.skip_plugins.is_empty());
        assert!(
            !c.mask_typing_default,
            "masking is off unless the section says so"
        );
        assert!(client_json(&c, &[]).ends_with(r#""maskTypingDefault":false}"#));
        let c = with("mode = \"single\"\ntarget = \"other\"\nworld = \"a.mcl\"").unwrap();
        assert_eq!(c.title.as_deref(), Some("other"));
    }

    #[test]
    fn the_answer_carries_the_web_access_list_in_both_modes() {
        let web = vec!["https://a.org/".to_string(), "https://b.org/x/".to_string()];
        let many = client_json(&ClientSettings::default(), &web);
        assert!(many.starts_with(r#"{"mode":"many","#), "{many}");
        assert!(many.contains(r#""webAccess":["https://a.org/","https://b.org/x/"]"#));
        let c = with("mode = \"single\"\ntarget = \"amethyst\"\nworld = \"a.mcl\"").unwrap();
        assert!(
            client_json(&c, &web).contains(r#""webAccess":["https://a.org/","https://b.org/x/"]"#)
        );
        assert!(client_json(&c, &[]).contains(r#""webAccess":[]"#));
    }

    const SINGLE: &str = "mode = \"single\"\ntarget = \"amethyst\"\n";

    /// A single-mode section with this world path.
    fn w(path: &str) -> String {
        format!("{SINGLE}world = {path:?}\n")
    }

    fn refused(cases: Vec<(String, &str)>) {
        for (text, needle) in cases {
            let e = with(&text).expect_err(&text);
            assert!(
                e.0.contains(needle),
                "{text:?}:\n  got  {e}\n  want {needle}"
            );
        }
    }

    #[test]
    fn mode_target_and_world_refusals_have_their_messages() {
        refused(vec![
            (
                "mode = \"one\"".into(),
                "client.mode: \"one\" is not \"single\" or \"many\"",
            ),
            (
                "mode = \"single\"\nworld = \"a.mcl\"".into(),
                "client.target: required when mode = \"single\"; name one of [targets.*]",
            ),
            (
                "mode = \"single\"\ntarget = \"nope\"\nworld = \"a.mcl\"".into(),
                "client.target: \"nope\" is not one of the configured targets (the configured \
                 targets are amethyst, other)",
            ),
            (
                SINGLE.into(),
                "client.world: required when mode = \"single\"; give the world file's path in \
                 the install folder, such as \"worlds\\\\MyMud.mcl\"",
            ),
            (
                w("C:\\MUSHclient\\worlds\\a.mcl"),
                "client.world: \"C:\\\\MUSHclient\\\\worlds\\\\a.mcl\" names a drive; give a \
                 path relative to the install folder, such as \"worlds\\\\MyMud.mcl\"",
            ),
            (
                w("\\worlds\\a.mcl"),
                "\"\\\\worlds\\\\a.mcl\" starts with a separator",
            ),
            (
                w("/worlds/a.mcl"),
                "\"/worlds/a.mcl\" starts with a separator",
            ),
            (w("\\\\server\\share\\a.mcl"), "starts with a separator"),
            (w("worlds\\..\\..\\a.mcl"), "contains \"..\""),
            (w("worlds/../a.mcl"), "contains \"..\""),
            (w("worlds\\.\\a.mcl"), "contains a \".\" part"),
            (w("worlds\\\\a.mcl"), "has an empty part"),
            (w("worlds\\"), "has an empty part"),
            (w(""), "client.world: \"\" is empty"),
            (w("worlds\\a?.mcl"), "not allowed in a Windows file name"),
            (w("worlds\\a:b.mcl"), "not allowed in a Windows file name"),
        ]);
    }

    #[test]
    fn title_site_and_plugin_refusals_have_their_messages() {
        refused(vec![
            (
                format!("{}title = \" \"", w("a.mcl")),
                "client.title: empty",
            ),
            (
                format!(
                    "{}known_sites = [\"https://amethystmud.example\"]",
                    w("a.mcl")
                ),
                "client.known_sites: \"https://amethystmud.example\" has a scheme; give a host name or \
                 address alone, such as \"mud.example.org\"",
            ),
            (
                format!("{}known_sites = [\"amethystmud.example:4000\"]", w("a.mcl")),
                "client.known_sites: \"amethystmud.example:4000\" has a port",
            ),
            (
                format!("{}known_sites = [\"[::1]:4000\"]", w("a.mcl")),
                "\"[::1]:4000\" has a port",
            ),
            (
                format!("{}known_sites = [\"amethystmud.example/x\"]", w("a.mcl")),
                "\"amethystmud.example/x\" has a path",
            ),
            (
                format!("{}known_sites = [\"a b.org\"]", w("a.mcl")),
                "\"a b.org\" is not a host name or IP address",
            ),
            (
                format!("{}known_sites = [\"\"]", w("a.mcl")),
                "\"\" is not a host name or IP address",
            ),
            (
                format!("{}known_sites = [\"-x.org\"]", w("a.mcl")),
                "is not a host name or IP address",
            ),
            (
                format!("{}skip_plugins = [\"plugins\\\\a.xml\"]", w("a.mcl")),
                "client.skip_plugins: \"plugins\\\\a.xml\" is not a bare file name (no folder, \
                 no separator), such as \"Some_Plugin.xml\"",
            ),
            (
                format!("{}skip_plugins = [\"a/b.xml\"]", w("a.mcl")),
                "is not a bare file name",
            ),
            (
                format!("{}skip_plugins = [\"\"]", w("a.mcl")),
                "is not a bare file name",
            ),
            (
                format!("{}skip_plugins = [\"..\"]", w("a.mcl")),
                "is not a bare file name",
            ),
        ]);
    }

    #[test]
    fn unknown_keys_and_single_mode_keys_in_many_mode_are_refused() {
        refused(vec![
            (
                format!("{}colour = 1", w("a.mcl")),
                "unknown field `colour`",
            ),
            (
                "target = \"amethyst\"".into(),
                "client.target: only used when mode = \"single\"; set mode = \"single\" or \
                 remove it",
            ),
            (
                "mode = \"many\"\nworld = \"a.mcl\"".into(),
                "client.world: only used when mode = \"single\"",
            ),
            ("title = \"T\"".into(), "client.title: only used when"),
            (
                "known_sites = []".into(),
                "client.known_sites: only used when",
            ),
            (
                "skip_plugins = []".into(),
                "client.skip_plugins: only used when",
            ),
            (
                "mask_typing_default = false".into(),
                "client.mask_typing_default: only used when",
            ),
            (
                format!("{}mask_typing_default = \"yes\"", w("a.mcl")),
                "mask_typing_default",
            ),
        ]);
    }

    #[test]
    fn single_mode_needs_a_target_to_exist() {
        let e =
            parse("[client]\nmode = \"single\"\ntarget = \"a\"\nworld = \"a.mcl\"").unwrap_err();
        assert_eq!(
            e.0,
            "client.target: \"a\" is not one of the configured targets (there are none)"
        );
    }
}
