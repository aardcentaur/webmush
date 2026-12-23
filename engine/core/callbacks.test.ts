// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Plugin callbacks: how each kind is dispatched across plugins, and what
// their return values do.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PLUGIN_CALLBACKS } from "./callbacks.ts";
import type { ByteString } from "../api/model.ts";
import type { ScriptOutcome } from "../api/script.ts";
import {
  bufferTexts,
  type Harness,
  harness,
  header,
  PLAIN,
  type PluginSpec,
  str,
} from "./testing.test.ts";
import { fromBytes } from "./text.ts";

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

test("OnPluginTelnetRequest stops at the first plugin that agrees; agreement is followed by SENT_DO", () => {
  const h = harness({
    plugins: ["a", "b", "c"].map((id) => ({
      id,
      setup: (_c: unknown, _p: unknown, s: import("./testing.test.ts").StandInScripts) =>
        s.define(id, "OnPluginTelnetRequest", ({ args }) => [id !== "a" && args[0] === 201]),
    })),
  });
  h.take();
  h.mud("\xff\xfb\xc9");
  const trace = h.take();
  assert.deepEqual(
    trace.filter((t) => t.startsWith("call") || t.startsWith("mud")),
    [
      'call a OnPluginTelnetRequest(201, "WILL")',
      'call b OnPluginTelnetRequest(201, "WILL")',
      'mud "\xff\xfd\xc9"',
      'call a OnPluginTelnetRequest(201, "SENT_DO")',
      'call b OnPluginTelnetRequest(201, "SENT_DO")',
      'call c OnPluginTelnetRequest(201, "SENT_DO")',
    ],
  );
});

test("a subnegotiation of option 102 goes to OnPluginTelnetOption (cut at a zero byte), then OnPluginTelnetSubnegotiation", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          s.define("p", "OnPluginTelnetOption", () => {});
          s.define("p", "OnPluginTelnetSubnegotiation", () => {});
        },
      },
    ],
  });
  h.take();
  h.mud("\xff\xfa\x66ab\0cd\xff\xf0");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    [
      'call p OnPluginTelnetOption("ab")',
      'call p OnPluginTelnetSubnegotiation(102, "ab\\u0000cd")',
    ],
  );
});

test("OnPluginPacketReceived passes the packet down the plugins; an empty result discards it", () => {
  const h = harness({
    plugins: [
      {
        id: "a",
        setup: (_c, _p, s) =>
          s.define("a", "OnPluginPacketReceived", ({ args }) => [enc(str(args[0]).toUpperCase())]),
      },
      {
        id: "b",
        setup: (_c, _p, s) =>
          s.define("b", "OnPluginPacketReceived", ({ args }) => [
            enc(str(args[0]).startsWith("DROP") ? "" : str(args[0]) + "!"),
          ]),
      },
    ],
  });
  h.mud("hello\n");
  h.mud("drop me\n");
  const texts = bufferTexts(h.core);
  assert.ok(texts.includes("HELLO"));
  assert.ok(texts.includes("!"), "the line ending was a packet of its own after the change");
  assert.ok(!texts.some((t) => t.includes("DROP")));
});

test("a callback that raises an error is never called again for that plugin", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup: (_c, _p, s) =>
          s.define("p", "OnPluginLineReceived", () => ({
            kind: "error",
            message: "oops",
            traceback: null,
          })),
      },
    ],
  });
  h.take();
  h.mud("one\ntwo\n");
  const trace = h.take();
  assert.equal(trace.filter((t) => t.startsWith("call p OnPluginLineReceived")).length, 1);
  assert.deepEqual(
    trace.filter((t) => t.startsWith("notice")),
    ["notice scriptError p callback OnPluginLineReceived"],
  );
});

test("BroadcastPlugin reaches every other enabled plugin that has OnPluginBroadcast and counts them", () => {
  let count = -1;
  const h = harness({
    plugins: [
      {
        id: "caller",
        setup(core, p, s) {
          p.aliases.add({ name: "b", match: "bc", script: "go" });
          s.define("caller", "go", () => {
            count = core.broadcastPlugin(7, "hi");
          });
          s.define("caller", "OnPluginBroadcast", () => {});
        },
      },
      { id: "x", name: "X", setup: (_c, _p, s) => s.define("x", "OnPluginBroadcast", () => {}) },
      { id: "y" },
    ],
  });
  h.take();
  h.type("bc");
  assert.equal(count, 1);
  assert.ok(h.take().includes('call x OnPluginBroadcast(7, "caller", "caller", "hi")'));
});

