// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Trigger order and behaviour, one rule per test, with the stand-in regular
// expressions (testing.test.ts: not PCRE).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bufferTexts,
  field,
  type Harness,
  harness,
  PLAIN,
  type PluginSpec,
  str,
} from "./testing.test.ts";
import { toBytes } from "./text.ts";

/** Calls of `fn` names only, from a trace. */
function calls(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("call ")).map((t) => t.replace(/\(.*$/, ""));
}

test("owners are matched negative-sequence plugins first, then the world, then the other plugins", () => {
  const add =
    (_id: string) => (_c: unknown, plugin: { triggers: { add: (f: object) => unknown } }) => {
      plugin.triggers.add({ name: "t", match: "x", script: "f", keep_evaluating: true });
    };
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "t", match: "x", script: "f" });
    },
    plugins: [
      { id: "late", sequence: 200, setup: add("late") },
      { id: "early", sequence: -5, setup: add("early") },
      { id: "middle", sequence: 50, setup: add("middle") },
    ],
  });
  for (const owner of [null, "late", "early", "middle"]) h.scripts.define(owner, "f", () => {});
  h.take();
  h.mud("x\n");
  assert.deepEqual(calls(h.take()), [
    "call early f",
    "call world f",
    "call middle f",
    "call late f",
  ]);
});

test("within an owner, triggers go by sequence and then by match text in byte order", () => {
  const h = harness({
    world(core) {
      for (const [name, match, sequence] of [
        ["c", "b*", 50],
        ["a", "a*", 50],
        ["b", "*", 10],
      ] as const) {
        core.model.triggers.add({ name, match, sequence, keep_evaluating: true, script: name });
      }
    },
  });
  for (const f of ["a", "b", "c"]) h.scripts.define(null, f, () => {});
  h.take();
  h.mud("ab\n");
  assert.deepEqual(calls(h.take()), ["call world b", "call world a"]);
});

test("keep evaluating switched off stops only the current owner's pass", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "w1", match: "x", sequence: 1, script: "f" });
      core.model.triggers.add({ name: "w2", match: "x", sequence: 2, script: "f" });
    },
    plugins: [
      {
        id: "p",
        setup(_c, plugin) {
          plugin.triggers.add({ name: "p1", match: "x", script: "f" });
        },
      },
    ],
  });
  h.scripts.define(null, "f", ({ args }) => {
    h.trace.push(`fired ${str(args[0])}`);
  });
  h.scripts.define("p", "f", ({ args }) => {
    h.trace.push(`fired ${str(args[0])}`);
  });
  h.take();
  h.mud("x\n");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("fired")),
    ["fired w1", "fired p1"],
  );
});

test("StopEvaluatingTriggers from a send-to-script action ends this owner's pass, or every later owner's", () => {
  for (const all of [false, true]) {
    const h = harness({
      world(core) {
        core.model.triggers.add({
          name: "w1",
          match: "x",
          sequence: 1,
          keep_evaluating: true,
          send_to: 12,
          send: "stop",
        });
        core.model.triggers.add({ name: "w2", match: "x", sequence: 2, script: "f" });
      },
      plugins: [
        {
          id: "p",
          setup(_c, plugin) {
            plugin.triggers.add({ name: "p1", match: "x", script: "f" });
          },
        },
      ],
    });
    h.scripts.onChunk(null, () => h.core.stopEvaluatingTriggers(all));
    h.scripts.define(null, "f", ({ args }) => {
      h.trace.push(`fired ${str(args[0])}`);
    });
    h.scripts.define("p", "f", ({ args }) => {
      h.trace.push(`fired ${str(args[0])}`);
    });
    h.take();
    h.mud("x\n");
    assert.deepEqual(
      h.take().filter((t) => t.startsWith("fired")),
      all ? [] : ["fired p1"],
    );
  }
});

test("with enable_triggers off nothing matches, in any owner", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_triggers", 0);
      core.model.triggers.add({ name: "w", match: "x", script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {});
  h.take();
  h.mud("x\n");
  assert.deepEqual(calls(h.take()), []);
});

