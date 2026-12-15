// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The info bar's six functions on a real world, as MUSHclient's rich-edit
// control does them: text appended in the format waiting at the caret,
// colours and fonts changing only what follows, InfoClear putting the
// default format back but not the background, bad colour names ignored,
// bad arguments refused as stock Lua refuses them; the page told once per
// turn of the event loop; GetInfo 257 and 258 from the page's report; one
// bar shared by every world.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Effect } from "../../../protocol/session.ts";
import type { PageState } from "../../../protocol/startup.ts";
import { text } from "../bytes.ts";
import { testWorld, worldXml } from "../world-testing.test.ts";
import {
  createInfoBarRegistry,
  DEFAULT_INFO_FORMAT,
  INFO_BAR_BACKGROUND,
  INFO_BAR_SELECTORS,
  INFO_BAR_TEXT_LIMIT,
  InfoBar,
  infoBarInfo,
} from "./infobar.ts";

type InfoBarEffect = Extract<Effect, { effect: "infoBar" }>;

const PAGE: PageState = {
  output: { width: 800, height: 600, columns: 100, rows: 35 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
  infoBar: { width: 1007, height: 21 },
};

async function world(bar = new InfoBar(), page: () => PageState | null = () => null) {
  const posted: InfoBarEffect[] = [];
  const w = await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    setup: {
      sessionRegistries: (parts) => {
        parts.provideInfo(INFO_BAR_SELECTORS, (n) => infoBarInfo(n, page()));
        return [
          createInfoBarRegistry({
            bar,
            post: (e) => posted.push(e as InfoBarEffect),
            later: (run) => w.loop.post(run),
          }),
        ];
      },
    },
  });
  return { w, bar, posted };
}

/** The runs as [text, colour, face, size, style]. */
function runs(bar: InfoBar): [string, number, string, number, number][] {
  return bar.runs.map((r) => [r.text, r.colour, r.font, r.size, r.style]);
}

test("text accumulates in the waiting format; colour and font change only what follows", async () => {
  const { w, bar } = await world();
  w.lua(null, `Info ("HP: ", 10, "/", 20)`);
  w.lua(null, `Info (" ok")`);
  assert.deepEqual(runs(bar), [["HP: 10/20 ok", 0, "", 0, 0]], "arguments joined, one run");
  w.lua(null, `InfoColour ("red") InfoFont ("Arial", 12, 1) Info ("bold")`);
  w.lua(null, `InfoColour ("#00ff00") Info ("green")`);
  w.lua(null, `InfoFont ("", 0, 2) Info ("italic")`);
  assert.deepEqual(runs(bar), [
    ["HP: 10/20 ok", 0, "", 0, 0],
    ["bold", 0x0000ff, "Arial", 12, 1],
    ["green", 0x00ff00, "Arial", 12, 1],
    // An empty face and a size of 0 keep what was set; the style bits are all set anew.
    ["italic", 0x00ff00, "Arial", 12, 2],
  ]);
  // A colour or font set and nothing written changes no text.
  w.lua(null, `InfoColour ("blue") InfoFont ("Courier New", 9, 0)`);
  assert.equal(bar.runs.length, 4);
  assert.deepEqual(bar.format, { colour: 0xff0000, font: "Courier New", size: 9, style: 0 });
});

test("InfoFont: style bits past strike-out dropped, sizes as C shorts, long faces cut", async () => {
  const { w, bar } = await world();
  w.lua(null, `InfoFont ("", 0, 31)`);
  assert.equal(bar.format.style, 15);
  w.lua(null, `InfoFont ("", 65548, 16)`);
  assert.equal(bar.format.size, 12, "65548 as a short is 12");
  assert.equal(bar.format.style, 0);
  w.lua(null, `InfoFont ("", -3, 0)`);
  assert.equal(bar.format.size, 12, "a size of 0 or less keeps the size");
  w.lua(null, `InfoFont (string.rep ("x", 40), 10, 0)`);
  assert.equal(bar.format.font, "x".repeat(31));
});

test("colours: names and #rrggbb as SetColour reads them; a bad or empty one changes nothing", async () => {
  const { w, bar } = await world();
  w.lua(null, `InfoColour ("  DarkGreen ")`);
  assert.equal(bar.format.colour, 0x006400);
  w.lua(null, `InfoColour ("#123456")`);
  assert.equal(bar.format.colour, 0x563412);
  for (const bad of [`"nosuchcolour"`, `""`, `"#123456789"`]) {
    assert.deepEqual(w.lua(null, `return InfoColour (${bad})`), [], `${bad} returns nothing`);
    assert.equal(bar.format.colour, 0x563412, bad);
  }
  assert.equal(bar.background, INFO_BAR_BACKGROUND);
  w.lua(null, `InfoBackground ("white")`);
  assert.equal(bar.background, 0xffffff);
  w.lua(null, `InfoBackground ("not a colour") InfoBackground ("")`);
  assert.equal(bar.background, 0xffffff);
});

test("InfoClear: the text gone and the default format back; background and visibility kept", async () => {
  const { w, bar } = await world();
  w.lua(null, `ShowInfoBar () InfoBackground ("navy")`);
  w.lua(null, `InfoColour ("yellow") InfoFont ("Arial", 14, 7) Info ("before")`);
  w.lua(null, `InfoClear () Info ("after")`);
  assert.deepEqual(runs(bar), [["after", 0, "", 0, 0]]);
  assert.deepEqual(bar.format, DEFAULT_INFO_FORMAT);
  assert.equal(bar.background, 0x800000);
  assert.equal(bar.visible, true);
});