test("BroadcastPlugin does not count a plugin whose OnPluginBroadcast fails", () => {
  const failing = (kind: "error" | "missing"): ScriptOutcome =>
    kind === "error" ? { kind, message: "oops", traceback: null } : { kind };
  const h = harness({
    plugins: [
      { id: "a", setup: (_c, _p, s) => s.define("a", "OnPluginBroadcast", () => failing("error")) },
      {
        id: "b",
        setup: (_c, _p, s) => s.define("b", "OnPluginBroadcast", () => failing("missing")),
      },
      { id: "c", setup: (_c, _p, s) => s.define("c", "OnPluginBroadcast", () => [false]) },
      { id: "d" },
    ],
  });
  h.take();
  const counts: number[] = [];
  const send = (): void => void counts.push(h.core.broadcastPlugin(1, "x"));
  task(h, send);
  assert.equal(calls(h.take()).length, 3);
  task(h, send);
  assert.equal(calls(h.take()).length, 1);
  assert.deepEqual(counts, [1, 1]);
});

/** A plugin that writes the note "noted" in `name`, and one whose telnet handler runs `inside`. */
function noting(name: string, inside: (h: Harness) => void = () => {}): Harness {
  const h: Harness = harness({
    plugins: [
      {
        id: "outer",
        setup: (_c, _p, s) => s.define("outer", "OnPluginTelnetSubnegotiation", () => inside(h)),
      },
    ],
  });
  h.scripts.define("p", name, () => h.core.note("noted", PLAIN));
  h.core.beginPlugin(header("p", "p"));
  if (name !== "OnPluginInstall") h.core.commitPlugin("p");
  return h;
}

for (const [name, act] of [
  ["OnPluginBroadcast", (h: Harness): void => void h.core.broadcastPlugin(1, "x")],
  ["OnPluginInstall", (h: Harness): void => void h.core.commitPlugin("p")],
] as const) {
  test(`a note written in ${name} ends a half received line at once`, () => {
    const h = noting(name);
    h.mud("half");
    task(h, () => act(h));
    h.mud(" done\n");
    assert.deepEqual(bufferTexts(h.core).slice(-4), ["half", "noted", " done", ""]);
  });

  test(`a note written in ${name} inside another callback waits for the line's end`, () => {
    const h = noting(name, act);
    h.mud("half");
    h.mud("\xff\xfa\xc9x\xff\xf0");
    h.mud(" done\n");
    const texts = bufferTexts(h.core);
    const at = texts.indexOf("half done");
    assert.ok(at >= 0);
    assert.equal(texts[at + 1], "noted");
  });
}

test("a trigger's note on a line simulated in OnPluginBroadcast comes straight after that line", () => {
  const h = harness({
    world(core, s) {
      core.model.triggers.add({ name: "t", match: "hit", script: "f" });
      s.define(null, "f", () => core.note("noted", PLAIN));
    },
    plugins: [
      {
        id: "p",
        setup: (core, _p, s) => s.define("p", "OnPluginBroadcast", () => core.simulate("hit\r\n")),
      },
    ],
  });
  task(h, () => h.core.broadcastPlugin(1, "x"));
  const texts = bufferTexts(h.core);
  assert.equal(texts[texts.indexOf("hit") + 1], "noted");
});

test("OnPluginMouseMoved holds notes until a half received line ends", () => {
  const h = noting("OnPluginMouseMoved");
  h.mud("half");
  task(h, () => h.core.mouseMoved(3, 4, "w"));
  h.mud(" done\n");
  const texts = bufferTexts(h.core);
  assert.equal(texts[texts.indexOf("half done") + 1], "noted");
});

