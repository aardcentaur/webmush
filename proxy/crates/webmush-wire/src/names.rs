// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Target names: 1 to 64 characters from `A-Z a-z 0-9 . _ -`.

/// Is `name` a well-formed target name?
#[must_use]
pub fn is_valid_target_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// The value of the `target` parameter in a raw query string such as
/// `target=amethyst`. The first `target` parameter counts. No percent
/// decoding is done: a well-formed name never needs it, and an encoded one
/// contains `%` and so is not well-formed.
#[must_use]
pub fn target_from_query(query: Option<&str>) -> Option<&str> {
    query?
        .split('&')
        .find_map(|pair| pair.strip_prefix("target="))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_follow_the_rules() {
        assert!(is_valid_target_name("amethyst"));
        assert!(is_valid_target_name("A-z_0.9"));
        assert!(is_valid_target_name(&"x".repeat(64)));
        assert!(!is_valid_target_name(""));
        assert!(!is_valid_target_name(&"x".repeat(65)));
        assert!(!is_valid_target_name("has space"));
        assert!(!is_valid_target_name("host:23"));
        assert!(!is_valid_target_name("a/b"));
        assert!(!is_valid_target_name("caf\u{e9}"));
        assert!(!is_valid_target_name("%61"));
    }

    #[test]
    fn the_target_parameter_is_found() {
        assert_eq!(target_from_query(Some("target=acme")), Some("acme"));
        assert_eq!(
            target_from_query(Some("x=1&target=acme&target=b")),
            Some("acme")
        );
        assert_eq!(target_from_query(Some("target=")), Some(""));
        assert_eq!(target_from_query(Some("targets=acme")), None);
        assert_eq!(target_from_query(Some("")), None);
        assert_eq!(target_from_query(None), None);
    }
}
