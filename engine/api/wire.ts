// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The wire between the worker and the proxy, as the rest of the engine sees
// it. Types only: the real
// implementation is engine/net/wire.ts, the scripted fake for tests is
// engine/net/fake-wire.ts.
//
// A Wire carries bytes of one TCP connection to one MUD. It understands none
// of them: telnet, MCCP and GMCP are handled above it.

/** Where a wire is in its life. */
export type WireState =
  /** The WebSocket is opening, or open but the proxy has not yet connected to the MUD. */
  | "opening"
  /** The proxy sent its `connected` message: the MUD connection is up and data may be sent. */
  | "connected"
  /** `close()` was called; `closed` has not been delivered yet. */
  | "closing"
  /** `closed` has been delivered. Nothing follows. */
  | "closed";

/** The reason words the proxy gives with close code 4002. */
export type ConnectFailureReason = "refused" | "timed out" | "no such host" | "unreachable";

/**
 * How a wire ended: one case per close code the proxy uses, plus the
 * client's own close and "connection lost". `code` is the WebSocket close
 * code as received (1006 when the network dropped).
 */
export type WireClose =
  /** This side called `close()`. */
  | { readonly kind: "client-closed"; readonly code: number }
  /** 4000: the MUD closed the connection; every byte before it was delivered. */
  | { readonly kind: "mud-closed"; readonly code: 4000 }
  /** 4001: the proxy has no target of that name. */
  | { readonly kind: "unknown-target"; readonly code: 4001 }
  /** 4002: the proxy could not connect to the MUD. `reason` is "unknown" for a word this version does not know. */
  | {
      readonly kind: "connect-failed";
      readonly code: 4002;
      readonly reason: ConnectFailureReason | "unknown";
    }
  /** 4003: the MUD connection failed after it was established. */
  | { readonly kind: "mud-error"; readonly code: 4003 }
  /** 4004: the proxy refused by policy (too many connections). */
  | { readonly kind: "too-many-connections"; readonly code: 4004 }
  /** 4005: the proxy saw no answer to its pings. */
  | { readonly kind: "ping-timeout"; readonly code: 4005 }
  /** 1001: the proxy is shutting down. */
  | { readonly kind: "proxy-shutdown"; readonly code: 1001 }
  /** 1003: this side sent a text frame (a bug: the wire only sends binary). */
  | { readonly kind: "text-refused"; readonly code: 1003 }
  /** 1009: this side sent a message over 1 MiB. */
  | { readonly kind: "message-too-big"; readonly code: 1009 }
  /** Any other code, or none (1006): the network dropped, the proxy died, or the handshake failed. */
  | { readonly kind: "connection-lost"; readonly code: number };

/** What a Wire tells its owner. Each is called from the event loop, never from inside a Wire method. */
export interface WireEvents {
  /**
   * The MUD connection is up (MUSHclient's OnPluginConnect moment). Called at
   * most once. `address` is the IP address the proxy's connection to the MUD
   * reached, as text, when the proxy told it as a plausible IP address; null
   * when it did not (a proxy may be configured not to).
   */
  connected(address: string | null): void;
  /** Bytes from the MUD, in order. Chunk boundaries mean nothing. Only between `connected` and `closed`. */
  data(bytes: Uint8Array): void;
  /** The wire has ended. Called exactly once, last. */
  closed(outcome: WireClose): void;
}

/** One connection to one target. */
export interface Wire {
  /** The target name it was opened to. */
  readonly target: string;
  readonly state: WireState;
  /**
   * Sends bytes to the MUD. Throws an Error before `connected` (the proxy
   * accepts no data before it). Returns false and sends nothing once the wire
   * is closing or closed; true otherwise. The bytes are copied or sent
   * before it returns, so the caller may reuse the array.
   */
  send(bytes: Uint8Array): boolean;
  /** Ends the connection (code 1000). `closed` follows with kind "client-closed". Does nothing once closing or closed. */
  close(): void;
}

/** A world the proxy offers (`GET targets`). The proxy never sends addresses. */
export interface WireTarget {
  readonly name: string;
  readonly title: string;
}

/** Opens wires and lists targets. */
export interface WireConnector {
  /**
   * Opens a wire to a target name (1 to 64 characters from A-Z a-z 0-9 . _ -).
   * Throws a RangeError for a malformed name. Every other failure arrives
   * as `closed`.
   */
  open(target: string, events: WireEvents): Wire;
  /** The proxy's targets. Rejects when the proxy cannot be asked or answers nonsense. */
  targets(): Promise<readonly WireTarget[]>;
}