test("send-to actions run while matching: a variable set by one trigger is seen by the next", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "set",
        match: "x",
        sequence: 1,
        keep_evaluating: true,
        send_to: 9,
        variable: "seen",
        send: "yes",
      });
      core.model.triggers.add({
        name: "use",
        match: "x",
        sequence: 2,
        send_to: 2,
        send: "seen=@seen",
        expand_variables: true,
      });
    },
  });
  h.take();
  h.mud("x\n");
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["x", "seen=yes", ""]);
});

test("a trigger deleted before its script's turn is skipped; one disabled meanwhile still runs", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "first",
        match: "x",
        sequence: 1,
        keep_evaluating: true,
        script: "first",
      });
      core.model.triggers.add({
        name: "second",
        match: "x",
        sequence: 2,
        keep_evaluating: true,
        script: "f",
      });
      core.model.triggers.add({ name: "third", match: "x", sequence: 3, script: "f" });
    },
  });
  h.scripts.define(null, "first", () => {
    h.core.model.triggers.delete("second");
    h.core.model.triggers.update("third", { enabled: false });
  });
  h.scripts.define(null, "f", ({ args }) => {
    h.trace.push(`ran ${str(args[0])}`);
  });
  h.take();
  h.mud("x\n");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("ran")),
    ["ran third"],
  );
});

test("a trigger cannot be deleted while its script runs, and a one-shot goes after the line's scripts", () => {
  const codes: number[] = [];
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "once",
        match: "x",
        one_shot: true,
        keep_evaluating: true,
        script: "once",
      });
      core.model.triggers.add({ name: "later", match: "x", sequence: 200, script: "later" });
    },
  });
  h.scripts.define(null, "once", () => {
    codes.push(h.core.model.triggers.delete("once"));
  });
  h.scripts.define(null, "later", () => {
    h.trace.push(`once still there: ${String(h.core.model.triggers.get("once") !== undefined)}`);
  });
  h.take();
  h.mud("x\nx\n");
  assert.deepEqual(codes, [30063]);
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("once still")),
    ["once still there: true", "once still there: false"],
  );
});

test("omit from output: the line is gone before the scripts run, still logged, and notes written meanwhile come back after it", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "hide",
        match: "*secret",
        omit_from_output: true,
        keep_evaluating: true,
        send_to: 12,
        send: "note",
      });
      core.model.triggers.add({ name: "see", match: "*secret", sequence: 200, script: "see" });
    },
  });
  h.scripts.onChunk(null, () => h.core.note("written while matching", PLAIN));
  h.scripts.define(null, "see", () => {
    h.trace.push(`buffer: ${bufferTexts(h.core).join("|")}`);
  });
  h.take();
  h.mud("prompt> ");
  h.mud("secret\nafter\n");
  const trace = h.take();
  assert.ok(trace.includes("log prompt> secret"), "an omitted line is still logged");
  const seen = trace.find((t) => t.startsWith("buffer:"));
  if (process.env["WEBMUSH_SHOW_TRACES"] === "1") console.log(seen);
  assert.ok(
    seen !== undefined && !seen.includes("secret"),
    "the line is gone when the script runs",
  );
  assert.ok(seen.includes("written while matching"));
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["written while matching", "after", ""]);
  // The page saw the prompt open, then dropped.
  assert.ok(trace.includes("open 3 mud: prompt> "));
  assert.ok(trace.includes("drop 3"));
});

/** A world whose one trigger omits lines that match the regular expression `match` and runs `script` as it matches. */
function omitting(match: string, script: (h: Harness) => void, plugins?: readonly PluginSpec[]) {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_notes", 1);
      core.model.triggers.add({
        name: "hide",
        match,
        regexp: true,
        omit_from_output: true,
        send_to: 12,
        send: "script",
      });
    },
    ...(plugins === undefined ? {} : { plugins }),
  });
  h.scripts.onChunk(null, () => script(h));
  h.take();
  return h;
}

/** The finished lines of a trace, without their ids. */
function finished(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("finish")).map((t) => t.replace(/^finish \d+ /, ""));
}

const RED = 0x0000ff;
const BLUE = 0xff0000;
const LINK = { action: toBytes("look"), hint: toBytes(""), type: "send" } as const;

