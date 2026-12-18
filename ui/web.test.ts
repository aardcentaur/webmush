// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeAnswer, takePiece } from "../protocol/answer.ts";
import { ANSWER_WINDOW, type AskMessage, type WebAsk } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageState } from "../protocol/startup.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { readWebAnswer, webAnswer, type WebResult } from "../protocol/web.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { checkWebUrl, type WebFetch, WebRequester, webPrefix } from "./web.ts";

const PAGE: PageState = {
  output: { width: 800, height: 600, columns: 100, rows: 35 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

const b = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const t = (u: Uint8Array): string => String.fromCharCode(...u);

const LIST = [
  "https://raw.githubusercontent.com/fiendish/aardwolfclientpackage/",
  "https://api.github.com",
  "https://example.org/exact.txt",
];
const prefixes = LIST.map((e) => webPrefix(e) ?? "");

const ask = (url: string, more: Partial<WebAsk> = {}): WebAsk => ({
  type: "web",
  url,
  method: "GET",
  headers: [],
  body: null,
  timeoutMs: 60_000,
  redirect: true,
  ...more,
});

test("allow-list entries are read as origin and path", () => {
  assert.equal(webPrefix("https://API.GitHub.com"), "https://api.github.com/");
  assert.equal(webPrefix("https://a.org/x/"), "https://a.org/x/");
  assert.equal(webPrefix("http://a.org/"), null);
  assert.equal(webPrefix("https://u:p@a.org/"), null);
  assert.equal(webPrefix("https://a.org/?q"), null);
  assert.equal(webPrefix("https://a.org/#f"), null);
  assert.equal(webPrefix("not a url"), null);
});

test("a URL is allowed only under a listed prefix, or equal to a listed exact URL", () => {
  const ok = (u: string) => checkWebUrl(u, prefixes);
  assert.deepEqual(ok("https://api.github.com/repos/x?y=1#z"), {
    url: "https://api.github.com/repos/x?y=1",
  });
  assert.deepEqual(ok("http://raw.githubusercontent.com/fiendish/aardwolfclientpackage/a.lua"), {
    url: "https://raw.githubusercontent.com/fiendish/aardwolfclientpackage/a.lua",
  });
  assert.deepEqual(ok("https://user:pw@api.github.com/"), { url: "https://api.github.com/" });
  assert.deepEqual(ok("https://example.org/exact.txt?v=2"), {
    url: "https://example.org/exact.txt?v=2",
  });
  const refused = (u: string) => assert.ok("refused" in ok(u), u);
  refused("https://raw.githubusercontent.com/fiendish/aardwolfclientpackage-evil/a.lua");
  refused("https://raw.githubusercontent.com/fiendish/aardwolfclientpackage/../../other/x");
  refused("https://raw.githubusercontent.com/fiendish/aardwolfclientpackage/..%2f..%2fx");
  refused("https://raw.githubusercontent.com/someone/else/a.lua");
  refused("https://api.github.com.evil.example/");
  refused("https://api.github.com:8443/");
  refused("https://example.org/exact.txt/more");
  refused("https://example.org/");
  refused("ftp://api.github.com/");
  refused("javascript:alert(1)");
  refused("/relative");
  refused("https://127.0.0.1:8080/client");
  assert.deepEqual(checkWebUrl("https://api.github.com/", []), {
    refused: "web access is not allowed by this WebMUSH host",
  });
  assert.deepEqual(ok("https://other.example/a"), {
    refused: "web access to https://other.example/a is not allowed by this WebMUSH host",
  });
});

test("https: allows every public HTTPS site, but not the page's own host or the local network", () => {
  assert.equal(webPrefix("https:"), "https:");
  assert.equal(webPrefix("HTTPS:"), "https:");
  const ok = (u: string) => checkWebUrl(u, ["https:"], "webmush.example.org");
  assert.deepEqual(ok("https://anything.example/a?b"), { url: "https://anything.example/a?b" });
  assert.deepEqual(ok("http://sub.other.example:8443/x"), {
    url: "https://sub.other.example:8443/x",
  });
  assert.deepEqual(ok("https://example.org./"), { url: "https://example.org./" });
  const refused = (u: string) => assert.ok("refused" in ok(u), u);
  refused("https://webmush.example.org/client");
  refused("https://WEBMUSH.example.org:8443/x");
  refused("https://127.0.0.1/");
  refused("https://10.0.0.1/");
  refused("https://0x7f.1/");
  refused("https://2130706433/");
  refused("https://[::1]/");
  refused("https://localhost/");
  refused("https://app.localhost/");
  refused("https://router/");
  refused("https://nas.local/");
  refused("https://db.internal/");
  refused("https://box.lan/");
  refused("https://printer.home.arpa/");
  refused("ftp://anything.example/");
  assert.deepEqual(ok("https://router/"), {
    refused: "web access to https://router/ is not allowed by this WebMUSH host",
  });
  assert.deepEqual(
    checkWebUrl(
      "https://webmush.example.org/x",
      ["https:", "https://webmush.example.org/"],
      "webmush.example.org",
    ),
    {
      url: "https://webmush.example.org/x",
    },
  );
});

test("with every site allowed, a redirect to the page's own host is still discarded", async () => {
  const results: WebResult[] = [];
  const r = new WebRequester({
    fetch: async () =>
      Object.defineProperty(new Response("secret"), "url", {
        value: "https://webmush.example.org/client",
      }) as Response,
    allowed: ["https:"],
    ownHost: "WebMUSH.example.org",
    timer: () => () => {},
  });
  r.request("engine", 1, ask("https://anything.example/"), (x) => results.push(x));
  await settle();
  await settle();
  assert.equal(
    message(results[0]),
    "redirected: web access to https://webmush.example.org/client is not allowed by this WebMUSH host",
  );
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function harness(answer: (call: Call) => Promise<Response> | Response, limits = {}) {
  const calls: Call[] = [];
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const results: WebResult[] = [];
  const fetch: WebFetch = async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return answer(call);
  };
  const r = new WebRequester({
    fetch,
    allowed: LIST,
    timer: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    limits,
  });
  const go = (a: WebAsk, owner = "engine", id = 1) =>
    r.request(owner, id, a, (x) => results.push(x));
  return { r, calls, timers, results, go };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const message = (r: WebResult | undefined): string => {
  assert.ok(r !== undefined && !r.ok, "a failure");
  return t(r.message);
};

test("an allowed request is made as the policy says and answered in full", async () => {
  const h = harness(
    () =>
      new Response("hello", {
        status: 200,
        headers: { "Content-Type": "text/plain", "X-Two": "a" },
      }),
  );
  h.go(
    ask("https://api.github.com/x", {
      method: "post",
      body: b("a=1"),
      headers: [
        { name: b("Content-Type"), value: b("application/x-www-form-urlencoded") },
        { name: b("User-Agent"), value: b("LuaSocket 2.0.2") },
        { name: b("Host"), value: b("api.github.com") },
        { name: b("Connection"), value: b("close") },
        { name: b("TE"), value: b("trailers") },
        { name: b("Content-Length"), value: b("3") },
        { name: b("Cookie"), value: b("x") },
        { name: b("Sec-Fetch-Mode"), value: b("x") },
        { name: b("Proxy-Authorization"), value: b("x") },
        { name: b("Bad Name"), value: b("x") },
        { name: b("X-Bad-Value"), value: b("a\r\nb") },
        { name: b("Authorization"), value: b("Basic dTpw") },
      ],
    }),
  );
  await settle();
  assert.equal(h.calls.length, 1);
  const { url, init } = h.calls[0] as Call;
  assert.equal(url, "https://api.github.com/x");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "omit");
  assert.equal(init.referrerPolicy, "no-referrer");
  assert.equal(init.cache, "no-store");
  assert.equal(init.mode, "cors");
  assert.equal(init.redirect, "follow");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(
    [...(init.headers as Headers)],
    [
      ["authorization", "Basic dTpw"],
      ["content-type", "application/x-www-form-urlencoded"],
    ],
  );
  assert.equal(t(init.body as Uint8Array), "a=1");
  const r = h.results[0];
  assert.ok(r?.ok);
  assert.equal(r.status, 200);
  assert.equal(t(r.statusLine), "HTTP/1.1 200 OK");
  assert.equal(t(r.body), "hello");
  assert.deepEqual(
    r.headers.map(([k, v]) => [t(k), t(v)]),
    [
      ["content-type", "text/plain"],
      ["x-two", "a"],
    ],
  );
  assert.deepEqual(readWebAnswer(webAnswer(r)), r);
  assert.equal(h.timers[0]?.cancelled, true);
});

test("refusals never reach fetch", async () => {
  const h = harness(() => new Response(""));
  h.go(ask("https://other.example/"), "engine", 1);
  h.go(ask("https://api.github.com/", { method: "PUT" }), "engine", 2);
  h.go(ask("https://api.github.com/", { body: b("x") }), "engine", 3);
  h.go(
    ask("https://api.github.com/", { method: "POST", body: new Uint8Array(1024 * 1024 + 1) }),
    "engine",
    4,
  );
  await settle();
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.results.map(message), [
    "web access to https://other.example/ is not allowed by this WebMUSH host",
    "method PUT is not allowed (only GET, HEAD and POST)",
    "a GET request cannot carry a body",
    "request body larger than 1048576 bytes",
  ]);
});

test("a redirect to a site not listed is discarded, and redirect = false fails when one comes", async () => {
  const redirected = Object.defineProperty(new Response("secret"), "url", {
    value: "https://elsewhere.example/x",
  });
  const h = harness(({ init }) =>
    init.redirect === "manual"
      ? (Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }) as Response)
      : redirected,
  );
  h.go(ask("https://api.github.com/a"), "engine", 1);
  h.go(ask("https://api.github.com/b", { redirect: false }), "engine", 2);
  await settle();
  assert.equal(h.calls[1]?.init.redirect, "manual");
  assert.deepEqual(h.results.map(message), [
    "redirected: web access to https://elsewhere.example/x is not allowed by this WebMUSH host",
    "the site answered with a redirect, and redirect = false cannot be honoured",
  ]);
  assert.equal(h.calls[0]?.init.signal?.aborted, true);
});

