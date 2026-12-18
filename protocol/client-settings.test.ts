// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Reading the server's settings for this client: only an answer that fits,
// or "no such endpoint", is definite; everything else is asked for again.

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettings, readSettings, retryDelayMs, sameSettings } from "./client-settings.ts";

const MANY = { mode: "many", webAccess: [] } as const;

const SINGLE = {
  mode: "single",
  target: "examplemud",
  world: "worlds\\Example.mcl",
  title: "Example MUD",
  knownSites: ["mud.example.invalid"],
  skipPlugins: ["Some_Plugin.xml"],
  maskTypingDefault: true,
  webAccess: [],
};

test("a 200 with settings that fit is definite, single or many", () => {
  assert.deepEqual(readSettings({ status: 200, body: JSON.stringify(SINGLE) }), {
    definite: true,
    settings: SINGLE,
  });
  const many = { mode: "many", target: null, world: null, title: null, knownSites: [] };
  assert.deepEqual(
    readSettings({ status: 200, body: JSON.stringify({ ...many, skipPlugins: [] }) }),
    {
      definite: true,
      settings: { mode: "many", webAccess: [] },
    },
  );
  // A missing or null title is the target; empty names are dropped from the lists.
  const bare = parseSettings({ ...SINGLE, title: null, knownSites: ["", "x"], skipPlugins: [] });
  assert.deepEqual(bare, { ...SINGLE, title: "examplemud", knownSites: ["x"], skipPlugins: [] });
});

test("the masking default is false when absent, and must be true or false", () => {
  const { maskTypingDefault: _, ...without } = SINGLE;
  assert.deepEqual(parseSettings(without), { ...SINGLE, maskTypingDefault: false });
  assert.deepEqual(parseSettings({ ...SINGLE, maskTypingDefault: false }), {
    ...SINGLE,
    maskTypingDefault: false,
  });
  // Many has none, whatever the answer carries.
  assert.deepEqual(parseSettings({ mode: "many", maskTypingDefault: true }), {
    mode: "many",
    webAccess: [],
  });
  for (const v of [null, "true", 1, 0, []]) {
    assert.match(String(parseSettings({ ...SINGLE, maskTypingDefault: v })), /maskTypingDefault/);
  }
});

test("web access: absent is none; entries are kept for the page to judge", () => {
  const { webAccess: _, ...without } = SINGLE;
  assert.deepEqual(parseSettings(without), SINGLE);
  assert.deepEqual(parseSettings({ mode: "many" }), MANY);
  const list = [
    "https://raw.githubusercontent.com/owner/repo/",
    "HTTPS://Example.ORG",
    "https://api.example.org:8443/v1/exact",
    "http://insecure.example/",
    "https://user:pw@example.org/",
    "https://user@example.org/",
    "https://example.org/a?q=1",
    "https://example.org/a?",
    "https://example.org/a#frag",
    "https://example.org/a#",
    "ftp://example.org/",
    "example.org/",
    "https://",
    "",
    "https://example.org/",
  ];
  const kept = list;
  assert.deepEqual(parseSettings({ mode: "many", webAccess: list }), {
    mode: "many",
    webAccess: kept,
  });
  assert.deepEqual(parseSettings({ ...SINGLE, webAccess: list }), { ...SINGLE, webAccess: kept });
  const answer = readSettings({
    status: 200,
    body: JSON.stringify({ mode: "many", webAccess: list }),
  });
  assert.deepEqual(answer, { definite: true, settings: { mode: "many", webAccess: kept } });
});

test("web access that is not a list of strings is an answer that does not fit", () => {
  for (const webAccess of [
    null,
    "https://example.org/",
    1,
    {},
    [1],
    ["https://example.org/", null],
  ]) {
    for (const base of [{ mode: "many" }, SINGLE]) {
      const answer = readSettings({
        status: 200,
        body: JSON.stringify({ ...base, webAccess }),
      });
      assert.equal(answer.definite, false, JSON.stringify(webAccess));
      assert.match(answer.definite ? "" : answer.reason, /does not fit: webAccess/);
    }
  }
});

test("a 404 is a server with no settings: any number of worlds", () => {
  assert.deepEqual(readSettings({ status: 404, body: "<html>Not Found</html>" }), {
    definite: true,
    settings: { mode: "many", webAccess: [] },
  });
});

test("anything else is not an answer, and never counts as many", () => {
  for (const [response, why] of [
    [{ error: "TypeError: Failed to fetch" }, /could not be reached/],
    [{ error: "no answer in 5000 ms" }, /no answer in 5000 ms/],
    [{ status: 500, body: JSON.stringify(SINGLE) }, /status 500/],
    [{ status: 503, body: "" }, /status 503/],
    [{ status: 403, body: "" }, /status 403/],
    [{ status: 204, body: "" }, /status 204/],
    [{ status: 200, body: "<!DOCTYPE html><html></html>" }, /not JSON/],
    [{ status: 200, body: "" }, /not JSON/],
    [{ status: 200, body: "null" }, /not a JSON object/],
    [{ status: 200, body: "[1]" }, /not a JSON object/],
    [{ status: 200, body: "{}" }, /mode undefined/],
    [{ status: 200, body: '{"mode":"Single"}' }, /mode "Single"/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, target: "" }) }, /no target/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, world: null }) }, /no world file/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, title: 3 }) }, /title/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, skipPlugins: "x.xml" }) }, /skipPlugins/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, skipPlugins: [1] }) }, /skipPlugins/],
    [{ status: 200, body: JSON.stringify({ ...SINGLE, knownSites: null }) }, /knownSites/],
    [
      { status: 200, body: JSON.stringify({ ...SINGLE, maskTypingDefault: "yes" }) },
      /maskTypingDefault is not true or false/,
    ],
  ] as const) {
    const answer = readSettings(response);
    assert.equal(answer.definite, false, JSON.stringify(response));
    assert.match(answer.definite ? "" : answer.reason, why);
  }
});

test("asking again waits longer each time, up to half a minute", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 50].map(retryDelayMs),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000],
  );
});

test("two readings are the same client when target, world and plugins left out agree", () => {
  const a = parseSettings(SINGLE);
  assert.ok(typeof a !== "string");
  assert.ok(
    sameSettings(a, { ...SINGLE, world: "WORLDS\\example.mcl", title: "Other" } as typeof a),
  );
  // The masking default is the page's alone.
  assert.ok(sameSettings(a, { ...SINGLE, maskTypingDefault: false } as typeof a));
  // Nor does the web access list.
  assert.ok(sameSettings(a, { ...SINGLE, webAccess: ["https://example.org/"] } as typeof a));
  assert.ok(sameSettings(MANY, { mode: "many", webAccess: ["https://example.org/"] }));
  assert.ok(!sameSettings(a, MANY));
  assert.ok(!sameSettings(a, { ...SINGLE, target: "othermud" } as typeof a));
  assert.ok(sameSettings(MANY, MANY));
});
