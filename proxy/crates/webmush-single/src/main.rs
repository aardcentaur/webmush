// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Entry point of the single-MUD binary. With `--config FILE` it serves the
//! built-in client and relays to its one MUD until SIGINT or SIGTERM; the
//! other flags print and exit. Without arguments, a binary built with the
//! MUD's address and a loopback listening address runs with its built-in
//! settings, for this computer only; any other says what it needs.

use std::io::Write as _;
use std::path::PathBuf;
use std::process::ExitCode;

use webmush_proxy::assets::Files;
use webmush_single::{DEFAULTS, Defaults, FILES, settings, texts};
use webmush_wire::config::Config;

const VERSION: &str = env!("CARGO_PKG_VERSION");

enum Action {
    Run(PathBuf),
    RunBuiltIn,
    Print(String),
}

fn parse_args(args: &[String]) -> Result<Action, String> {
    let d = &DEFAULTS;
    match args {
        [] if settings::runs_without_configuration(d) => Ok(Action::RunBuiltIn),
        [] => Err("no configuration file given (--config FILE)".to_string()),
        [flag] => match flag.as_str() {
            "--version" => Ok(Action::Print(texts::version_line(d, VERSION))),
            "--licenses" | "--licences" | "--notices" => Ok(Action::Print(texts::notices(d))),
            "--print-example-config" => Ok(Action::Print(texts::example_config(d))),
            "--help" | "-h" => Ok(Action::Print(texts::usage(d))),
            "--config" => Err("--config needs a file".to_string()),
            other => Err(format!("unknown argument {other}")),
        },
        [flag, file] if flag == "--config" => Ok(Action::Run(PathBuf::from(file))),
        [flag, ..] if flag == "--config" => Err(format!(
            "--config takes one file and nothing else; unexpected {}",
            args[2]
        )),
        [other, ..] => Err(format!("unknown argument {other}")),
    }
}

fn main() -> ExitCode {
    let d = &DEFAULTS;
    let args: Vec<String> = match std::env::args_os()
        .skip(1)
        .map(std::ffi::OsString::into_string)
        .collect()
    {
        Ok(a) => a,
        Err(a) => {
            eprintln!("{}: an argument is not valid text: {}", d.name, a.display());
            return ExitCode::from(2);
        }
    };
    let file = match parse_args(&args) {
        Ok(Action::RunBuiltIn) => {
            let config = match settings::built_in(d) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{}: built-in settings: {e}", d.name);
                    return ExitCode::from(2);
                }
            };
            eprintln!(
                "{}: running for this computer only, with built-in settings; for a server, \
                 see {} --print-example-config",
                d.name, d.name
            );
            return start(config, d);
        }
        Ok(Action::Print(text)) => {
            // A reader that stops early (`| head`) is not an error.
            let mut out = std::io::stdout().lock();
            let end = if text.ends_with('\n') { "" } else { "\n" };
            let _ = out
                .write_all(text.as_bytes())
                .and_then(|()| out.write_all(end.as_bytes()))
                .and_then(|()| out.flush());
            return ExitCode::SUCCESS;
        }
        Ok(Action::Run(file)) => file,
        Err(e) => {
            eprintln!("{}: {e}\n\n{}", d.name, texts::usage(d));
            return ExitCode::from(2);
        }
    };
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("{}: cannot read {}: {e}", d.name, file.display());
            return ExitCode::from(2);
        }
    };
    let mut config = match settings::configure(&text, d) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{}: {}: {e}", d.name, file.display());
            return ExitCode::from(2);
        }
    };
    if let Err(e) = webmush_proxy::run::prepare_record_dir(&mut config, Some(&file)) {
        eprintln!("{}: {e}", d.name);
        return ExitCode::from(2);
    }
    start(config, d)
}

/// Prints the version line and runs the relay until it is stopped. The
/// relay's own start-up lines end with the address it listens on.
fn start(config: Config, d: &Defaults) -> ExitCode {
    eprintln!("{}", texts::version_line(d, VERSION));
    webmush_proxy::run::run(
        config,
        Files::Embedded(FILES),
        d.name,
        &format!("{} {VERSION}", d.name),
    )
}
