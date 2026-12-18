// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `socket.http` and `ssl.https` on a fake `host.web_request` that records
// every request table and answers from a script: both call forms, what is
// sent (URL, method, headers, body, timeout, redirect), what comes back, the
// refusals the modules make themselves, that neither module needs a Lua
// file, and, where the stock MUSHclient files exist, stock `ltn12.lua`'s
// sources and sinks through the request.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { text } from "../script/bytes.ts";
import { type WebResult, webAnswer } from "../../protocol/web.ts";
import { type TestWorld, testWorld } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";

const ROOT = new URL("../../", import.meta.url);
const STOCK = new URL("external/mushclient/lua/", ROOT);
const LTN12 = new URL("ltn12.lua", STOCK);
const SKIP_STOCK = fs.existsSync(LTN12)
  ? false
  : `stock ltn12.lua is not in ${STOCK.pathname}: the tests through it are skipped`;
if (SKIP_STOCK) console.log(SKIP_STOCK);

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  timeout: number;
  redirect: boolean;
}

interface Answer {
  body?: string;
  code?: number;
  headers?: Record<string, string>;
  status?: string;
  fail?: string;
}

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** Makes the world's scripted page answer each web ask from `answer`, recording it into `sent`. */
function answerWeb(w: TestWorld, sent: Sent[], answer: (r: Sent) => Answer): void {
  w.asker.ask = (request, from) => {
    w.asker.asked.push({ request, from, at: 0 });
    if (request.type !== "web") return { status: "cancelled" };
    const headers: Record<string, string> = {};
    for (const h of request.headers) headers[text(h.name)] = text(h.value);
    const r: Sent = {
      url: request.url,
      method: request.method,
      headers,
      body: request.body === null ? undefined : text(request.body),
      timeout: request.timeoutMs / 1000,
      redirect: request.redirect,
    };
    sent.push(r);
    const x = answer(r);
    const result: WebResult =
      x.fail !== undefined
        ? { ok: false, message: enc(x.fail) }
        : {
            ok: true,
            status: x.code ?? 200,
            statusLine: enc(x.status ?? "HTTP/1.1 200 OK"),
            headers: Object.entries(x.headers ?? {}).map(([k, v]) => [enc(k), enc(v)] as const),
            body: enc(x.body ?? ""),
          };
    return { status: "answered", value: webAnswer(result) };
  };
}

const SER = `
function ser(v)
  if type(v) ~= "table" then
    return type(v) == "string" and string.format("%q", v) or tostring(v)
  end
  local keys = {}
  for k in pairs(v) do keys[#keys + 1] = k end
  table.sort(keys, function (a, b) return tostring(a) < tostring(b) end)
  local out = {}
  for _, k in ipairs(keys) do out[#out + 1] = tostring(k) .. "=" .. ser(v[k]) end
  return "{" .. table.concat(out, ",") .. "}"
end
function step(src, snk)
  local chunk, e1 = src()
  local ret, e2 = snk(chunk, e1)
  if chunk and ret then return 1 else return nil, e1 or e2 end
end
function strsource(s) local done = false
  return function () if done then return nil end done = true return s end end
function chunks(...) local t = {...} local i = 0
  return function () i = i + 1 return t[i] end end
`;

async function setup(
  answer: (r: Sent) => Answer = () => ({ body: "ok" }),
  files: Record<string, string> = {},
) {
  const sent: Sent[] = [];
  const w = await testWorld({ files, setup: { modules: PRODUCTION_MODULES } });
  answerWeb(w, sent, answer);
  w.lua(null, SER);
  return { w, sent };
}

const DEFAULTS = {
  "user-agent": "LuaSocket 2.0.2",
  host: "www.example.com",
  connection: "close, TE",
  te: "trailers",
};

