// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { scanImports } from "./scan-imports.mjs";

const specs = (src) => scanImports(src).map((r) => [r.kind, r.specifier, r.typeOnly]);

test("static imports and re-exports of every form", () => {
  const src = `
    import a from "./a.ts";
    import * as b from './b.ts';
    import { c, d as e } from "./c.ts";
    import f, { g } from "./f.ts";
    import "./side-effect.ts";
    import type { T } from "./types.ts";
    import { type U, v } from "./mixed.ts";
    export * from "./all.ts";
    export * as ns from "./ns.ts";
    export { h } from "./h.ts";
    export type { V } from "./v.ts";
    export const x = 1;
    export { a, b };
  `;
  assert.deepEqual(specs(src), [
    ["static", "./a.ts", false],
    ["static", "./b.ts", false],
    ["static", "./c.ts", false],
    ["static", "./f.ts", false],
    ["static", "./side-effect.ts", false],
    ["static", "./types.ts", true],
    ["static", "./mixed.ts", false],
    ["static", "./all.ts", false],
    ["static", "./ns.ts", false],
    ["static", "./h.ts", false],
    ["static", "./v.ts", true],
  ]);
});

test("dynamic imports and worker URLs", () => {
  const src = `
    const m = await import("./lazy.ts");
    const n = await import(name);
    const w = new Worker(new URL("../engine/worker.ts", import.meta.url), { type: "module" });
    console.log(import.meta.url);
  `;
  assert.deepEqual(specs(src), [
    ["dynamic", "./lazy.ts", false],
    ["dynamic", null, false],
    ["url", "../engine/worker.ts", false],
  ]);
});

test("text that only looks like an import is ignored", () => {
  const src = `
    // import a from "./comment.ts";
    /* export * from "./block.ts"; */
    const s = 'import b from "./string.ts"';
    const t = \`import c from "./template.ts" \${ { k: "import d from './nested.ts'" }.k }\`;
    const r = /import e from "\\.\\/regex.ts"/;
    const q = a / b / c;
    obj.import("./method.ts");
    export class K { from = "./field.ts"; }
    import real from "./real.ts";
  `;
  assert.deepEqual(specs(src), [["static", "./real.ts", false]]);
});

test("offsets point at the specifier text", () => {
  const src = `import a from "./a.ts";\nexport { b } from './b.ts';`;
  for (const ref of scanImports(src)) {
    assert.equal(src.slice(ref.start, ref.end), ref.specifier);
  }
});

test("an export clause does not run on into the next statement", () => {
  const src = `export class A {}\nimport b from "./b.ts";`;
  assert.deepEqual(specs(src), [["static", "./b.ts", false]]);
});

test("an inline import type is a type-only reference", () => {
  const src = `let m: Map<number, import("./backend.ts").File>;`;
  assert.deepEqual(specs(src), [["static", "./backend.ts", true]]);
});
