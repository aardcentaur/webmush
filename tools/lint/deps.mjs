#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Lint rule: dependency direction.
//
//   protocol/          imports nothing outside protocol/
//   ui/                may import protocol/; never engine/
//   engine/            may import protocol/; never ui/
//   engine/api         shared interface types only:
//                      imports only engine/api and protocol/; every engine folder may import it
//   engine/vm-host     the bottom layer: imports no other engine folder but api; may import vm/
//   engine/core, net, storage, miniwin
//                      may import engine/vm-host, never each other
//   engine/script, engine/modules, files directly in engine/
//                      may import any engine folder; nothing below imports them
//                      (files directly in engine/ are imported by nothing)
//   bench/             developers' measurements, not shipped: may import bench/,
//                      protocol/ and engine/; protocol/, ui/ and engine/ never
//                      refer to it, by import or by URL, tests included
//   integration/       tests of the page and the engine together, not shipped:
//                      may import integration/, protocol/, ui/ and engine/,
//                      and Node's built-ins; protocol/, ui/, engine/ and
//                      bench/ never refer to it, by import or by URL
//   everywhere         never a folder in FROZEN_ROOTS (outside source code and
//                      recordings, some kept outside version control), or
//                      anything outside the repository
//
// In protocol/, ui/, engine/ and bench/ every import must be a relative path, because
// browsers load these files as native modules with no import map; test files
// may also import Node's built-ins (`node:*`). An import whose specifier is
// computed at run time cannot be checked and is refused there. integration/
// follows the same rules as the test files in those folders.
//
// `new URL("...", import.meta.url)` (how the page names the worker's entry
// file) is a reference, not an import: only the "never" rules apply to it.
//
// Usage: node tools/lint/deps.mjs        (checks every tracked or trackable file)

import { readFileSync } from "node:fs";
import path from "node:path";
import { listRepoFiles, REPO_ROOT } from "../lib/repo-files.mjs";
import { scanImports } from "../lib/scan-imports.mjs";

export const FROZEN_ROOTS = ["prototypes", "external", "windows-oracle", "phone-check"];
const NOT_SCANNED = [...FROZEN_ROOTS, ".toolchain", "node_modules", "dist"];
const SOURCE_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;
const TEST_FILE = /\.test\.(ts|mts|cts|js|mjs|cjs)$/;

const ENGINE_LOWER = new Set(["core", "net", "storage", "miniwin"]);
const ENGINE_UPPER = new Set(["script", "modules"]);
export const ENGINE_FOLDERS = new Set(["api", "vm-host", ...ENGINE_LOWER, ...ENGINE_UPPER]);

/**
 * @param {string} p repository-relative path with forward slashes
 * @returns {{ top: string, engine: string | null }}
 *   engine is the engine sub-folder, "" for a file directly in engine/, or null
 */
export function locate(p) {
  const parts = p.split("/");
  const top = parts.length > 1 ? parts[0] : "";
  if (top !== "engine") return { top, engine: null };
  return { top, engine: parts.length > 2 ? parts[1] : "" };
}

/** Should this file be scanned at all? */
export function isScanned(p) {
  if (!SOURCE_EXT.test(p) || p.endsWith(".d.ts")) return false;
  return !NOT_SCANNED.some((r) => p === r || p.startsWith(r + "/"));
}

/**
 * Resolves a specifier written in `file` to a repository-relative path,
 * "<outside>" for a path outside the repository, or null for a bare specifier.
 */
function resolve(file, spec) {
  let target;
  if (spec.startsWith("./") || spec.startsWith("../")) {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  } else if (spec.startsWith("/") || spec.startsWith("file:")) {
    const abs = spec.startsWith("file:") ? new URL(spec).pathname : spec;
    target = path.relative(REPO_ROOT, abs).split(path.sep).join("/");
  } else {
    return null;
  }
  return target === ".." || target.startsWith("../") ? "<outside>" : target;
}

/**
 * The rule broken by one reference, or null when it is allowed.
 * @param {string} file importing file, repository-relative
 * @param {{ specifier: string | null, kind: string }} ref
 */
