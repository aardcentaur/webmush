// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which column of the limits table (limits.ts) this worker takes, from the
// browser's own description of itself. Fixed, not measured: Safari's depth
// at which the stack runs out varies from one load to the next, so a
// measurement at start-up could not be trusted.

import type { VmEngineColumn } from "../api/vm.ts";

export interface DetectedEngine {
  readonly column: VmEngineColumn;
  readonly detected: VmEngineColumn | "node";
}

/**
 * - Every browser on iPhone, iPad and iPod (WebKit underneath, whatever the
 *   name: CriOS, FxiOS, EdgiOS) takes `other`.
 * - Firefox (`Firefox/<n>`), on desktop or Android, takes `firefox`.
 * - Chrome, Edge, Opera and other Chromium browsers (`Chrome/<n>` or
 *   `Chromium/<n>`), on desktop or Android, take `chromium`.
 * - Node.js (`Node.js/<n>`, Node's `navigator.userAgent`) takes `chromium`:
 *   it runs V8. This is the test environment, not a browser.
 * - Everything else, Safari included, takes `other`.
 */
export function detectEngine(userAgent: string): DetectedEngine {
  if (/\b(iPhone|iPad|iPod)\b/.test(userAgent)) return { column: "other", detected: "other" };
  if (/^Node\.js\//.test(userAgent)) return { column: "chromium", detected: "node" };
  if (/\bFirefox\/\d/.test(userAgent)) return { column: "firefox", detected: "firefox" };
  if (/\b(Chrome|Chromium)\/\d/.test(userAgent)) {
    return { column: "chromium", detected: "chromium" };
  }
  return { column: "other", detected: "other" };
}

/** The worker's own description of itself, or "" if it has none. */
export function ownUserAgent(): string {
  const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator;
  return typeof nav?.userAgent === "string" ? nav.userAgent : "";
}
