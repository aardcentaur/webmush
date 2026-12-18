// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The HTTP side: routes, the checks made before an upgrade, the upgrade
//! itself, and the headers every response carries.

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use http_body_util::Full;
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::upgrade::OnUpgrade;
use hyper::{Method, Request, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use tokio::sync::watch;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use webmush_wire::client::{canonical, client_address};
use webmush_wire::config::Config;
use webmush_wire::limits::Limits;
use webmush_wire::mud_address::private_at_start;
use webmush_wire::origin::origin_allowed;
use webmush_wire::page::client_json;
use webmush_wire::statics::{CACHE_NONE, file_for_path, redirect_for_path};
use webmush_wire::targets::targets_json;
use webmush_wire::web_access::content_security_policy;
use webmush_wire::{MAX_CLIENT_MESSAGE, SUBPROTOCOL};

use crate::assets::{self, Files};
use crate::relay;

/// Shared by every request.
#[derive(Debug)]
pub struct AppState {
    pub config: Config,
    pub limits: Limits,
    pub files: Files,
    /// Becomes `true` when the proxy is shutting down (close code 1001).
    pub shutdown: watch::Receiver<bool>,
    next_id: AtomicU64,
    targets_json: String,
    client_json: String,
    csp: HeaderValue,
    /// Targets the operator has been warned of as being at a private
    /// address: those judged by their configuration at start, then each the
    /// first time a connection to it reaches one. Once per target for the
    /// life of the process.
    private_warned: Mutex<BTreeSet<String>>,
}

impl AppState {
    #[must_use]
    pub fn new(config: Config, files: Files, shutdown: watch::Receiver<bool>) -> Self {
        Self {
            limits: Limits::new(config.max_connections, config.max_connections_per_client),
            targets_json: targets_json(&config.offered_targets()),
            client_json: client_json(&config.client, &config.web_access),
            csp: HeaderValue::from_str(&content_security_policy(
                &config.web_access,
                &config.dev_connect_src,
            ))
            .unwrap_or_else(|_| HeaderValue::from_static("connect-src 'self'")),
            private_warned: Mutex::new(
                private_at_start(&config)
                    .into_iter()
                    .map(|(name, _)| name)
                    .collect(),
            ),
            config,
            files,
            shutdown,
            next_id: AtomicU64::new(1),
        }
    }
}

impl AppState {
    /// True the first time it is asked about `target`, and when the target
    /// was not warned of at start: the caller then writes the warning.
    pub fn first_private_warning(&self, target: &str) -> bool {
        let mut warned = self
            .private_warned
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        warned.insert(target.to_string())
    }

    /// One log line for a handshake refused with an HTTP status, saying why.
    /// `why` holds only what the proxy decided, or a bounded, escaped copy of
    /// a header the client sent; never a request body or anything typed.
    fn log_refusal(&self, client: std::net::IpAddr, status: StatusCode, why: &str) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        crate::log_line!(
            "[{id}] refused client={client} http={} why={why}",
            status.as_u16()
        );
    }
}

/// A client-supplied value made safe and short for a log line.
fn shown(value: &str) -> String {
    let short: String = value.chars().take(100).collect();
    format!("{short:?}")
}

/// Every response's body: one buffer, its length known.
pub type Body = Full<Bytes>;
/// Every response.
pub type Response = hyper::Response<Body>;

/// A response with `status` and `body` and no headers yet.
pub fn response(status: StatusCode, body: impl Into<Bytes>) -> Response {
    let mut res = Response::new(Full::new(body.into()));
    *res.status_mut() = status;
    res
}

/// Answers one request from `peer`: every route, with the isolation headers
/// on every response.
///
/// # Errors
/// Never: every failure is an HTTP status.
pub async fn handle(
    st: Arc<AppState>,
    peer: SocketAddr,
    mut req: Request<Incoming>,
) -> Result<Response, Infallible> {
    let res = match req.uri().path() {
        "/ws" => ws_handler(&st, peer, &mut req),
        "/targets" => json_route(req.method(), &st.targets_json),
        // How the page should behave: the `[client]` section, without
        // addresses.
        "/client" => json_route(req.method(), &st.client_json),
        _ => static_handler(&st, req.method(), req.uri(), req.headers()).await,
    };
    Ok(common_headers(res, &st.csp))
}

