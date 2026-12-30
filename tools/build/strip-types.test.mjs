// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "../lib/repo-files.mjs";
import {
  copyVmModule,
  STORAGE_MODES,
  toBrowserModule,
  VM_MODULE,
  VM_TEST_BUILD,
  withStorageMode,
} from "./strip-types.mjs";

test("the storage mode is written into the page's meta, and nothing else changes", () => {
  const html = readFileSync(path.join(REPO_ROOT, "ui/index.html"), "utf8");
  const meta = (mode) => `<meta name="webmush-storage" content="${mode}">`;
  assert.ok(html.includes(meta("file-worker")), "the source page names the default");
  for (const mode of STORAGE_MODES) {
    const made = withStorageMode(html, mode);
    assert.equal(made.error, null);
    assert.equal(made.html, html.replace(meta("file-worker"), meta(mode)));
  }
});

test("an unknown storage mode, or a page without the meta, is an error", () => {
  const html = '<meta name="webmush-storage" content="file-worker">';
  for (const mode of ["", "slow", "Fast"]) {
    assert.match(withStorageMode(html, mode).error ?? "", /^--storage is file-worker or fast, not/);
  }
  assert.match(withStorageMode("<title>x</title>", "fast").error ?? "", /no <meta/);
});

test("the build stops on an unknown storage mode before it writes anything", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "strip-types-"));
  try {
    const kept = path.join(dir, "kept.txt");
    writeFileSync(kept, "x");
    const r = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "tools/build/strip-types.mjs"), dir, "--storage=slow"],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--storage is file-worker or fast, not "slow"/);
    assert.equal(readFileSync(kept, "utf8"), "x");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("types are stripped and relative .ts specifiers become .js", () => {
  const src = [
    `import type { T } from "./types.ts";`,
    `import { a } from "./a.ts";`,
    `export { b } from "../b.ts";`,
    `export type { C } from "./c.ts";`,
    `const lazy = () => import("./lazy.ts");`,
    `const url = new URL("./worker.ts", import.meta.url);`,
    `const label: string = "./not-an-import.ts";`,
    `export function f(x: T): number { return a(x as never) + 1; }`,
  ].join("\n");
  const { code, specifiers } = toBrowserModule(src);
  assert.deepEqual(specifiers, ["./a.js", "../b.js", "./lazy.js", "./worker.js"]);
  assert.match(code, /const label {9}= "\.\/not-an-import\.ts";/);
  assert.doesNotMatch(code, /import type|export type|: T|: number|as never/);
});

test("the stripped output keeps every line in place", () => {
  const src = `interface I {\n  a: number;\n}\nexport const x = 1;\n`;
  const { code } = toBrowserModule(src);
  assert.equal(code.split("\n").length, src.split("\n").length);
  assert.match(code.split("\n")[3] ?? "", /^export const x = 1;$/);
});

test("the VM module is copied to the same relative paths, so vm-host's import holds", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "strip-types-"));
  try {
    const root = path.join(dir, "repo");
    const out = path.join(dir, "out");
    mkdirSync(path.join(root, "vm", "dist"), { recursive: true });
    for (const f of VM_MODULE) writeFileSync(path.join(root, f), `contents of ${f}`);
    const { copied, errors } = copyVmModule(root, out);
    assert.deepEqual(errors, []);
    assert.deepEqual(copied, ["vm/dist/webmush-vm.js", "vm/dist/webmush-vm.wasm"]);
    for (const f of VM_MODULE) {
      assert.equal(readFileSync(path.join(out, f), "utf8"), `contents of ${f}`);
    }
    // engine/vm-host/host.js imports "../../vm/dist/webmush-vm.js"
    assert.equal(
      path.posix.normalize(path.posix.join("engine/vm-host", "../../vm/dist/webmush-vm.js")),
      VM_MODULE[0],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the test build is copied beside it, so the killable loader's import holds", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "strip-types-"));
  try {
    const root = path.join(dir, "repo");
    const out = path.join(dir, "out");
    mkdirSync(path.join(root, "vm", "build", "probe"), { recursive: true });
    for (const f of VM_TEST_BUILD) writeFileSync(path.join(root, f), `contents of ${f}`);
    const { copied, errors } = copyVmModule(root, out, VM_TEST_BUILD);
    assert.deepEqual(errors, []);
    assert.deepEqual(copied, VM_TEST_BUILD);
    for (const f of VM_TEST_BUILD) {
      assert.equal(readFileSync(path.join(out, f), "utf8"), `contents of ${f}`);
    }
    // engine/vm-host/test-build.js imports "../../vm/build/probe/webmush-vm.js"
    assert.equal(
      path.posix.normalize(path.posix.join("engine/vm-host", "../../vm/build/probe/webmush-vm.js")),
      VM_TEST_BUILD[0],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing VM module is an error, not a silent gap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "strip-types-"));
  try {
    const { copied, errors } = copyVmModule(path.join(dir, "empty"), path.join(dir, "out"));
    assert.deepEqual(copied, []);
    assert.equal(errors.length, 2);
    assert.match(errors[0] ?? "", /make -C vm build/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