test("the string form of socket.http returns body, code, headers and status line", async () => {
  const { w, sent } = await setup(() => ({
    body: "hello",
    code: 201,
    headers: { "content-type": "text/plain" },
    status: "HTTP/1.1 201 Created",
  }));
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local b, c, h, s = http.request("http://www.example.com/page?x=1")
     return b, c, ser(h), s, select("#", http.request("http://www.example.com/"))`,
  );
  assert.deepEqual(r, ["hello", 201, '{content-type="text/plain"}', "HTTP/1.1 201 Created", 4]);
  assert.deepEqual(sent[0], {
    url: "http://www.example.com/page?x=1",
    method: "GET",
    headers: DEFAULTS,
    body: undefined,
    timeout: 60,
    redirect: true,
  });
});

test("the table form returns 1, code, headers and status line, the body going to the sink", async () => {
  const { w, sent } = await setup(() => ({ body: "payload", headers: { a: "b" } }));
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local t = {}
     local a, c, h, s = http.request {
       url = "http://www.example.com:8080/a/b",
       method = "PUT",
       headers = { ["X-Thing"] = "1", Accept = "*/*" },
       sink = function (chunk) if chunk then t[#t + 1] = chunk end return 1 end,
     }
     return a, c, ser(h), s, table.concat(t, "|")`,
  );
  assert.deepEqual(r, [1, 200, '{a="b"}', "HTTP/1.1 200 OK", "payload"]);
  assert.deepEqual(sent[0], {
    url: "http://www.example.com:8080/a/b",
    method: "PUT",
    headers: { ...DEFAULTS, "x-thing": "1", accept: "*/*" },
    body: undefined,
    timeout: 60,
    redirect: true,
  });
});

test("a string form with a body is a POST with content-length and a form content type", async () => {
  const { w, sent } = await setup();
  w.lua(
    null,
    `require("socket.http").request("http://www.example.com/post", "a=1&b=2")
     require("socket.http").request("http://www.example.com/empty", "")`,
  );
  assert.equal(sent[0]?.method, "POST");
  assert.equal(sent[0]?.body, "a=1&b=2");
  assert.deepEqual(sent[0]?.headers, {
    ...DEFAULTS,
    "content-length": "7",
    "content-type": "application/x-www-form-urlencoded",
  });
  assert.equal(sent[1]?.method, "POST");
  assert.equal(sent[1]?.body, "");
  assert.equal(sent[1]?.headers["content-length"], "0");
});

test("a source is pumped whole, chunk by chunk, through step", async () => {
  const { w, sent } = await setup(() => ({ body: "xyz" }));
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local steps, got = 0, {}
     local a, c = http.request {
       url = "http://www.example.com/up",
       method = "POST",
       source = chunks("ab", "cd", "e"),
       step = function (src, snk) steps = steps + 1 return step(src, snk) end,
       sink = function (chunk) got[#got + 1] = tostring(chunk) return 1 end,
     }
     return a, c, steps, table.concat(got, ",")`,
  );
  // four steps send (three chunks, then the end), two receive (body, then the end)
  assert.deepEqual(r, [1, 200, 6, "xyz,nil"]);
  assert.equal(sent[0]?.body, "abcde");
  assert.equal(sent[0]?.method, "POST");
  assert.equal(sent[0]?.headers["content-length"], undefined);
});

test("a source that fails ends the request with its message, before the host is asked", async () => {
  const { w, sent } = await setup();
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local n = 0
     return http.request { url = "http://www.example.com/",
       source = function () n = n + 1 if n == 1 then return "a" end return nil, "source broke" end }`,
  );
  assert.deepEqual(r, [null, "source broke"]);
  assert.equal(sent.length, 0);
});

test("a sink gets the whole body, then nil; an empty body is only the nil", async () => {
  let body = "whole body";
  const { w } = await setup(() => ({ body }));
  const run = () =>
    w.lua(
      null,
      `local log = {}
       require("socket.http").request { url = "http://www.example.com/",
         sink = function (chunk) log[#log + 1] = tostring(chunk) return 1 end }
       return table.concat(log, "|")`,
    )[0];
  assert.equal(run(), "whole body|nil");
  body = "";
  assert.equal(run(), "nil");
});

test("a sink that fails ends the request with its message; other errors propagate", async () => {
  const { w } = await setup();
  assert.deepEqual(
    w.lua(
      null,
      `return require("socket.http").request { url = "http://www.example.com/",
         sink = function () return nil, "sink full" end }`,
    ),
    [null, "sink full"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `local a, b = pcall(require("socket.http").request, { url = "http://www.example.com/",
         sink = function () error("sink bug", 0) end })
       local c, d = pcall(require("socket.http").request, nil)
       return a, b, c, type(d)`,
    ),
    [false, "sink bug", false, "string"],
  );
});