/// The isolation headers and the content security policy on every
/// response, errors included; and nothing is cached unless the handler said otherwise.
fn common_headers(mut res: Response, csp: &HeaderValue) -> Response {
    let h = res.headers_mut();
    h.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "cross-origin-embedder-policy",
        HeaderValue::from_static("require-corp"),
    );
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert(header::CONTENT_SECURITY_POLICY, csp.clone());
    if !h.contains_key(header::CACHE_CONTROL) {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_NONE));
    }
    res
}

/// A plain-text answer.
pub fn refuse(status: StatusCode, text: &'static str) -> Response {
    let mut res = response(status, text);
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res
}

/// 405 for any method but GET and HEAD, the only ones served.
fn method_not_allowed() -> Response {
    let mut res = refuse(StatusCode::METHOD_NOT_ALLOWED, "method not allowed\n");
    res.headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    res
}

fn is_get_or_head(method: &Method) -> bool {
    method == Method::GET || method == Method::HEAD
}

/// Does the request offer `WebMUSH`'s WebSocket subprotocol?
fn offers_subprotocol(headers: &HeaderMap) -> bool {
    headers
        .get_all(header::SEC_WEBSOCKET_PROTOCOL)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|p| p.trim() == SUBPROTOCOL)
}

/// Is the header `name` present and equal to `value`, case ignored?
fn header_is(headers: &HeaderMap, name: &HeaderName, value: &str) -> bool {
    headers
        .get(name)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(value.as_bytes()))
}

/// Does the `Connection` header name `upgrade` (among other tokens)?
fn connection_upgrades(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("upgrade"))
}

/// The checks RFC 6455 asks of an opening handshake (section 4.2.1), in
/// the order axum made them before this crate left it: the client's key,
/// or the status and text to refuse with.
fn upgrade_key(req: &Request<Incoming>) -> Result<HeaderValue, (StatusCode, &'static str)> {
    let h = req.headers();
    if req.method() != Method::GET {
        return Err((
            StatusCode::METHOD_NOT_ALLOWED,
            "a WebSocket upgrade must be a GET\n",
        ));
    }
    if !connection_upgrades(h) {
        return Err((
            StatusCode::BAD_REQUEST,
            "the Connection header does not include upgrade\n",
        ));
    }
    if !header_is(h, &header::UPGRADE, "websocket") {
        return Err((
            StatusCode::BAD_REQUEST,
            "the Upgrade header is not websocket\n",
        ));
    }
    let Some(key) = h.get(header::SEC_WEBSOCKET_KEY) else {
        return Err((
            StatusCode::BAD_REQUEST,
            "the Sec-WebSocket-Key header is missing\n",
        ));
    };
    if !header_is(h, &header::SEC_WEBSOCKET_VERSION, "13") {
        return Err((
            StatusCode::BAD_REQUEST,
            "the Sec-WebSocket-Version header is not 13\n",
        ));
    }
    if req.extensions().get::<OnUpgrade>().is_none() {
        return Err((
            StatusCode::UPGRADE_REQUIRED,
            "this connection cannot be upgraded\n",
        ));
    }
    Ok(key.clone())
}

