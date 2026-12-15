// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The attributes of a link in the output: only an address the shared rule
// allows gets anything the browser can follow.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinkAction } from "../protocol/lines.ts";
import { browserMayFollow, linkAttributes } from "./link-element.ts";
import type { SegmentLink } from "./output.ts";

function link(type: LinkAction, text: string, hint = ""): SegmentLink {
  return { type, action: new TextEncoder().encode(text), text, hint, noteLine: false };
}

test("an allowed address gets its href, a new tab, no opener and no referrer", () => {
  const a = linkAttributes(link("url", "https://example.invalid/x"));
  assert.deepEqual(a, {
    href: "https://example.invalid/x",
    target: "_blank",
    rel: "noopener noreferrer",
    referrerpolicy: "no-referrer",
    title: "https://example.invalid/x",
  });
  assert.equal(browserMayFollow(link("url", "mailto:a@example.invalid")), true);
});

test("a refused address gets no href and nothing else the browser could follow", () => {
  for (const text of [
    "javascript:alert(1)",
    "vscode://file/x",
    "file:///c:/x",
    "data:text/html,x",
    " http://example.invalid/",
    "ht\ttp://example.invalid/",
  ]) {
    const a = linkAttributes(link("url", text));
    assert.equal("href" in a, false, text);
    assert.equal("target" in a, false, text);
    assert.equal(a["role"], "link");
    assert.equal(a["tabindex"], "0");
    assert.equal(a["title"], text, "the title is the text, shown and never followed");
    assert.equal(browserMayFollow(link("url", text)), false, text);
  }
});

test("send and prompt links have no href, so a middle click opens nothing", () => {
  for (const type of ["send", "prompt"] as const) {
    const a = linkAttributes(link(type, "look", "Look around"));
    assert.equal("href" in a, false);
    assert.equal(a["title"], "Look around");
    assert.equal(browserMayFollow(link(type, "http://example.invalid/")), false);
  }
});
