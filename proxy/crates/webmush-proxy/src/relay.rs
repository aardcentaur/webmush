// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! One WebSocket relayed to one TCP connection to a MUD: upgrade first,
//! connect second, the `connected` message (with the address reached, while
//! `send_mud_address` is on) before any data, bytes both ways with
//! backpressure, pings, and a close code for every end.

use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use hyper::upgrade::Upgraded;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::net::tcp::OwnedReadHalf;
use tokio::sync::watch;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{self, Bytes, Message};
use webmush_wire::MAX_SENT_FRAME;
use webmush_wire::client::canonical;
use webmush_wire::close::{Close, ConnectFailure};
use webmush_wire::config::Target;
use webmush_wire::limits::Slot;
use webmush_wire::mud_address::{connected_message, is_private, private_warning};

use crate::server::AppState;

/// A client's WebSocket, over the HTTP connection it was upgraded from.
pub type WebSocket = WebSocketStream<TokioIo<Upgraded>>;
type Sink = SplitSink<WebSocket, Message>;
type Stream = SplitStream<WebSocket>;

/// Time allowed to send a close frame to a client that may not be reading.
const CLOSE_SEND_LIMIT: Duration = Duration::from_secs(5);
/// Time allowed for the client's answer to our close frame.
const CLOSE_REPLY_LIMIT: Duration = Duration::from_secs(2);
/// After a write to the MUD fails, time allowed for the read side to find
/// out whether the MUD closed in the ordinary way (4000) or failed (4003).
const MUD_WRITE_FAIL_GRACE: Duration = Duration::from_secs(2);
/// After the client closes, time allowed for the MUD to close its side once
/// it has read everything, before the socket is dropped.
const MUD_DRAIN_LIMIT: Duration = Duration::from_secs(1);

/// How a relay ended, for the log and for the closing handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// The proxy closes with this code.
    Close(Close),
    /// The client sent a close frame with this code (1005 when none).
    ClientClosed(u16),
    /// The client's connection broke without a close frame (logged as 1006).
    ClientGone,
    /// The client named a configured target that single mode does not offer;
    /// closed as an unknown target is (4001), logged with its own reason.
    NotOffered,
}

#[derive(Debug, Default)]
struct Stats {
    to_mud: u64,
    to_client: u64,
}

/// Runs one connection from upgrade to end, then logs it.
pub async fn run(
    socket: WebSocket,
    st: Arc<AppState>,
    id: u64,
    target: Option<String>,
    client: IpAddr,
) {
    let started = Instant::now();
    let name = target.unwrap_or_default();
    crate::log_line!("[{id}] open target={name:?} client={client}");
    let mut stats = Stats::default();
    let end = session(socket, &st, id, &name, client, &mut stats).await;
    let code = match end {
        End::Close(c) => c.code(),
        End::ClientClosed(c) => c,
        End::ClientGone => 1006,
        End::NotOffered => Close::UnknownTarget.code(),
    };
    crate::log_line!(
        "[{id}] close target={name:?} client={client} code={code} client->mud={} mud->client={} seconds={:.3} why={:?}",
        stats.to_mud,
        stats.to_client,
        started.elapsed().as_secs_f64(),
        why(end, &stats)
    );
}

/// The close in plain words for the operator's log. Never contains anything
/// the player typed.
fn why(end: End, stats: &Stats) -> &'static str {
    match end {
        End::Close(Close::MudClosed) if stats.to_client == 0 => {
            "the target closed the connection without sending anything"
        }
        End::Close(Close::MudClosed) => "the target closed the connection",
        End::Close(Close::UnknownTarget) => "no such target in the configuration",
        End::Close(Close::ConnectFailed(_)) => "the proxy could not connect to the target",
        End::Close(Close::MudError) => {
            "the connection to the target failed (reset or network error)"
        }
        End::Close(Close::TooManyConnections) => "a connection limit is reached",
        End::Close(Close::PingTimeout) => "the client did not answer pings in time",
        End::Close(Close::GoingAway) => "the proxy is shutting down",
        End::Close(Close::TextFrame) => "the client sent a text frame, which is not allowed",
        End::Close(Close::TooBig) => "the client sent a message over the size limit",
        End::ClientClosed(_) => "the client closed the connection",
        End::ClientGone => "the client's connection dropped without a close",
        End::NotOffered => "the proxy is configured for one MUD and this target is not it",
    }
}

