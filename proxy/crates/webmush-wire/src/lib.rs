// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! The pure rules of `WebMUSH`'s wire protocol between browser and proxy: target
//! names, close codes and their reason words, the configuration file, the
//! origin check, the client's address, the MUD's address told to the client,
//! connection accounting, the `targets` and `client` replies and the rules
//! for serving the client's files.
//!
//! No I/O and no async: everything here is tested without a network.

pub mod client;
pub mod close;
pub mod config;
pub mod limits;
pub mod mud_address;
pub mod names;
pub mod origin;
pub mod page;
pub mod statics;
pub mod targets;
pub mod web_access;

/// The WebSocket subprotocol of version 1 of the wire protocol.
pub const SUBPROTOCOL: &str = "webmush.wire.1";

/// The largest message the proxy accepts from the client.
pub const MAX_CLIENT_MESSAGE: usize = 1 << 20;

/// The largest frame the proxy sends.
pub const MAX_SENT_FRAME: usize = 16 << 10;

/// The one control message of version 1, sent once the MUD connection is up,
/// as it is when the client is not told the MUD's address (see
/// [`mud_address::connected_message`]).
pub const CONNECTED_MESSAGE: &str = r#"{"t":"connected"}"#;