test("ShowInfoBar: true by default and for nil; booleans and numbers as optboolean reads them", async () => {
  const { w, bar } = await world();
  assert.equal(bar.visible, false, "hidden at start");
  w.lua(null, `ShowInfoBar ()`);
  assert.equal(bar.visible, true);
  w.lua(null, `ShowInfoBar (false)`);
  assert.equal(bar.visible, false);
  w.lua(null, `ShowInfoBar (nil)`);
  assert.equal(bar.visible, true);
  w.lua(null, `ShowInfoBar (0)`);
  assert.equal(bar.visible, false);
  w.lua(null, `ShowInfoBar (2)`);
  assert.equal(bar.visible, true);
  w.lua(null, `Info ("kept") ShowInfoBar (false) ShowInfoBar (true)`);
  assert.deepEqual(runs(bar), [["kept", 0, "", 0, 0]]);
});

test("bad arguments are refused as stock Lua refuses them; nothing changes", async () => {
  const { w, bar } = await world();
  const err = (src: string): string => {
    const r = w.lua(null, `local ok, e = pcall (function () ${src} end) return ok, e`);
    assert.equal(r[0], false, src);
    return String(r[1]);
  };
  assert.match(err(`InfoFont ("Arial", 10)`), /bad argument #3 to 'InfoFont' \(number expected/);
  assert.match(
    err(`InfoFont ("Arial", "big", 0)`),
    /bad argument #2 to 'InfoFont' \(number expected/,
  );
  assert.match(err(`InfoFont ({}, 10, 0)`), /bad argument #1 to 'InfoFont' \(string expected/);
  assert.match(err(`InfoColour ()`), /bad argument #1 to 'InfoColour' \(string expected/);
  assert.match(err(`InfoBackground ({})`), /bad argument #1 to 'InfoBackground'/);
  assert.match(err(`ShowInfoBar ("yes")`), /bad argument #1 to 'ShowInfoBar' \(number expected/);
  assert.deepEqual(bar.format, DEFAULT_INFO_FORMAT);
  assert.equal(bar.visible, false);
  assert.equal(bar.runs.length, 0);
  // Numbers are strings to my_checkstring; Info takes anything tostring takes.
  w.lua(null, `Info (1.5, nil, true) InfoFont (12, 10, 0)`);
  assert.deepEqual(runs(bar), [["1.5niltrue", 0, "", 0, 0]]);
  assert.equal(bar.format.font, "12");
  w.lua(null, `InfoClear () Info ({})`);
  assert.match(bar.runs[0]!.text, /^table: /);
});

test("the text stops at the control's limit", async () => {
  const { w, bar } = await world();
  w.lua(null, `Info (string.rep ("a", 32760)) InfoColour ("red") Info ("bcdefghijk")`);
  assert.equal(bar.length, INFO_BAR_TEXT_LIMIT);
  assert.deepEqual(
    bar.runs.map((r) => r.text.length),
    [32760, 7],
  );
  w.lua(null, `Info ("more")`);
  assert.equal(bar.length, INFO_BAR_TEXT_LIMIT);
});

test("the page is told the whole state once per turn, and only when the bar changed", async () => {
  const { w, posted } = await world();
  w.lua(null, `for i = 1, 40 do Info ("x") end ShowInfoBar ()`);
  assert.equal(posted.length, 0, "not yet: the turn has not ended");
  w.loop.run();
  assert.equal(posted.length, 1);
  const e = posted[0]!;
  assert.equal(e.effect, "infoBar");
  assert.equal(e.visible, true);
  assert.equal(e.background, 0xc0c0c0);
  assert.equal(e.runs.length, 1);
  assert.equal(text(e.runs[0]!.text), "x".repeat(40));
  assert.equal(text(e.runs[0]!.font), "");
  // Formats alone change nothing the page shows.
  w.lua(null, `InfoColour ("red") InfoFont ("Arial", 10, 1) ShowInfoBar (true)`);
  w.loop.run();
  assert.equal(posted.length, 1);
  w.lua(null, `Info ("y") InfoClear ()`);
  w.loop.run();
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1]!.runs, []);
  w.lua(null, `InfoClear ()`);
  w.loop.run();
  assert.equal(posted.length, 2, "clearing an empty bar changes nothing");
  w.lua(null, `InfoBackground ("black") ShowInfoBar (false)`);
  w.loop.run();
  assert.equal(posted.length, 3);
  assert.equal(posted[2]!.background, 0);
  assert.equal(posted[2]!.visible, false);
});

test("GetInfo 257 and 258: the bar's height and width as the page reported them; nil before", async () => {
  let page: PageState | null = null;
  const { w } = await world(new InfoBar(), () => page);
  assert.deepEqual(w.lua(null, `return GetInfo (257), GetInfo (258)`), [null, null]);
  page = PAGE;
  assert.deepEqual(w.lua(null, `return GetInfo (257), GetInfo (258)`), [21, 1007]);
  page = { ...PAGE, infoBar: { width: 1280.4, height: 23.6 } };
  assert.deepEqual(w.lua(null, `return GetInfo (257), GetInfo (258)`), [24, 1280]);
});

test("one bar for every world: what one wrote, the next sees", async () => {
  const bar = new InfoBar();
  const first = await world(bar);
  first.w.lua(null, `ShowInfoBar () InfoColour ("red") Info ("from the first")`);
  const second = await world(bar);
  second.w.lua(null, `Info (" and the second")`);
  assert.deepEqual(runs(bar), [["from the first and the second", 0x0000ff, "", 0, 0]]);
  assert.equal(bar.visible, true);
});