/// A client-supplied name made safe and short for a log line.
fn shown(name: &str) -> String {
    let short: String = name.chars().take(70).collect();
    format!("{short:?}")
}

async fn session(
    socket: WebSocket,
    st: &AppState,
    id: u64,
    name: &str,
    client: IpAddr,
    stats: &mut Stats,
) -> End {
    let (mut sink, mut stream) = socket.split();
    let Some(target) = st.config.targets.get(name) else {
        if name.is_empty() {
            crate::log_line!("[{id}] refused: the request names no valid target");
        } else {
            crate::log_line!(
                "[{id}] refused: target {} is not in the configuration",
                shown(name)
            );
        }
        return close_now(&mut sink, &mut stream, Close::UnknownTarget).await;
    };
    if !st.config.client.offers(name) {
        crate::log_line!(
            "[{id}] refused: target {} is not offered: the client is configured for one MUD, \
             target {:?} ([client] mode = \"single\")",
            shown(name),
            st.config.client.target.as_deref().unwrap_or_default()
        );
        send_close(&mut sink, &mut stream, Close::UnknownTarget).await;
        return End::NotOffered;
    }
    let slot = match st.limits.try_acquire(client) {
        Ok(slot) => slot,
        Err(limit) => {
            crate::log_line!(
                "[{id}] refused: too many connections from {client}: {}",
                limit.describe()
            );
            return close_now(&mut sink, &mut stream, Close::TooManyConnections).await;
        }
    };
    let mut shutdown = st.shutdown.clone();
    if *shutdown.borrow() {
        return close_now(&mut sink, &mut stream, Close::GoingAway).await;
    }
    let tcp = tokio::select! {
        r = connect(target, st.config.connect_timeout) => r,
        () = stopped(&mut shutdown) => {
            return close_now(&mut sink, &mut stream, Close::GoingAway).await;
        }
    };
    let tcp = match tcp {
        Ok(tcp) => tcp,
        Err((why, detail)) => {
            crate::log_line!(
                "[{id}] could not connect to target={name:?} ({}): {detail}",
                why.word()
            );
            return close_now(&mut sink, &mut stream, Close::ConnectFailed(why)).await;
        }
    };
    let _ = tcp.set_nodelay(true);
    let told = if st.config.send_mud_address {
        tcp.peer_addr().ok().map(|a| canonical(a.ip()))
    } else {
        None
    };
    if let Some(ip) = told
        && is_private(ip)
        && st.first_private_warning(name)
    {
        crate::log_line!("{}", private_warning(name, &ip.to_string()));
    }
    if sink
        .send(Message::Text(connected_message(told).into()))
        .await
        .is_err()
    {
        return End::ClientGone;
    }
    let recorder = match &st.config.record_dir {
        Some(dir) => Recorder::open(dir, id, name).await,
        None => Recorder::none(),
    };
    relay(st, sink, stream, tcp, recorder, slot, stats).await
}

/// Resolves and connects within `limit`, mapping every failure to a word.
async fn connect(target: &Target, limit: Duration) -> Result<TcpStream, (ConnectFailure, String)> {
    let attempt = async {
        let addrs: Vec<SocketAddr> = match tokio::net::lookup_host(&target.address).await {
            Ok(a) => a.collect(),
            Err(e) => return Err((ConnectFailure::NoSuchHost, format!("resolve: {e}"))),
        };
        let mut last = (
            ConnectFailure::NoSuchHost,
            "resolve: no addresses".to_string(),
        );
        for addr in addrs {
            match TcpStream::connect(addr).await {
                Ok(s) => return Ok(s),
                Err(e) => {
                    last = (
                        ConnectFailure::from_connect_error(e.kind()),
                        format!("{addr}: {e}"),
                    );
                }
            }
        }
        Err(last)
    };
    match tokio::time::timeout(limit, attempt).await {
        Ok(r) => r,
        Err(_) => Err((ConnectFailure::TimedOut, format!("no answer in {limit:?}"))),
    }
}