test("notes a trigger's script writes for an omitted line stay as written, once each", () => {
  const h = omitting("secret", ({ core }) => {
    core.tell("red ", { fore: RED, back: BLUE, flags: 2 });
    core.tell("link", { fore: BLUE, back: 0, flags: 0, link: LINK });
    core.note("", PLAIN);
    core.note("second", { fore: BLUE, back: 0, flags: 0 });
    core.note("third", PLAIN);
  });
  const total = h.core.buffer.totalLines();
  h.mud("secret\nafter\n");
  const texts = bufferTexts(h.core);
  assert.deepEqual(texts.slice(-5), ["red link", "second", "third", "after", ""]);
  assert.ok(!texts.includes("secret"));
  assert.equal(h.core.buffer.totalLines(), total + 4);
  const first = h.core.buffer.line(texts.length - 4);
  assert.deepEqual(
    first?.runs.filter((r) => r.length > 0),
    [
      { length: 4, fore: RED, back: BLUE, flags: 2, link: null },
      { length: 4, fore: BLUE, back: 0, flags: 0, link: LINK },
    ],
  );
  const trace = h.take();
  assert.deepEqual(finished(trace), [
    "note: red link",
    "note: second",
    "note: third",
    "mud: after",
  ]);
  assert.deepEqual(
    trace.filter((t) => t.startsWith("log ")),
    ["log red link", "log second", "log third", "log secret", "log after"],
  );
});

test("OnPluginScreendraw is called once for a note written for an omitted line", () => {
  const drawn: string[] = [];
  const h = omitting("secret", ({ core }) => core.note("noted", PLAIN), [
    {
      id: "p",
      setup: (_c, _p, s) =>
        s.define("p", "OnPluginScreendraw", ({ args }) => {
          drawn.push(str(args[2]));
        }),
    },
  ]);
  drawn.length = 0;
  h.mud("secret\n");
  assert.deepEqual(drawn, ["noted"]);
});

test("a later plugin's trigger and OnPluginLineReceived keep their notes when the line is omitted", () => {
  const h = omitting("secret", ({ core }) => core.note("world", PLAIN), [
    {
      id: "p",
      setup: (core, plugin, s) => {
        plugin.triggers.add({ name: "t", match: "secret", send_to: 12, send: "script" });
        s.onChunk("p", () => core.note("plugin trigger", { fore: RED, back: 0, flags: 0 }));
        s.define("p", "OnPluginLineReceived", ({ args }) => {
          if (str(args[0]) === "secret") core.note("callback", { fore: BLUE, back: 0, flags: 0 });
        });
      },
    },
  ]);
  h.mud("secret\nafter\n");
  const texts = bufferTexts(h.core);
  assert.deepEqual(texts.slice(-5), ["world", "plugin trigger", "callback", "after", ""]);
  // Each note is one run in the color it was written in.
  const runs = [-4, -3].map((at) => h.core.buffer.line(texts.length + 1 + at)?.runs);
  assert.deepEqual(runs, [
    [{ length: 14, fore: RED, back: 0, flags: 0, link: null }],
    [{ length: 8, fore: BLUE, back: 0, flags: 0, link: null }],
  ]);
});

test("notes written for an omitted empty line keep their order and are logged once", () => {
  const h = omitting("^$", ({ core }) => {
    core.note("first", { fore: RED, back: 0, flags: 0 });
    core.note("second", PLAIN);
  });
  h.mud("\nafter\n");
  assert.deepEqual(bufferTexts(h.core).slice(-4), ["first", "second", "after", ""]);
  const trace = h.take();
  assert.deepEqual(finished(trace), ["note: first", "note: second", "mud: after"]);
  assert.deepEqual(trace.filter((t) => t.startsWith("log ")).sort(), [
    "log ",
    "log after",
    "log first",
    "log second",
  ]);
});

test("a command echo and an unfinished Tell written for an omitted line stay", () => {
  const h = omitting("secret", ({ core }) => {
    core.send("north");
    core.tell("told", PLAIN);
  });
  h.mud("secret\nafter\n");
  assert.deepEqual(bufferTexts(h.core).slice(-4), ["north", "told", "after", ""]);
  assert.deepEqual(
    finished(h.take()).filter((t) => t.endsWith("north")),
    ["input: north"],
  );
});