test("a HEAD, 204, 304 or 1xx answer never calls the sink", async () => {
  let code = 204;
  let method = "GET";
  const { w } = await setup(() => ({ body: "", code }));
  const run = () =>
    w.lua(
      null,
      `local called = 0
       local a, c = require("socket.http").request { url = "http://www.example.com/",
         method = "${method}", sink = function () called = called + 1 return 1 end }
       return a, c, called`,
    );
  assert.deepEqual(run(), [1, 204, 0]);
  code = 304;
  assert.deepEqual(run(), [1, 304, 0]);
  code = 150;
  assert.deepEqual(run(), [1, 150, 0]);
  code = 200;
  method = "HEAD";
  assert.deepEqual(run(), [1, 200, 0]);
  method = "GET";
  assert.deepEqual(run(), [1, 200, 1]);
});

test("Basic authorization comes from user and password, in the URL or as parts", async () => {
  const { w, sent } = await setup();
  w.lua(
    null,
    `local http = require "socket.http"
     http.request("http://user:pass@www.example.com:81/x")
     http.request { url = "http://www.example.com/", user = "bob", password = "pw" }
     http.request { url = "http://onlyuser@www.example.com/" }
     http.request { url = "http://u:p@www.example.com/", headers = { Authorization = "Bearer t" } }`,
  );
  assert.equal(sent[0]?.url, "http://www.example.com:81/x");
  assert.equal(sent[0]?.headers["authorization"], "Basic dXNlcjpwYXNz");
  assert.equal(sent[0]?.headers["host"], "www.example.com");
  assert.equal(sent[1]?.headers["authorization"], "Basic Ym9iOnB3");
  assert.equal(sent[2]?.headers["authorization"], undefined);
  assert.equal(sent[3]?.headers["authorization"], "Bearer t");
});

test("Base64 of the credentials pads as RFC 4648 does", async () => {
  const { w, sent } = await setup();
  w.lua(
    null,
    `local http = require "socket.http"
     for _, p in ipairs { "a", "ab", "abc", "abcd" } do
       http.request { url = "http://www.example.com/", user = "u", password = p }
     end
     http.request { url = "http://www.example.com/", user = "\\255\\254", password = "\\0" }`,
  );
  assert.deepEqual(
    sent.slice(0, 4).map((s) => s.headers["authorization"]),
    ["Basic dTph", "Basic dTphYg==", "Basic dTphYmM=", "Basic dTphYmNk"],
  );
  assert.equal(
    sent[4]?.headers["authorization"],
    Buffer.from("\xff\xfe:\0", "latin1").toString("base64").replace(/^/, "Basic "),
  );
});

