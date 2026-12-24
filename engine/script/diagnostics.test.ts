// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Debug's listings that are built, the list of its commands, the ones not
// built; TranslateDebug, TranslateGerman, GetInternalCommandsList; and
// PlaySoundMemory through the sound buffers to the page.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SoundCommand } from "../../protocol/session.ts";
import { MUSHCLIENT_COMMANDS } from "./functions/command-ids.ts";
import { createSoundRegistry, SoundBuffers } from "./functions/sounds.ts";
import { testWorld } from "./world-testing.test.ts";

function after(lines: string[], first: string): string[] {
  const i = lines.lastIndexOf(first);
  assert.ok(i >= 0, `no line "${first}"`);
  return lines.slice(i);
}

test("Debug: arrays, variables, internal commands, options; nil back", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `ArrayCreate ("a") ArraySet ("a", "k", "v") SetVariable ("Name", "x")
       return Debug ("arrays")`,
    ),
    [null],
  );
  assert.deepEqual(after(w.lines(), `Array: "a"`).slice(0, 3), [
    `Array: "a"`,
    `  Key "k" = "v"`,
    "1 array.",
  ]);
  w.lua(null, `Debug ("variables")`);
  assert.deepEqual(after(w.lines(), "name       = x").slice(0, 2), [
    "name       = x",
    "1 variable.",
  ]);
  w.lua(null, `Debug ("internal_commands")`);
  const n = MUSHCLIENT_COMMANDS.length;
  assert.deepEqual(after(w.lines(), `${n} internal commands.`).slice(0, 1), [
    `${n} internal commands.`,
  ]);
  w.lua(null, `Debug ("options")`);
  assert.ok(w.lines().includes(`${"accept_chat_connections".padStart(35)} = 0`));
  w.lua(null, `Debug ("alpha_options")`);
  assert.ok(
    w.lines().includes(`${"mapping_failure".padStart(35)} = Alas, you cannot go that way.`),
  );
  assert.ok(!w.lines().some((l) => /^ +password = /.test(l)));
});

test("Debug: ansi and custom colours in their colours", async () => {
  const w = await testWorld({});
  w.lua(null, `Debug ("ansi") Debug ("custom_colours")`);
  const lines = w.lines();
  const i = lines.findIndex((l) => l.startsWith(" Name"));
  assert.equal(
    lines[i + 1],
    "------------------------ ------------------------ ------------------------ ",
  );
  assert.equal(
    lines[i + 2],
    ` Normal #1 (Black)`.padEnd(24) +
      " " +
      ` Normal #1 (Black)`.padEnd(24) +
      " " +
      ` Normal #1 (Black)`.padEnd(24) +
      " ",
  );
  assert.ok(lines.includes(" Custom # 1 (Custom1)"));
  assert.ok(lines.includes(" Custom #16 (Custom16)"));
});

test("Debug: the list of commands for an unknown one; a raise for one not built", async () => {
  const w = await testWorld({});
  w.lua(null, `Debug ()`);
  const list = after(w.lines(), "----- Debug commands available -----");
  assert.deepEqual(list.slice(1, 4), ["actions", "aliases", "alpha_options"]);
  assert.equal(list[22], "variables");
  assert.match(
    String(w.lua(null, `local ok, e = pcall (Debug, "triggers") return e`)[0]),
    /Debug \("triggers"\) is not implemented in WebMUSH yet/,
  );
});

test("TranslateDebug, TranslateGerman, GetInternalCommandsList", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `local t = GetInternalCommandsList ()
       return TranslateDebug (), TranslateDebug ("x"), TranslateGerman ("\\252ber Stra\\223e \\196\\214\\220\\228\\246"),
              #t, t [1]`,
    ),
    [1, 1, "ueber Strasse AeOeUeaeoe", MUSHCLIENT_COMMANDS.length, MUSHCLIENT_COMMANDS[0]],
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (TranslateGerman) return e`)[0]),
    /bad argument #1 to '.*' \(string expected, got no value\)/,
  );
});

test("PlaySoundMemory: a WAVE file's bytes played in a buffer; the codes", async () => {
  const posted: SoundCommand[] = [];
  const w = await testWorld({
    setup: {
      sessionRegistries: () => [
        createSoundRegistry({ buffers: new SoundBuffers(), post: (c) => void posted.push(c) }),
      ],
    },
  });
  const wave = `"RIFF\\36\\0\\0\\0WAVEfmt \\16\\0\\0\\0" .. string.rep ("\\0", 16) .. "data\\0\\0\\0\\0"`;
  assert.deepEqual(
    w.lua(
      null,
      `local wave = ${wave}
       return PlaySoundMemory (0, wave), PlaySoundMemory (3, wave, true, -50, 20),
              GetSoundStatus (1), GetSoundStatus (3), PlaySoundMemory (11, wave),
              PlaySoundMemory (3, "not a wave"), GetSoundStatus (3), PlaySoundMemory (2, "")`,
    ),
    [0, 0, 1, 1, 30046, 30004, 1, 30004],
  );
  const plays = posted.filter((c) => c.op === "play");
  assert.equal(plays.length, 2);
  const second = plays[1]!;
  assert.ok(second.op === "play");
  assert.deepEqual(
    [second.buffer, second.loop, second.volume, second.pan, second.data.length],
    [3, true, -50, 20, 44],
  );
  // Data that cannot be played leaves the sound in buffer 3 alone.
  assert.deepEqual(
    posted.filter((c) => c.op === "stop"),
    [],
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (PlaySoundMemory, 1) return e`)[0]),
    /bad argument #2 to '.*' \(string expected, got no value\)/,
  );
});