export function judge(file, ref) {
  const from = locate(file);
  const product = from.top === "protocol" || from.top === "ui" || from.top === "engine";
  const browser = product || from.top === "bench";
  const together = from.top === "integration";
  const spec = ref.specifier;

  if (spec === null) {
    return browser || together
      ? "the specifier is computed at run time, so its direction cannot be checked"
      : null;
  }
  const target = resolve(file, spec);
  if (target === "<outside>") return "imports a file outside the repository";
  if (target === null) {
    if (!browser && !together) return null;
    if (spec.startsWith("node:") && (together || TEST_FILE.test(file))) return null;
    return spec.startsWith("node:")
      ? "Node built-ins may be imported only by test files"
      : "bare package imports are not allowed in browser code (no import map, no runtime dependencies)";
  }
  const to = locate(target);
  if (FROZEN_ROOTS.includes(to.top)) {
    return `imports from ${to.top}/, which is never imported (port code deliberately instead)`;
  }
  if (to.top === "bench" && product) {
    return "bench/ is not shipped; protocol/, ui/ and engine/ never refer to it";
  }
  if (to.top === "integration" && browser) {
    return "integration/ holds tests; protocol/, ui/, engine/ and bench/ never refer to it";
  }
  if (together) {
    return ["integration", "protocol", "ui", "engine"].includes(to.top)
      ? null
      : `integration/ may import only integration/, protocol/, ui/ and engine/, not ${to.top || target}`;
  }
  if (!browser || ref.kind === "url") return null;

  if (from.top === "bench") {
    return to.top === "bench" || to.top === "protocol" || to.top === "engine"
      ? null
      : `bench/ may import only bench/, protocol/ and engine/, not ${to.top || target}`;
  }
  if (from.top === "protocol") {
    return to.top === "protocol" ? null : "protocol/ may import only protocol/";
  }
  if (from.top === "ui") {
    if (to.top === "ui" || to.top === "protocol") return null;
    if (to.top === "engine") return "ui/ never imports engine/; shared types belong in protocol/";
    return `ui/ may import only ui/ and protocol/, not ${to.top || target}`;
  }
  // from engine/
  if (to.top === "protocol") return null;
  if (to.top === "ui") return "engine/ never imports ui/; shared types belong in protocol/";
  if (to.top === "vm") {
    return from.engine === "vm-host" ? null : "only engine/vm-host may import vm/";
  }
  if (to.top !== "engine") {
    return `engine/ may import only engine/ and protocol/, not ${to.top || target}`;
  }

  const a = from.engine;
  const b = to.engine;
  if (a === null || b === null) return null; // unreachable: both are in engine/
  if (a !== "" && !ENGINE_FOLDERS.has(a)) {
    return `engine/${a} is not in the layering table in tools/lint/deps.mjs`;
  }
  if (b !== "" && !ENGINE_FOLDERS.has(b)) {
    return `engine/${b} is not in the layering table in tools/lint/deps.mjs`;
  }
  if (a === b) return null;
  if (a === "api") {
    return "engine/api holds shared types only and may import only engine/api and protocol/";
  }
  if (b === "api") return null;
  if (b === "") return "files directly in engine/ are entry points; nothing imports them";
  if (a === "" || ENGINE_UPPER.has(a)) return null;
  if (a === "vm-host") return `engine/vm-host is the bottom layer and may not import engine/${b}`;
  // a is one of core, net, storage, miniwin
  if (b === "vm-host") return null;
  if (ENGINE_LOWER.has(b)) {
    return `engine/${a} and engine/${b} do not import each other (share types through engine/api instead)`;
  }
  return `engine/${a} may not import engine/${b}, which sits above it`;
}

/**
 * @param {string} file repository-relative path
 * @param {string} source file contents
 * @returns {{ file: string, specifier: string | null, rule: string }[]}
 */
export function checkSource(file, source) {
  const out = [];
  for (const ref of scanImports(source)) {
    const rule = judge(file, ref);
    if (rule) out.push({ file, specifier: ref.specifier, rule });
  }
  return out;
}

function main() {
  const files = listRepoFiles(REPO_ROOT).filter(isScanned);
  const violations = files.flatMap((f) =>
    checkSource(f, readFileSync(path.join(REPO_ROOT, f), "utf8")),
  );
  for (const v of violations) {
    const shown = v.specifier === null ? "(computed)" : JSON.stringify(v.specifier);
    console.log(`${v.file}: ${shown}: ${v.rule}`);
  }
  console.log(
    `dependency direction: ${files.length} files scanned, ${violations.length} violations`,
  );
  process.exitCode = violations.length === 0 ? 0 : 1;
}

if (import.meta.main) main();
