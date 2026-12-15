// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The rule for addresses a script or a link may open.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openableUrl } from "./openable.ts";

test("web and mail addresses are openable, in any case", () => {
  for (const url of [
    "http://example.invalid/",
    "https://example.invalid/a?b=c#d",
    "HTTP://EXAMPLE.INVALID",
    "HtTpS://example.invalid",
    "mailto:someone@example.invalid",
    "MAILTO:someone@example.invalid",
    "http://example.invalid/a\\b",
  ])
    assert.equal(openableUrl(url), true, url);
});

test("other schemes are refused", () => {
  for (const url of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>1</script>",
    "file:///etc/passwd",
    "blob:https://example.invalid/x",
    "vscode://file/x",
    "ms-settings:",
    "ftp://example.invalid/",
    "httpx://example.invalid/",
    "http:example.invalid",
    "https:\\\\example.invalid",
    "//example.invalid/",
    "example.invalid",
    "",
  ])
    assert.equal(openableUrl(url), false, url);
});

test("leading or trailing spaces and control characters are refused", () => {
  for (const url of [
    " http://example.invalid/",
    "\x00http://example.invalid/",
    "\x1fhttps://example.invalid/",
    "http://example.invalid/ ",
    "http://example.invalid/\x00",
    "\x7fhttp://example.invalid/",
    " javascript:alert(1)",
    "\x01javascript:alert(1)",
  ])
    assert.equal(openableUrl(url), false, JSON.stringify(url));
});

test("tabs and line breaks inside the scheme or anywhere else are refused", () => {
  // The browser removes these before parsing, so "ht\ttp://" would be http
  // and "java\tscript:" would be a script; neither is accepted as text.
  for (const url of [
    "ht\ttp://example.invalid/",
    "http\t://example.invalid/",
    "https:/\n/example.invalid/",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "java\rscript:alert(1)",
    "http://example.invalid/\tx",
    "mailto:a@example.invalid\r\nBcc:b@example.invalid",
    "http://exa mple.invalid/",
  ])
    assert.equal(openableUrl(url), false, JSON.stringify(url));
});
