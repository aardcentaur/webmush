// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The `WebMUSH` proxy: serves the client's files with the cross-origin
//! isolation headers and relays each WebSocket to one TCP connection to a
//! configured MUD, bytes only.
//!
//! The rules that need no network live in `webmush-wire`; this crate is the
//! I/O around them. Two binaries are built on it: `webmush-proxy` (this
//! crate's own) and `webmush-single`, a client for one MUD with its files
//! built in. Each embeds its own table of files.

/// Writes one line to stderr in a single `write`. `eprintln!` writes a line
/// in several pieces (stderr is unbuffered), so a reader of the log, or a
/// log collector, could see half a line; this never lets it.
#[macro_export]
macro_rules! log_line {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        let mut line = format!($($arg)*);
        line.push('\n');
        let _ = std::io::stderr().lock().write_all(line.as_bytes());
    }};
}

pub mod assets;
pub mod relay;
pub mod run;
pub mod server;

/// The name and version printed at start-up.
#[must_use]
pub fn banner() -> String {
    format!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"))
}

#[cfg(test)]
mod tests {
    use super::banner;

    #[test]
    fn a_log_line_formats_like_eprintln() {
        // Only that it compiles with arguments and runs; the output goes to
        // the test's stderr.
        let n = 3;
        log_line!("log line test {n} {}", "x");
    }

    #[test]
    fn banner_names_the_crate_and_version() {
        assert_eq!(
            banner(),
            format!("webmush-proxy {}", env!("CARGO_PKG_VERSION"))
        );
    }
}
