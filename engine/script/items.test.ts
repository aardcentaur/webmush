// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The trigger, alias and timer world functions on a whole world: MUSHclient's
// result codes, what each Get... function returns, items kept apart by owner,
// wildcards after a match, DoAfter firing, groups, and the GetPlugin... forms.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "cccccccccccccccccccccccc";

const plugin = pluginXml({
  name: "Gamma",
  id: P,
  items: `<triggers>
<trigger name="from_file" enabled="y" match="file *" group="fg" />
</triggers>`,
  script: `
deleted_self = nil
function self_delete (name) deleted_self = DeleteTrigger (name) end
function on_alias (name, line, wc) seen_alias = wc[1] end`,
});

async function withPlugin() {
  return await testWorld({
    files: {
      "worlds\\test.mcl": worldXml({ plugins: ["gamma.xml"] }),
      "worlds\\plugins\\gamma.xml": plugin,
    },
    worldFile: "worlds\\test.mcl",
    connect: true,
  });
}

function feed(w: Awaited<ReturnType<typeof testWorld>>, s: string): void {
  w.core.submit({ kind: "data", bytes: new TextEncoder().encode(s) });
  w.loop.run();
}

test("AddTrigger and AddTriggerEx give MUSHclient's result codes", async () => {
  const w = await testWorld();
  assert.deepEqual(
    w.lua(
      null,
      `function known () end
      return AddTrigger ("t1", "hello *", "say hi", 1, -1, 0, "", ""),
        AddTrigger ("T1", "other", "", 1, -1, 0, ""),
        AddTrigger (" t1 ", "replaced", "", 1 + 1024, -1, 0, ""),
        AddTrigger ("t2", "", "", 1, -1, 0, ""),
        AddTrigger ("1bad", "x", "", 1, -1, 0, ""),
        AddTrigger ("   ", "x", "", 1, -1, 0, ""),
        AddTrigger ("t3", "(", "", 33, -1, 0, ""),
        AddTriggerEx ("t4", "x", "", 1, -1, 0, "", "", 0, 10001),
        AddTriggerEx ("t4", "x", "", 1, -1, 0, "", "", 15, 100),
        AddTriggerEx ("", "x", "", 1, -1, 0, "", "", 9, 100),
        AddTrigger ("t5", "x", "", 1, -1, 0, "", "nowhere"),
        AddTrigger ("t5", "x", "", 1, -1, 0, "", "known")`,
    ),
    [0, 30006, 0, 30007, 30008, 30008, 30021, 30027, 30028, 30029, 30009, 0],
  );
  // the replaced trigger has the new match text
  assert.deepEqual(w.lua(null, `return GetTriggerInfo ("t1", 1)`), ["replaced"]);
  // a labelled trigger sending to a variable is accepted
  assert.deepEqual(
    w.lua(null, `return AddTriggerEx ("t6", "x", "", 1, -1, 0, "", "", 9, 100)`),
    [0],
  );
  // an unlabelled trigger gets a "*trigger" name
  assert.deepEqual(
    w.lua(null, `AddTrigger ("", "anon", "", 1, -1, 0, ""); return GetTriggerList ()[1]`),
    [w.lua(null, `return GetTriggerList ()[1]`)[0]],
  );
  const names = w.lua(null, `return table.concat (GetTriggerList (), ",")`)[0] as string;
  assert.match(names, /^\*trigger\d+,t1,t5,t6$/);
});

