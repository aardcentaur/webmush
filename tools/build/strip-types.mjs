#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Turns the TypeScript sources of protocol/, engine/ and ui/ into JavaScript
// that browsers load as native ES modules, with Node's own type stripper
// (`stripTypeScriptTypes` from node:module, mode "strip"). No bundler, no
// TypeScript compiler: tsc only checks.
//
//   protocol/x.ts  ->  dist/web/protocol/x.js      (same tree, .ts -> .js)
//   ui/*.html|css|svg|png|woff2  are copied unchanged, but for the storage
//   mode in ui/index.html (--storage, below)
//   *.test.ts and *.d.ts are not built
//   bench/ (developers' measurements) is built only with --dev, into a
//   folder of its own choosing, so the client's dist/web never holds it
//   vm/dist/webmush-vm.js and .wasm (the VM module, built by `make -C vm
//   build`) are copied to dist/web/vm/dist/, so that engine/vm-host's
//   import "../../vm/dist/webmush-vm.js" names the same file in the
//   repository (Node tests) and in dist/web (browsers); the build fails if
//   the module has not been built
//   LICENSE and THIRD_PARTY_NOTICES.txt are copied to dist/web/, beside a
//   generated build.json (the version and the build's time), for the
//   page's About box (about-files.mjs)
//   vm/build/probe/webmush-vm.js and .wasm (the VM's test build, built with
//   the module) are copied to dist/web/vm/build/probe/ in the same way: the
//   self-running test page's "kill" step loads it on purpose
//   (engine/vm-host/test-build.ts); no other page fetches it
//
// Import specifiers: sources import each other with relative paths that end in
// `.ts`, because Node's type stripping and tsc (allowImportingTsExtensions)
// need the real file name. Mode "strip" replaces types with spaces, so every
// other character keeps its offset; the build then finds each relative
// specifier that ends in `.ts` (static and dynamic imports, re-exports, and
// `new URL("...", import.meta.url)`) with tools/lib/scan-imports.mjs and
// rewrites that ending to `.js`. Nothing else in the file is touched. The
// build fails if an output file names a relative module that was not built,
// or imports through a specifier computed at run time.
//
// --storage=file-worker or --storage=fast says how the built client's engine
// reaches its files: it is written into the `<meta name="webmush-storage">` of
// the built ui/index.html. Without the option the page keeps what its source says.
//
// Usage: node --disable-warning=ExperimentalWarning tools/build/strip-types.mjs [outDir] [--dev]
//            [--storage=file-worker|fast]

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { listRepoFiles, REPO_ROOT } from "../lib/repo-files.mjs";
import { scanImports } from "../lib/scan-imports.mjs";
import { writeAboutFiles } from "./about-files.mjs";

const ROOTS = ["protocol", "engine", "ui"];
const DEV_ROOTS = ["bench"];
const ASSET = /\.(html|css|svg|png|woff2|json)$/;
const SOURCE = /\.ts$/;
const NOT_BUILT = /\.(test|d)\.ts$/;

/**
 * Strips types and rewrites relative `.ts` specifiers to `.js`.
 * @param {string} source TypeScript
 * @returns {{ code: string, specifiers: (string | null)[] }}
 */
export function toBrowserModule(source) {
  let code = stripTypeScriptTypes(source, { mode: "strip" });
  const refs = scanImports(code);
  // Replace from the end so earlier offsets stay valid.
  for (const ref of [...refs].sort((a, b) => b.start - a.start)) {
    const s = ref.specifier;
    if (s !== null && (s.startsWith("./") || s.startsWith("../")) && s.endsWith(".ts")) {
      code = code.slice(0, ref.start) + s.slice(0, -3) + ".js" + code.slice(ref.end);
    }
  }
  return { code, specifiers: scanImports(code).map((r) => r.specifier) };
}

/** The VM module's two files, repository-relative; copied unchanged. */
export const VM_MODULE = ["vm/dist/webmush-vm.js", "vm/dist/webmush-vm.wasm"];

/** The VM's test build's two files; copied unchanged, like the module. */
export const VM_TEST_BUILD = ["vm/build/probe/webmush-vm.js", "vm/build/probe/webmush-vm.wasm"];

/**
 * Copies the VM module (or the given files of it) into `out` at the same
 * relative paths.
 * @param {string} root repository root
 * @param {string} out output directory
 * @param {readonly string[]} files repository-relative
 * @returns {{ copied: string[], errors: string[] }}
 */
