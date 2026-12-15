// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The call-rate report of the real binding (a report, not a gate, because
// the machine it runs on is shared): how many world-function calls per second
// a script can make.
// Each figure is a Lua `for` loop of N calls through the global name, as
// plugins call them, loop cost included, timed from TypeScript around one
// `run`; repeated, after warm-up rounds, and reported as the median and the
// quartiles (the machine is shared and busy).
//
// Skipped in the gate. Run it with:
//   WEBMUSH_CALL_RATE=1 node --test engine/script/call-rate.test.ts

import { test } from "node:test";
import type { WorldRegistry } from "../api/world.ts";
import { b, boundHost } from "./testing.test.ts";

const RUN = process.env["WEBMUSH_CALL_RATE"] === "1";
const N = 200_000;
const REPS = Number(process.env["WEBMUSH_CALL_RATE_REPS"] ?? 21);
const WARMUP = 3;

const vars = new Map<string, Uint8Array>([["target_name", b("a goblin")]]);
const REGISTRY: WorldRegistry = {
  owner: "bench",
  functions: {
    // no arguments, returns a number
    "world.GetLineCount": { status: "done", implementation: () => 0 },
    // a name-keyed lookup returning a string
    "world.GetVariable": {
      status: "done",
      implementation: (_c, a) => vars.get(a[0] as string) ?? null,
    },
    // numbers only
    "world.GetInfo": { status: "done", implementation: (_c, a) => (a[0] as number) + 1 },
    // a short string argument (not a name), returning a number
    "world.ColourNameToRGB": {
      status: "done",
      implementation: (_c, a) => (a[0] as Uint8Array).length,
    },
  },
};

const CALLS: [string, string][] = [
  ["empty loop (reference)", ""],
  ["Lua function (reference)", "LuaNoop()"],
  ["no arguments: GetLineCount()", "GetLineCount()"],
  ['name-keyed: GetVariable("target_name")', 'GetVariable("target_name")'],
  ["numbers only: GetInfo(i)", "GetInfo(i)"],
  ['short string: ColourNameToRGB("red")', 'ColourNameToRGB("red")'],
];

function quartiles(xs: number[]): { q1: number; median: number; q3: number } {
  const s = [...xs].sort((a, c) => a - c);
  const at = (p: number) => {
    const i = (s.length - 1) * p,
      lo = Math.floor(i),
      hi = Math.ceil(i);
    return (s[lo] as number) + ((s[hi] as number) - (s[lo] as number)) * (i - lo);
  };
  return { q1: at(0.25), median: at(0.5), q3: at(0.75) };
}

test("call rate of the real binding (report only)", { skip: !RUN }, async () => {
  const { host } = await boundHost([REGISTRY]);
  const s = host.createState("world");
  host.run(s, b("function LuaNoop() end"), b("=setup"));
  const times = new Map<string, number[]>(CALLS.map(([k]) => [k, []]));
  for (let rep = -WARMUP; rep < REPS; rep++) {
    for (const [label, call] of CALLS) {
      const src = b(`for i = 1, ${N} do ${call} end`);
      const t0 = performance.now();
      const r = host.run(s, src, b("=bench"));
      const ms = performance.now() - t0;
      if (r.kind !== "ok") throw new Error(`${label}: ${r.kind}`);
      if (rep >= 0) times.get(label)?.push((ms * 1e6) / N); // ns per call
    }
  }
  const lines = [
    `Node ${process.version}, ${N} calls per run, ${REPS} runs after ${WARMUP} warm-up rounds; ns per call (loop included) and calls per second, median [quartiles]`,
  ];
  for (const [label] of CALLS) {
    const q = quartiles(times.get(label) ?? []);
    const rate = (ns: number) => (1e9 / ns / 1e6).toFixed(2) + " M/s";
    lines.push(
      `  ${label.padEnd(42)} ${q.median.toFixed(1).padStart(7)} ns [${q.q1.toFixed(1)} .. ${q.q3.toFixed(
        1,
      )}]  ` + `${rate(q.median)} [${rate(q.q3)} .. ${rate(q.q1)}]`,
    );
  }
  console.log(lines.join("\n"));
});
