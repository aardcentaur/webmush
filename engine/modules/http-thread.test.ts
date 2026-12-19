// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WebAsk } from "../../protocol/ask.ts";
import type { WebResult } from "../../protocol/web.ts";
import { bytes, text } from "../script/bytes.ts";
import { type TestWorld, testWorld } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { INTERRUPTED_ERROR } from "./threads.ts";
import { type ThreadPage, withThreads } from "./thread-testing.test.ts";

async function inWorld(
  web: (ask: WebAsk) => WebResult | null,
  body: (w: TestWorld, page: ThreadPage) => Promise<void>,
): Promise<void> {
  await withThreads(
    async (page) => {
      const w = await testWorld({ setup: { modules: PRODUCTION_MODULES, threads: page.manager } });
      await body(w, page);
    },
    { web },
  );
}

async function until(ready: () => boolean, what: string, ms = 10000): Promise<void> {
  const end = performance.now() + ms;
  while (!ready()) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const answer = (ask: WebAsk): WebResult =>
  new URL(ask.url).href.startsWith("https://api.github.com/")
    ? {
        ok: true,
        status: 200,
        statusLine: bytes("HTTP/1.1 200 OK"),
        headers: [[bytes("content-type"), bytes("text/plain")]],
        body: bytes(
          `${ask.method} ${new URL(ask.url).href} ${ask.body === null ? "-" : text(ask.body)}`,
        ),
      }
    : { ok: false, message: bytes("web access to that site is not allowed by this WebMUSH host") };

const values = (w: TestWorld, lua: string): unknown[] =>
  w.lua(null, lua).map((v) => (v instanceof Uint8Array ? text(v) : v));

test("a thread's ssl.https and socket.http requests are answered by the page", async () => {
  await inWorld(answer, async (w, page) => {
    w.lua(
      null,
      `th = require("llthreads2").new([[
        local https = require "ssl.https"
        local http = require "socket.http"
        local b, c, h, s = https.request("https://api.github.com/x")
        local t = {}
        local one, c2 = https.request{
          url = "https://api.github.com/post", method = "POST",
          source = function () if t.done then return nil end t.done = true return "a=1" end,
          sink = function (chunk) if chunk then t[#t + 1] = chunk end return 1 end,
          headers = { ["content-length"] = "3" },
        }
        local nb, err = http.request("http://elsewhere.example/")
        return b, c, h["content-type"], s, one, c2, table.concat(t), nb, err
      ]]):start()`,
    );
    await until(() => values(w, "return th:alive()")[0] === false, "the thread to finish");
    assert.deepEqual(values(w, "return th:join()"), [
      true,
      "GET https://api.github.com/x -",
      200,
      "text/plain",
      "HTTP/1.1 200 OK",
      1,
      200,
      "POST https://api.github.com/post a=1",
      null,
      "web access to that site is not allowed by this WebMUSH host",
    ]);
    const asks = page.posted.filter((m) => m.kind === "ask");
    assert.equal(asks.length, 3);
    assert.ok(page.posted.every((m) => m.kind !== "resumed" || m.status === "answered"));
  });
});

test("interrupting a thread that waits for a request ends it with llthreads2's error", async () => {
  await inWorld(
    () => null,
    async (w, page) => {
      w.lua(
        null,
        `th = require("llthreads2").new([[
          return require("ssl.https").request("https://api.github.com/slow")
        ]]):start()`,
      );
      await until(() => page.posted.some((m) => m.kind === "ask"), "the thread's ask");
      w.lua(null, "th:interrupt()");
      await until(() => values(w, "return th:alive()")[0] === false, "the thread to end");
      const [ok, message] = values(w, "return th:join()");
      assert.equal(ok, false);
      assert.match(String(message), new RegExp(INTERRUPTED_ERROR));
      await until(
        () => page.posted.some((m) => m.kind === "resumed" && m.status === "stopped"),
        "the thread's resumed message",
      );
    },
  );
});
