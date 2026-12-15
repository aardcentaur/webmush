// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Entry point: reads the configuration, binds, serves until SIGINT or
//! SIGTERM, then closes every relay with 1001.
//!
//! ```text
//! webmush-proxy [--config FILE] [--static DIR]
//! ```

use std::path::PathBuf;
use std::process::ExitCode;

use webmush_proxy::assets::{Embedded, Files};
use webmush_wire::config::{self, Config};

// The client's files from `dist/web/`, written by build.rs.
include!(concat!(env!("OUT_DIR"), "/embedded.rs"));

const USAGE: &str = "\
usage: webmush-proxy [--config FILE] [--static DIR]

  --config FILE  the configuration file (TOML). Without it
                 every default applies and there are no targets.
  --static DIR   serve the client's files from DIR on every request instead
                 of the copy built into the binary (for development).
  --version      print the version and exit.";

struct Args {
    config: Option<PathBuf>,
    static_dir: Option<PathBuf>,
}

fn parse_args() -> Result<Option<Args>, String> {
    let mut args = Args {
        config: None,
        static_dir: None,
    };
    let mut it = std::env::args_os().skip(1);
    while let Some(a) = it.next() {
        match a.to_str() {
            Some("--config") => {
                args.config = Some(it.next().ok_or("--config needs a file")?.into());
            }
            Some("--static") => {
                args.static_dir = Some(it.next().ok_or("--static needs a folder")?.into());
            }
            Some("--version") => {
                println!("{}", webmush_proxy::banner());
                return Ok(None);
            }
            Some("--help" | "-h") => {
                println!("{USAGE}");
                return Ok(None);
            }
            _ => return Err(format!("unknown argument {}", a.display())),
        }
    }
    Ok(Some(args))
}

fn load(args: &Args) -> Result<(Config, Files), String> {
    let mut config = match &args.config {
        None => Config::default(),
        Some(path) => {
            let text = std::fs::read_to_string(path)
                .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
            config::parse(&text).map_err(|e| format!("{}: {e}", path.display()))?
        }
    };
    webmush_proxy::run::prepare_record_dir(&mut config, args.config.as_deref())?;
    let files = match &args.static_dir {
        Some(dir) if dir.is_dir() => Files::Disk(dir.clone()),
        Some(dir) => return Err(format!("--static {}: not a folder", dir.display())),
        None => Files::Embedded(FILES),
    };
    Ok((config, files))
}

fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(Some(a)) => a,
        Ok(None) => return ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("webmush-proxy: {e}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let (config, files) = match load(&args) {
        Ok(x) => x,
        Err(e) => {
            eprintln!("webmush-proxy: {e}");
            return ExitCode::from(2);
        }
    };
    webmush_proxy::run::run(config, files, "webmush-proxy", &webmush_proxy::banner())
}

#[cfg(test)]
mod tests {
    use super::FILES;

    #[test]
    fn embedded_files_are_sorted_for_lookup() {
        assert!(FILES.windows(2).all(|w| w[0].path < w[1].path));
    }
}
