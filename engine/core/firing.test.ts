// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A trigger, alias or timer that is deleted, replaced or run again while it
// is being handled, or whose plugin is reloaded or disabled meanwhile.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScriptOutcome } from "../api/script.ts";
import { type Harness, harness, header, PLAIN, type PluginSpec } from "./testing.test.ts";

const SCRIPT = 12;
const AFTER_OMIT = 14;
const IN_USE = 30063;

/** Reloads a plugin, setting its new copy up as `spec` says. */
function reload(h: Harness, spec: PluginSpec): void {
  h.core.removePlugin(spec.id);
  const plugin = h.core.beginPlugin(header(spec.id, spec.id));
  assert.ok(typeof plugin !== "number");
  spec.setup?.(h.core, plugin, h.scripts, h.trace);
  h.core.commitPlugin(spec.id);
}

/** Runs a line through the triggers or the aliases. */
function line(h: Harness, kind: "triggers" | "aliases", text: string): void {
  if (kind === "triggers") h.mud(`${text}\n`);
  else h.type(text);
}

const STAGES = [
  { kind: "triggers", what: "a script function", fields: { script: "f" } },
  { kind: "triggers", what: "a send-to-script", fields: { send_to: SCRIPT, send: "f" } },
  { kind: "triggers", what: "an after-omit script", fields: { send_to: AFTER_OMIT, send: "f" } },
  { kind: "aliases", what: "a script function", fields: { script: "f" } },
  { kind: "aliases", what: "a send-to-script", fields: { send_to: SCRIPT, send: "f" } },
] as const;

/** A world whose item "t" of the given kind runs `act` from its script, however it is called. */
function itemWorld(
  stage: (typeof STAGES)[number],
  act: (h: Harness) => ScriptOutcome | undefined,
  more: { readonly one_shot?: boolean; readonly name?: string } = {},
): Harness {
  const h = harness({
    world(core) {
      core.model[stage.kind].add({ name: "t", match: "x", ...stage.fields, ...more });
    },
  });
  h.scripts.define(null, "f", () => act(h));
  h.scripts.onChunk(null, () => act(h));
  return h;
}

for (const stage of STAGES) {
  const { kind, what } = stage;

  test(`one-shot ${kind}: a replacement made by ${what} is kept`, () => {
    const h = itemWorld(
      stage,
      () => {
        h.core.model[kind].add({ name: "t", match: "new", one_shot: true }, { replace: true });
        return undefined;
      },
      { one_shot: true },
    );
    line(h, kind, "x");
    assert.equal(h.core.model[kind].get("t")?.fields.match, "new");
    line(h, kind, "new");
    assert.equal(h.core.model[kind].get("t"), undefined);
  });

  if (what === "an after-omit script") continue;

  test(`${kind}: an item that ${what} runs again is still in use when the inner run ends`, () => {
    const codes: number[] = [];
    let depth = 0;
    const h = itemWorld(stage, () => {
      if (++depth === 1) {
        // The note starts a new line, so that the simulated one is matched at once.
        h.core.note("again", PLAIN);
        if (kind === "triggers") h.core.simulate("x\n");
        else h.core.execute("x");
      }
      codes.push(h.core.model[kind].delete("t"));
      return undefined;
    });
    line(h, kind, "x");
    assert.deepEqual(codes, [IN_USE, IN_USE]);
    assert.equal(h.core.model[kind].delete("t"), 0);
  });
}

test("a trigger may delete itself from its after-omit script", () => {
  const codes: number[] = [];
  const h = itemWorld(STAGES[2], () => {
    codes.push(h.core.model.triggers.delete("t"));
    return undefined;
  });
  h.mud("x\n");
  assert.deepEqual(codes, [0]);
  assert.equal(h.core.model.triggers.get("t"), undefined);
});

test("a trigger is in use from its match on, so a callback for its sound cannot delete it", () => {
  const codes: number[] = [];
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_trigger_sounds", 1);
      core.model.triggers.add({ name: "t", match: "x", sound: "a.wav" });
    },
    plugins: [
      {
        id: "p",
        setup: (core, _p, s) =>
          s.define("p", "OnPluginPlaySound", () => {
            codes.push(core.model.triggers.delete("t"));
          }),
      },
    ],
  });
  h.mud("x\n");
  assert.deepEqual(codes, [IN_USE]);
});

test("an alias is in use from its match on, so a callback for its echo cannot delete it", () => {
  const codes: number[] = [];
  let typed = false;
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "t", match: "x", echo_alias: true });
    },
    plugins: [
      {
        id: "p",
        setup: (core, _p, s) =>
          s.define("p", "OnPluginScreendraw", () => {
            if (typed) codes.push(core.model.aliases.delete("t"));
          }),
      },
    ],
  });
  typed = true;
  h.type("x");
  assert.ok(codes.length > 0);
  assert.ok(codes.every((c) => c === IN_USE));
});

