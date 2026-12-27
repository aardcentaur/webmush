// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSource } from "./deps.mjs";

/** The rules broken by `source` written in `file`; [] when it is clean. */
const rules = (file, source) => checkSource(file, source).map((v) => v.rule);
const imp = (spec) => `import { x } from ${JSON.stringify(spec)};\n`;

test("allowed directions pass", () => {
  assert.deepEqual(rules("ui/view.ts", imp("../protocol/messages.ts")), []);
  assert.deepEqual(rules("engine/core/lines.ts", imp("../../protocol/messages.ts")), []);
  assert.deepEqual(rules("engine/core/lines.ts", imp("./triggers.ts")), []);
  assert.deepEqual(rules("engine/core/lines.ts", imp("../vm-host/module.ts")), []);
  assert.deepEqual(rules("engine/script/world.ts", imp("../core/lines.ts")), []);
  assert.deepEqual(rules("engine/script/world.ts", imp("../miniwin/draw.ts")), []);
  assert.deepEqual(rules("engine/modules/ffi.ts", imp("../storage/files.ts")), []);
  assert.deepEqual(rules("engine/worker.ts", imp("./script/world.ts")), []);
  assert.deepEqual(rules("engine/vm-host/load.ts", imp("../../vm/dist/lua.mjs")), []);
  assert.deepEqual(rules("protocol/a.ts", imp("./b.ts")), []);
  assert.deepEqual(rules("engine/core/lines.test.ts", imp("node:test")), []);
  assert.deepEqual(rules("tools/x.mjs", imp("node:fs")), []);
});

test("ui never imports engine, and the reverse", () => {
  assert.equal(rules("ui/view.ts", imp("../engine/core/lines.ts")).length, 1);
  assert.equal(rules("engine/net/telnet.ts", imp("../../ui/view.ts")).length, 1);
  // a type-only import is still a dependency
  assert.equal(rules("ui/view.ts", `import type { L } from "../engine/core/lines.ts";`).length, 1);
});

test("core, net, storage and miniwin do not import each other", () => {
  for (const [a, b] of [
    ["core", "net"],
    ["net", "storage"],
    ["storage", "miniwin"],
    ["miniwin", "core"],
  ]) {
    const broken = rules(`engine/${a}/x.ts`, imp(`../${b}/y.ts`));
    assert.equal(broken.length, 1, `${a} -> ${b}`);
    assert.match(broken[0], /do not import each other/);
  }
});

test("lower engine layers do not import upper ones or the entry files", () => {
  assert.equal(rules("engine/core/x.ts", imp("../script/world.ts")).length, 1);
  assert.equal(rules("engine/vm-host/x.ts", imp("../core/lines.ts")).length, 1);
  assert.equal(rules("engine/script/x.ts", imp("../worker.ts")).length, 1);
  assert.equal(rules("engine/core/x.ts", imp("../../vm/dist/lua.mjs")).length, 1);
});

test("an engine folder missing from the layering table is refused", () => {
  assert.match(rules("engine/extra/x.ts", imp("../core/y.ts"))[0], /layering table/);
});

test("protocol imports nothing outside itself", () => {
  assert.equal(rules("protocol/a.ts", imp("../engine/core/x.ts")).length, 1);
  assert.equal(rules("protocol/a.ts", imp("../ui/x.ts")).length, 1);
});

test("nothing imports from the frozen folders", () => {
  for (const root of ["prototypes", "external", "windows-oracle", "phone-check"]) {
    for (const file of [
      "engine/core/x.ts",
      "ui/x.ts",
      "tools/x.mjs",
      "tools/serve/run.mjs",
      "vm/test.mjs",
    ]) {
      const depth = file.split("/").length - 1;
      const spec = "../".repeat(depth) + `${root}/some/file.mjs`;
      const broken = rules(file, imp(spec));
      assert.equal(broken.length, 1, `${file} -> ${spec}`);
      assert.match(broken[0], new RegExp(`imports from ${root}/`));
    }
  }
  // worker and asset URLs count too
  assert.equal(
    rules("ui/x.ts", `new URL("../external/some/dist/x.wasm", import.meta.url)`).length,
    1,
  );
  // dynamic imports count too
  assert.equal(rules("tools/x.mjs", `await import("../external/some/x.mjs")`).length, 1);
});