/// Resolves once the proxy is shutting down.
async fn stopped(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|down| *down).await;
}

fn millis_since(t0: Instant) -> u64 {
    u64::try_from(t0.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[allow(clippy::too_many_lines)]
async fn relay(
    st: &AppState,
    mut sink: Sink,
    mut stream: Stream,
    tcp: TcpStream,
    mut recorder: Recorder,
    _slot: Slot,
    stats: &mut Stats,
) -> End {
    let (mut tcp_r, mut tcp_w) = tcp.into_split();
    let t0 = Instant::now();
    // When the client last showed it was alive, in ms since t0.
    let alive = AtomicU64::new(0);
    // True while a write to the MUD is blocked: the client's frames (and its
    // pongs) are not being read then, which is not the client's fault.
    let blocked_on_mud = AtomicBool::new(false);
    let ping_interval = st.config.ping_interval;
    let ping_timeout = st.config.ping_timeout;
    let mut shutdown = st.shutdown.clone();
    let Stats { to_mud, to_client } = stats;

    let end = {
        // Client to MUD. Waiting on the MUD's write stops reading the
        // client: TCP holds the rest (no buffering, no loss).
        let up = async {
            loop {
                let msg = match stream.next().await {
                    None => return End::ClientGone,
                    Some(Err(e)) => {
                        return if is_too_big(&e) {
                            End::Close(Close::TooBig)
                        } else {
                            End::ClientGone
                        };
                    }
                    Some(Ok(m)) => m,
                };
                alive.store(millis_since(t0), Ordering::Relaxed);
                match msg {
                    Message::Binary(data) => {
                        blocked_on_mud.store(true, Ordering::Relaxed);
                        let r = tcp_w.write_all(&data).await;
                        blocked_on_mud.store(false, Ordering::Relaxed);
                        alive.store(millis_since(t0), Ordering::Relaxed);
                        if r.is_err() {
                            tokio::time::sleep(MUD_WRITE_FAIL_GRACE).await;
                            return End::Close(Close::MudError);
                        }
                        *to_mud += data.len() as u64;
                    }
                    Message::Text(_) => return End::Close(Close::TextFrame),
                    Message::Close(frame) => {
                        // Everything before it is written; end the MUD side.
                        let _ = tcp_w.shutdown().await;
                        return End::ClientClosed(frame.map_or(1005, |f| u16::from(f.code)));
                    }
                    // tungstenite answers pings itself; a raw frame is never
                    // read.
                    Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
                }
            }
        };
        // MUD to client, at most 16 KiB a frame. Waiting on the client's
        // socket stops reading the MUD: TCP holds the rest.
        let down = async {
            let mut buf = vec![0u8; MAX_SENT_FRAME];
            let mut ping = tokio::time::interval_at(
                tokio::time::Instant::now() + ping_interval,
                ping_interval,
            );
            ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    r = tcp_r.read(&mut buf) => match r {
                        Ok(0) => return End::Close(Close::MudClosed),
                        Ok(n) => {
                            recorder.write(&buf[..n]).await;
                            if sink.send(Message::Binary(Bytes::copy_from_slice(&buf[..n]))).await.is_err() {
                                return End::ClientGone;
                            }
                            *to_client += n as u64;
                        }
                        Err(_) => return End::Close(Close::MudError),
                    },
                    _ = ping.tick() => {
                        if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                            return End::ClientGone;
                        }
                    }
                }
            }
        };
        let watchdog = async {
            let timeout_ms = u64::try_from(ping_timeout.as_millis()).unwrap_or(u64::MAX);
            let step = (ping_timeout / 20).min(Duration::from_secs(1));
            loop {
                tokio::time::sleep(step).await;
                if blocked_on_mud.load(Ordering::Relaxed) {
                    continue;
                }
                let since = millis_since(t0).saturating_sub(alive.load(Ordering::Relaxed));
                if since > timeout_ms {
                    return End::Close(Close::PingTimeout);
                }
            }
        };
        tokio::select! {
            e = up => e,
            e = down => e,
            e = watchdog => e,
            () = stopped(&mut shutdown) => End::Close(Close::GoingAway),
        }
    };
    recorder.finish().await;

    match end {
        End::Close(c) => {
            let _ = tcp_w.shutdown().await;
            send_close(&mut sink, &mut stream, c).await;
        }
        End::ClientClosed(_) => {
            // tungstenite has queued the answer to the client's close frame.
            let _ = tokio::time::timeout(CLOSE_SEND_LIMIT, sink.close()).await;
            let _ = tokio::time::timeout(MUD_DRAIN_LIMIT, drain(&mut tcp_r)).await;
        }
        End::ClientGone | End::NotOffered => {}
    }
    end
}