test("a response over the limit fails, whether declared or streamed", async () => {
  const h = harness(
    ({ url }) =>
      url.endsWith("declared")
        ? new Response("x", { headers: { "content-length": "11" } })
        : new Response("0123456789ab"),
    { RESPONSE_BYTES: 10 },
  );
  h.go(ask("https://api.github.com/declared"), "engine", 1);
  h.go(ask("https://api.github.com/streamed"), "engine", 2);
  await settle();
  await settle();
  assert.deepEqual(h.results.map(message), [
    "response larger than 10 bytes",
    "response larger than 10 bytes",
  ]);
});

test("a request that takes too long fails with LuaSocket's timeout and is aborted", async () => {
  let signal: AbortSignal | undefined;
  const h = harness(({ init }) => {
    signal = init.signal ?? undefined;
    return new Promise<Response>(() => {});
  });
  h.go(ask("https://api.github.com/", { timeoutMs: 500_000 }));
  await settle();
  assert.equal(h.timers[0]?.ms, 120_000);
  h.timers[0]?.run();
  assert.deepEqual(h.results.map(message), ["timeout"]);
  assert.equal(signal?.aborted, true);
  assert.equal(h.r.inFlight, 0);
});

test("a network failure is a message, and an abort answers nothing", async () => {
  const h = harness(({ url }) =>
    url.endsWith("down") ? Promise.reject(new TypeError("Failed to fetch")) : new Promise(() => {}),
  );
  h.go(ask("https://api.github.com/down"), "engine", 1);
  h.go(ask("https://api.github.com/hang"), "engine", 2);
  await settle();
  h.r.abort("engine", 2);
  await settle();
  assert.deepEqual(h.results.map(message), [
    "could not reach https://api.github.com (the site may be down, or may not accept " +
      "requests from web pages)",
  ]);
  assert.equal(h.calls[1]?.init.signal?.aborted, true);
  assert.equal(h.timers[1]?.cancelled, true);
});