for (const kind of ["triggers", "aliases"] as const) {
  test(`one-shot ${kind}: the new copy's item is kept, and its script not called, when its plugin is reloaded while the line is handled`, () => {
    const spec: PluginSpec = {
      id: "p",
      setup(_core, plugin, scripts, trace) {
        plugin[kind].add({ name: "t", match: "x", one_shot: true, script: "f" });
        scripts.define("p", "f", () => void trace.push("plugin script"));
      },
    };
    const h = harness({
      world(core) {
        core.model[kind].add({ name: "w", match: "x", script: "g", keep_evaluating: true });
      },
      plugins: [spec],
    });
    let reloads = 1;
    h.scripts.define(null, "g", () => {
      if (reloads-- > 0) reload(h, spec);
    });
    h.take();
    line(h, kind, "x");
    assert.ok(!h.take().includes("plugin script"));
    assert.notEqual(h.core.model.plugin("p")?.[kind].get("t"), undefined);
    line(h, kind, "x");
    assert.ok(h.take().includes("plugin script"));
    assert.equal(h.core.model.plugin("p")?.[kind].get("t"), undefined);
  });

  test(`${kind}: a script function is not called once its plugin is unloaded or disabled, but is when only the item is disabled`, () => {
    const run = (act: (h: Harness) => void): number => {
      const h = harness({
        world(core) {
          core.model[kind].add({ name: "w", match: "x", script: "g", keep_evaluating: true });
        },
        plugins: [
          {
            id: "p",
            setup(_core, plugin, scripts, trace) {
              plugin[kind].add({ name: "t", match: "x", script: "f" });
              scripts.define("p", "f", () => void trace.push("plugin script"));
            },
          },
        ],
      });
      h.scripts.define(null, "g", () => act(h));
      h.take();
      line(h, kind, "x");
      return h.take().filter((t) => t === "plugin script").length;
    };
    assert.equal(
      run((h) => void h.core.removePlugin("p")),
      0,
    );
    assert.equal(
      run((h) => void h.core.enablePlugin("p", false)),
      0,
    );
    assert.equal(
      run((h) => void h.core.model.plugin("p")?.[kind].update("t", { enabled: false })),
      1,
    );
  });
}

test("an after-omit script is skipped once its plugin is reloaded, and runs though the plugin is disabled or the trigger deleted", () => {
  const spec: PluginSpec = {
    id: "p",
    setup(_core, plugin, scripts, trace) {
      plugin.triggers.add({ name: "t", match: "x", send_to: AFTER_OMIT, send: "late" });
      scripts.onChunk("p", () => void trace.push("late ran"));
    },
  };
  const run = (act: (h: Harness) => void): boolean => {
    const h = harness({
      world(core) {
        core.model.triggers.add({ name: "w", match: "x", send_to: AFTER_OMIT, send: "first" });
      },
      plugins: [spec],
    });
    h.scripts.onChunk(null, () => act(h));
    h.take();
    h.mud("x\n");
    return h.take().includes("late ran");
  };
  assert.equal(
    run((h) => reload(h, spec)),
    false,
  );
  assert.equal(
    run((h) => void h.core.enablePlugin("p", false)),
    true,
  );
  assert.equal(
    run((h) => assert.equal(h.core.model.plugin("p")?.triggers.delete("t"), 0)),
    true,
  );
});

test("stop and disable: the item that ran is disabled, and one its script put in its place is not", () => {
  const stopped: ScriptOutcome = { kind: "stopped", disable: true };
  for (const kind of ["triggers", "aliases", "timers"] as const) {
    for (const replace of [false, true]) {
      const h = harness({});
      const add = (): void => {
        const common = { name: "t", script: "f" };
        const again = { replace: true };
        if (kind === "timers") {
          h.core.model.timers.add({ ...common, every_second: 1, active_closed: true }, again);
        } else h.core.model[kind].add({ ...common, match: "x" }, again);
      };
      add();
      h.scripts.define(null, "f", () => {
        if (replace) add();
        return stopped;
      });
      h.take();
      if (kind === "timers") h.loop.advance(1100, 50);
      else line(h, kind, "x");
      assert.equal(h.core.model[kind].get("t")?.fields.enabled, replace, `${kind} ${replace}`);
      assert.deepEqual(
        h.take().flatMap((t) => (t.startsWith("notice ") ? [t.split(" ")[1]] : [])),
        replace ? ["stopped"] : ["stopped", "disabled"],
      );
    }
  }
});

test("notepad titles: a trigger's internal name, an alias's or timer's label as typed, empty when it has none", () => {
  const h = harness({});
  const send = { send_to: 5, send: "text" };
  const m = h.core.model;
  for (const name of ["Lab", ""]) {
    m.triggers.add({ name, match: `t${name}`, ...send });
    m.aliases.add({ name, match: `a${name}`, ...send });
    m.timers.add({ name, every_second: 1, one_shot: true, active_closed: true, ...send });
  }
  const unlabelled = m.triggers.names().find((n) => n.startsWith("*"));
  h.take();
  h.mud("tLab\nt\n");
  h.type("aLab");
  h.type("a");
  h.loop.advance(1100, 50);
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("notepad")),
    [
      'notepad append Trigger: lab: "text\\r\\n"',
      `notepad append Trigger: ${unlabelled}: "text\\r\\n"`,
      'notepad append Alias: Lab: "text\\r\\n"',
      'notepad append Alias: : "text\\r\\n"',
      'notepad append Timer: : "text\\r\\n"',
      'notepad append Timer: Lab: "text\\r\\n"',
    ],
  );
});