test("every screen line of a wrapped line is omitted, and the lines before it stay", () => {
  const h = omitting("secret", ({ core }) => core.note("noted", PLAIN));
  h.core.model.options.setNumber("wrap_column", 20);
  h.mud("before\n");
  h.mud("a long line with a secret that wraps over\nafter\n");
  assert.deepEqual(bufferTexts(h.core).slice(-4), ["before", "noted", "after", ""]);
});

test("a line simulated by the omitting trigger's script stays, in the output and the recent lines", () => {
  const h = omitting("secret", ({ core }) => {
    core.simulate("\nsimulated\n");
    core.stopEvaluatingTriggers(true);
  });
  h.mud("secret\n");
  assert.deepEqual(bufferTexts(h.core).slice(-2), ["simulated", ""]);
  assert.deepEqual(h.core.facts.recentLines.slice(-1), ["simulated"]);
});

test("omit from log keeps the line out of the log only", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "nolog", match: "quiet", omit_from_log: true });
    },
  });
  h.take();
  h.mud("quiet\nloud\n");
  const trace = h.take();
  assert.ok(!trace.includes("log quiet"));
  assert.ok(trace.includes("log loud"));
  assert.ok(trace.includes("finish 3 mud: quiet"));
});

test("every plugin hears OnPluginLineReceived even after one omitted the line; nil omits, no value keeps", () => {
  const h = harness({
    plugins: [
      { id: "a", setup: (_c, _p, s) => s.define("a", "OnPluginLineReceived", () => [null]) },
      { id: "b", setup: (_c, _p, s) => s.define("b", "OnPluginLineReceived", () => {}) },
    ],
  });
  h.take();
  h.mud("gone\n");
  const trace = h.take();
  assert.deepEqual(calls(trace), ["call a OnPluginLineReceived", "call b OnPluginLineReceived"]);
  assert.ok(!trace.some((t) => t.startsWith("finish") && t.includes("gone")));
});

test("a multi-line trigger matches the last lines, each ending in a newline", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "two",
        match: "^a\\nb\\n\\z",
        regexp: true,
        multi_line: true,
        lines_to_match: 2,
        script: "f",
      });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    h.trace.push(`matched ${JSON.stringify(str(field(args[2], 0)))}`);
  });
  h.take();
  // JavaScript has no \z; the stand-in sees "\z" as "z" and fails, so use $.
  h.core.model.triggers.update("two", { match: "^a\\nb\\n$" });
  h.mud("a\nb\n");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("matched")),
    ['matched "a\\nb\\n"'],
  );
});

test("wildcards: numbered, named, the whole match as 0; %1 and %<name> in send text; lower-cased if asked", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "w",
        match: "^(?<who>\\w+) says (\\w+)$",
        regexp: true,
        lowercase_wildcard: true,
        send_to: 2,
        send: "%<who>/%2/%0/%%",
        script: "f",
      });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    const w = args[2];
    h.trace.push(
      `0=${str(field(w, 0))} 1=${str(field(w, 1))} 2=${str(field(w, 2))} who=${str(
        field(w, "who"),
      )}`,
    );
  });
  h.take();
  h.mud("Bob says Hello\n");
  assert.ok(h.take().includes("0=Bob says Hello 1=Bob 2=Hello who=Bob"));
  assert.ok(bufferTexts(h.core).includes("bob/hello/bob says hello/%"));
});

test("match text that is not a regular expression: * is a wildcard and everything else literal", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "w",
        match: "You get (*) [*].",
        send_to: 2,
        send: "got %1 / %2",
      });
    },
  });
  h.take();
  h.mud("You get (a sword) [cursed].\nYou get a sword cursed.\n");
  assert.ok(bufferTexts(h.core).includes("got a sword / cursed"));
  assert.equal(bufferTexts(h.core).filter((t) => t.startsWith("got")).length, 1);
});

