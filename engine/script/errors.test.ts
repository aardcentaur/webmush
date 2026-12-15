// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Argument errors. For each kind of mistake the text
// equals stock Lua 5.1's for the same mistake (a stock library function with
// the same kind of check), and the three cases recorded on Windows
// (windows-oracle/results/results-2026-12-07/6_lua.json, test
// error_messages) come out of the real routine with the argument number and
// text recorded there. No registry is needed: the checks run in C before
// TypeScript is entered (all three functions are missing).

import assert from "node:assert/strict";
import { test } from "node:test";
import { b, boundHost, ok, t } from "./testing.test.ts";

async function state() {
  const { host, binding } = await boundHost([]);
  const s = host.createState("world");
  /** The message a pcall of `call` gives, or the error outcome's message. */
  const err = (src: string): string => {
    const v = ok(
      host.run(s, b(`local ok, m = pcall(function () ${src} end) return ok, m`), b("=e")),
    );
    assert.equal(v[0], false, src);
    return t(v[1] as Uint8Array);
  };
  const viaPcall = (src: string): string => {
    const v = ok(host.run(s, b(`local ok, m = ${src} return ok, m`), b("=e")));
    assert.equal(v[0], false, src);
    return t(v[1] as Uint8Array);
  };
  return { host, binding, err, viaPcall };
}

test("the three argument errors recorded on Windows, from the real routine", async () => {
  const { viaPcall, binding } = await state();
  // the kit called them as pcall (f, ...): no position, and the name is '?'
  // (windows-oracle/kit/oracle_lua.lua, world_arg_missing, world_arg_type,
  // world_note_nothing); the recorded messages, byte for byte:
  assert.equal(
    viaPcall(`pcall(WindowCreate, "x")`),
    "bad argument #8 to '?' (number expected, got no value)",
  );
  assert.equal(
    viaPcall(`pcall(world.GetInfo, "abc")`),
    "bad argument #1 to '?' (number expected, got string)",
  );
  assert.equal(
    viaPcall(`pcall(world.ColourNameToRGB)`),
    "bad argument #1 to '?' (string expected, got no value)",
  );
  // and Windows took GetInfo("72") as a number: it reaches the (missing) function
  assert.match(viaPcall(`pcall(GetInfo, "72")`), /GetInfo is not implemented in WebMUSH yet/);
  // the checks ran in C: only that last call entered TypeScript
  assert.deepEqual([...binding.missingCalls()], [["GetInfo", 1]]);
});

test("each kind of mistake reads as stock Lua 5.1's (my_ helpers)", async () => {
  const { err } = await state();
  const same = (ours: string, stock: string, oursName: string, stockName: string) => {
    const a = err(ours),
      s = err(stock);
    assert.equal(
      a.replace(`'${oursName}'`, "'F'"),
      s.replace(`'${stockName}'`, "'F'"),
      `${ours} / ${stock}`,
    );
  };
  // number expected: string, nil, table, no value, boolean
  same(`GetInfo("abc")`, `math.floor("abc")`, "GetInfo", "floor");
  same(`GetInfo(nil)`, `math.floor(nil)`, "GetInfo", "floor");
  same(`GetInfo({})`, `math.floor({})`, "GetInfo", "floor");
  same(`GetInfo()`, `math.floor()`, "GetInfo", "floor");
  same(`GetInfo(true)`, `math.floor(true)`, "GetInfo", "floor");
  // string expected: no value, nil, table, boolean (a number is accepted)
  same(`ColourNameToRGB()`, `string.upper()`, "ColourNameToRGB", "upper");
  same(`ColourNameToRGB(nil)`, `string.upper(nil)`, "ColourNameToRGB", "upper");
  same(`ColourNameToRGB({})`, `string.upper({})`, "ColourNameToRGB", "upper");
  same(`ColourNameToRGB(false)`, `string.upper(false)`, "ColourNameToRGB", "upper");
  // the position: the second argument (SetVariable checks 2 before 1)
  same(`SetVariable(nil, {})`, `string.find("a", {})`, "SetVariable", "find");
  // an optional boolean that is neither nil, a boolean nor a number
  assert.match(
    err(`WindowText("w", "f", "t", 1, 2, 3, 4, 5, "x")`),
    /^e:1: bad argument #9 to 'WindowText' \(number expected, got string\)$/,
  );
  // an optional string given a table
  same(`AppendToNotepad({})`, `os.date({})`, "AppendToNotepad", "date");
  assert.match(
    err(`AddTrigger("a", "b", "c", 1, 2, 3, "s", {})`),
    /^e:1: bad argument #8 to 'AddTrigger' \(string expected, got table\)$/,
  );
});

test("in a method call, my_ helpers count self and stock luaL_ helpers do not", async () => {
  const { err } = await state();
  // MUSHclient's my_argerror does not rewrite for methods
  assert.match(
    err(`world:GetInfo()`),
    /bad argument #1 to 'GetInfo' \(number expected, got table\)/,
  );
  // utils.msgbox uses luaL_checkstring: as stock Lua words a method call
  const stock = err(`local t = setmetatable({}, {__index = {upper = string.upper}}) t:upper()`);
  assert.equal(stock, "e:1: calling 'upper' on bad self (string expected, got table)");
  assert.equal(
    err(`utils:msgbox()`),
    "e:1: calling 'msgbox' on bad self (string expected, got table)",
  );
  // as a plain call, the same helper counts from 1
  assert.equal(
    err(`utils.msgbox("a", {})`),
    "e:1: bad argument #2 to 'msgbox' (string expected, got table)",
  );
});