test("URL parts: defaults, overrides, uri, and the requests LuaSocket refuses", async () => {
  const { w, sent } = await setup();
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local function try(t) local a, b = http.request(t) return a, b end
     try { url = "http://h.example" }
     try { url = "http://h.example:/x" }
     try { host = "p.example", port = 81, path = "/pp" }
     try { url = "http://a.example/b?c=1", host = "o.example", path = "/z y", query = "k=v", params = "p" }
     try { url = "http://h.example/a b/c%20d;p?q=1#frag" }
     try { url = "http://h.example/a", uri = "/raw?x" }
     try { url = "http://h.example/a", uri = "raw" }
     try { url = "http://h.example/a", scheme = "https" }
     try { url = "https://h.example/a" }
     try { url = "ftp://h.example/a" }
     try { url = "http://h.example/a", headers = { ["User-Agent"] = "Mine", ["Content-Length"] = 5 } }
     local e1, m1 = http.request { url = "/x" }
     local e2, m2 = http.request {}
     local e3, m3 = http.request ""
     local e4, m4 = http.request { host = "h.example" }
     return m1, m2, m3, m4`,
  );
  assert.deepEqual(r, [
    "invalid host ''",
    "invalid host 'nil'",
    "invalid host 'nil'",
    "invalid path 'nil'",
  ]);
  assert.deepEqual(
    sent.map((s) => s.url),
    [
      "http://h.example/",
      "http://h.example/x",
      "http://p.example:81/pp",
      "http://o.example/z%20y;p?k=v",
      "http://h.example/a%20b/c%20d;p?q=1#frag",
      "http://h.example/raw?x",
      "http://h.example/raw",
      "https://h.example/a",
      "https://h.example/a",
      "http://h.example/a",
      "http://h.example/a",
    ],
  );
  assert.equal(sent[10]?.headers["user-agent"], "Mine");
  assert.equal(sent[10]?.headers["content-length"], "5");
  assert.equal(sent[2]?.headers["host"], "p.example");
});

test("TIMEOUT and USERAGENT are read at the time of the request; socket.http ignores a timeout field", async () => {
  const { w, sent } = await setup();
  w.lua(
    null,
    `local http = require "socket.http"
     http.request("http://www.example.com/")
     http.TIMEOUT = 5
     http.USERAGENT = "Custom/1"
     http.request("http://www.example.com/")
     http.request { url = "http://www.example.com/", timeout = 99 }`,
  );
  assert.deepEqual(
    sent.map((s) => [s.timeout, s.headers["user-agent"]]),
    [
      [60, "LuaSocket 2.0.2"],
      [5, "Custom/1"],
      [5, "Custom/1"],
    ],
  );
});

test("redirect is false only when the script says false", async () => {
  const { w, sent } = await setup();
  w.lua(
    null,
    `local http = require "socket.http"
     http.request { url = "http://www.example.com/" }
     http.request { url = "http://www.example.com/", redirect = false }
     http.request { url = "http://www.example.com/", redirect = true }`,
  );
  assert.deepEqual(
    sent.map((s) => s.redirect),
    [true, false, true],
  );
});

test("proxy and create are refused without asking the host", async () => {
  const { w, sent } = await setup();
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local a, b = http.request { url = "http://www.example.com/", proxy = "http://p.example:3128" }
     local c, d = http.request { url = "http://www.example.com/", create = function () end }
     http.PROXY = "http://p.example"
     local e, f = http.request "http://www.example.com/"
     http.PROXY = nil
     local g = http.request "http://www.example.com/"
     return a, b, c, d, e, f, g ~= nil`,
  );
  assert.deepEqual(r, [
    null,
    "proxy not supported",
    null,
    "create function not permitted",
    null,
    "proxy not supported",
    true,
  ]);
  assert.equal(sent.length, 1);
});

test("a failure of the host comes back as nil and its message, unchanged", async () => {
  const { w } = await setup(() => ({ fail: "host not allowed: www.example.com" }));
  assert.deepEqual(
    w.lua(
      null,
      `local http = require "socket.http"
       local called = false
       local a, b, c, d = http.request("http://www.example.com/")
       local e, f, g = http.request { url = "http://www.example.com/", sink = function () called = true end }
       return a, b, c, d, e, f, g, called`,
    ),
    [
      null,
      "host not allowed: www.example.com",
      null,
      null,
      null,
      "host not allowed: www.example.com",
      null,
      false,
    ],
  );
});