test("recolouring changes the buffer's runs and the styles table every later script sees; repeat colours every match", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "red",
        match: "o",
        regexp: true,
        repeat: true,
        custom_colour: 7,
        new_style: 1,
        keep_evaluating: true,
      });
      core.model.triggers.add({
        name: "look",
        match: "foo",
        regexp: true,
        sequence: 200,
        script: "f",
      });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    const styles = args[3];
    const runs: string[] = [];
    for (let i = 1; field(styles, i) !== undefined; i++) {
      const run = field(styles, i);
      runs.push(
        `${str(field(run, "text"))}:${String(field(run, "textcolour"))}:${String(
          field(run, "style"),
        )}`,
      );
    }
    h.trace.push(runs.join(" "));
  });
  h.take();
  h.mud("foo\n");
  const red = h.core.model.customText[6];
  assert.ok(h.take().includes(`f:12632256:0 o:${red}:1 o:${red}:1`));
  const line = h.core.buffer.line(h.core.buffer.count() - 1);
  // Each recoloured match is a run of its own, as in MUSHclient's buffer.
  assert.deepEqual(
    line?.runs.map((r) => [r.length, r.fore, r.flags]),
    [
      [1, 0xc0c0c0, 0],
      // Changed (0x10), bold (1), and a custom colour (colour type 0x100).
      [1, red, 0x111],
      [1, red, 0x111],
    ],
  );
});

test("a pattern that fails at run time is switched off until compiled again and reported by name once", () => {
  const h = harness({
    world(core) {
      // PCRE gives up on this at its match limit.
      core.model.triggers.add({ name: "slow", match: "^(a+)+$", regexp: true, script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {});
  h.take();
  const bad = "a".repeat(26) + "!";
  h.mud(`${bad}\n${bad}\n`);
  const trace = h.take();
  assert.deepEqual(
    trace.filter((t) => t.startsWith("notice")),
    ["notice regexLimit world trigger slow"],
  );
  assert.equal(h.core.model.triggers.get("slow")?.regex, null);
  assert.deepEqual(calls(trace), []);
  // Compiled again (its pattern edited): it matches again.
  h.core.model.triggers.update("slow", { match: "^a+!$" });
  h.mud(`${bad}\n`);
  assert.deepEqual(calls(h.take()), ["call world f"]);
});

test("colour and style conditions are tested at the first matched column", () => {
  const h = harness({
    world(core) {
      // Text colour 1 (red) wanted, and bold.
      core.model.triggers.add({
        name: "c",
        match: "danger",
        send_to: 2,
        send: "seen",
        match_style: 0x0080 | (1 << 4) | 0x1000 | 0x0001,
      });
    },
  });
  h.take();
  h.mud("\x1b[31mdanger\x1b[0m\n\x1b[1;31mdanger\x1b[0m\n");
  assert.equal(bufferTexts(h.core).filter((t) => t === "seen").length, 1);
});

test("a match text with variables is expanded and compiled again at every evaluation", () => {
  const h = harness({
    world(core) {
      core.model.variables.set("target", "orc");
      core.model.triggers.add({
        name: "v",
        match: "You hit the @target.",
        expand_variables: true,
        send_to: 2,
        send: "hit!",
      });
    },
  });
  h.take();
  h.mud("You hit the orc.\n");
  h.core.model.variables.set("target", "elf");
  h.mud("You hit the orc.\nYou hit the elf.\n");
  assert.equal(bufferTexts(h.core).filter((t) => t === "hit!").length, 2);
});

test("a prompt with no line ending is processed when a note is written, inside the Note call", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "p", match: "HP *>", script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {
    h.trace.push("prompt trigger");
  });
  h.take();
  h.mud("HP 10>");
  assert.deepEqual(calls(h.take()), []);
  h.core.submit({
    kind: "page",
    run: () => {
      h.trace.push("before note");
      h.core.note("a note", PLAIN);
      h.trace.push("after note");
    },
  });
  h.loop.run();
  const trace = h.take();
  assert.deepEqual(
    trace.filter((t) => !t.startsWith("call") && !t.startsWith("log") && !t.startsWith("finish")),
    ["before note", "prompt trigger", "after note"],
  );
});

test("a note written by a callback while a MUD line is half received waits until that line is done", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(core, _p, scripts) {
          scripts.define("p", "OnPluginPacketReceived", () => {
            core.note("from packet callback", PLAIN);
          });
        },
      },
    ],
  });
  h.take();
  h.mud("half");
  h.mud(" done\nnext\n");
  const texts = bufferTexts(h.core);
  const half = texts.indexOf("half done");
  assert.ok(half >= 0);
  assert.equal(texts[half + 1], "from packet callback");
});