test("the page may name the worker's entry file by URL", () => {
  assert.deepEqual(rules("ui/start.ts", `new URL("../engine/worker.ts", import.meta.url)`), []);
});

test("browser code has no bare imports and no computed imports", () => {
  assert.equal(rules("ui/x.ts", imp("lodash")).length, 1);
  assert.equal(rules("engine/core/x.ts", imp("node:fs")).length, 1);
  assert.equal(rules("engine/core/x.ts", `await import(name)`).length, 1);
});

test("nothing imports from outside the repository", () => {
  assert.equal(rules("tools/x.mjs", imp("../../elsewhere/x.mjs")).length, 1);
  assert.equal(rules("ui/x.ts", imp("/etc/x.mjs")).length, 1);
});

test("engine/api: every engine folder may import it; it imports only itself and protocol", () => {
  assert.deepEqual(rules("engine/core/lines.ts", imp("../api/vm.ts")), []);
  assert.deepEqual(rules("engine/vm-host/host.ts", imp("../api/vm.ts")), []);
  assert.deepEqual(rules("engine/script/world.ts", imp("../api/storage.ts")), []);
  assert.deepEqual(rules("engine/api/vm.ts", imp("./values.ts")), []);
  assert.deepEqual(rules("engine/api/vm.ts", imp("../../protocol/messages.ts")), []);
  assert.equal(rules("engine/api/vm.ts", imp("../core/lines.ts")).length, 1);
  assert.equal(rules("engine/api/vm.ts", imp("../vm-host/host.ts")).length, 1);
  assert.equal(rules("ui/view.ts", imp("../engine/api/vm.ts")).length, 1);
});

test("bench imports protocol and engine, and the product never refers to bench", () => {
  assert.deepEqual(rules("bench/handles/worker.ts", imp("./measure.ts")), []);
  assert.deepEqual(rules("bench/handles/measure.ts", imp("../../engine/storage/store.ts")), []);
  assert.deepEqual(rules("bench/handles/measure.ts", imp("../../protocol/messages.ts")), []);
  assert.deepEqual(rules("bench/handles/measure.test.ts", imp("node:test")), []);
  assert.equal(
    rules("engine/storage/budget.test.ts", imp("../../bench/handles/measure.ts")).length,
    1,
  );
  assert.equal(rules("bench/handles/page.ts", imp("../../ui/view.ts")).length, 1);
  assert.equal(rules("bench/handles/measure.ts", imp("node:fs")).length, 1);
  assert.equal(rules("bench/handles/measure.ts", imp("some-package")).length, 1);
  assert.equal(rules("engine/worker.ts", imp("../bench/handles/measure.ts")).length, 1);
  assert.equal(rules("protocol/a.ts", imp("../bench/handles/measure.ts")).length, 1);
  assert.equal(
    rules("ui/app.ts", 'new Worker(new URL("../bench/handles/worker.ts", import.meta.url));\n')
      .length,
    1,
  );
});

test("integration imports the page and the engine, and nothing refers to integration", () => {
  assert.deepEqual(rules("integration/harness.ts", imp("../ui/core.ts")), []);
  assert.deepEqual(rules("integration/harness.ts", imp("../engine/worker-engine.ts")), []);
  assert.deepEqual(rules("integration/harness.ts", imp("../protocol/messages.ts")), []);
  assert.deepEqual(rules("integration/session.test.ts", imp("./harness.ts")), []);
  assert.deepEqual(rules("integration/harness.ts", imp("node:assert/strict")), []);
  assert.equal(rules("integration/harness.ts", imp("some-package")).length, 1);
  assert.equal(rules("integration/harness.ts", imp("../bench/handles/measure.ts")).length, 1);
  assert.equal(rules("integration/harness.ts", imp("../tools/lib/repo-files.mjs")).length, 1);
  assert.equal(rules("ui/core.test.ts", imp("../integration/harness.ts")).length, 1);
  assert.equal(rules("engine/worker-engine.test.ts", imp("../integration/harness.ts")).length, 1);
  assert.equal(rules("bench/handles/measure.ts", imp("../../integration/harness.ts")).length, 1);
  assert.equal(
    rules("ui/app.ts", 'new Worker(new URL("../integration/harness.ts", import.meta.url));\n')
      .length,
    1,
  );
});