test("GetTrigger returns MUSHclient's flags, colour and wildcard", async () => {
  const w = await testWorld();
  // enabled, omit from log, keep evaluating, ignore case, one shot
  w.lua(null, `AddTrigger ("t", "Hello", "send", 1 + 2 + 8 + 16 + 32768, 3, 4, "s.wav", "")`);
  assert.deepEqual(w.lua(null, `return GetTrigger ("t")`), [
    0,
    "Hello",
    "send",
    // omit-from-log comes back as the omit-from-output bit, and the one-shot
    // bit makes the short negative, as in MUSHclient
    1 + 4 + 8 + 16 + 32768 - 65536,
    3,
    4,
    "s.wav",
    "",
  ]);
  w.lua(null, `AddTrigger ("u", "x", "", 1, 99, 11, "")`);
  assert.deepEqual(
    w.lua(null, `local r, m, s, f, c, wc = GetTrigger ("u"); return c, wc`),
    [-1, 0],
  );
  assert.deepEqual(w.lua(null, `return GetTrigger ("nope")`), [
    30005,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
});

test("triggers are found by trimmed, lower-cased name; deleting and enabling", async () => {
  const w = await testWorld();
  w.lua(null, `AddTrigger ("MyTrig", "x", "", 1, -1, 0, "")`);
  assert.deepEqual(
    w.lua(
      null,
      `return IsTrigger (" mytrig "), IsTrigger ("other"),
        EnableTrigger ("MYTRIG", false), GetTriggerInfo ("mytrig", 8),
        EnableTrigger ("mytrig"), GetTriggerInfo ("mytrig", 8),
        EnableTrigger ("nope", true),
        DeleteTrigger ("mytrig"), DeleteTrigger ("mytrig"), GetTriggerList ()`,
    ),
    [0, 30005, 0, false, 0, true, 30005, 0, 30005, null],
  );
  assert.deepEqual(
    w.lua(null, `return GetTriggerInfo ("nope", 1), GetTriggerOption ("nope", "match")`),
    [null, null],
  );
});

test("GetTriggerInfo answers its selectors", async () => {
  const w = await testWorld();
  w.lua(
    null,
    `AddTriggerEx ("t", "^a (\\\\d+)$", "go", 1 + 32 + 512 + 2048 + 16384, 2, 1, "snd", "", 2, 50)
     SetTriggerOption ("t", "group", "grp")
     SetTriggerOption ("t", "user", 77)
     SetTriggerOption ("t", "other_text_colour", 255)`,
  );
  assert.deepEqual(
    w.lua(
      null,
      `local r = {}
       for _, n in ipairs {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,25,26,27,28,29,30,31,32,33,34,36,99} do
         local v = GetTriggerInfo ("t", n)
         r [#r + 1] = tostring (v)
       end
       return table.concat (r, "|")`,
    ),
    [
      [
        "^a (\\d+)$",
        "go",
        "snd",
        "",
        "false",
        "false",
        "false",
        "true",
        "true",
        "false",
        "false",
        "false",
        "true",
        "1",
        "2",
        "50",
        "0",
        "0",
        "2",
        "0",
        "0",
        "nil",
        "true",
        "true",
        "grp",
        "t",
        "77",
        "255",
        "0",
        "0",
        "",
        "false",
        "false",
        "false",
        "nil",
      ].join("|"),
    ],
  );
  // facts the engine does not keep raise a named error
  const r = w.lua(null, `return pcall (GetTriggerInfo, "t", 24)`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /selector 24 of GetTriggerInfo is not implemented in WebMUSH yet/);
});

test("trigger options: reading, writing and MUSHclient's refusals", async () => {
  const w = await testWorld();
  w.lua(null, `AddTrigger ("t", "x", "", 1, -1, 0, "")`);
  assert.deepEqual(
    w.lua(
      null,
      `return SetTriggerOption ("t", "keep_evaluating", "y"), GetTriggerOption ("t", "keep_evaluating"),
        SetTriggerOption ("t", "keep_evaluating", false), GetTriggerOption ("t", " Keep_Evaluating "),
        SetTriggerOption ("t", "sequence", 20), GetTriggerOption ("t", "sequence"),
        SetTriggerOption ("t", "sequence", 20000), SetTriggerOption ("t", "sequence", "abc"),
        SetTriggerOption ("t", "regexp", 1), SetTriggerOption ("t", "ignore_case", 1),
        SetTriggerOption ("t", "nonsense", 1), SetTriggerOption ("nope", "sequence", 1),
        SetTriggerOption ("t", "match", ""), SetTriggerOption ("t", "match", "new *"),
        GetTriggerOption ("t", "match"), GetTriggerOption ("t", "nonsense"),
        SetTriggerOption ("t", "custom_colour", 17), GetTriggerOption ("t", "custom_colour"),
        GetTriggerInfo ("t", 19),
        SetTriggerOption ("t", "group", "a\\r\\nb"), GetTriggerOption ("t", "group"),
        SetTriggerOption ("t", "send", "a\\nb"), GetTriggerOption ("t", "send"),
        SetTriggerOption ("t", "script", "missing_function"),
        SetTriggerOption ("t", "enabled", nil), GetTriggerInfo ("t", 8)`,
    ),
    [
      0,
      1,
      0,
      0,
      0,
      20,
      30026,
      30026,
      30032,
      30032,
      30025,
      30005,
      30007,
      0,
      "new *",
      null,
      0,
      17,
      16,
      0,
      "ab",
      0,
      "a\nb",
      30009,
      0,
      false,
    ],
  );
  // a bad pattern is refused and the old one kept
  assert.deepEqual(
    w.lua(
      null,
      `AddTrigger ("r", "a", "", 33, -1, 0, "")
       return SetTriggerOption ("r", "match", "("), GetTriggerOption ("r", "match"),
         SetTriggerOption ("r", "multi_line", 1), GetTriggerOption ("r", "multi_line")`,
    ),
    [30021, "a", 0, 1],
  );
  // bad argument type for the value
  const r = w.lua(null, `return pcall (SetTriggerOption, "t", "send", {})`);
  assert.equal(r[0], false);
  assert.match(
    String(r[1]),
    /bad argument #3 to 'SetTriggerOption' \(string expected, got table\)/,
  );
});

test("wildcards are read after a trigger matches", async () => {
  const w = await testWorld({ connect: true });
  w.lua(
    null,
    `AddTrigger ("hp", "^HP (\\\\d+) (?<mp>\\\\d+)$", "", 1 + 32 + 2048, -1, 0, "")
     AddTrigger ("plain", "Name: *", "", 1 + 8, -1, 0, "")`,
  );
  assert.deepEqual(
    w.lua(null, `return GetTriggerWildcard ("hp", "1"), GetTriggerInfo ("hp", 101)`),
    ["", ""],
  );
  feed(w, "HP 12 34\r\nName: BOB\r\n");
  assert.deepEqual(
    w.lua(
      null,
      `return GetTriggerWildcard ("hp", "1"), GetTriggerWildcard ("HP", "mp"),
        GetTriggerWildcard ("hp", "0"), GetTriggerWildcard ("hp", "nosuch"),
        GetTriggerWildcard ("hp", ""), GetTriggerWildcard ("none", "1"),
        GetTriggerInfo ("hp", 101), GetTriggerInfo ("hp", 102), GetTriggerInfo ("hp", 110),
        GetTriggerInfo ("hp", 31), GetTriggerInfo ("hp", 32), GetTriggerInfo ("hp", 21),
        type (GetTriggerInfo ("hp", 22)),
        GetTriggerWildcard ("plain", "1"), GetTriggerInfo ("plain", 101)`,
    ),
    [
      "12",
      "34",
      "HP 12 34",
      "",
      null,
      null,
      "12",
      "34",
      "hp 12 34",
      3,
      "HP 12 34",
      1,
      "number",
      "BOB",
      "BOB",
    ],
  );
  // lower-case wildcards are lower-cased in the kept list only
  w.lua(null, `SetTriggerOption ("plain", "lowercase_wildcard", 1)`);
  feed(w, "Name: SUE\r\n");
  assert.deepEqual(
    w.lua(null, `return GetTriggerWildcard ("plain", "1"), GetTriggerInfo ("plain", 101)`),
    ["SUE", "sue"],
  );
  // a new pattern has matched nothing yet
  w.lua(null, `SetTriggerOption ("hp", "match", "^MP (\\\\d+)$")`);
  assert.deepEqual(
    w.lua(null, `return GetTriggerWildcard ("hp", "1"), GetTriggerInfo ("hp", 31)`),
    ["", 0],
  );
});

test("a trigger cannot delete itself while its script runs", async () => {
  const w = await withPlugin();
  w.lua(P, `AddTrigger ("me", "delete me", "", 1, -1, 0, "", "self_delete")`);
  feed(w, "delete me\r\n");
  assert.deepEqual(w.lua(P, `return deleted_self, IsTrigger ("me")`), [30063, 0]);
});

test("StopEvaluatingTriggers stops the triggers after the one that called it", async () => {
  const w = await testWorld({ connect: true });
  w.lua(
    null,
    `AddTriggerEx ("first", "stop here", "StopEvaluatingTriggers ()", 1 + 8, -1, 0, "", "", 12, 10)
     AddTriggerEx ("second", "stop here", "second_ran = true", 1, -1, 0, "", "", 12, 20)`,
  );
  feed(w, "stop here\r\n");
  assert.deepEqual(w.lua(null, `return second_ran, GetTriggerInfo ("first", 21)`), [null, 1]);
});

test("items belong to the owner that added them; GetPlugin... forms read another's", async () => {
  const w = await withPlugin();
  w.lua(
    P,
    `AddTrigger ("mine", "x", "", 1, -1, 0, "")
            AddAlias ("pa", "pa", "", 1)
            AddTimer ("pt", 0, 1, 0, "", 0)`,
  );
  w.lua(null, `AddTrigger ("world_t", "y", "", 1, -1, 0, "")`);
  assert.deepEqual(
    w.lua(null, `return IsTrigger ("mine"), table.concat (GetTriggerList (), ",")`),
    [30005, "world_t"],
  );
  assert.deepEqual(
    w.lua(P, `return IsTrigger ("world_t"), table.concat (GetTriggerList (), ",")`),
    [30005, "from_file,mine"],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return table.concat (GetPluginTriggerList ("${P}"), ","),
        GetPluginTriggerInfo ("${P}", "mine", 1), GetPluginTriggerOption ("${P}", "from_file", "group"),
        GetPluginTriggerList ("${"d".repeat(24)}"), GetPluginTriggerInfo ("nope", "mine", 1),
        GetPluginAliasList ("${P}")[1], GetPluginAliasInfo ("${P}", "pa", 1),
        GetPluginAliasOption ("${P}", "pa", "enabled"),
        GetPluginTimerList ("${P}")[1], GetPluginTimerInfo ("${P}", "pt", 2),
        GetPluginTimerOption ("${P}", "pt", "minute")`,
    ),
    ["from_file,mine", "x", "fg", null, null, "pa", "pa", 1, "pt", 1, 1],
  );
  // "" is the world, from a plugin
  assert.deepEqual(
    w.lua(
      P,
      `return table.concat (GetPluginTriggerList (""), ","), GetPluginTriggerInfo ("", "world_t", 1),
      GetPluginAliasList (""), GetPluginTimerList ("")`,
    ),
    ["world_t", "y", null, null],
  );
  // a plugin's group functions act on its own items only
  w.lua(null, `SetTriggerOption ("world_t", "group", "fg")`);
  assert.deepEqual(w.lua(P, `return EnableTriggerGroup ("fg", false)`), [1]);
  assert.deepEqual(w.lua(null, `return GetTriggerInfo ("world_t", 8)`), [true]);
});

test("AddAlias, its flags, and wildcards when it matches", async () => {
  const w = await withPlugin();
  assert.deepEqual(
    w.lua(
      P,
      `return AddAlias ("a1", "go *", "", 1, "on_alias"), AddAlias ("A1", "x", "", 1),
        AddAlias ("a2", "", "", 1), AddAlias ("bad name", "x", "", 1),
        AddAlias ("a3", "(", "", 128), AddAlias ("a4", "x", "", 1, "missing"),
        AddAlias ("sw", "walk", "2n", 1 + 2048 + 32768), AddAlias ("q", "queue", "", 1 + 4096 + 256)`,
    ),
    [0, 30011, 30012, 30008, 30021, 30009, 0, 0],
  );
  assert.deepEqual(w.lua(P, `return GetAlias ("sw")`), [
    0,
    "walk",
    "2n",
    1 + 2048 + 32768 - 65536,
    "",
  ]);
  assert.deepEqual(w.lua(P, `return GetAlias ("q")`), [0, "queue", "", 1 + 4096 + 256, ""]);
  assert.deepEqual(
    w.lua(P, `return GetAliasInfo ("sw", 18), GetAliasInfo ("q", 18), GetAliasInfo ("q", 5)`),
    [11, 8, true],
  );
  w.type("go north");
  assert.deepEqual(
    w.lua(
      P,
      `return seen_alias, GetAliasWildcard ("a1", "1"), GetAliasInfo ("a1", 101),
        GetAliasInfo ("a1", 110), GetAliasInfo ("a1", 11), GetAliasInfo ("a1", 24),
        GetAliasInfo ("a1", 25), GetAliasInfo ("a1", 27), GetAliasInfo ("a1", 12)`,
    ),
    ["north", "north", "north", "go north", 1, 2, "go north", true, 0],
  );
  assert.deepEqual(
    w.lua(
      P,
      `return SetAliasOption ("a1", "sequence", 5), GetAliasOption ("a1", "sequence"),
        SetAliasOption ("a1", "regexp", "y"), SetAliasOption ("a1", "match", ""),
        SetAliasOption ("a1", "menu", "y"), GetAliasInfo ("a1", 12),
        IsAlias ("A1"), DeleteAlias ("a1"), DeleteAlias ("a1"), EnableAlias ("a1", true)`,
    ),
    [0, 5, 30032, 30012, 0, 1, 0, 0, 30010, 30010],
  );
  assert.deepEqual(w.lua(null, `return GetAliasList ()`), [null]);
});

test("AddTimer, GetTimer, timer info and options", async () => {
  const w = await testWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return AddTimer ("t1", 0, 0, 5, "tick", 1 + 16), AddTimer ("T1", 0, 0, 5, "", 1),
        AddTimer ("t2", 24, 0, 0, "", 1), AddTimer ("t2", 0, 60, 0, "", 1),
        AddTimer ("t2", 0, 0, 60, "", 1), AddTimer ("t2", 0, 0, 0, "", 1),
        AddTimer ("at", 0, 0, 0, "", 1 + 2), AddTimer ("bad name", 0, 0, 5, "", 1),
        AddTimer ("t3", 0, 0, 5, "", 1, "missing"), AddTimer ("t1", 0, 1, 0, "x", 1 + 1024)`,
    ),
    [0, 30018, 30022, 30022, 30022, 30022, 0, 30008, 30009, 0],
  );
  assert.deepEqual(w.lua(null, `return GetTimer ("t1")`), [0, 0, 1, 0, "x", 1, ""]);
  assert.deepEqual(w.lua(null, `return GetTimer ("nope")`), [
    30017,
    null,
    null,
    null,
    null,
    null,
    null,
  ]);
  w.lua(null, `AddTimer ("n", 0, 0, 2.5, "note text", 1 + 4 + 8 + 32 + 16384)`);
  assert.deepEqual(
    w.lua(
      null,
      `return GetTimerInfo ("n", 1), GetTimerInfo ("n", 2), GetTimerInfo ("n", 3), GetTimerInfo ("n", 4),
        GetTimerInfo ("n", 6), GetTimerInfo ("n", 7), GetTimerInfo ("n", 8), GetTimerInfo ("n", 13),
        GetTimerInfo ("n", 14), GetTimerInfo ("n", 15), GetTimerInfo ("n", 16), GetTimerInfo ("n", 17),
        GetTimerInfo ("n", 20), GetTimerInfo ("n", 22), GetTimerInfo ("n", 99),
        GetTimerInfo ("n", 12) - GetTimerInfo ("n", 11)`,
    ),
    [0, 0, 2.5, "note text", true, true, false, 2.5, true, true, false, true, 11, "n", null, 2],
  );
  const r = w.lua(null, `return pcall (GetTimerInfo, "n", 18)`);
  assert.equal(r[0], false);
  // options: hour/minute/second are the interval for an interval timer
  assert.deepEqual(
    w.lua(
      null,
      `return SetTimerOption ("t1", "minute", 2), GetTimerOption ("t1", "minute"), GetTimerInfo ("t1", 13),
        SetTimerOption ("t1", "second", "1.5"), GetTimerOption ("t1", "second"),
        SetTimerOption ("t1", "hour", 24), SetTimerOption ("t1", "minute", "x"),
        SetTimerOption ("t1", "nonsense", 1), SetTimerOption ("nope", "hour", 1),
        SetTimerOption ("t1", "group", "g"), GetTimerOption ("t1", "group"),
        GetTimerOption ("t1", "enabled"), GetTimerOption ("t1", "match")`,
    ),
    [0, 2, 120, 0, 1.5, 30026, 30026, 30025, 30017, 0, "g", 1, null],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return IsTimer ("T1"), IsTimer ("none"), ResetTimer ("t1"), ResetTimer ("none"),
      EnableTimer ("t1", false), GetTimerInfo ("t1", 6), DeleteTimer ("t1"), DeleteTimer ("t1")`,
    ),
    [0, 30017, 0, 30017, 0, false, 0, 30017],
  );
});

test("SetTimerOption at_time copies an interval to a time of day", async () => {
  const w = await testWorld();
  w.lua(null, `AddTimer ("q", 1, 30, 15, "", 1)`);
  assert.deepEqual(
    w.lua(
      null,
      `return SetTimerOption ("q", "at_time", "y"), GetTimerOption ("q", "hour"),
        GetTimerOption ("q", "minute"), GetTimerOption ("q", "second"), GetTimerInfo ("q", 8)`,
    ),
    [0, 1, 30, 15, true],
  );
});

test("SetTimerOption at_time copies a time of day to an interval", async () => {
  const w = await testWorld();
  w.lua(null, `AddTimer ("r", 13, 45, 10, "", 1 + 2)`);
  assert.deepEqual(
    w.lua(
      null,
      `return GetTimerInfo ("r", 8), SetTimerOption ("r", "at_time", "n"), GetTimerOption ("r", "hour"),
        GetTimerOption ("r", "minute"), GetTimerOption ("r", "second"), GetTimerInfo ("r", 8)`,
    ),
    [true, 0, 13, 45, 10, false],
  );
});

test("a timer fires on the clock and ResetTimer moves its due time", async () => {
  const w = await testWorld({ connect: true });
  w.lua(null, `AddTimer ("tick", 0, 0, 5, "tick fired", 1 + 16)`);
  w.loop.advance(3000);
  w.lua(null, `ResetTimer ("tick")`);
  w.loop.advance(3000);
  assert.ok(!w.lines().includes("tick fired"), w.lines().join("|"));
  w.loop.advance(2500);
  assert.ok(w.lines().includes("tick fired"), w.lines().join("|"));
  assert.deepEqual(w.lua(null, `return GetTimerInfo ("tick", 10)`), [1]);
  // a timer that is not active while closed waits for a connection
  const closed = await testWorld();
  closed.lua(null, `AddTimer ("tick", 0, 0, 5, "tick fired", 1 + 16)`);
  closed.loop.advance(6000);
  assert.ok(!closed.lines().includes("tick fired"), closed.lines().join("|"));
});

test("DoAfter and its relatives add one-shot timers for the calling owner", async () => {
  const w = await withPlugin();
  assert.deepEqual(
    w.lua(
      null,
      `return DoAfter (0.05, "x"), DoAfterSpecial (1, "x", 99), DoAfter (86400, "x"),
        DoAfterSpecial (1, "x", -1)`,
    ),
    [30022, 30026, 30022, 30026],
  );
  assert.deepEqual(
    w.lua(null, `return DoAfter (2, "west"), DoAfterNote (1, "world note")`),
    [0, 0],
  );
  assert.deepEqual(w.lua(P, `return DoAfterNote (1.5, "plugin note")`), [0]);
  // the plugin's timer is the plugin's
  assert.deepEqual(w.lua(null, `return #GetTimerList (), #GetPluginTimerList ("${P}")`), [2, 1]);
  const name = w.lua(P, `return GetTimerList ()[1]`)[0] as string;
  assert.match(name, /^\*timer\d{10}$/);
  assert.deepEqual(
    w.lua(
      P,
      `return GetTimerInfo ("${name}", 7), GetTimerInfo ("${name}", 14),
      GetTimerInfo ("${name}", 17), GetTimerInfo ("${name}", 16), GetTimerInfo ("${name}", 3)`,
    ),
    [true, true, true, true, 1.5],
  );
  w.loop.advance(3000);
  assert.ok(w.lines().includes("world note"), w.lines().join("|"));
  assert.ok(w.lines().includes("plugin note"), w.lines().join("|"));
  assert.ok(
    w.output.sent.some((s) => s.startsWith("west")),
    JSON.stringify(w.output.sent),
  );
  // one-shot: gone once fired
  assert.deepEqual(w.lua(null, `return GetTimerList ()`), [null]);
  assert.deepEqual(w.lua(P, `return GetTimerList ()`), [null]);
  // speedwalk
  assert.deepEqual(
    w.lua(null, `return DoAfterSpeedWalk (1, "2n"), GetTimerInfo (GetTimerList ()[1], 15)`),
    [0, true],
  );
});

test("group functions and temporary items", async () => {
  const w = await testWorld();
  w.lua(
    null,
    `AddTrigger ("t1", "a", "", 1, -1, 0, ""); SetTriggerOption ("t1", "group", "g")
     AddTrigger ("t2", "b", "", 1 + 16384, -1, 0, ""); SetTriggerOption ("t2", "group", "g")
     AddAlias ("a1", "a", "", 1 + 16384); SetAliasOption ("a1", "group", "g")
     AddTimer ("m1", 0, 1, 0, "", 1 + 16384); SetTimerOption ("m1", "group", "g")
     AddTimer ("m2", 0, 1, 0, "", 1)`,
  );
  assert.deepEqual(
    w.lua(
      null,
      `return EnableGroup ("g", false), GetTriggerInfo ("t1", 8), GetAliasInfo ("a1", 6),
        GetTimerInfo ("m1", 6), EnableGroup ("", true), EnableTriggerGroup ("g"),
        EnableAliasGroup ("g", true), EnableTimerGroup ("g", true), EnableTimerGroup ("nope", true),
        GetTriggerInfo ("t1", 8)`,
    ),
    [4, false, false, false, 0, 2, 1, 1, 0, true],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return DeleteTemporaryTriggers (), DeleteTemporaryAliases (), DeleteTemporaryTimers (),
        DeleteTemporaryTimers ()`,
    ),
    [1, 1, 1, 0],
  );
  w.lua(
    null,
    `AddAlias ("a2", "a", "", 1); SetAliasOption ("a2", "group", "g")
     SetTimerOption ("m2", "group", "g")`,
  );
  assert.deepEqual(
    w.lua(
      null,
      `return DeleteTriggerGroup (""), DeleteGroup ("g"), GetTriggerList (), GetAliasList (),
        GetTimerList (), DeleteAliasGroup ("g"), DeleteTimerGroup ("g")`,
    ),
    [0, 3, null, null, null, 0, 0],
  );
});

/** Two timers due together. The first runs `act` once, the second counts its firings in `fired`. */
async function twoTimers(act: string, second = "1 + 32") {
  const w = await testWorld({ connect: true });
  w.lua(
    null,
    `fired = 0
     function second () fired = fired + 1 end
     function first () if not done then done = true; ${act} end end
     AddTimer ("a", 0, 0, 1, "", 1 + 32, "first")
     AddTimer ("b", 0, 0, 1, "", ${second}, "second")`,
  );
  return w;
}

test("a timer reset, changed or replaced by an earlier timer in the same check waits its own interval", async () => {
  for (const [act, seconds, left] of [
    [`ResetTimer ("b")`, 1, 0],
    [`SetTimerOption ("b", "second", 3)`, 3, 0],
    [`AddTimer ("b", 0, 0, 2, "", 1 + 32 + 1024, "second")`, 2, 0],
    [`AddTimer ("b", 0, 0, 2, "", 1 + 4 + 32 + 1024, "second")`, 2, 30017],
  ] as const) {
    const w = await twoTimers(act);
    const state = () => w.lua(null, `return done, fired, IsTimer ("b")`);
    w.loop.advance(1200, 50);
    assert.deepEqual(state(), [true, 0, 0], act);
    w.loop.advance(seconds * 1000 - 250, 50);
    assert.deepEqual(state(), [true, 0, 0], act);
    w.loop.advance(400, 50);
    assert.deepEqual(state(), [true, 1, left], act);
  }
});

test("a timer deleted or disabled by an earlier timer in the same check does not fire", async () => {
  for (const [act, left] of [
    [`DeleteTimer ("b")`, 30017],
    [`EnableTimer ("b", false)`, 0],
  ] as const) {
    const w = await twoTimers(act);
    w.loop.advance(3000, 50);
    assert.deepEqual(w.lua(null, `return done, fired, IsTimer ("b")`), [true, 0, left], act);
  }
});

test("a timer not active when closed does not fire after an earlier timer in the same check disconnects", async () => {
  const closed = await twoTimers("Disconnect ()", "1");
  closed.loop.advance(1200, 50);
  assert.deepEqual(closed.lua(null, `return done, fired, IsTimer ("b")`), [true, 0, 0]);
  const active = await twoTimers("Disconnect ()");
  active.loop.advance(1200, 50);
  assert.deepEqual(active.lua(null, `return done, fired`), [true, 1]);
});

test("a timer whose script replaces it with a one-shot: the new one is kept and fires once", async () => {
  for (const [flags, script] of [
    ["1 + 4 + 32", true],
    ["1 + 32", true],
    ["1 + 4 + 32", false],
  ] as const) {
    const w = await testWorld({ connect: true });
    w.lua(
      null,
      `fired = 0
       function again ()
         fired = fired + 1
         if fired == 1 then AddTimer ("t", 0, 0, 1, "", 1 + 4 + 32 + 1024, "again") end
       end
       AddTimer ("t", 0, 0, 1, "${script ? "" : "again ()"}", ${flags}, "${script ? "again" : ""}")
       ${script ? "" : `SetTimerOption ("t", "send_to", 12)`}`,
    );
    const state = () => w.lua(null, `return fired, IsTimer ("t")`);
    w.loop.advance(1200, 50);
    assert.deepEqual(state(), [1, 0], flags);
    w.loop.advance(1200, 50);
    assert.deepEqual(state(), [2, 30017], flags);
    w.loop.advance(2000, 50);
    assert.deepEqual(state(), [2, 30017], flags);
  }
});

test("when a timer reloads its own plugin through Execute, the timers due with it do not fire in the new copy", async () => {
  const w = await testWorld({
    files: {
      "worlds\\test.mcl": worldXml({ plugins: ["ticking.xml"] }),
      "worlds\\plugins\\ticking.xml": pluginXml({
        name: "Ticking",
        id: P,
        script: `
Note ("loaded")
function after () Note ("after") end
function tick () Note ("tick") end
AddTimer ("a", 0, 0, 1, "reload it", 1 + 32, "after")
SetTimerOption ("a", "send_to", 10)
AddTimer ("b", 0, 0, 1, "", 1 + 32, "tick")`,
      }),
    },
    worldFile: "worlds\\test.mcl",
    connect: true,
  });
  w.lua(
    null,
    `AddAlias ("r", "reload it", "code = ReloadPlugin ('${P}')", 1)
     SetAliasOption ("r", "send_to", 12)`,
  );
  w.loop.advance(1200, 50);
  assert.deepEqual(w.lua(null, "return code"), [0]);
  assert.deepEqual(
    w.lines().filter((l) => ["loaded", "after", "tick"].includes(l)),
    ["loaded", "loaded"],
  );
});

test("an error names the item: the label, else the match text or a timer's internal name", async () => {
  const w = await testWorld({ connect: true });
  w.lua(
    null,
    `SetOption ("wrap_column", 200)
     SetOption ("script_errors_to_output_window", 1)
     function bad () error ("oops", 0) end`,
  );
  const m = w.core.model;
  const long = "a rather long pattern with no label, more than Lua shows *";
  for (const name of ["Lab_T", ""]) {
    for (const [what, how] of [
      ["function", { script: "bad" }],
      ["chunk", { send_to: 12, send: "error ('oops')" }],
      ["late", { send_to: 14, send: "error ('oops')" }],
    ] as const) {
      const label = name === "" ? "" : `${name}_${what}`;
      m.triggers.add({ name: label, match: `${what}${name} *`, ...how });
      if (what === "late") continue;
      m.aliases.add({ name: label, match: `${what}${name} *`, ...how });
      m.timers.add({ name: label, every_second: 1, one_shot: true, active_closed: true, ...how });
    }
  }
  m.aliases.add({ match: long, send_to: 12, send: "error ('oops')" });
  const internal = (names: readonly string[]): string[] => names.filter((n) => n.startsWith("*"));
  const triggers = new Map(
    m.triggers.ordered().map((t) => [t.fields.match, t.internalName] as const),
  );
  const [functionTimer, chunkTimer] = internal(m.timers.names());

  /** What `act` adds to the output about errors, and the page's notices. */
  const seen = (act: () => void): { notes: string[]; notices: string[] } => {
    const from = w.lines().length;
    w.output.notices.length = 0;
    act();
    return {
      notes: w
        .lines()
        .slice(from - 1)
        .filter((l) => /^(Function|Reason|Immediate|\[string)/.test(l)),
      notices: w.output.notices.flatMap((n) =>
        n.notice === "scriptError"
          ? [`${n.source.item.type} ${String.fromCharCode(...n.source.item.name)}`]
          : [],
      ),
    };
  };
  const inFunction = (type: string, reason: string) => [
    `Function/Sub: bad called by ${type}`,
    `Reason: processing ${type} ${reason}`,
  ];
  const inChunk = (chunk: string) => ["Immediate execution", `[string "${chunk}"]:1: oops`];

  assert.deepEqual(
    seen(() => feed(w, "functionLab_T one\r\n")),
    {
      notes: inFunction("trigger", '"Lab_T_function" when matching line: "functionLab_T one"'),
      notices: ["trigger Lab_T_function"],
    },
  );
  assert.deepEqual(
    seen(() => feed(w, "function two\r\n")),
    {
      notes: inFunction("trigger", '"function *" when matching line: "function two"'),
      notices: ["trigger function *"],
    },
  );
  for (const what of ["chunk", "late"]) {
    assert.deepEqual(
      seen(() => feed(w, `${what}Lab_T one\r\n`)),
      { notes: inChunk(`Trigger: lab_t_${what}`), notices: [`trigger Lab_T_${what}`] },
    );
    assert.deepEqual(
      seen(() => feed(w, `${what} two\r\n`)),
      {
        notes: inChunk(`Trigger: ${triggers.get(`${what} *`)}`),
        notices: [`trigger ${what} *`],
      },
    );
  }
  assert.deepEqual(
    seen(() => w.type("functionLab_T one")),
    { notes: inFunction("alias", '"Lab_T_function"'), notices: ["alias Lab_T_function"] },
  );
  assert.deepEqual(
    seen(() => w.type("function two")),
    { notes: inFunction("alias", '"function *"'), notices: ["alias function *"] },
  );
  assert.deepEqual(
    seen(() => w.type("chunkLab_T one")),
    { notes: inChunk("Alias: Lab_T_chunk"), notices: ["alias Lab_T_chunk"] },
  );
  assert.deepEqual(
    seen(() => w.type("chunk two")),
    { notes: inChunk("Alias: chunk *"), notices: ["alias chunk *"] },
  );
  // Lua shows the start of a long chunk name.
  assert.deepEqual(
    seen(() => w.type(long.replace("*", "one"))).notes,
    inChunk("Alias: a rather long pattern with no label,..."),
  );
  assert.deepEqual(
    seen(() => w.loop.advance(1200, 50)),
    {
      notes: [
        ...inFunction("timer", `"${functionTimer}"`),
        ...inChunk(`Timer: ${chunkTimer}`),
        ...inChunk("Timer: Lab_T_chunk"),
        ...inFunction("timer", '"Lab_T_function"'),
      ],
      notices: [
        `timer ${functionTimer}`,
        `timer ${chunkTimer}`,
        "timer Lab_T_chunk",
        "timer Lab_T_function",
      ],
    },
  );
});

test("a multi-line trigger's error quotes the last line only", async () => {
  const w = await testWorld({ connect: true });
  w.lua(
    null,
    `SetOption ("wrap_column", 200)
     SetOption ("script_errors_to_output_window", 1)
     function bad () error ("oops", 0) end`,
  );
  w.core.model.triggers.add({
    match: "one\\ntwo\\n$",
    regexp: true,
    multi_line: true,
    lines_to_match: 2,
    script: "bad",
  });
  feed(w, "one\r\ntwo\r\n");
  assert.ok(
    w.lines().includes('Reason: processing trigger "one\\ntwo\\n$" when matching line: "two"'),
  );
});
