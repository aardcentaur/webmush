// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's entry point. The worker's address is read from the page's
// `<meta name="webmush-worker">`, relative to the page, so the same code
// starts the engine wherever the page says it is.
// `<meta name="webmush-targets">` says where the proxy lists its MUDs,
// `<meta name="webmush-client">` where the server says how this client is set
// up (for any number of worlds, or for one MUD), and `<meta
// name="webmush-root">` where the client's root is (the About box's files).
// `<meta name="webmush-storage">` says how the engine reaches its files
// (fileworker.ts); the build writes it.
// A development page with `<meta name="webmush-platform-query">` names a
// parameter of its address (`?platform=mac`, `?platform=windows`) that sets
// which platform's keys the page uses, so both can be seen in one browser.

import type { BootOptions } from "./app.ts";
import { boot } from "./app.ts";
import { storageMode } from "./fileworker.ts";
import { forcePlatform, platformNamed } from "./platform.ts";

const metaContent = (name: string): string =>
  document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? "";

const root = document.getElementById("webmush");
const meta = document.querySelector<HTMLMetaElement>('meta[name="webmush-worker"]');
if (root === null || meta === null || meta.content === "") {
  document.body.textContent = "This page is incomplete: it does not say where the engine is.";
} else {
  const platformQuery = metaContent("webmush-platform-query");
  if (platformQuery !== "") {
    const forced = platformNamed(new URLSearchParams(location.search).get(platformQuery));
    if (forced !== null) forcePlatform(forced);
  }
  const options: { -readonly [K in keyof BootOptions]: BootOptions[K] } = {};
  // `?scrollback=N` keeps N lines of output instead of the default.
  const scrollback = Number(new URLSearchParams(location.search).get("scrollback"));
  if (Number.isInteger(scrollback) && scrollback > 0) options.scrollback = scrollback;
  const targets = metaContent("webmush-targets");
  if (targets !== "") options.targetsUrl = new URL(targets, location.href);
  const client = metaContent("webmush-client");
  if (client !== "") options.clientUrl = new URL(client, location.href);
  const rootPath = metaContent("webmush-root");
  if (rootPath !== "") options.rootUrl = new URL(rootPath, location.href);
  options.storage = storageMode(metaContent("webmush-storage"));
  const page = boot(root, new URL(meta.content, location.href), options);
  (globalThis as { webmush?: unknown }).webmush = page;
}
