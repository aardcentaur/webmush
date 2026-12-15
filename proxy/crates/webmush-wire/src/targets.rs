// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The reply to `GET targets`: names and titles, never
//! addresses.

use std::collections::BTreeMap;
use std::fmt::Write;

use crate::config::Target;

/// `[{"name":"amethyst","title":"Amethyst"}]`, in name order.
#[must_use]
pub fn targets_json(targets: &BTreeMap<String, Target>) -> String {
    let mut out = String::from("[");
    for (i, (name, t)) in targets.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        json_string(&mut out, name);
        out.push_str(",\"title\":");
        json_string(&mut out, &t.title);
        out.push('}');
    }
    out.push(']');
    out
}

/// Appends `s` as a JSON string.
pub(crate) fn json_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // Control characters, and the two line separators JavaScript
            // once treated as line ends.
            c if (c as u32) < 0x20 || c == '\u{2028}' || c == '\u{2029}' => {
                write!(out, "\\u{:04x}", c as u32).expect("writing to a String");
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(address: &str, title: &str) -> Target {
        Target {
            address: address.into(),
            title: title.into(),
        }
    }

    #[test]
    fn names_and_titles_without_addresses() {
        let mut m = BTreeMap::new();
        m.insert("b".to_string(), t("secret.example:23", "B"));
        m.insert("amethyst".to_string(), t("10.0.0.1:4000", "Amethyst"));
        let j = targets_json(&m);
        assert_eq!(
            j,
            r#"[{"name":"amethyst","title":"Amethyst"},{"name":"b","title":"B"}]"#
        );
        assert!(!j.contains("secret") && !j.contains("10.0.0.1"));
        assert_eq!(targets_json(&BTreeMap::new()), "[]");
    }

    #[test]
    fn titles_are_escaped() {
        let mut m = BTreeMap::new();
        m.insert("x".to_string(), t("h:1", "a\"b\\c\nd\u{1}e\u{2028}é☃"));
        assert_eq!(
            targets_json(&m),
            "[{\"name\":\"x\",\"title\":\"a\\\"b\\\\c\\nd\\u0001e\\u2028é☃\"}]"
        );
    }
}
