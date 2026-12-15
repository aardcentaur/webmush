// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The real wire: a WebSocket to the proxy, opened relative to
// the address the client was served from. Works wherever the standard
// WebSocket exists: in a worker, on a page, and in Node 24 (which is how it
// is tested against the real proxy binary).

import type {
  Wire,
  WireClose,
  WireConnector,
  WireEvents,
  WireState,
  WireTarget,
} from "../api/wire.ts";
import {
  checkTargetName,
  closeOutcome,
  connectedAddress,
  controlType,
  parseTargets,
  SUBPROTOCOL,
  targetsAddress,
  wireAddress,
} from "./wire-rules.ts";

/** The part of a WebSocket the wire uses. */
export interface SocketLike {
  readonly protocol: string;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(code?: number): void;
}

/** What a socket reports back. */
export interface SocketCallbacks {
  open(): void;
  /** A string for a text frame, an ArrayBuffer for a binary one. */
  message(data: unknown): void;
  close(code: number, reason: string): void;
}

/** Opens a socket; tests pass their own. */
export type SocketFactory = (
  url: string,
  protocols: readonly string[],
  on: SocketCallbacks,
) => SocketLike;

/** The part of `fetch` the wire uses. */
export type FetchLike = (
  url: string,
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>;

/** The standard WebSocket. */
export const standardSocket: SocketFactory = (url, protocols, on) => {
  const ws = new WebSocket(url, [...protocols]);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => on.open();
  ws.onmessage = (ev) => on.message(ev.data);
  ws.onclose = (ev) => on.close(ev.code, ev.reason);
  return {
    get protocol() {
      return ws.protocol;
    },
    send: (data) => ws.send(data),
    close: (code) => ws.close(code),
  };
};

export interface WireOptions {
  /** The address the client was served from, e.g. `self.location.href`. */
  readonly base: string | URL;
  /** Defaults to the standard WebSocket. */
  readonly socket?: SocketFactory;
  /** Defaults to the global fetch. */
  readonly fetch?: FetchLike;
}

/** The connector the engine uses in the worker. */
export function createWireConnector(options: WireOptions): WireConnector {
  const socket = options.socket ?? standardSocket;
  const fetchFn: FetchLike = options.fetch ?? ((url) => fetch(url));
  const base = options.base;
  return {
    open(target: string, events: WireEvents): Wire {
      checkTargetName(target);
      return new SocketWire(target, wireAddress(base, target), socket, events);
    },
    async targets(): Promise<readonly WireTarget[]> {
      const res = await fetchFn(targetsAddress(base));
      if (!res.ok) throw new Error(`wire: targets answered HTTP ${res.status}`);
      return parseTargets(await res.json());
    },
  };
}

/** WebSocket.send refuses views of shared memory; copy those. */
function sendable(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : bytes.slice();
}

class SocketWire implements Wire {
  readonly target: string;
  #state: WireState = "opening";
  #events: WireEvents;
  #socket: SocketLike;
  #byUs = false;
  #wasConnected = false;
  #done = false;

  constructor(target: string, url: string, factory: SocketFactory, events: WireEvents) {
    this.target = target;
    this.#events = events;
    this.#socket = factory(url, [SUBPROTOCOL], {
      open: () => this.#onOpen(),
      message: (data) => this.#onMessage(data),
      close: (code, reason) => this.#finish(closeOutcome(code, reason, this.#byUs)),
    });
  }

  get state(): WireState {
    return this.#state;
  }

  send(bytes: Uint8Array): boolean {
    if (this.#state === "opening") {
      throw new Error(
        "wire: send before connected (no data may be sent before the proxy says connected)",
      );
    }
    if (this.#state !== "connected") return false;
    this.#socket.send(sendable(bytes));
    return true;
  }

  close(): void {
    if (this.#state === "closing" || this.#state === "closed") return;
    this.#byUs = true;
    this.#state = "closing";
    this.#socket.close(1000);
  }

  #onOpen(): void {
    // A proxy that did not select the subprotocol speaks another version.
    if (this.#socket.protocol !== SUBPROTOCOL) this.#fail();
  }

  #onMessage(data: unknown): void {
    if (this.#done) return;
    if (typeof data === "string") {
      if (controlType(data) === "connected" && this.#state === "opening") {
        this.#state = "connected";
        this.#wasConnected = true;
        this.#events.connected(connectedAddress(data));
      }
      return; // unknown control messages and fields are ignored
    }
    if (!(data instanceof ArrayBuffer)) return;
    if (!this.#wasConnected) {
      this.#fail(); // the proxy must send {"t":"connected"} before any data
      return;
    }
    this.#events.data(new Uint8Array(data));
  }

  /** The proxy broke the wire protocol: drop it and report the connection lost. */
  #fail(): void {
    const byUs = this.#byUs;
    this.#byUs = true;
    this.#socket.close(1000);
    this.#finish(
      byUs
        ? { kind: "client-closed", code: 1000 }
        : {
            kind: "connection-lost",
            code: 1002,
          },
    );
  }

  #finish(outcome: WireClose): void {
    if (this.#done) return;
    this.#done = true;
    this.#state = "closed";
    this.#events.closed(outcome);
  }
}
