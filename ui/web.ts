// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import type { WebAsk } from "../protocol/ask.ts";
import { WEB_ANY_SITE, WEB_LIMITS, WEB_METHODS, type WebResult } from "../protocol/web.ts";
import { asciiBytes, byteString } from "./text.ts";

export const NO_WEB_HERE = "this page cannot make web requests";

export type WebFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface WebRequesterOptions {
  readonly fetch: WebFetch;
  /** The host's allow-list, as `/client` gave it. */
  readonly allowed: readonly string[];
  /** The page's own host name, which an entry for every site does not cover. */
  readonly ownHost?: string;
  /** Runs `run` after `ms`; returns what cancels it. */
  readonly timer: (run: () => void, ms: number) => () => void;
  readonly limits?: Partial<typeof WEB_LIMITS>;
}

// A browser sets or refuses these itself; `fetch` would throw on some.
const FORBIDDEN = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
  "via",
  "x-http-method",
  "x-http-method-override",
  "x-method-override",
]);

const REASONS: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  413: "Payload Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const fail = (message: string): WebResult => ({ ok: false, message: asciiBytes(message) });

/** An allow-list entry as matched: origin and path, `https:` for every site, or null. */
export function webPrefix(entry: string): string | null {
  if (entry.toLowerCase() === WEB_ANY_SITE) return WEB_ANY_SITE;
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "") return null;
  if (u.search !== "" || u.hash !== "" || entry.includes("?") || entry.includes("#")) return null;
  return u.origin + u.pathname;
}

// not an address or a name on the player's own network
function publicHost(host: string): boolean {
  if (host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  return name.includes(".") && !/(^|\.)(localhost|local|internal|lan|home\.arpa)$/.test(name);
}

/** The URL to fetch, or why it is refused. */
export function checkWebUrl(
  raw: string,
  prefixes: readonly string[],
  ownHost = "",
): { readonly url: string } | { readonly refused: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { refused: "invalid url" };
  }
  if (u.protocol === "http:") u.protocol = "https:";
  if (u.protocol !== "https:") return { refused: `scheme ${u.protocol} is not allowed` };
  u.username = "";
  u.password = "";
  u.hash = "";
  // an encoded slash or backslash could step out of a listed path on the server
  if (/%2f|%5c/i.test(u.pathname)) return { refused: `${u.href} is not allowed` };
  const target = u.origin + u.pathname;
  const listed =
    prefixes.some((p) => (p.endsWith("/") ? target.startsWith(p) : target === p)) ||
    (prefixes.includes(WEB_ANY_SITE) && publicHost(u.hostname) && u.hostname !== ownHost);
  if (!listed) {
    return {
      refused:
        prefixes.length === 0
          ? "web access is not allowed by this WebMUSH host"
          : `web access to ${target} is not allowed by this WebMUSH host`,
    };
  }
  return { url: u.href };
}

interface Pending {
  readonly owner: string;
  readonly id: number;
  readonly url: string;
  readonly init: RequestInit;
  readonly done: (r: WebResult) => void;
  readonly controller: AbortController;
  cancelTimer: () => void;
  started: boolean;
  finished: boolean;
}

/** Makes every request a script asks for: the policy, the limits, and `fetch`. */
export class WebRequester {
  readonly #fetch: WebFetch;
  readonly #prefixes: readonly string[];
  readonly #ownHost: string;
  readonly #timer: WebRequesterOptions["timer"];
  readonly #limits: typeof WEB_LIMITS;
  readonly #pending = new Map<string, Pending>();
  readonly #queue: Pending[] = [];
  #inFlight = 0;