test("a disabled plugin gets no callbacks; EnablePlugin calls OnPluginEnable and OnPluginDisable", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          for (const name of ["OnPluginLineReceived", "OnPluginEnable", "OnPluginDisable"]) {
            s.define("p", name, () => {});
          }
        },
      },
    ],
  });
  h.take();
  h.core.submit({ kind: "page", run: () => h.core.enablePlugin("p", false) });
  h.loop.run();
  h.mud("x\n");
  h.core.submit({ kind: "page", run: () => h.core.enablePlugin("p", true) });
  h.loop.run();
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    ["call p OnPluginDisable()", "call p OnPluginEnable()"],
  );
});

test("OnPluginPartialLine hears the open line at the end of each piece of data and at each line ending", () => {
  const h = harness({
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPluginPartialLine", () => {}) }],
  });
  h.scripts.quiet.delete("OnPluginPartialLine");
  h.take();
  h.mud("pro");
  h.mud("mpt\n");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    [
      'call p OnPluginPartialLine("pro")',
      'call p OnPluginPartialLine("prompt")',
      // The data ended on a new, empty line: that changed too, as in MUSHclient.
      'call p OnPluginPartialLine("")',
    ],
  );
});

test("IAC GA calls OnPlugin_IAC_GA, and ends the line only when the world converts it", () => {
  for (const convert of [false, true]) {
    const h = harness({
      world(core) {
        core.model.options.setNumber("convert_ga_to_newline", convert ? 1 : 0);
        core.model.triggers.add({ name: "p", match: "> ", script: "f" });
      },
      plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPlugin_IAC_GA", () => {}) }],
    });
    h.scripts.define(null, "f", () => {});
    h.take();
    h.mud("> \xff\xf9");
    const calls = h.take().filter((t) => t.startsWith("call"));
    assert.deepEqual(
      calls,
      convert
        ? ["call p OnPlugin_IAC_GA()", 'call world f("p", "> ", {…}, {…})']
        : ["call p OnPlugin_IAC_GA()"],
    );
  }
});

test("the callback table names every callback once, each with a dispatch kind", () => {
  const names = PLUGIN_CALLBACKS.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("OnPluginLineReceived") && names.includes("OnPluginTelnetRequest"));
});

test("OnPluginCommandSelectionChanged goes to every plugin, is not re-entered, and its value is ignored", () => {
  let core: { pageEvent(event: "commandSelectionChanged"): void } | null = null;
  const h = harness({
    plugins: ["a", "b"].map((id) => ({
      id,
      setup: (c: unknown, _p: unknown, s: import("./testing.test.ts").StandInScripts) => {
        core = c as typeof core;
        s.define(id, "OnPluginCommandSelectionChanged", () => {
          // A caret change reported while the callback runs starts no nested call.
          core?.pageEvent("commandSelectionChanged");
          return [false];
        });
      },
    })),
  });
  h.take();
  const event = (): void => {
    h.core.submit({ kind: "page", run: () => h.core.pageEvent("commandSelectionChanged") });
    h.loop.run();
  };
  event();
  event();
  const calls = h.take().filter((t) => t.startsWith("call"));
  assert.deepEqual(calls, [
    "call a OnPluginCommandSelectionChanged()",
    "call b OnPluginCommandSelectionChanged()",
    "call a OnPluginCommandSelectionChanged()",
    "call b OnPluginCommandSelectionChanged()",
  ]);
});

// ------------------------------------------------------------------ OnPluginListChanged inside itself

const calls = (trace: readonly string[]): string[] => trace.filter((t) => t.startsWith("call"));

/** Queues `run` as a task of its own, without running it. */
function queue(h: Harness, run: () => void): void {
  h.core.submit({ kind: "page", run });
}

/** Runs `run` as a task, and everything queued after it. */
function task(h: Harness, run: () => void): void {
  queue(h, run);
  h.loop.run();
}

/** Puts a plugin in the list and tells the plugins, as the loader does. */
function load(h: Harness, id: string, sequence = 5000): void {
  h.core.beginPlugin(header(id, id, sequence));
  h.core.commitPlugin(id);
  h.core.pluginListChanged();
}