fn ws_handler(st: &Arc<AppState>, peer: SocketAddr, req: &mut Request<Incoming>) -> Response {
    if !is_get_or_head(req.method()) {
        return method_not_allowed();
    }
    let headers = req.headers();
    let client = client_address(
        canonical(peer.ip()),
        headers
            .get_all("x-forwarded-for")
            .iter()
            .map(HeaderValue::as_bytes),
        &st.config.trusted_proxies,
    );
    // Origin first: a foreign page learns nothing more than 403.
    let origin = headers.get(header::ORIGIN).map(HeaderValue::as_bytes);
    if !origin_allowed(
        origin,
        &st.config.allowed_origins,
        st.config.allow_no_origin,
    ) {
        let why = match origin {
            Some(o) => format!(
                "origin {} is not in allowed_origins",
                shown(&String::from_utf8_lossy(o))
            ),
            None => "the request has no Origin header (allow_no_origin is off)".to_string(),
        };
        st.log_refusal(client, StatusCode::FORBIDDEN, &why);
        return refuse(StatusCode::FORBIDDEN, "origin not allowed\n");
    }
    let key = match upgrade_key(req) {
        Ok(key) => key,
        Err((status, text)) => {
            st.log_refusal(client, status, "not a WebSocket upgrade request");
            return refuse(status, text);
        }
    };
    if !offers_subprotocol(req.headers()) {
        st.log_refusal(
            client,
            StatusCode::BAD_REQUEST,
            "the client did not offer the webmush.wire.1 subprotocol",
        );
        return refuse(
            StatusCode::BAD_REQUEST,
            "the WebSocket subprotocol webmush.wire.1 is required\n",
        );
    }
    let target = webmush_wire::names::target_from_query(req.uri().query()).map(str::to_owned);
    let id = st.next_id.fetch_add(1, Ordering::Relaxed);
    // hyper hands over the connection once the 101 below is written.
    let upgrade = hyper::upgrade::on(req);
    let st = Arc::clone(st);
    tokio::spawn(async move {
        let Ok(upgraded) = upgrade.await else {
            return;
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(MAX_CLIENT_MESSAGE))
            .max_frame_size(Some(MAX_CLIENT_MESSAGE));
        let socket =
            WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config))
                .await;
        relay::run(socket, st, id, target, client).await;
    });
    let mut res = response(StatusCode::SWITCHING_PROTOCOLS, Bytes::new());
    let h = res.headers_mut();
    h.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
    h.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    if let Ok(accept) = HeaderValue::from_str(&derive_accept_key(key.as_bytes())) {
        h.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
    }
    h.insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(SUBPROTOCOL),
    );
    res
}

fn json_route(method: &Method, json: &str) -> Response {
    if !is_get_or_head(method) {
        return method_not_allowed();
    }
    let mut res = response(StatusCode::OK, json.to_owned());
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    res
}

/// A temporary redirect to `to`, a relative address (so a path prefix in
/// front is kept), never cached. The query string is not carried.
fn redirect(to: &'static str) -> Response {
    let mut res = response(
        StatusCode::TEMPORARY_REDIRECT,
        format!("the client is at {to}\n"),
    );
    let h = res.headers_mut();
    h.insert(header::LOCATION, HeaderValue::from_static(to));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(CACHE_NONE));
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    res
}

async fn static_handler(
    st: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Response {
    if !is_get_or_head(method) {
        return method_not_allowed();
    }
    if let Some(page) = redirect_for_path(uri.path()) {
        return redirect(page);
    }
    let Some(file) = file_for_path(uri.path()) else {
        return assets::not_found();
    };
    assets::respond(&st.files, &file, headers).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_response_gets_the_policy_and_the_isolation_headers() {
        let csp = HeaderValue::from_static("connect-src 'self' https://a.org/");
        for status in [StatusCode::OK, StatusCode::NOT_FOUND, StatusCode::FORBIDDEN] {
            let res = common_headers(refuse(status, "x\n"), &csp);
            assert_eq!(res.headers()[header::CONTENT_SECURITY_POLICY], csp);
            assert_eq!(res.headers()["cross-origin-opener-policy"], "same-origin");
        }
    }

    #[test]
    fn the_subprotocol_is_found_among_others() {
        let mut h = HeaderMap::new();
        assert!(!offers_subprotocol(&h));
        h.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("chat, webmush.wire.1"),
        );
        assert!(offers_subprotocol(&h));
        h.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("webmush.wire.2"),
        );
        assert!(!offers_subprotocol(&h));
    }
}
