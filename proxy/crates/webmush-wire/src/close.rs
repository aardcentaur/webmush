// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

//! How a connection ends: every close code with its fixed
//! reason word. Nothing from the operating system ever reaches a reason.

use std::io::ErrorKind;

/// Why the proxy could not connect to the MUD (code 4002).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectFailure {
    /// The MUD's host answered with a refusal.
    Refused,
    /// No answer within `connect_timeout`.
    TimedOut,
    /// The host name did not resolve.
    NoSuchHost,
    /// Anything else: no route, network down, and errors with no better word.
    Unreachable,
}

impl ConnectFailure {
    /// The reason word sent to the client.
    #[must_use]
    pub const fn word(self) -> &'static str {
        match self {
            Self::Refused => "refused",
            Self::TimedOut => "timed out",
            Self::NoSuchHost => "no such host",
            Self::Unreachable => "unreachable",
        }
    }

    /// Classifies a failed TCP connect. Name resolution failures are
    /// reported separately as [`ConnectFailure::NoSuchHost`] by the caller,
    /// because the operating system does not give them a distinct kind.
    #[must_use]
    pub fn from_connect_error(kind: ErrorKind) -> Self {
        match kind {
            ErrorKind::ConnectionRefused => Self::Refused,
            ErrorKind::TimedOut => Self::TimedOut,
            _ => Self::Unreachable,
        }
    }
}

/// Every way the proxy ends a WebSocket, with the code it sends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Close {
    /// 4000: the MUD closed in the ordinary way, after all its bytes.
    MudClosed,
    /// 4001: the target name is not configured (or not well-formed).
    UnknownTarget,
    /// 4002: the MUD could not be reached.
    ConnectFailed(ConnectFailure),
    /// 4003: the MUD connection failed after it was established.
    MudError,
    /// 4004: too many connections in all or from this client.
    TooManyConnections,
    /// 4005: the client did not answer pings for `ping_timeout`.
    PingTimeout,
    /// 1001: the proxy is shutting down.
    GoingAway,
    /// 1003: the client sent a text frame.
    TextFrame,
    /// 1009: the client sent a message over 1 MiB.
    TooBig,
}

impl Close {
    /// The WebSocket close code.
    #[must_use]
    pub const fn code(self) -> u16 {
        match self {
            Self::MudClosed => 4000,
            Self::UnknownTarget => 4001,
            Self::ConnectFailed(_) => 4002,
            Self::MudError => 4003,
            Self::TooManyConnections => 4004,
            Self::PingTimeout => 4005,
            Self::GoingAway => 1001,
            Self::TextFrame => 1003,
            Self::TooBig => 1009,
        }
    }

    /// The fixed reason text. Empty for codes that carry no reason.
    #[must_use]
    pub const fn reason(self) -> &'static str {
        match self {
            Self::MudClosed => "mud closed",
            Self::UnknownTarget => "unknown target",
            Self::ConnectFailed(why) => why.word(),
            Self::MudError => "mud error",
            Self::TooManyConnections => "too many connections",
            Self::PingTimeout => "ping timeout",
            Self::GoingAway | Self::TextFrame | Self::TooBig => "",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_code_has_its_word() {
        let table = [
            (Close::MudClosed, 4000, "mud closed"),
            (Close::UnknownTarget, 4001, "unknown target"),
            (
                Close::ConnectFailed(ConnectFailure::Refused),
                4002,
                "refused",
            ),
            (
                Close::ConnectFailed(ConnectFailure::TimedOut),
                4002,
                "timed out",
            ),
            (
                Close::ConnectFailed(ConnectFailure::NoSuchHost),
                4002,
                "no such host",
            ),
            (
                Close::ConnectFailed(ConnectFailure::Unreachable),
                4002,
                "unreachable",
            ),
            (Close::MudError, 4003, "mud error"),
            (Close::TooManyConnections, 4004, "too many connections"),
            (Close::PingTimeout, 4005, "ping timeout"),
            (Close::GoingAway, 1001, ""),
            (Close::TextFrame, 1003, ""),
            (Close::TooBig, 1009, ""),
        ];
        for (close, code, reason) in table {
            assert_eq!(close.code(), code, "{close:?}");
            assert_eq!(close.reason(), reason, "{close:?}");
            // A close reason must fit a control frame: 123 bytes.
            assert!(close.reason().len() <= 123);
        }
    }

    #[test]
    fn connect_errors_map_to_fixed_words() {
        assert_eq!(
            ConnectFailure::from_connect_error(ErrorKind::ConnectionRefused),
            ConnectFailure::Refused
        );
        assert_eq!(
            ConnectFailure::from_connect_error(ErrorKind::TimedOut),
            ConnectFailure::TimedOut
        );
        for kind in [
            ErrorKind::HostUnreachable,
            ErrorKind::NetworkUnreachable,
            ErrorKind::NetworkDown,
            ErrorKind::AddrNotAvailable,
            ErrorKind::PermissionDenied,
            ErrorKind::Other,
        ] {
            assert_eq!(
                ConnectFailure::from_connect_error(kind),
                ConnectFailure::Unreachable
            );
        }
    }
}