test("socket.http is a module as module() makes one, and open is not built", async () => {
  const { w } = await setup();
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local keys = {}
     for k in pairs(http) do keys[#keys + 1] = k end
     table.sort(keys)
     local ok, e = pcall(http.open, "www.example.com", 80)
     return table.concat(keys, " "), socket.http == http, package.loaded["socket.http"] == http,
       http._NAME, http._PACKAGE, http._M == http, http.PORT, http.TIMEOUT, http.USERAGENT,
       http.PROXY, ok, e`,
  );
  assert.deepEqual(r.slice(0, 11), [
    "PORT TIMEOUT USERAGENT _M _NAME _PACKAGE open request",
    true,
    true,
    "socket.http",
    "socket.",
    true,
    80,
    60,
    "LuaSocket 2.0.2",
    null,
    false,
  ]);
  assert.match(String(r[11]), /socket\.http\.open is not implemented in WebMUSH yet$/);
});

test("ssl.https: string form goes to https on port 443 and returns the four results", async () => {
  const { w, sent } = await setup(() => ({ body: "secure", headers: { server: "x" } }));
  const r = w.lua(
    null,
    `local https = require "ssl.https"
     local b, c, h, s = https.request("https://www.example.com/a b?q=1")
     local b2, c2 = https.request("http://www.example.com:8443/x")
     return b, c, ser(h), s, https.PORT, https._VERSION, https._COPYRIGHT, b2, c2, socket.http ~= nil`,
  );
  assert.deepEqual(r, [
    "secure",
    200,
    '{server="x"}',
    "HTTP/1.1 200 OK",
    443,
    "0.7",
    "LuaSec 0.7alpha - Copyright (C) 2009-2017 PUC-Rio",
    "secure",
    200,
    true,
  ]);
  assert.deepEqual(
    sent.map((s) => s.url),
    ["https://www.example.com:443/a%20b?q=1", "https://www.example.com:8443/x"],
  );
  assert.deepEqual(sent[0], {
    url: "https://www.example.com:443/a%20b?q=1",
    method: "GET",
    headers: { ...DEFAULTS },
    body: undefined,
    timeout: 60,
    redirect: true,
  });
});

test("ssl.https: a body is a POST; the table form takes source, sink, headers and credentials", async () => {
  const { w, sent } = await setup(() => ({ body: "R" }));
  const r = w.lua(
    null,
    `local https = require "ssl.https"
     local a = https.request("https://www.example.com/p", "k=v")
     local t = {}
     local one, code, h, s = https.request {
       url = "https://me:secret@www.example.com/up",
       method = "PUT",
       headers = { ["Content-Type"] = "text/plain" },
       source = chunks("12", "34"),
       sink = function (chunk) if chunk then t[#t + 1] = chunk end return 1 end,
     }
     return a, one, code, s, table.concat(t)`,
  );
  assert.deepEqual(r, ["R", 1, 200, "HTTP/1.1 200 OK", "R"]);
  assert.equal(sent[0]?.method, "POST");
  assert.equal(sent[0]?.body, "k=v");
  assert.equal(sent[0]?.headers["content-length"], "3");
  assert.equal(sent[0]?.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(sent[1]?.method, "PUT");
  assert.equal(sent[1]?.body, "1234");
  assert.equal(sent[1]?.url, "https://www.example.com:443/up");
  assert.equal(sent[1]?.headers["authorization"], "Basic bWU6c2VjcmV0");
  assert.equal(sent[1]?.headers["content-type"], "text/plain");
});

test("ssl.https: timeout is the request's, else socket.http's TIMEOUT; the caller's table gets url and timeout", async () => {
  const { w, sent } = await setup();
  const r = w.lua(
    null,
    `local https = require "ssl.https"
     local http = require "socket.http"
     local t = { url = "https://www.example.com/x" }
     https.request(t)
     http.TIMEOUT = 7
     https.request { url = "https://www.example.com/y" }
     https.request { url = "https://www.example.com/z", timeout = 3 }
     return t.url, t.timeout`,
  );
  assert.deepEqual(r, ["https://www.example.com:443/x", 60]);
  assert.deepEqual(
    sent.map((s) => s.timeout),
    [60, 7, 3],
  );
});

test("ssl.https: redirect, create and proxy are refused as LuaSec's file refuses them", async () => {
  const { w, sent } = await setup();
  const r = w.lua(
    null,
    `local https = require "ssl.https"
     local http = require "socket.http"
     local a, b = https.request { url = "https://www.example.com/", redirect = true }
     local c, d = https.request { url = "https://www.example.com/", create = function () end }
     local e, f = https.request { url = "https://www.example.com/", proxy = "http://p" }
     http.PROXY = "http://p"
     local g, h = https.request "https://www.example.com/"
     http.PROXY = nil
     https.request { url = "https://www.example.com/", redirect = false }
     return a, b, c, d, e, f, g, h`,
  );
  assert.deepEqual(r, [
    null,
    "redirect not supported",
    null,
    "create function not permitted",
    null,
    "proxy not supported",
    null,
    "proxy not supported",
  ]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.redirect, false);
});

test("ssl.https: failures come back as nil and the message; sink and source failures too", async () => {
  let fail: string | undefined = "no route";
  const { w } = await setup(() => (fail === undefined ? { body: "b" } : { fail }));
  assert.deepEqual(
    w.lua(
      null,
      `local https = require "ssl.https"
       local a, b, c, d = https.request("https://www.example.com/")
       local e, f = https.request { url = "https://www.example.com/" }
       return a, b, c, d, e, f`,
    ),
    [null, "no route", null, null, null, "no route"],
  );
  fail = undefined;
  assert.deepEqual(
    w.lua(
      null,
      `local https = require "ssl.https"
       local a, b = https.request { url = "https://www.example.com/", sink = function () return nil, "full" end }
       local c, d = https.request { url = "https://www.example.com/", source = function () return nil, "dry" end }
       local ok, e = pcall(https.request, { })
       return a, b, c, d, ok`,
    ),
    [null, "full", null, "dry", false],
  );
});

test("ssl.https.tcp is not built", async () => {
  const { w } = await setup();
  const r = w.lua(
    null,
    `local https = require "ssl.https"
     local keys = {}
     for k in pairs(https) do keys[#keys + 1] = k end
     table.sort(keys)
     local ok, e = pcall(https.tcp)
     return table.concat(keys, " "), ok, e`,
  );
  assert.equal(r[0], "PORT _COPYRIGHT _VERSION request tcp");
  assert.equal(r[1], false);
  assert.match(String(r[2]), /ssl\.https\.tcp is not implemented in WebMUSH yet$/);
});

test("with no Lua files, both modules run on built-in modules alone", async () => {
  const { w, sent } = await setup(() => ({ body: "ok" }), {});
  const r = w.lua(
    null,
    `local searched = {}
     for i = 2, #package.loaders do
       package.loaders[i] = function (n) searched[#searched + 1] = n return "\\n\\tno file " .. n end
     end
     local before = {}
     for k in pairs(package.loaded) do before[k] = true end
     local https = require "ssl.https"
     local http = require "socket.http"
     local a = http.request("http://www.example.com/", "x=1")
     local b = https.request { url = "https://www.example.com/", source = chunks("q"), sink = function () return 1 end }
     local added = {}
     for k in pairs(package.loaded) do if not before[k] then added[#added + 1] = k end end
     table.sort(added)
     return table.concat(searched, " "), table.concat(added, " "), a, b, package.loaded.ltn12, package.loaded["socket.url"],
       package.loaded.mime, package.loaded.socket == package.loaded["socket.core"]`,
  );
  assert.deepEqual(r.slice(0, 6), [
    "mime mime mime",
    "mime mime.core socket socket.core socket.http ssl.https",
    "ok",
    1,
    null,
    null,
  ]);
  assert.equal(r[7], true);
  assert.equal(sent.length, 2);
});

test("with no Lua files, requiring both adds the globals mime and socket", async () => {
  const { w } = await setup();
  assert.equal(
    w.lua(
      null,
      `local before = {} for k in pairs(_G) do before[k] = true end
       require "ssl.https"
       local t = {} for k in pairs(_G) do if not before[k] then t[#t + 1] = k end end
       table.sort(t) return table.concat(t, " ")`,
    )[0],
    "mime socket",
  );
});

test("stock ltn12's sources, sinks and pump run through the request", {
  skip: SKIP_STOCK,
}, async () => {
  const { w, sent } = await setup((r) => ({ body: `echo:${r.body ?? ""}` }), {
    "lua\\ltn12.lua": fs.readFileSync(LTN12, "latin1"),
  });
  const r = w.lua(
    null,
    `local http = require "socket.http"
     local https = require "ssl.https"
     local ltn12 = require "ltn12"
     local t = {}
     local one, code = http.request { url = "http://www.example.com/", method = "POST",
       source = ltn12.source.string(("x"):rep(5000)), sink = ltn12.sink.table(t) }
     local written = {}
     local handle = { write = function (self, c) written[#written + 1] = c return self end,
       close = function () written.closed = true end }
     local two = http.request { url = "http://www.example.com/", sink = ltn12.sink.file(handle) }
     local lines = { "one", "two" }
     local reads = 0
     local reader = { read = function (self, n) reads = reads + 1 return table.remove(lines, 1) end,
       close = function () end }
     local three = https.request { url = "https://www.example.com/", method = "POST",
       source = ltn12.source.file(reader), sink = ltn12.sink.null() }
     local four, ec = http.request { url = "http://www.example.com/", sink = ltn12.sink.error("sink refused") }
     local five, e5 = http.request { url = "http://www.example.com/", source = ltn12.source.error("no file") }
     local st = {}
     local six = http.request { url = "http://www.example.com/", source = ltn12.source.cat(
       ltn12.source.string("A"), ltn12.source.string("B")), sink = ltn12.sink.table(st) }
     return one, code, #table.concat(t), table.concat(written), written.closed, two, three,
       four, ec, five, e5, six, table.concat(st)`,
  );
  assert.deepEqual(r, [
    1,
    200,
    5005,
    "echo:",
    true,
    1,
    1,
    null,
    "sink refused",
    null,
    "no file",
    1,
    "echo:AB",
  ]);
  assert.equal(sent[0]?.body?.length, 5000);
  assert.equal(sent[2]?.body, "onetwo");
});