  constructor(options: WebRequesterOptions) {
    this.#fetch = options.fetch;
    this.#prefixes = options.allowed.flatMap((e) => webPrefix(e) ?? []);
    this.#ownHost = options.ownHost?.toLowerCase() ?? "";
    this.#timer = options.timer;
    this.#limits = { ...WEB_LIMITS, ...options.limits };
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get queued(): number {
    return this.#queue.length;
  }

  /** Starts a request; `done` is called once, unless the request is aborted first. */
  request(owner: string, id: number, ask: WebAsk, done: (r: WebResult) => void): void {
    const key = `${owner}\u0000${id}`;
    const old = this.#pending.get(key);
    if (old !== undefined) this.#end(old);
    const prepared = this.#prepare(ask);
    if ("refused" in prepared) {
      done(fail(prepared.refused));
      return;
    }
    const p: Pending = {
      owner,
      id,
      url: prepared.url,
      init: prepared.init,
      done,
      controller: new AbortController(),
      cancelTimer: () => {},
      started: false,
      finished: false,
    };
    this.#pending.set(key, p);
    const ms = Math.min(Math.max(ask.timeoutMs, 0), this.#limits.TIMEOUT_MS);
    p.cancelTimer = this.#timer(() => this.#finish(p, fail("timeout")), ms);
    this.#queue.push(p);
    this.#pump();
  }

  /** Ends a request without an answer. */
  abort(owner: string, id: number): void {
    const p = this.#pending.get(`${owner}\u0000${id}`);
    if (p !== undefined) this.#end(p);
  }

  /** Ends every request of an owner (or every request) without an answer. */
  abortAll(owner?: string): void {
    for (const p of [...this.#pending.values()]) {
      if (owner === undefined || p.owner === owner) this.#end(p);
    }
  }

  #prepare(ask: WebAsk): { url: string; init: RequestInit } | { refused: string } {
    const checked = checkWebUrl(ask.url, this.#prefixes, this.#ownHost);
    if ("refused" in checked) return checked;
    const method = ask.method.toUpperCase();
    if (!WEB_METHODS.includes(method)) {
      return { refused: `method ${ask.method} is not allowed (only GET, HEAD and POST)` };
    }
    let body: Uint8Array<ArrayBuffer> | null = null;
    if (ask.body !== null && ask.body.length > 0) {
      if (method !== "POST") return { refused: `a ${method} request cannot carry a body` };
      if (ask.body.length > this.#limits.BODY_BYTES) {
        return { refused: `request body larger than ${this.#limits.BODY_BYTES} bytes` };
      }
      body = new Uint8Array(ask.body);
    }
    const headers = new Headers();
    for (const h of ask.headers) {
      const name = byteString(h.name);
      const lower = name.toLowerCase();
      if (FORBIDDEN.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-")) continue;
      try {
        headers.append(name, byteString(h.value));
      } catch {
        // a name or value a browser cannot send is left out, as forbidden ones are
      }
    }
    return {
      url: checked.url,
      init: {
        method,
        headers,
        ...(body === null ? {} : { body }),
        mode: "cors",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: ask.redirect ? "follow" : "manual",
      },
    };
  }

  #pump(): void {
    while (this.#inFlight < this.#limits.IN_FLIGHT) {
      const p = this.#queue.shift();
      if (p === undefined) return;
      p.started = true;
      this.#inFlight++;
      void this.#run(p);
    }
  }

  async #run(p: Pending): Promise<void> {
    let result: WebResult;
    try {
      result = await this.#fetchOne(p);
    } catch {
      result = fail(
        `could not reach ${new URL(p.url).origin} (the site may be down, or may not ` +
          "accept requests from web pages)",
      );
    }
    this.#finish(p, result);
  }

  async #fetchOne(p: Pending): Promise<WebResult> {
    const res = await this.#fetch(p.url, { ...p.init, signal: p.controller.signal });
    if (res.type === "opaqueredirect") {
      return fail("the site answered with a redirect, and redirect = false cannot be honoured");
    }
    if (res.url !== "" && res.url !== p.url) {
      const final = checkWebUrl(res.url, this.#prefixes, this.#ownHost);
      if ("refused" in final) {
        p.controller.abort();
        return fail(`redirected: ${final.refused}`);
      }
    }
    const max = this.#limits.RESPONSE_BYTES;
    const tooLarge = (): WebResult => {
      p.controller.abort();
      return fail(`response larger than ${max} bytes`);
    };
    if (Number(res.headers.get("content-length") ?? 0) > max) return tooLarge();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body !== null) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > max) return tooLarge();
        chunks.push(value);
      }
    }
    const body = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      body.set(c, at);
      at += c.length;
    }
    const reason = res.statusText !== "" ? res.statusText : (REASONS[res.status] ?? "");
    return {
      ok: true,
      status: res.status,
      statusLine: asciiBytes(`HTTP/1.1 ${res.status}${reason === "" ? "" : ` ${reason}`}`),
      headers: [...res.headers].map(([k, v]) => [asciiBytes(k), asciiBytes(v)] as const),
      body,
    };
  }

  #finish(p: Pending, result: WebResult): void {
    if (p.finished) return;
    this.#end(p);
    p.done(result);
  }

  #end(p: Pending): void {
    if (p.finished) return;
    p.finished = true;
    p.cancelTimer();
    p.controller.abort();
    this.#pending.delete(`${p.owner}\u0000${p.id}`);
    const queued = this.#queue.indexOf(p);
    if (queued >= 0) this.#queue.splice(queued, 1);
    if (p.started) {
      this.#inFlight--;
      this.#pump();
    }
  }
}