/** Plugins whose `OnPluginListChanged` runs `act`, which a test sets once the world is open. */
function listChangedWorld(ids: readonly string[], act: { run: (id: string) => void }): Harness {
  const h = harness({
    plugins: ids.map((id) => ({
      id,
      setup: (_c, _p, s) => s.define(id, "OnPluginListChanged", () => act.run(id)),
    })),
  });
  h.take();
  return h;
}

const LOOP_REPORT =
  "A plugin changed the plugin list while handling OnPluginListChanged 20 times in a row. OnPluginListChanged is not being called again for those changes.";

/** The messages of the script errors the player was told about. */
function errors(h: Harness): ByteString[] {
  return h.output.notices.flatMap((n) =>
    n.notice === "scriptError" ? [fromBytes(n.message)] : [],
  );
}

for (const sequence of [1, 5000]) {
  test(`a plugin loaded with sequence ${sequence} from inside OnPluginListChanged is called once more, and so is the plugin that loaded it`, () => {
    const act = { run: (_id: string): void => {} };
    const h = listChangedWorld(["a", "b"], act);
    h.scripts.define("n", "OnPluginListChanged", () => {});
    let loaded = false;
    act.run = (id) => {
      if (id !== "a" || loaded) return;
      loaded = true;
      load(h, "n", sequence);
    };
    task(h, () => h.core.pluginListChanged());
    const second = sequence === 1 ? ["n", "a", "b"] : ["a", "b", "n"];
    assert.deepEqual(
      calls(h.take()),
      ["a", "b", ...second].map((id) => `call ${id} OnPluginListChanged()`),
    );
  });
}

test("several list changes made inside OnPluginListChanged cause one more call to every plugin, in a later task", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a", "b"], act);
  const sources: number[] = [];
  let changed = 0;
  act.run = () => {
    sources.push(h.core.actionSource);
    if (changed >= 3) return;
    changed++;
    h.core.pluginListChanged();
    h.core.pluginListChanged();
  };
  queue(h, () => h.core.withActionSource(1, () => h.core.pluginListChanged()));
  queue(h, () => h.trace.push("another task"));
  // In the task that made the changes, each plugin is called once.
  h.loop.step();
  const round = ["call a OnPluginListChanged()", "call b OnPluginListChanged()"];
  assert.deepEqual(h.take(), round);
  h.loop.run();
  // The third change is made during the second set of calls, so a third set follows.
  assert.deepEqual(h.take(), ["another task", ...round, ...round]);
  assert.deepEqual(sources, [1, 1, 0, 0, 0, 0]);
});

test("a list change made outside the callback before the extra calls replaces them", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a"], act);
  let nested = false;
  act.run = () => {
    if (nested) return;
    nested = true;
    h.core.pluginListChanged();
  };
  queue(h, () => h.core.pluginListChanged());
  queue(h, () => h.core.pluginListChanged());
  h.loop.run();
  assert.equal(calls(h.take()).length, 2);
});

test("a plugin that changes the list every time it is called is stopped after 20 extra calls, and the player is told once", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a"], act);
  const other = listChangedWorld(["a"], { run: () => {} });
  let every = true;
  act.run = () => {
    if (every) h.core.pluginListChanged();
  };
  task(h, () => h.core.pluginListChanged());
  assert.equal(calls(h.take()).length, 21, "the first call and 20 more");
  assert.deepEqual(errors(h), [LOOP_REPORT]);
  assert.ok(!bufferTexts(h.core).includes(LOOP_REPORT));

  // A later change is handled as usual, with 20 extra calls allowed again.
  task(h, () => h.core.pluginListChanged());
  assert.equal(calls(h.take()).length, 21);
  assert.deepEqual(errors(h), [LOOP_REPORT, LOOP_REPORT]);
  every = false;
  task(h, () => h.core.pluginListChanged());
  assert.equal(calls(h.take()).length, 1);
  assert.equal(errors(h).length, 2);

  // Another world has a count of its own.
  task(other, () => other.core.pluginListChanged());
  assert.equal(calls(other.take()).length, 1);
  assert.deepEqual(errors(other), []);
});

