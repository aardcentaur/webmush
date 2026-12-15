// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! Running a proxy once its configuration is read: binds, prints what it
//! serves, serves until SIGINT or SIGTERM, then closes every relay with 1001.
//! Shared by every binary built on this crate.

use std::io::ErrorKind;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::sync::watch;
use webmush_wire::config::Config;
use webmush_wire::mud_address::{private_at_start, private_warning};

use crate::assets::{self, Files};
use crate::server::{self, AppState};

/// Time allowed for open relays to send their 1001 close at shutdown.
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(5);
/// Pause after an accept error that is not one connection's own (out of
/// file descriptors, say), so the loop does not spin on it.
const ACCEPT_ERROR_PAUSE: Duration = Duration::from_secs(1);

/// Makes `record_dir`, if set, absolute against the configuration file's
/// folder, and creates it.
///
/// # Errors
/// A message naming the folder when it cannot be created.
pub fn prepare_record_dir(config: &mut Config, config_file: Option<&Path>) -> Result<(), String> {
    if let Some(dir) = config.record_dir.take() {
        let base = config_file
            .and_then(Path::parent)
            .map(PathBuf::from)
            .unwrap_or_default();
        let dir = base.join(dir);
        std::fs::create_dir_all(&dir).map_err(|e| format!("record_dir {}: {e}", dir.display()))?;
        config.record_dir = Some(dir);
    }
    Ok(())
}

/// Starts the runtime and serves until a stop signal. `name` begins each
/// error line; `banner` (name and version) begins the "listening" line.
#[must_use]
pub fn run(config: Config, files: Files, name: &str, banner: &str) -> ExitCode {
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            crate::log_line!("{name}: cannot start the runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    rt.block_on(serve(config, files, name, banner))
}

async fn serve(config: Config, files: Files, name: &str, banner: &str) -> ExitCode {
    let listen = config.listen;
    let listener = match tokio::net::TcpListener::bind(listen).await {
        Ok(l) => l,
        Err(e) => {
            crate::log_line!("{name}: cannot listen on {listen}: {e}");
            return ExitCode::FAILURE;
        }
    };
    match &files {
        Files::Embedded(table) => {
            let (n, bytes) = assets::embedded_summary(table);
            crate::log_line!("client files: {n} embedded, {bytes} bytes");
        }
        Files::Disk(dir) => crate::log_line!("client files: from {} (--static)", dir.display()),
    }
    crate::log_line!(
        "targets: {}",
        config
            .targets
            .keys()
            .cloned()
            .collect::<Vec<_>>()
            .join(", ")
    );
    let client = &config.client;
    if let (Some(target), Some(world)) = (&client.target, &client.world) {
        crate::log_line!("client: single mode, target {target}, world {world}");
        let others: Vec<&str> = config
            .targets
            .keys()
            .filter(|n| !client.offers(n))
            .map(String::as_str)
            .collect();
        if !others.is_empty() {
            crate::log_line!(
                "note: [client] mode is \"single\": only target {target} is offered to the page \
                 and accepted by the relay; the other configured targets ({}) are not",
                others.join(", ")
            );
        }
    } else {
        crate::log_line!("client: many mode");
    }
    crate::log_line!("allowed origins: {}", config.allowed_origins.join(", "));
    for (target, host) in private_at_start(&config) {
        crate::log_line!("{}", private_warning(&target, &host));
    }
    if let Some(d) = &config.record_dir {
        crate::log_line!("recording bytes from the MUD to {}", d.display());
    }

    let (stop_tx, stop_rx) = watch::channel(false);
    let state = Arc::new(AppState::new(config, files, stop_rx));
    // Each connection's task holds a clone of `alive` until it ends, so
    // `alive_tx.closed()` resolves when every one has.
    let (alive_tx, alive) = watch::channel(());
    crate::log_line!("{banner} listening on http://{listen}/");
    let mut stop = std::pin::pin!(stop_signal());
    loop {
        tokio::select! {
            () = &mut stop => break,
            accepted = listener.accept() => match accepted {
                Ok((tcp, peer)) => {
                    tokio::spawn(connection(tcp, peer, Arc::clone(&state), alive.clone()));
                }
                // One connection's trouble, not the listener's.
                Err(e) if matches!(
                    e.kind(),
                    ErrorKind::ConnectionRefused
                        | ErrorKind::ConnectionAborted
                        | ErrorKind::ConnectionReset
                ) => {}
                Err(e) => {
                    crate::log_line!("{name}: accept: {e}");
                    tokio::time::sleep(ACCEPT_ERROR_PAUSE).await;
                }
            },
        }
    }
    drop(listener);
    crate::log_line!("shutting down: closing every connection with 1001");
    // Relays see `true` even after the sender is gone (watch keeps the last
    // value). HTTP connections finish the request in hand and close.
    let _ = stop_tx.send(true);
    drop(alive);
    alive_tx.closed().await;
    let deadline = Instant::now() + SHUTDOWN_LIMIT;
    while state.limits.active() > 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Give the last close frames a moment to leave.
    tokio::time::sleep(Duration::from_millis(100)).await;
    ExitCode::SUCCESS
}

/// Serves one HTTP connection until it closes, is upgraded to a WebSocket
/// (the relay then owns it), or the proxy stops. `_alive` is held to the end.
async fn connection(
    tcp: TcpStream,
    peer: SocketAddr,
    st: Arc<AppState>,
    _alive: watch::Receiver<()>,
) {
    let mut stop = st.shutdown.clone();
    let service = service_fn(move |req| server::handle(Arc::clone(&st), peer, req));
    let conn = http1::Builder::new()
        .serve_connection(TokioIo::new(tcp), service)
        .with_upgrades();
    let mut conn = std::pin::pin!(conn);
    tokio::select! {
        _ = conn.as_mut() => return,
        () = async {
            // An error means the sender is gone, which happens only after
            // it said `true`.
            let _ = stop.wait_for(|stopping| *stopping).await;
        } => {}
    }
    conn.as_mut().graceful_shutdown();
    let _ = conn.await;
}

async fn stop_signal() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        () = async {
            match term.as_mut() {
                Some(t) => { t.recv().await; }
                None => std::future::pending::<()>().await,
            }
        } => {}
    }
}

#[cfg(test)]
mod tests {
    use super::prepare_record_dir;
    use webmush_wire::config::parse;

    #[test]
    fn a_relative_record_dir_is_relative_to_the_configuration_file() {
        let base = std::env::temp_dir().join(format!("webmush-run-test-{}", std::process::id()));
        let mut c = parse("record_dir = \"rec\"").unwrap();
        prepare_record_dir(&mut c, Some(&base.join("conf.toml"))).unwrap();
        assert_eq!(c.record_dir, Some(base.join("rec")));
        assert!(base.join("rec").is_dir());
        let mut none = parse("").unwrap();
        prepare_record_dir(&mut none, None).unwrap();
        assert_eq!(none.record_dir, None);
        let _ = std::fs::remove_dir_all(&base);
    }
}