test("notes written before and after a send in OnPluginLineReceived come after the line, in order", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(core, _p, scripts) {
          scripts.define("p", "OnPluginLineReceived", () => {
            core.note("1", PLAIN);
            core.sendNoEcho("x");
            core.note("2", PLAIN);
          });
        },
      },
    ],
  });
  h.mud("L\n");
  const texts = bufferTexts(h.core);
  assert.deepEqual(texts.slice(texts.indexOf("L"), texts.indexOf("L") + 3), ["L", "1", "2"]);
  assert.equal(texts.filter((t) => t === "L" || t === "1").length, 2);
});

test("a trigger's note on a line simulated inside OnPluginTick appears after the next line from the MUD", () => {
  let armed = false;
  const h = harness({
    world(core, scripts) {
      core.model.triggers.add({ name: "t", match: "hit", script: "f" });
      scripts.define(null, "f", () => core.note("noted", PLAIN));
    },
    plugins: [
      {
        id: "p",
        setup(core, _p, scripts) {
          scripts.define("p", "OnPluginTick", () => {
            if (armed) core.simulate("hit\r\n");
            armed = false;
          });
        },
      },
    ],
  });
  armed = true;
  h.loop.advance(100);
  assert.equal(armed, false);
  assert.ok(bufferTexts(h.core).includes("hit"));
  assert.ok(!bufferTexts(h.core).includes("noted"));
  h.mud("next\n");
  const texts = bufferTexts(h.core);
  const hit = texts.indexOf("hit");
  assert.deepEqual(texts.slice(hit, hit + 3), ["hit", "next", "noted"]);
});

test("send-to-script-after-omit runs after the omission, with TriggerStyleRuns set", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "late",
        match: "x",
        omit_from_output: true,
        send_to: 14,
        send: "late",
      });
    },
  });
  h.scripts.onChunk(null, () => {
    h.trace.push(`chunk sees ${bufferTexts(h.core).includes("x") ? "line" : "no line"}`);
  });
  h.take();
  h.mud("x\n");
  assert.ok(h.take().includes("chunk sees no line"));
  assert.ok(h.scripts.globals.has("world:TriggerStyleRuns"));
});

test("Simulate stops at the first zero byte", () => {
  const h = harness({});
  h.take();
  h.core.submit({ kind: "page", run: () => h.core.simulate("one\ntwo\0three\n") });
  h.loop.run();
  assert.deepEqual(bufferTexts(h.core).slice(-2), ["one", "two"]);
});

test("in a UTF-8 world a line with bad UTF-8 is not matched, and the first such line is noted", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("utf_8", 1);
      core.model.triggers.add({ name: "any", match: "*", script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {});
  h.take();
  h.mud("bad \xc3\x28 here\ngood \xc3\xa9\n");
  assert.deepEqual(calls(h.take()), ["call world f"]);
  assert.ok(
    bufferTexts(h.core).some((t) =>
      t.startsWith("Previous line had a bad UTF-8 sequence at column 5"),
    ),
  );
});

test("a script function that is missing is noted each time the trigger fires", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "m", match: "x", script: "nowhere" });
    },
  });
  h.take();
  h.mud("x\nx\nx\n");
  assert.equal(
    bufferTexts(h.core).filter(
      (t) => t === 'Trigger function "nowhere" not found or had a previous error.',
    ).length,
    2,
  );
});

test("a pattern whose variables make it invalid is tried again on the next line, and the last good pattern is kept", () => {
  const h = harness({
    world(core) {
      core.model.variables.set("who", "orc");
      core.model.triggers.add({
        name: "v",
        match: "^@!who$",
        regexp: true,
        expand_variables: true,
        script: "f",
      });
    },
  });
  h.scripts.define(null, "f", () => {});
  const matches = (line: string): number => {
    h.take();
    h.mud(`${line}\n`);
    return calls(h.take()).length;
  };
  assert.equal(matches("orc"), 1);
  h.core.model.variables.set("who", "(");
  assert.equal(matches("orc"), 0);
  assert.equal(matches("("), 0);
  h.core.model.variables.set("who", "elf");
  assert.equal(matches("elf"), 1);
  h.core.model.variables.set("who", "(");
  assert.equal(matches("elf"), 0);
  h.core.model.triggers.update("v", { expand_variables: false });
  assert.equal(matches("elf"), 1);
});