test("the count of extra calls starts again after calls that change nothing, and after a change made outside the callback", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a"], act);
  let left = 0;
  act.run = () => {
    if (left > 0) {
      left--;
      h.core.pluginListChanged();
    }
  };
  for (let i = 0; i < 2; i++) {
    left = 20;
    task(h, () => h.core.pluginListChanged());
    assert.equal(calls(h.take()).length, 21);
  }
  // Fifteen extra calls, then a change from outside that allows twenty more.
  left = 100;
  queue(h, () => h.core.pluginListChanged());
  for (let i = 0; i < 16; i++) h.loop.step();
  assert.equal(calls(h.take()).length, 16);
  left = 20;
  h.core.pluginListChanged();
  h.loop.run();
  assert.equal(calls(h.take()).length, 21);
  assert.deepEqual(errors(h), []);
});

test("the report of endless list changes is a note too when script errors go to the output", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a"], act);
  h.core.model.options.setNumber("script_errors_to_output_window", 1);
  h.core.model.options.setNumber("wrap_column", 200);
  act.run = () => h.core.pluginListChanged();
  task(h, () => h.core.pluginListChanged());
  assert.deepEqual(errors(h), [LOOP_REPORT]);
  assert.equal(bufferTexts(h.core).filter((t) => t === LOOP_REPORT).length, 1);
});

test("a world closed before the extra calls gets none", () => {
  const act = { run: (_id: string): void => {} };
  const h = listChangedWorld(["a"], act);
  act.run = () => h.core.pluginListChanged();
  queue(h, () => h.core.pluginListChanged());
  h.core.submit({ kind: "close" });
  h.loop.run();
  assert.equal(calls(h.take()).filter((t) => t.includes("ListChanged")).length, 1);
});

// ------------------------------------------------------------------ the plugin list changing while a callback is called in each plugin

/** Unloads a plugin and loads a new copy of it with the same id. */
function reload(h: Harness, id: string): void {
  h.core.removePlugin(id);
  h.core.beginPlugin(header(id, id));
  h.core.commitPlugin(id);
}

/** Each dispatcher, by a callback that uses it and what makes the core call it. */
const ROUNDS: readonly { name: string; raise: (h: Harness) => void }[] = [
  { name: "OnPluginConnect", raise: (h) => h.core.submit({ kind: "connected" }) },
  { name: "OnPluginSend", raise: (h) => queue(h, () => h.core.send("x")) },
  { name: "OnPluginTabComplete", raise: (h) => queue(h, () => h.core.pluginTabComplete("x")) },
  { name: "OnPluginTelnetRequest", raise: (h) => h.mud("\xff\xfb\xc9") },
  { name: "OnPluginMouseMoved", raise: (h) => queue(h, () => h.core.mouseMoved(3, 4, "w")) },
  { name: "OnPluginBroadcast", raise: (h) => queue(h, () => h.core.broadcastPlugin(1, "x")) },
];

for (const { name, raise } of ROUNDS) {
  test(`${name}: a plugin unloaded, reloaded or disabled by an earlier one is not called for that event`, () => {
    let act = (): void => {};
    const h = harness({
      plugins: ["a", "gone", "again", "off", "z"].map((id) => ({
        id,
        setup: (_c, _p, s) =>
          s.define(id, name, () => {
            if (id === "a") act();
            // Lets every kind of callback go on to the next plugin.
            return [name !== "OnPluginTelnetRequest"];
          }),
      })),
    });
    act = () => {
      h.core.removePlugin("gone");
      reload(h, "again");
      h.core.enablePlugin("off", false);
      act = () => {};
    };
    const round = (): string[] => {
      h.take();
      raise(h);
      h.loop.run();
      const heard = calls(h.take())
        .filter((t) => t.includes(` ${name}(`))
        .map((t) => t.split(" ")[1] ?? "");
      return [...new Set(heard)];
    };
    // Telnet's first request is refused, so each event is one request.
    assert.deepEqual(round(), ["a", "z"]);
    assert.deepEqual(round(), ["a", "z", "again"]);
  });
}

