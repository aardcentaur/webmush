// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The world's own ANSI colours: read from its file, used for MUD output,
// changed by scripts for the lines that follow, written back when the world
// is saved; and the world's modified flag.

import assert from "node:assert/strict";
import { test } from "node:test";
import { enc, INSTALL, type TestWorld, testWorld, worldXml } from "./world-testing.test.ts";
import { text } from "./bytes.ts";

/** A `<colours>` section: normal red is 0x0000C8 (RGB 200,0,0) and bold green 0x32FF32. */
const COLOURS = `<colours>
<ansi>
 <normal>
   <colour seq="2" rgb="#C80000" />
 </normal>
 <bold>
   <colour seq="3" rgb="#32FF32" />
 </bold>
</ansi>
</colours>`;

async function world(items = COLOURS, extra?: string): Promise<TestWorld> {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ items, ...(extra === undefined ? {} : { extra }) }),
    },
    worldFile: "worlds\\w.mcl",
    connect: true,
  });
}

function mud(w: TestWorld, s: string): void {
  w.core.submit({ kind: "data", bytes: enc(s) });
  w.loop.run();
}

/** The first run's text colour of each buffered line whose text is `want`. */
function foreOf(w: TestWorld, want: string): number[] {
  const out: number[] = [];
  for (let i = 1; i <= w.core.buffer.count(); i++) {
    const line = w.core.buffer.line(i);
    if (line?.text === want) out.push(line.runs[0]?.fore ?? -1);
  }
  return out;
}

test("MUD output is drawn in the colours the world file gives", async () => {
  const w = await world();
  mud(w, "\x1b[31mred\x1b[0m\r\n\x1b[1;32mgreen\x1b[0m\r\n\x1b[34mblue\x1b[0m\r\n");
  assert.deepEqual(foreOf(w, "red"), [0x0000c8]);
  assert.deepEqual(foreOf(w, "green"), [0x32ff32]);
  // a colour the file leaves alone is MUSHclient's default
  assert.deepEqual(foreOf(w, "blue"), [0x800000]);
  assert.deepEqual(
    w.lua(null, `return GetNormalColour (2), GetBoldColour (3), GetNormalColour (5)`),
    [0x0000c8, 0x32ff32, 0x800000],
  );
});

test("a script's change of colour shows in the lines decoded after it", async () => {
  const w = await world();
  mud(w, "\x1b[31mbefore\x1b[0m\r\n");
  w.lua(null, `SetNormalColour (2, 0x123456); SetBoldColour (8, 0x7f000000 + 0x654321)`);
  mud(w, "\x1b[31mafter\x1b[0m\r\n\x1b[1;37mwhite\x1b[0m\r\n");
  // the line already shown keeps its colour
  assert.deepEqual(foreOf(w, "before"), [0x0000c8]);
  assert.deepEqual(foreOf(w, "after"), [0x123456]);
  // kept as 24 bits
  assert.deepEqual(foreOf(w, "white"), [0x654321]);
  assert.deepEqual(
    w.lua(null, `return GetNormalColour (2), GetBoldColour (8)`),
    [0x123456, 0x654321],
  );
  // outside 1 to 8 nothing changes and nothing is returned
  assert.deepEqual(
    w.lua(null, `return SetNormalColour (0, 1), SetBoldColour (9, 1), GetNormalColour (9)`),
    [null, null, 0],
  );
  assert.deepEqual(
    [...w.core.model.ansiNormal],
    [0x000000, 0x123456, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0],
  );
  // a plugin may change them too: they are the world's
  assert.deepEqual(w.lua(null, `return SetNormalColour ("3", "255")`), []);
  assert.equal(w.core.model.ansiNormal[2], 255);
  assert.throws(() => w.lua(null, `SetBoldColour (1)`), /bad argument #2 to 'SetBoldColour'/);
});

test("a trigger's colour condition follows the world's colours", async () => {
  const w = await world(
    `${COLOURS}
<triggers>
  <trigger enabled="y" match="hit *" match_text_colour="y" text_colour="1" send_to="12"
   sequence="100"><send>hits = (hits or 0) + 1</send></trigger>
</triggers>`,
  );
  mud(w, "\x1b[31mhit one\x1b[0m\r\n\x1b[32mhit two\x1b[0m\r\n");
  assert.deepEqual(w.lua(null, `return hits`), [1]);
  w.lua(null, `SetNormalColour (2, 0x0a0b0c)`);
  mud(w, "\x1b[31mhit three\x1b[0m\r\n");
  assert.deepEqual(w.lua(null, `return hits`), [2]);
});

test("a changed custom colour reaches the decoder", async () => {
  const w = await world(COLOURS, `custom_16_is_default_colour="y"`);
  mud(w, "plain one\r\n");
  w.lua(null, `SetCustomColourText (16, 0x00aabb)`);
  mud(w, "plain two\r\n");
  assert.notEqual(foreOf(w, "plain one")[0], 0x00aabb);
  assert.deepEqual(foreOf(w, "plain two"), [0x00aabb]);
});

test("saving writes every ANSI colour and a reload keeps them", async () => {
  const w = await world();
  w.lua(null, `SetBoldColour (1, 0x010203); SetNormalColour (8, 0x0a0b0c)`);
  assert.deepEqual(w.lua(null, `return Save ()`), [false]);
  const file = text(w.storage.readFile(`${INSTALL}worlds\\w.mcl`) as Uint8Array);
  // eight normal, eight bold and sixteen custom entries, as MUSHclient writes them
  const ansi = file.slice(file.indexOf("<ansi>"), file.indexOf("</ansi>"));
  assert.equal(ansi.match(/<colour /g)?.length, 16);
  const custom = file.slice(file.indexOf("<custom>"), file.indexOf("</custom>"));
  assert.equal(custom.match(/<colour /g)?.length, 16);
  assert.match(ansi, /<colour seq="2" rgb="#C80000" \/>/);
  assert.match(ansi, /<colour seq="8" rgb="#0C0B0A" \/>/);

  const again = await testWorld({
    files: { "worlds\\w.mcl": file },
    worldFile: "worlds\\w.mcl",
    connect: true,
  });
  assert.deepEqual(
    again.lua(
      null,
      `return GetNormalColour (2), GetBoldColour (3), GetBoldColour (1), GetNormalColour (8)`,
    ),
    [0x0000c8, 0x32ff32, 0x010203, 0x0a0b0c],
  );
  mud(again, "\x1b[1;30mgrey\x1b[0m\r\n");
  assert.deepEqual(foreOf(again, "grey"), [0x010203]);
});

test("a world file without colours gets MUSHclient's, and writes them", async () => {
  const w = await world("");
  assert.deepEqual(
    w.lua(null, `return GetNormalColour (8), GetBoldColour (8)`),
    [0xc0c0c0, 0xffffff],
  );
  w.lua(null, `Save ()`);
  const file = text(w.storage.readFile(`${INSTALL}worlds\\w.mcl`) as Uint8Array);
  assert.match(file, /<colour seq="8" rgb="silver" \/>/);
  assert.match(file, /<colour seq="8" rgb="white" \/>/);
});

test("SetChanged sets and clears the modified flag; saving clears it", async () => {
  const w = await world();
  assert.equal(w.core.model.modified, false);
  assert.deepEqual(w.lua(null, `return SetChanged ()`), []);
  assert.equal(w.core.model.modified, true);
  w.lua(null, `SetChanged (false)`);
  assert.equal(w.core.model.modified, false);
  w.lua(null, `SetChanged (true)`);
  w.lua(null, `Save ()`);
  assert.equal(w.core.model.modified, false);
});
