// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A small WebSocket client over node:net for the conformance suite. Node's
// built-in WebSocket cannot set an Origin header, show ping frames, leave
// pings unanswered, send a text frame of our choosing with a wrong handshake,
// or stop reading its socket; this one can. Client side of RFC 6455 only.

import net from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { limit, runNow } from "./clock.mjs";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const OP = { cont: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 };

/**
 * Opens a connection and performs the handshake.
 * @param {object} o
 * @param {number} o.port
 * @param {string} [o.host]         IP address to connect to; default "127.0.0.1"
 * @param {string} o.path            e.g. "/ws?target=echo"
 * @param {string} [o.origin]        Origin header; omitted when undefined
 * @param {string[]} [o.protocols]   offered subprotocols; default ["webmush.wire.1"]
 * @param {Record<string,string>} [o.headers] extra headers
 * @param {boolean} [o.autoPong]     answer pings (default true)
 * @returns {Promise<RawWs>}
 */
export function connectRaw(o) {
  return new Promise((resolve, reject) => {
    const host = o.host ?? "127.0.0.1";
    const sock = net.connect({ host, port: o.port });
    const key = randomBytes(16).toString("base64");
    const protocols = o.protocols ?? ["webmush.wire.1"];
    const lines = [
      `GET ${o.path} HTTP/1.1`,
      `Host: ${host.includes(":") ? `[${host}]` : host}:${o.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
    ];
    if (protocols.length) lines.push(`Sec-WebSocket-Protocol: ${protocols.join(", ")}`);
    if (o.origin !== undefined) lines.push(`Origin: ${o.origin}`);
    for (const [k, v] of Object.entries(o.headers ?? {})) lines.push(`${k}: ${v}`);
    sock.write(lines.join("\r\n") + "\r\n\r\n");
    let buf = Buffer.alloc(0);
    let shaken = false;
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onData);
      shaken = true;
      const head = buf.subarray(0, end).toString("latin1").split("\r\n");
      const status = Number(head[0].split(" ")[1]);
      const headers = {};
      for (const l of head.slice(1)) {
        const i = l.indexOf(":");
        const k = l.slice(0, i).trim().toLowerCase();
        headers[k] = headers[k] === undefined
          ? l.slice(i + 1).trim()
          : headers[k] + ", " + l.slice(i + 1).trim();
      }
      const rest = buf.subarray(end + 4);
      const ws = new RawWs(sock, status, headers, o.autoPong ?? true);
      if (status === 101) {
        const expect = createHash("sha1").update(key + GUID).digest("base64");
        ws.acceptOk = headers["sec-websocket-accept"] === expect;
        ws.feed(rest);
        sock.on("data", (d) => ws.feed(d));
      } else {
        ws.body = rest.toString("utf8");
        sock.on("data", (d) => (ws.body += d.toString("utf8")));
      }
      resolve(ws);
    };
    sock.on("data", onData);
    sock.once("error", reject);
    // Ten seconds of running time (a socket's own timeout counts the wall clock).
    limit(10000).then(() => {
      if (shaken) return;
      sock.destroy();
      reject(new Error("handshake timed out"));
    });
  });
}

export class RawWs {
  constructor(sock, status, headers, autoPong) {
    this.sock = sock;
    this.status = status;
    this.headers = headers;
    this.autoPong = autoPong;
    this.body = "";
    this.acceptOk = false;
    this.buf = Buffer.alloc(0);
    this.frag = null; // { op, parts }
    /** Every message and control frame received: { op, data, t, code?, reason? } */
    this.events = [];
    this.maxFrame = 0;
    this.waiters = [];
    this.closeFrame = null; // { code, reason } once received
    this.closedAt = null;
    this.t0 = runNow();
    sock.on("error", () => {});
    this.ended = new Promise((resolve) => {
      sock.on("close", () => {
        this.closedAt = runNow();
        resolve(this.closeFrame ?? { code: 1006, reason: "" });
        this.wake();
      });
    });
  }

  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  feed(d) {
    if (d.length) this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let p = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        p = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        p = 10;
      }
      if (masked) p += 4; // a server must not mask; recorded below
      if (b.length < p + len) return;
      const payload = Buffer.from(b.subarray(p, p + len));
      this.buf = b.subarray(p + len);
      this.frame(fin, op, payload, masked);
    }
  }

  frame(fin, op, payload, masked) {
    const t = runNow();
    if (masked) this.events.push({ op: "masked-frame", t });
    if (op === OP.ping) {
      this.events.push({ op: "ping", data: payload, t });
      if (this.autoPong) this.send(OP.pong, payload);
    } else if (op === OP.pong) {
      this.events.push({ op: "pong", data: payload, t });
    } else if (op === OP.close) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.subarray(2).toString("utf8");
      this.closeFrame = { code, reason };
      this.events.push({ op: "close", code, reason, t });
      if (!this.sentClose) this.send(OP.close, payload.subarray(0, 2));
      this.sock.end();
    } else {
      this.maxFrame = Math.max(this.maxFrame, payload.length);
      if (op === OP.cont) {
        if (this.frag) this.frag.parts.push(payload);
      } else {
        this.frag = { op, parts: [payload] };
      }
      if (fin && this.frag) {
        const data = Buffer.concat(this.frag.parts);
        const kind = this.frag.op === OP.text ? "text" : "binary";
        this.events.push({ op: kind, data, t });
        this.frag = null;
      }
    }
    this.wake();
  }

  /** Sends one frame, masked as a client must. */
  send(op, payload = Buffer.alloc(0), fin = true, onFlushed = undefined) {
    if (op === OP.close) this.sentClose = true;
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const len = data.length;
    const head = [(fin ? 0x80 : 0) | op, 0];
    let ext = Buffer.alloc(0);
    if (len < 126) head[1] = 0x80 | len;
    else if (len < 65536) {
      head[1] = 0x80 | 126;
      ext = Buffer.alloc(2);
      ext.writeUInt16BE(len);
    } else {
      head[1] = 0x80 | 127;
      ext = Buffer.alloc(8);
      ext.writeBigUInt64BE(BigInt(len));
    }
    const mask = randomBytes(4);
    const body = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) body[i] = data[i] ^ mask[i & 3];
    if (this.sock.destroyed) return false;
    return this.sock.write(Buffer.concat([Buffer.from(head), ext, mask, body]), onFlushed);
  }

  sendBinary(b) {
    return this.send(OP.binary, b);
  }

  close(code = 1000) {
    const p = Buffer.alloc(2);
    p.writeUInt16BE(code);
    this.send(OP.close, p);
  }

  /** Received bytes of all binary messages, joined. */
  binary() {
    return Buffer.concat(this.events.filter((e) => e.op === "binary").map((e) => e.data));
  }

  /** Resolves when pred() is true, or false after ms. */
  async until(pred, ms) {
    const deadline = runNow() + ms;
    while (!pred()) {
      const left = deadline - runNow();
      if (left <= 0) return false;
      await new Promise((r) => {
        this.waiters.push(r);
        setTimeout(r, Math.min(left, 200));
      });
    }
    return true;
  }

  destroy() {
    this.sock.destroy();
  }
}