test("a sound goes to the next plugin when the one before it was reloaded meanwhile", () => {
  const h = harness({
    plugins: ["a", "b", "c"].map((id) => ({
      id,
      setup: (_c, _p, s) =>
        s.define(id, "OnPluginPlaySound", (): ScriptOutcome | undefined => {
          if (id !== "a") return undefined;
          reload(h, "b");
          return { kind: "error", message: "oops", traceback: null };
        }),
    })),
  });
  h.take();
  task(h, () => h.core.playSoundByPlugin("x.wav"));
  assert.deepEqual(calls(h.take()), [
    'call a OnPluginPlaySound("x.wav")',
    'call c OnPluginPlaySound("x.wav")',
  ]);
});

test("a plugin reloaded by an earlier plugin's trigger or alias is left out of that line's matching", () => {
  const item = { name: "t", match: "go", send: "from b" };
  const h: Harness = harness({
    plugins: [
      {
        id: "a",
        setup: (_c, p) => {
          p.triggers.add({ name: "t", match: "go", send_to: 12, send: "reload" });
          p.aliases.add({ name: "t", match: "go", send_to: 12, send: "reload" });
        },
      },
      {
        id: "b",
        setup: (_c, p) => {
          p.triggers.add(item);
          p.aliases.add(item);
        },
      },
    ],
  });
  h.scripts.onChunk("a", () => reload(h, "b"));
  h.mud("go\n");
  h.core.model.plugin("b")?.aliases.add(item);
  h.type("go");
  assert.deepEqual(h.output.sent, []);
});

// ------------------------------------------------------------------ what started a script

test("the source of a run is put back after a run inside it, also after an error", () => {
  const seen: [string, number, boolean][] = [];
  let nested: ScriptOutcome = { kind: "ok", values: [] };
  const h: Harness = harness({
    world(core, s) {
      const look = (what: string): void => {
        seen.push([what, h.core.actionSource, h.core.facts.simulating]);
      };
      core.model.aliases.add({ name: "go", match: "go", script: "alias" });
      core.model.triggers.add({ name: "outer", match: "outer", script: "outer" });
      core.model.triggers.add({ name: "inner", match: "inner", script: "inner" });
      s.define(null, "alias", () => {
        look("alias before");
        core.simulate("outer\n");
        look("alias after");
      });
      s.define(null, "outer", () => {
        look("outer before");
        // The line break first: the line being handled takes no more lines of its own.
        core.simulate("\ninner\n");
        look("outer after");
      });
      s.define(null, "inner", () => {
        look("inner");
        return nested;
      });
    },
  });
  const expected = [
    ["alias before", 1, false],
    ["outer before", 6, true],
    ["inner", 6, true],
    ["outer after", 6, true],
    ["alias after", 1, false],
  ];
  h.type("go");
  assert.deepEqual(seen.splice(0), expected);
  nested = { kind: "error", message: "oops", traceback: null };
  h.type("go");
  assert.deepEqual(seen, expected);
  assert.equal(h.core.actionSource, 0);
});

test("the source of a run is put back when what it runs throws", () => {
  const h = harness();
  h.core.withActionSource(1, () => {
    assert.throws(() =>
      h.core.withActionSource(6, () => {
        throw new Error("x");
      }),
    );
    assert.equal(h.core.actionSource, 1);
  });
  assert.equal(h.core.actionSource, 0);
});

// ------------------------------------------------------------------ a veto whose call fails

/** The callbacks that can say no, and one event of each: what it lets through is in `passed`. */
const VETOES: readonly {
  name: string;
  event: (h: Harness, text: string) => void;
  passed: (h: Harness, text: string) => boolean;
}[] = [
  {
    name: "OnPluginSend",
    event: (h, text) => task(h, () => h.core.send(text)),
    passed: (h, text) => h.output.sent.includes(`${text}\r\n`),
  },
  {
    name: "OnPluginCommand",
    event: (h, text) => h.type(text),
    passed: (h, text) => h.output.sent.includes(`${text}\r\n`),
  },
  {
    name: "OnPluginLineReceived",
    event: (h, text) => h.mud(`${text}\n`),
    passed: (h, text) => bufferTexts(h.core).includes(text),
  },
];

const FAILURES: readonly { what: string; outcome: ScriptOutcome; notices: string[] }[] = [
  {
    what: "an error",
    outcome: { kind: "error", message: "oops", traceback: null },
    notices: ["scriptError"],
  },
  { what: "a missing function", outcome: { kind: "missing" }, notices: [] },
];

