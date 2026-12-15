// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The rules of the wire protocol that the real wire and the fake share: target
// names, the address of the WebSocket, control messages, and how a close
// code maps to an outcome.

import type { ConnectFailureReason, WireClose, WireTarget } from "../api/wire.ts";

/** The WebSocket subprotocol of version 1 of the wire protocol; the proxy must select it. */
export const SUBPROTOCOL = "webmush.wire.1";

const TARGET_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/** Is this a well-formed target name: 1 to 64 characters from `A-Z a-z 0-9 . _ -`? */
export function isTargetName(name: string): boolean {
  return TARGET_NAME.test(name);
}

/** Throws a RangeError for a malformed target name. */
export function checkTargetName(name: string): void {
  if (!isTargetName(name)) {
    throw new RangeError(
      `wire: ${JSON.stringify(name)} is not a target name (1 to 64 of A-Z a-z 0-9 . _ -)`,
    );
  }
}

/**
 * The WebSocket address for a target, relative to the address the client
 * was served from: `ws` beside it, `wss:` when that is `https:`.
 */
export function wireAddress(base: string | URL, target: string): string {
  checkTargetName(target);
  const url = new URL("ws", base);
  url.search = `?target=${target}`;
  url.hash = "";
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  return url.href;
}

/** The address of `GET targets`, relative like `ws`. */
export function targetsAddress(base: string | URL): string {
  return new URL("targets", base).href;
}

/**
 * The `t` of a control message, or null when the text is not a JSON object
 * with a string `t` (such a message is ignored like an unknown one).
 */
export function controlType(text: string): string | null {
  const t = controlObject(text)?.["t"];
  return typeof t === "string" ? t : null;
}

/** A control message as a JSON object, or null when it is not one. */
function controlObject(text: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6 = /^[0-9A-Fa-f:]+$/;

/**
 * Is this a plausible IP address as text: an IPv4 dotted quad (each part
 * at most 255), or IPv6 written in hex digits and colons (at least two
 * colons), at most 45 characters. Anything else, a host name included, is
 * not an address the proxy would send.
 */
export function isPlausibleAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 45) return false;
  const v4 = IPV4.exec(value);
  if (v4 !== null) return v4.slice(1).every((part) => Number(part) <= 255);
  return IPV6.test(value) && value.split(":").length >= 3;
}

/**
 * The address the MUD connection reached, from a `connected` message that
 * carries one as a plausible IP address; null when it carries none, or
 * anything else in its place (treated as not told). Other fields are ignored.
 */
export function connectedAddress(text: string): string | null {
  const address = controlObject(text)?.["address"];
  return isPlausibleAddress(address) ? address : null;
}

const CONNECT_WORDS: readonly ConnectFailureReason[] = [
  "refused",
  "timed out",
  "no such host",
  "unreachable",
];

/**
 * Maps a WebSocket close to an outcome. The proxy closes with 4000 to 4005
 * (MUD closed, unknown target, connect failed, MUD error, too many
 * connections, ping timeout) or 1001 (shutting down). `byUs` is true
 * when this side called `close()` first.
 */
export function closeOutcome(code: number, reason: string, byUs: boolean): WireClose {
  if (byUs) return { kind: "client-closed", code };
  switch (code) {
    case 4000:
      return { kind: "mud-closed", code };
    case 4001:
      return { kind: "unknown-target", code };
    case 4002: {
      const word = CONNECT_WORDS.find((w) => w === reason);
      return { kind: "connect-failed", code, reason: word ?? "unknown" };
    }
    case 4003:
      return { kind: "mud-error", code };
    case 4004:
      return { kind: "too-many-connections", code };
    case 4005:
      return { kind: "ping-timeout", code };
    case 1001:
      return { kind: "proxy-shutdown", code };
    case 1003:
      return { kind: "text-refused", code };
    case 1009:
      return { kind: "message-too-big", code };
    default:
      return { kind: "connection-lost", code };
  }
}

/** Checks the JSON of `GET targets`; throws on anything else. */
export function parseTargets(value: unknown): WireTarget[] {
  if (!Array.isArray(value)) throw new TypeError("wire: targets is not a JSON array");
  return value.map((item: unknown) => {
    if (typeof item !== "object" || item === null) {
      throw new TypeError("wire: a target is not an object");
    }
    const r = item as Record<string, unknown>;
    const name = r["name"];
    const title = r["title"];
    if (typeof name !== "string" || !isTargetName(name)) {
      throw new TypeError("wire: a target has no valid name");
    }
    return { name, title: typeof title === "string" ? title : name };
  });
}