test("at most four are in flight; the rest wait, and an owner's requests end together", async () => {
  const h = harness(() => new Promise<Response>(() => {}));
  for (let i = 1; i <= 6; i++) h.go(ask("https://api.github.com/"), i <= 3 ? "a" : "b", i);
  await settle();
  assert.equal(h.calls.length, 4);
  assert.equal(h.r.queued, 2);
  h.r.abortAll("a");
  await settle();
  assert.equal(h.calls.length, 6);
  assert.equal(h.r.inFlight, 3);
  h.r.abortAll();
  assert.equal(h.r.inFlight, 0);
  assert.equal(h.results.length, 0);
  assert.ok(h.calls.every((c) => c.init.signal?.aborted === true));
});

test("a status without a reason gets the standard one", async () => {
  const h = harness(() => new Response(null, { status: 404 }));
  h.go(ask("https://api.github.com/", { method: "HEAD" }));
  await settle();
  const r = h.results[0];
  assert.ok(r?.ok);
  assert.equal(t(r.statusLine), "HTTP/1.1 404 Not Found");
  assert.equal(r.body.length, 0);
});

test("the page answers the engine's web ask through the window, and the stop control aborts it", async () => {
  const pending: { url: string; signal: AbortSignal | null | undefined; ok: () => void }[] = [];
  const env = Object.assign(new FakeEnv(), {
    web: {
      fetch: (url: string, init: RequestInit) =>
        new Promise<Response>((resolve) =>
          pending.push({ url, signal: init.signal, ok: () => resolve(new Response("body")) }),
        ),
      timer: () => () => {},
    },
  });
  const core = new PageCore(env);
  const stop = new SharedArrayBuffer(STOP_SIGNAL.BYTES);
  const window = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: stop, answerWindow: window },
    PAGE,
    "http://127.0.0.1:8400/ui/",
    { mode: "many", webAccess: ["https://api.github.com/"] },
  );
  const asked = (id: number, url: string): AskMessage => ({
    version: PROTOCOL_VERSION,
    kind: "ask",
    id,
    from: { plugin: null },
    request: ask(url),
  });
  core.receive(asked(1, "https://api.github.com/a"));
  core.receive({ version: PROTOCOL_VERSION, kind: "paused", ask: 1 });
  assert.equal(core.view.dialog, null);
  assert.equal(pending[0]?.url, "https://api.github.com/a");
  pending[0]?.ok();
  await settle();
  await settle();
  const piece = takePiece(window);
  assert.equal(piece?.ask, 1);
  const r = readWebAnswer(decodeAnswer(piece?.bytes ?? new Uint8Array()));
  assert.ok(r?.ok);
  assert.equal(t(r.body), "body");
  core.receive({ version: PROTOCOL_VERSION, kind: "resumed", ask: 1, status: "answered" });

  core.receive(asked(2, "https://api.github.com/slow"));
  core.receive({ version: PROTOCOL_VERSION, kind: "paused", ask: 2 });
  Atomics.store(new Int32Array(stop), STOP_SIGNAL.RUNNING, 7);
  core.stop(false);
  assert.equal(pending[1]?.signal?.aborted, true);
  assert.equal(takePiece(window)?.status, "stopped");

  core.receive(asked(3, "https://elsewhere.example/"));
  const refused = readWebAnswer(decodeAnswer(takePiece(window)?.bytes ?? new Uint8Array()));
  assert.equal(
    message(refused ?? undefined),
    "web access to https://elsewhere.example/ is not allowed by this WebMUSH host",
  );
  assert.equal(pending.length, 2);
});

test("the requester uses only entries that are HTTPS prefixes", () => {
  const kept = [
    "https://raw.githubusercontent.com/owner/repo/",
    "HTTPS://Example.ORG",
    "http://insecure.example/",
    "https://user@example.org/",
    "https://example.org/a?",
    "https://example.org/a#",
    "ftp://example.org/",
    "example.org/",
    "",
  ].flatMap((e) => webPrefix(e) ?? []);
  assert.deepEqual(kept, ["https://raw.githubusercontent.com/owner/repo/", "https://example.org/"]);
});
