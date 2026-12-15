// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The built-in mapper and the colour map through the real VM and core: the
// list's functions and their codes, the list filled from what is sent while
// mapping is on (reverses removed, comments kept), the failure line, the
// speedwalk string, GetInfo 112 and 223; MapColour and the lines the page is
// sent; Reset.

import assert from "node:assert/strict";
import { test } from "node:test";
import { enc, testWorld } from "./world-testing.test.ts";

function mud(w: Awaited<ReturnType<typeof testWorld>>, text: string): void {
  w.core.submit({ kind: "data", bytes: enc(text) });
  w.loop.run();
}

test("the list's functions and their codes", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `return GetMappingCount (), DeleteLastMapItem (), DeleteAllMapItems (),
              AddToMapper ("", ""), AddToMapper ("x/y", "z"), AddToMapper ("in", "(out)"),
              AddMapperComment ("a {b}"), AddToMapper ("enter", ""), AddToMapper ("", "back"),
              AddMapperComment ("here"), GetMappingCount (), GetMappingItem (0),
              GetMappingItem (1), GetMappingItem (2), GetMappingItem (3), GetMappingItem (-1),
              GetInfo (223)`,
    ),
    [
      0,
      30024,
      30024,
      30023,
      30023,
      30023,
      30023,
      0,
      0,
      0,
      3,
      "enter/",
      "/back",
      "{here}",
      null,
      null,
      3,
    ],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return DeleteLastMapItem (), GetMappingCount (), DeleteAllMapItems (), GetMappingCount ()`,
    ),
    [0, 2, 0, 0],
  );
  assert.deepEqual(
    w.lua(
      null,
      `local a = { GetMapping (), GetInfo (112), GetRemoveMapReverses () }
       EnableMapping () SetRemoveMapReverses (0)
       local b = { GetMapping (), GetInfo (112), GetRemoveMapReverses () }
       SetMapping (false) SetRemoveMapReverses (2)
       local c = { GetMapping (), GetRemoveMapReverses () }
       SetMapping () local d = GetMapping () EnableMapping (false)
       return a [1], a [2], a [3], b [1], b [2], b [3], c [1], c [2], d, GetMapping ()`,
    ),
    [false, false, true, true, true, false, false, true, true, false],
  );
});

test("the speedwalk string counts repeats, brackets long moves, puts comments on lines", async () => {
  const w = await testWorld({});
  w.lua(
    null,
    `for _, d in ipairs { "n", "n", "n", "e", "ne", "ne" } do AddToMapper (d, "") end
     AddMapperComment ("gate")
     AddToMapper ("s", "")
     AddToMapper ("climb", "descend")`,
  );
  assert.deepEqual(w.lua(null, `return GetMappingString ()`), [
    "3(n/) (e/) 2(ne/) \r\n{gate}\r\n(s/) (climb/descend) ",
  ]);
  w.lua(null, `DeleteAllMapItems () for i = 1, 101 do AddMapperComment ("") end`);
  // "{}" is not a comment to the speedwalk (it needs more than two bytes).
  assert.deepEqual(w.lua(null, `return GetMappingString ()`), ["99({}) 2({}) "]);
});

test("lines sent while mapping is on fill the list; reverses are removed", async () => {
  const w = await testWorld({ connect: true });
  w.type("north");
  assert.deepEqual(w.lua(null, `return GetMappingCount ()`), [0]);
  w.lua(null, `EnableMapping (true)`);
  for (const c of ["north", "  N", "east", "look", "WEST", "ne", "f"]) w.type(c);
  w.lua(null, `Send ("up") Send ("north ")`);
  assert.deepEqual(
    w.lua(
      null,
      `local t = {} for i = 0, GetMappingCount () - 1 do t [#t + 1] = GetMappingItem (i) end
                 return table.concat (t, " ")`,
    ),
    ["n n ne f u"],
  );
  // A comment at the end is looked past for the reverse, and kept when the
  // move is not a reverse.
  w.lua(null, `AddMapperComment ("hall")`);
  w.type("d");
  assert.deepEqual(w.lua(null, `return GetMappingString ()`), ["2n (ne) f "]);
  w.lua(null, `AddMapperComment ("hall")`);
  w.type("s");
  assert.deepEqual(
    w.lua(null, `return GetMappingItem (GetMappingCount () - 1), GetMappingCount ()`),
    ["s", 6],
  );
  assert.deepEqual(w.lua(null, `return GetMappingItem (4)`), ["{hall}"]);
  // A special move is reversed by its own reverse.
  w.lua(null, `AddToMapper ("climb", "w")`);
  w.type("w");
  assert.deepEqual(w.lua(null, `return GetMappingItem (GetMappingCount () - 1)`), ["s"]);
  w.type("e");
  assert.deepEqual(w.lua(null, `return GetMappingItem (GetMappingCount () - 1)`), ["e"]);
  // Without removal of reverses, every move is added.
  w.lua(null, `SetRemoveMapReverses (0) DeleteAllMapItems ()`);
  w.type("n");
  w.type("s");
  assert.deepEqual(w.lua(null, `return GetMappingString ()`), ["n s "]);
});

test("the failure line removes the last move, as text or as a pattern", async () => {
  const w = await testWorld({ connect: true });
  w.lua(null, `EnableMapping (true)`);
  w.type("n");
  w.type("e");
  mud(w, "Alas, you cannot go that way.\r\n");
  assert.deepEqual(w.lua(null, `return GetMappingString ()`), ["n "]);
  mud(w, "Alas, you cannot go that way!\r\n");
  assert.deepEqual(w.lua(null, `return GetMappingCount ()`), [1]);
  w.lua(
    null,
    `SetAlphaOption ("mapping_failure", "^You can't go (north|east)") SetOption ("map_failure_regexp", 1)`,
  );
  mud(w, "You can't go east.\r\n");
  assert.deepEqual(w.lua(null, `return GetMappingCount ()`), [0]);
  mud(w, "You can't go east.\r\n");
  assert.deepEqual(w.lua(null, `return GetMappingCount ()`), [0]);
  // While mapping is off, nothing is removed.
  w.lua(null, `AddToMapper ("x", "y") EnableMapping (false)`);
  mud(w, "You can't go north.\r\n");
  assert.deepEqual(w.lua(null, `return GetMappingCount ()`), [1]);
});

test("the colour map: set, read back, listed; the page's lines translated", async () => {
  const w = await testWorld({ connect: true });
  assert.deepEqual(
    w.lua(
      null,
      `MapColour (0xC0C0C0, 0x00D7FF) MapColour (-1, 5)
       local t = MapColourList ()
       return GetMapColour (0xC0C0C0), GetMapColour (123), GetMapColour (-1), t [0xC0C0C0],
              t [4294967295]`,
    ),
    [0x00d7ff, 123, 5, 0x00d7ff, 5],
  );
  w.output.batches.length = 0;
  mud(w, "plain text\r\n");
  const runs = w.output.batches
    .flat()
    .flatMap((c) => (c.op === "finish" ? c.line.runs.map((r) => [r.fore, r.back]) : []));
  assert.deepEqual(runs, [[0x00d7ff, 0x000000]]);
  // What scripts read is not translated.
  assert.deepEqual(
    w.lua(null, `return GetStyleInfo (GetLinesInBufferCount (), 1, 14)`),
    [0xc0c0c0],
  );
});

test("Reset puts the style of what follows back to the default", async () => {
  const w = await testWorld({ connect: true });
  mud(w, "\x1b[31mred");
  w.lua(null, `Reset ()`);
  mud(w, " plain\r\n");
  const finished = w.output.batches.flat().filter((c) => c.op === "finish");
  const last = finished[finished.length - 1];
  assert.ok(last !== undefined && last.op === "finish");
  assert.deepEqual(
    last.line.runs.map((r) => [r.length, r.fore]),
    [
      [3, 0x000080],
      [6, 0xc0c0c0],
    ],
  );
  const idle = await testWorld({});
  assert.deepEqual(idle.lua(null, `return select ("#", Reset ())`), [0]);
});