export function copyVmModule(root, out, files = VM_MODULE) {
  const copied = [];
  const errors = [];
  for (const f of files) {
    if (!existsSync(path.join(root, f))) {
      errors.push(`${f} is missing: build the VM module first (make -C vm build)`);
      continue;
    }
    mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
    copyFileSync(path.join(root, f), path.join(out, f));
    copied.push(f);
  }
  return { copied, errors };
}

/** The ways a built client can store. */
export const STORAGE_MODES = ["file-worker", "fast"];

/**
 * The page `html` with `mode` in its storage meta.
 * @param {string} html
 * @param {string} mode one of `STORAGE_MODES`
 * @returns {{ html: string, error: string | null }}
 */
export function withStorageMode(html, mode) {
  if (!STORAGE_MODES.includes(mode)) {
    return {
      html,
      error: `--storage is ${STORAGE_MODES.join(" or ")}, not ${JSON.stringify(mode)}`,
    };
  }
  const meta = /(<meta name="webmush-storage" content=")[^"]*(">)/;
  if (!meta.test(html)) {
    return { html, error: `${PAGE} has no <meta name="webmush-storage" content="...">` };
  }
  return { html: html.replace(meta, `$1${mode}$2`), error: null };
}

/** The client's page. */
const PAGE = "ui/index.html";

function main() {
  const args = process.argv.slice(2);
  const storage = args.find((a) => a.startsWith("--storage="))?.slice("--storage=".length);
  let page = null;
  if (storage !== undefined) {
    page = withStorageMode(readFileSync(path.join(REPO_ROOT, PAGE), "utf8"), storage);
    if (page.error !== null) {
      console.error(page.error);
      process.exitCode = 1;
      return;
    }
  }
  const dev = args.includes("--dev");
  const out = path.resolve(REPO_ROOT, args.find((a) => !a.startsWith("--")) ?? "dist/web");
  const roots = dev ? [...ROOTS, ...DEV_ROOTS] : ROOTS;
  const assetRoots = ["ui", ...(dev ? DEV_ROOTS : [])];
  rmSync(out, { recursive: true, force: true });
  const files = listRepoFiles(REPO_ROOT).filter((f) => roots.includes(f.split("/")[0]));
  const built = new Set();
  const pending = [];
  let assets = 0;
  for (const f of files) {
    if (SOURCE.test(f) && !NOT_BUILT.test(f)) {
      const target = f.replace(/\.ts$/, ".js");
      const { code, specifiers } = toBrowserModule(readFileSync(path.join(REPO_ROOT, f), "utf8"));
      mkdirSync(path.dirname(path.join(out, target)), { recursive: true });
      writeFileSync(path.join(out, target), code);
      built.add(target);
      pending.push({ file: target, specifiers });
    } else if (
      assetRoots.includes(f.split("/")[0]) &&
      ASSET.test(f) &&
      !/(^|\/)tsconfig[^/]*\.json$/.test(f)
    ) {
      mkdirSync(path.dirname(path.join(out, f)), { recursive: true });
      if (f === PAGE && page !== null) writeFileSync(path.join(out, f), page.html);
      else copyFileSync(path.join(REPO_ROOT, f), path.join(out, f));
      built.add(f);
      assets++;
    }
  }
  const vm = copyVmModule(REPO_ROOT, out);
  const testBuild = copyVmModule(REPO_ROOT, out, VM_TEST_BUILD);
  for (const f of [...vm.copied, ...testBuild.copied]) built.add(f);
  assets += vm.copied.length + testBuild.copied.length;
  const about = writeAboutFiles(REPO_ROOT, out, new Date());
  assets += about.written.length;
  const errors = [...vm.errors, ...testBuild.errors, ...about.errors];
  for (const { file, specifiers } of pending) {
    for (const s of specifiers) {
      if (s === null) errors.push(`${file}: import through a computed specifier`);
      else if (s.startsWith("./") || s.startsWith("../")) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), s));
        if (!built.has(target)) errors.push(`${file}: ${s} names ${target}, which was not built`);
      }
    }
  }
  for (const e of errors) console.error(e);
  console.log(
    `build: ${pending.length} modules and ${assets} assets written to ${path.relative(
      REPO_ROOT,
      out,
    )}/` + (errors.length > 0 ? `; ${errors.length} errors` : ""),
  );
  process.exitCode = errors.length === 0 ? 0 : 1;
}

if (import.meta.main) main();
