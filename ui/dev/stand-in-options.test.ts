// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stand-in's world options: MUSHclient's defaults for every option the
// configuration pages name, and the engine's refusals.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG_PAGES, ITEM_PAGE_SWITCHES, pageFields } from "../configpages.ts";
import { pageProblems } from "../configpages.ts";
import { checkedOptions, defaultOptions } from "./stand-in-options.ts";

const text = (v: unknown): string => new TextDecoder().decode(v as Uint8Array);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

test("every option the pages and the item switches name is answered", () => {
  const o = defaultOptions("Here");
  for (const page of CONFIG_PAGES) {
    assert.deepEqual(pageProblems(page, o, "utf-8"), [], page.id);
    for (const f of pageFields(page)) for (const name of f.options) assert.ok(name in o, name);
  }
  for (const f of Object.values(ITEM_PAGE_SWITCHES).flat()) assert.ok(f.key in o, f.key);
  assert.ok("keypad_enable" in o);
});

test("MUSHclient's defaults", () => {
  const o = defaultOptions("Here");
  assert.equal(text(o["name"]), "Here");
  assert.equal(o["wrap_column"], 80);
  assert.equal(o["wrap"], 1);
  assert.equal(o["max_output_lines"], 5000);
  assert.equal(o["history_lines"], 1000);
  assert.equal(o["enable_command_stack"], 0);
  assert.equal(text(o["command_stack_character"]), ";");
  assert.equal(text(o["speed_walk_prefix"]), "#");
  assert.equal(text(o["auto_say_string"]), "say ");
  assert.equal(text(o["output_font_name"]), "FixedSys");
  assert.equal(o["output_font_height"], 12);
  assert.equal(o["hyperlink_colour"], 0x00ff8000);
  assert.equal(o["note_text_colour"], 4);
  assert.equal(text(o["new_activity_sound"]), "(No sound)");
  assert.equal(text(o["terminal_identification"]), "mushclient");
  assert.equal(o["log_output"], 1);
  assert.equal(o["enable_triggers"], 1);
  assert.equal(text(o["keypad:8"]), "north");
  assert.ok(!("password" in o) && !("proxy_password" in o), "passwords are never given");
});

test("the engine's refusals: unknown name, wrong kind, out of range, keypad key, password", () => {
  const refused = (options: Record<string, number | Uint8Array | boolean>, pattern: RegExp) => {
    const r = checkedOptions(options);
    assert.ok("problem" in r && pattern.test(r.problem), JSON.stringify(Object.keys(options)));
  };
  refused({ no_such_option: 1 }, /There is no option no_such_option/);
  refused({ wrap_column: bytes("80") }, /wrap_column must be a number/);
  refused({ speed_walk_prefix: 1 }, /speed_walk_prefix must be text/);
  refused({ wrap_column: 19 }, /from 20 to 500/);
  refused({ wrap: 2 }, /from 0 to 1/);
  refused({ "keypad:Enter": bytes("n") }, /There is no keypad key Enter/);
  refused({ "keypad:8": 1 }, /keypad:8 must be text/);
  refused({ password: bytes("x") }, /no password/);
  refused({ command_stack_character: bytes(" ") }, /out of range/);
  refused({ command_stack_character: bytes(";;") }, /out of range/);
  const ok = checkedOptions({ wrap_column: 100, wrap: true, connect_text: bytes("a\r\nb") });
  assert.ok("ok" in ok);
  assert.deepEqual(ok.ok["wrap_column"], 100);
  assert.deepEqual(ok.ok["wrap"], 1);
  assert.equal(text(ok.ok["connect_text"]), "a\r\nb", "a multi-line option keeps its line breaks");
  const keys = checkedOptions({ "keypad:8": bytes("run north"), "keypad:Ctrl+8": bytes("") });
  assert.ok("ok" in keys);
  assert.equal(
    text(keys.ok["keypad:8"]),
    "run north",
    "the keypad's strings are changed as the engine changes them",
  );
  assert.equal(text(keys.ok["keypad:Ctrl+8"]), "");
  const one = checkedOptions({ spam_message: bytes("lo\r\nok") });
  assert.ok("ok" in one && text(one.ok["spam_message"]) === "look");
});