for (const { name, event, passed } of VETOES) {
  for (const { what, outcome, notices } of FAILURES) {
    test(`${name}: ${what} says no to that one event, and the other plugins are still asked`, () => {
      const plugin = (id: string, result: ScriptOutcome | undefined): PluginSpec => ({
        id,
        setup: (_c, _p, s) => s.define(id, name, () => result),
      });
      const h = harness({ plugins: [plugin("a", outcome), plugin("b", undefined)] });
      h.take();
      event(h, "one");
      event(h, "two");
      assert.equal(passed(h, "one"), false);
      assert.equal(passed(h, "two"), true);
      assert.ok(!bufferTexts(h.core).includes("one"), "not shown, and not echoed");
      assert.deepEqual(calls(h.take()), [
        `call a ${name}("one")`,
        `call b ${name}("one")`,
        `call b ${name}("two")`,
      ]);
      assert.deepEqual(
        h.output.notices.map((n) => n.notice),
        notices,
      );
    });
  }

  test(`${name}: a call the player stops says no, and is made again for the next event`, () => {
    let stop = true;
    const h = harness({
      plugins: [
        {
          id: "a",
          setup: (_c, _p, s) =>
            s.define("a", name, () => (stop ? { kind: "stopped", disable: false } : [true])),
        },
      ],
    });
    event(h, "one");
    stop = false;
    event(h, "two");
    assert.equal(passed(h, "one"), false);
    assert.equal(passed(h, "two"), true);
  });

  test(`${name}: a plugin unloaded or reloaded by an earlier one casts no vote`, () => {
    const no = (id: string): PluginSpec => ({
      id,
      setup: (_c, _p, s) => s.define(id, name, () => [false]),
    });
    const h: Harness = harness({
      plugins: [
        {
          id: "a",
          setup: (_c, _p, s) =>
            s.define("a", name, () => {
              h.core.removePlugin("gone");
              if (h.core.model.plugin("again") !== undefined) reload(h, "again");
            }),
        },
        no("gone"),
        no("again"),
      ],
    });
    event(h, "one");
    assert.equal(passed(h, "one"), true);
  });
}

test("a line omitted because OnPluginLineReceived failed still runs its triggers", () => {
  const h = harness({
    world(core, s) {
      core.model.triggers.add({ name: "t", match: "one", script: "fired" });
      s.define(null, "fired", () => {});
    },
    plugins: [
      {
        id: "a",
        setup: (_c, _p, s) =>
          s.define("a", "OnPluginLineReceived", () => ({
            kind: "error",
            message: "oops",
            traceback: null,
          })),
      },
    ],
  });
  h.take();
  h.mud("one\n");
  assert.ok(!bufferTexts(h.core).includes("one"));
  assert.equal(calls(h.take()).filter((t) => t.startsWith("call world fired")).length, 1);
});

test("in the other kinds of callback a call that fails passes the plugin over", () => {
  const failing: ScriptOutcome = { kind: "error", message: "oops", traceback: null };
  const h = harness({
    plugins: ["a", "b"].map((id) => ({
      id,
      setup(_c, _p, s) {
        const define = (name: string, answer: ScriptOutcome | [boolean] | [Uint8Array]): void =>
          s.define(id, name, () => (id === "a" ? failing : answer));
        define("OnPluginTabComplete", [enc("done")]);
        define("OnPluginTelnetRequest", [true]);
        define("OnPluginPlaySound", [false]);
      },
    })),
  });
  h.take();
  let completed = "";
  let played = false;
  task(h, () => {
    completed = h.core.pluginTabComplete("word");
    played = h.core.playSoundByPlugin("x.wav");
  });
  h.mud("\xff\xfb\xc9");
  assert.equal(completed, "done");
  assert.equal(played, true);
  assert.deepEqual(h.output.sent, ["\xff\xfd\xc9"]);
  const chain = harness({
    plugins: [
      { id: "a", setup: (_c, _p, s) => s.define("a", "OnPluginTabComplete", () => failing) },
    ],
  });
  task(chain, () => (completed = chain.core.pluginTabComplete("word")));
  assert.equal(completed, "word");
});
