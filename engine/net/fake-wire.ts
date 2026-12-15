// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The scripted fake wire: the same interface as
// the real wire (engine/api/wire.ts), driven by a test instead of a proxy,
// so that code above the wire is built and tested without the proxy binary.
//
//   const connector = new FakeWireConnector([{ name: "acme", title: "Amethyst" }]);
//   const wire = connector.open("acme", events);   // what the code under test does
//   const fake = connector.last();                 // what the test drives
//   fake.connect("192.0.2.1");                     // proxy: {"t":"connected","address":...}
//   fake.receive(bytes);                           // bytes from the MUD
//   fake.sentBytes();                              // everything the code sent
//   fake.closeFromProxy(4000, "mud closed");       // or fake.lose()
//
// Script calls deliver their event synchronously, as if the event loop had
// just delivered it. `close()` by the code under test delivers `closed` in a
// microtask, never from inside `close()` itself, as the real wire does.
// The fake enforces the same rules as the real wire: target names are
// checked, `send` throws before `connected` and returns false once closing.

import type {
  Wire,
  WireClose,
  WireConnector,
  WireEvents,
  WireState,
  WireTarget,
} from "../api/wire.ts";
import { checkTargetName, closeOutcome, isPlausibleAddress } from "./wire-rules.ts";

export class FakeWireConnector implements WireConnector {
  /** Every wire opened, oldest first. */
  readonly opened: FakeWire[] = [];
  /** What `targets()` answers; set `targetsError` to make it reject. */
  targetList: WireTarget[];
  targetsError: Error | null = null;

  constructor(targets: WireTarget[] = []) {
    this.targetList = targets;
  }

  open(target: string, events: WireEvents): Wire {
    checkTargetName(target);
    const w = new FakeWire(target, events);
    this.opened.push(w);
    return w;
  }

  targets(): Promise<readonly WireTarget[]> {
    if (this.targetsError) return Promise.reject(this.targetsError);
    return Promise.resolve(this.targetList.map((t) => ({ ...t })));
  }

  /** The newest wire; throws when none was opened. */
  last(): FakeWire {
    const w = this.opened.at(-1);
    if (!w) throw new Error("fake wire: nothing was opened");
    return w;
  }
}

export class FakeWire implements Wire {
  readonly target: string;
  /** Copies of every array passed to `send`, in order. */
  readonly sent: Uint8Array[] = [];
  /** How it ended, once it has. */
  outcome: WireClose | null = null;
  #state: WireState = "opening";
  #events: WireEvents;
  #wasConnected = false;

  constructor(target: string, events: WireEvents) {
    this.target = target;
    this.#events = events;
  }

  get state(): WireState {
    return this.#state;
  }

  // ---- the Wire interface, used by the code under test

  send(bytes: Uint8Array): boolean {
    if (this.#state === "opening") {
      throw new Error(
        "wire: send before connected (no data may be sent before the proxy says connected)",
      );
    }
    if (this.#state !== "connected") return false;
    this.sent.push(bytes.slice());
    return true;
  }

  close(): void {
    if (this.#state === "closing" || this.#state === "closed") return;
    this.#state = "closing";
    queueMicrotask(() => this.#finish({ kind: "client-closed", code: 1000 }));
  }

  // ---- the script, used by the test

  /**
   * The proxy reports the MUD connection up, telling `address` as the real
   * proxy's message would carry it: by the same rule as the real wire,
   * anything but a plausible IP address arrives as not told (null).
   */
  connect(address?: unknown): void {
    this.#live("connect");
    if (this.#state !== "opening") throw new Error("fake wire: connect() twice");
    this.#state = "connected";
    this.#wasConnected = true;
    this.#events.connected(isPlausibleAddress(address) ? address : null);
  }

  /** Bytes from the MUD. Only after `connect()`, as the proxy guarantees. */
  receive(bytes: Uint8Array | string): void {
    this.#live("receive");
    if (!this.#wasConnected) throw new Error("fake wire: receive() before connect()");
    const b = typeof bytes === "string" ? latin1(bytes) : bytes.slice();
    this.#events.data(b);
  }

  /** The proxy closes with a code and reason (see closeOutcome in wire-rules.ts). */
  closeFromProxy(code: number, reason = ""): void {
    this.#live("closeFromProxy");
    this.#finish(closeOutcome(code, reason, this.#state === "closing"));
  }

  /** The network drops (close code 1006). */
  lose(): void {
    this.closeFromProxy(1006);
  }

  /** Everything sent so far, joined. */
  sentBytes(): Uint8Array {
    const total = this.sent.reduce((n, b) => n + b.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const b of this.sent) {
      out.set(b, p);
      p += b.length;
    }
    return out;
  }

  #live(what: string): void {
    if (this.#state === "closed") throw new Error(`fake wire: ${what}() after closed`);
  }

  #finish(outcome: WireClose): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.outcome = outcome;
    this.#events.closed(outcome);
  }
}

/** A string of code points 0-255 as bytes (the usual way to write MUD text in tests). */
function latin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 255) throw new RangeError("fake wire: receive() strings are bytes 0-255");
    out[i] = c;
  }
  return out;
}
