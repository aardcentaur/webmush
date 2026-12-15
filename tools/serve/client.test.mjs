// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { firstConfig, listenAddress, targetAddress, targetNames } from "./client.mjs";

const example = readFileSync(
  new URL("../../proxy/webmush-proxy.example.toml", import.meta.url),
  "utf8",
);

test("the listen address is read from the configuration, with the proxy's default", () => {
  assert.equal(listenAddress('listen = "127.0.0.1:9000"\n'), "127.0.0.1:9000");
  assert.equal(listenAddress("# nothing here\n"), "127.0.0.1:8740");
  assert.equal(listenAddress('# listen = "1.2.3.4:1"\nlisten="127.0.0.1:8741"'), "127.0.0.1:8741");
});

test("the first configuration allows the page's own origin and keeps the rest", () => {
  const made = firstConfig(example);
  const origin = `http://${listenAddress(example)}`;
  assert.match(
    made,
    new RegExp(`^allowed_origins = \\["${origin.replace(/[.]/g, "\\.")}"\\]$`, "m"),
  );
  assert.equal(made.split("\n").length, example.split("\n").length);
  assert.deepEqual(targetNames(made), targetNames(example));
});

test("target names are the configuration's [targets.name] sections", () => {
  assert.deepEqual(targetNames('[targets.one]\naddress = "a:1"\n[targets.two-b]\n'), [
    "one",
    "two-b",
  ]);
  assert.deepEqual(targetNames("# [targets.no]\n"), []);
  assert.ok(targetNames(example).length >= 1);
});

test("a target's address is read from its own section only", () => {
  const text =
    '[targets.other]\naddress = "a.example:1"\n\n[targets.mud]\ntitle = "M"\n' +
    'address = "b.example:4000"\n[client]\naddress = "c.example:2"\n';
  assert.equal(targetAddress(text, "mud"), "b.example:4000");
  assert.equal(targetAddress(text, "other"), "a.example:1");
  assert.equal(targetAddress(text, "none"), null);
  assert.equal(targetAddress('# [targets.mud]\naddress = "x:1"\n', "mud"), null);
});