/// Reads and discards until the MUD closes, so that dropping the socket
/// does not reset it before it has read what the client sent last.
async fn drain(r: &mut OwnedReadHalf) {
    let mut buf = [0u8; 4096];
    while matches!(r.read(&mut buf).await, Ok(n) if n > 0) {}
}

/// Closes before a MUD connection exists (4001, 4002, 4004, 1001).
async fn close_now(sink: &mut Sink, stream: &mut Stream, close: Close) -> End {
    send_close(sink, stream, close).await;
    End::Close(close)
}

/// Sends the close frame and waits briefly for the client's answer.
async fn send_close(sink: &mut Sink, stream: &mut Stream, close: Close) {
    let frame = CloseFrame {
        code: close.code().into(),
        reason: close.reason().into(),
    };
    let sent = tokio::time::timeout(CLOSE_SEND_LIMIT, sink.send(Message::Close(Some(frame)))).await;
    if !matches!(sent, Ok(Ok(()))) {
        return;
    }
    if close == Close::TooBig {
        // The stream ended at the oversized frame and cannot be read; give
        // the client time to read the close frame before the socket goes,
        // since closing with unread data resets the connection.
        tokio::time::sleep(Duration::from_secs(1)).await;
        return;
    }
    let _ = tokio::time::timeout(CLOSE_REPLY_LIMIT, async {
        while let Some(Ok(m)) = stream.next().await {
            if matches!(m, Message::Close(_)) {
                break;
            }
        }
    })
    .await;
}

/// Was this read error a message over the size limit?
fn is_too_big(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Capacity(_))
}

/// `record_dir`: bytes from the MUD only, one file per connection.
struct Recorder {
    file: Option<tokio::fs::File>,
}

impl Recorder {
    fn none() -> Self {
        Self { file: None }
    }

    async fn open(dir: &Path, id: u64, name: &str) -> Self {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        let path = dir.join(format!("{ms}-{id}-{name}.bin"));
        match tokio::fs::File::create(&path).await {
            Ok(f) => {
                crate::log_line!("[{id}] recording bytes from the MUD to {}", path.display());
                Self { file: Some(f) }
            }
            Err(e) => {
                crate::log_line!(
                    "[{id}] not recording: cannot create {}: {e}",
                    path.display()
                );
                Self::none()
            }
        }
    }

    async fn write(&mut self, bytes: &[u8]) {
        if let Some(f) = &mut self.file
            && let Err(e) = f.write_all(bytes).await
        {
            crate::log_line!("recording stopped: {e}");
            self.file = None;
        }
    }

    async fn finish(&mut self) {
        if let Some(f) = &mut self.file {
            let _ = f.flush().await;
        }
    }
}
