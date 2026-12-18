// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWebAccess, proxyConfig } from "./serve.mjs";

test("the proxy's configuration names the results receiver's origin and an empty web access list", () => {
  assert.equal(
    proxyConfig(8500, 8501, 8502),
    [
      'listen = "127.0.0.1:8500"',
      "ping_interval = 5",
      "ping_timeout = 20",
      "web_access = []",
      'dev_connect_src = ["http://127.0.0.1:8502"]',
      "",
      "[targets.skeleton]",
      'address = "127.0.0.1:8501"',
      'title = "Skeleton MUD"',
      "",
    ].join("\n"),
  );
});

test("the web access list is written as the proxy reads it", () => {
  const text = proxyConfig(8500, 8501, 8502, [
    "https://raw.githubusercontent.com/",
    "https://api.github.com/",
  ]);
  assert.ok(
    text.includes(
      'web_access = ["https://raw.githubusercontent.com/", "https://api.github.com/"]\n',
    ),
  );
  assert.ok(text.indexOf("web_access") < text.indexOf("[targets.skeleton]"));
});

test("--web-access takes URLs separated by spaces or commas", () => {
  assert.deepEqual(parseWebAccess("https://a.example/ https://b.example/"), [
    "https://a.example/",
    "https://b.example/",
  ]);
  assert.deepEqual(
    parseWebAccess(" https://a.example/,https://b.example/ ,\n https://c.example/"),
    ["https://a.example/", "https://b.example/", "https://c.example/"],
  );
  assert.deepEqual(parseWebAccess(""), []);
  assert.deepEqual(parseWebAccess(undefined), []);
});
