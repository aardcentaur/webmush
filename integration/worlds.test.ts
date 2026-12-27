// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Worlds, tested with the page and the engine together. This covers line
// wrapping, unknown messages, a client for one MUD, the player's list of
// worlds, and the Info, color and font pages.

import assert from "node:assert/strict";
import { test } from "node:test";
import zlib from "node:zlib";
import { buildFnt, buildFon, tinyFixedFon } from "../engine/miniwin/fon-build.test.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import { type ClientConfig, siteWarning, worldOffer } from "../ui/client.ts";
import {
  adjustInput,
  adjustOutput,
  BUTTONS,
  colourChanges,
  colourSet,
  messageBoxes,
  swatchChange,
} from "../ui/colourpages.ts";
import { configPage, pageFields, withCustomColourNames } from "../ui/configpages.ts";
import { ImportPlan } from "../ui/files.ts";
import { fontChoices } from "../ui/fontlist.ts";
import { infoPage } from "../ui/infopage.ts";
import { replaceQuestion } from "../ui/logsession.ts";
import { worldsImport } from "../ui/picked.ts";
import { replyProblem } from "../ui/requests.ts";
import { decodeBytes, encodeText } from "../ui/text.ts";
import { latin1, ok, PAGE, pluginFile, type Together, together, worldFile } from "./harness.ts";

const V = PROTOCOL_VERSION;

/** Bytes as the text they hold, one character per byte. */
const text = (b: Uint8Array): string => decodeBytes(b, "windows-1252");

/** The current content of a file in the store. */
async function fileText(t: Together, path: string): Promise<string> {
  return text(ok(await t.request({ op: "readFile", path: latin1(path) })).data);
}

test("lines wrap at the world's wrap column, and the page breaks them in the same places as the engine", async () => {
  const t = await together({
    files: { "worlds\\Example.mcl": worldFile({ attributes: 'wrap="y" wrap_column="20"' }) },
  });
  await t.open();
  await t.connect();
  const out = t.env.output;
  const before = out.order.length;

  await t.mud("the \x1b[1;32mquick brown fox jumps over the lazy dog\x1b[0m\r\n<100hp 50mn ");
  const [fox, prompt] = out.order.slice(before) as [number, number];
  assert.equal(out.text(fox), "the quick brown fox jumps over the lazy dog");
  assert.deepEqual(out.views.get(fox)?.breaks, [19, 34]);
  // The green text crosses both breaks but is still one run.
  assert.deepEqual(
    out.views.get(fox)?.segments.map((s) => [s.text, s.fore, s.bold]),
    [
      ["the ", "#c0c0c0", false],
      ["quick brown fox jumps over the lazy dog", "#00ff00", true],
    ],
  );
  assert.equal(out.text(prompt), "<100hp 50mn ");
  assert.deepEqual(out.views.get(prompt)?.breaks, []);

  await t.mud("999mv 1000xp> ");
  assert.equal(out.text(prompt), "<100hp 50mn 999mv 1000xp> ");
  assert.equal(out.views.get(prompt)?.open, true);
  assert.deepEqual(out.views.get(prompt)?.breaks, [17], "it wraps while it is still open");

  await t.type("say the quick brown fox jumps over");
  const echo = out.order.at(-1) ?? 0;
  assert.equal(out.views.get(prompt)?.open, false);
  assert.deepEqual(out.views.get(prompt)?.breaks, [17]);
  assert.equal(out.text(echo), "say the quick brown fox jumps over");
  assert.deepEqual(out.views.get(echo)?.breaks, [19]);
  assert.deepEqual(
    t.core.output.lines.slice(before).map((l) => l.line.breaks),
    [[19, 34], [17], [19]],
  );
});

test("each side logs and ignores a message it does not know, and both carry on", async () => {
  const t = await together();
  // A message no page of this version sends.
  const foreign = { version: V, kind: "teleport", to: "moon" } as unknown as PageToEngine;
  t.env.post(foreign, []);
  await t.settle();
  // A message no engine of this version sends.
  t.core.receive({ version: V, kind: "sparkle" });
  await t.settle();
  assert.equal(t.core.view.phase, "ready", "an unknown message is not fatal");
  const logged = t.core.view.log.map((l) => l.text);
  assert.ok(
    logged.some((l) => /^ignored an unknown message: .*"kind":"teleport"/.test(l)),
    "the engine's warning reached the page's log",
  );
  assert.ok(logged.includes("ignored an unknown message from the engine: sparkle"));

  t.core.updatePageState({ ...PAGE, focused: false });
  await t.open();
  assert.equal(t.core.view.worldText, "Example MUD");
  await t.connect();
  await t.mud("Still here.\r\n");
  assert.equal(t.lines().at(-1), "Still here.");
});

/** A client for one MUD, as the server describes it to the page and to the engine. */
const ONE_MUD: ClientConfig = {
  mode: "single",
  target: "amethyst",
  world: "worlds\\Amethyst.mcl",
  title: "Amethyst",
  knownSites: ["amethystmud.example"],
  skipPlugins: ["Automatic_Backup.xml"],
  maskTypingDefault: false,
  webAccess: [],
};

/** The options for a client for one MUD that comes with `files`. */
const oneMud = (files: Readonly<Record<string, string>>) => ({
  config: ONE_MUD,
  client: [{ status: 200, body: JSON.stringify(ONE_MUD) }],
  targets: [{ name: "amethyst", title: "Amethyst" }],
  files,
});

test("a client for one MUD opens its world by itself and connects to its MUD", async () => {
  const t = await together(
    oneMud({
      "worlds\\Amethyst.mcl": worldFile({
        name: "Amethyst",
        site: "amethystmud.example",
        rest: `<include name="Automatic_Backup.xml" plugin="y" />
<include name="Kept.xml" plugin="y" />`,
      }),
      "worlds\\plugins\\Automatic_Backup.xml": pluginFile({
        id: "a00000000000000000000001",
        name: "Automatic_Backup",
        script: 'Note ("the backup plugin ran")',
      }),
      "worlds\\plugins\\Kept.xml": pluginFile({
        id: "a00000000000000000000002",
        name: "Kept",
        script: 'Note ("the kept plugin ran")',
      }),
    }),
  );
  assert.equal(t.core.view.client.mode, "single");
  assert.equal(t.core.view.clientWorld?.exists, true);
  assert.equal(t.core.view.clientWorld?.chosen, false);
  // The page opened the world and connected without the player doing anything.
  assert.deepEqual(
    t.pageSent("openWorld").map((m) => text(m.file)),
    ["worlds\\Amethyst.mcl"],
  );
  assert.equal(t.pageSent("connect").length, 1);
  assert.equal(t.core.view.worldText, "Amethyst");
  assert.equal(t.core.view.connectionText, "Connecting…");
  // The connection goes to the client's MUD, whatever site the world file names.
  assert.deepEqual(
    t.wires.opened.map((w) => w.target),
    ["amethyst"],
  );
  // The plugin the client leaves out did not load.
  assert.deepEqual(t.lines(), ["the kept plugin ran"]);
});

test("a client for one MUD without its world file opens the one the player imports and chooses", async () => {
  const t = await together(oneMud({}));
  // Nothing opens, because the configured file is not there.
  assert.equal(t.core.view.phase, "ready");
  assert.equal(t.core.view.clientWorld?.exists, false);
  assert.deepEqual(t.core.view.worlds, []);
  assert.deepEqual(t.pageSent("openWorld"), []);
  const client = t.core.view.client;
  assert.ok(client.mode === "single");

  const picked = [
    {
      name: latin1("Mine.mcl"),
      data: latin1(worldFile({ name: "Mine", site: "elsewhere.example" })),
    },
  ];
  const plan = new ImportPlan(picked, ok(await t.request({ op: "planImport", files: picked })));
  assert.deepEqual(
    plan.rows.map((r) => [r.source, r.target, r.status, r.site]),
    [["Mine.mcl", "C:\\MUSHclient\\worlds\\Mine.mcl", "new", "elsewhere.example"]],
  );
  // The plan gives the file's site, and the page warns that it belongs to another MUD.
  assert.match(
    siteWarning(client, plan.rows[0]?.site ?? null) ?? "",
    /^This world file is for elsewhere\.example; this client connects to Amethyst\./,
  );
  const request = plan.request();
  assert.ok(request?.op === "importFiles");
  const written = ok(await t.request(request)).written.map(text);
  assert.deepEqual(written, ["C:\\MUSHclient\\worlds\\Mine.mcl"]);

  const offer = worldOffer(client, written);
  assert.equal(offer.preferred, "worlds\\Mine.mcl");
  const failed = await t.finished(
    "the choice is saved",
    t.core.useWorld(encodeText(offer.preferred, "windows-1252")),
  );
  assert.equal(failed, null);
  assert.deepEqual(
    [text(t.core.view.clientWorld?.world ?? new Uint8Array()), t.core.view.clientWorld?.chosen],
    ["worlds\\Mine.mcl", true],
  );
  t.core.openClientWorld();
  await t.until("the chosen world opens", () => t.core.view.world.state === "open");
  assert.equal(t.core.view.worldText, "Mine");
  assert.equal(t.core.view.connectionText, "Connecting…");
  assert.equal(t.wires.last().target, "amethyst");

  // The page does not offer to make new worlds, and the engine refuses if asked anyway.
  const refused = await t.request({
    op: "createWorld",
    name: latin1("Another"),
    target: latin1("amethyst"),
  });
  assert.equal(refused.outcome, "error");
  assert.match(replyProblem(refused) ?? "", /does not make new worlds/);
});

test("the player can choose one of the server's MUDs for an imported world, and its file keeps its address", async () => {
  const t = await together({
    files: {
      "worlds\\Imported.mcl": `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="cccccccccccccccccccccccc" name="Imported" site="mud.example.org" port="4000" />
</muclient>
`,
    },
  });
  // Until the player chooses a MUD, the list shows the host from the file.
  assert.deepEqual(
    t.core.view.worlds.map((w) => w.target),
    ["mud.example.org"],
  );
  const file = t.core.view.worlds[0]?.file;
  assert.ok(file !== undefined);
  assert.match(
    (await t.finished("a bad name is refused", t.core.chooseTarget(file, "no spaces"))) ?? "",
    /^A MUD's name is 1 to 64 of /,
  );
  assert.equal(await t.finished("the MUD is chosen", t.core.chooseTarget(file, "example")), null);
  assert.deepEqual(
    t.core.view.worlds.map((w) => [w.name, w.target, w.site, w.port]),
    [["Imported", "example", "mud.example.org", 4000]],
  );
  await t.open();
  await t.connect();
  assert.equal(t.wires.last().target, "example");
});

test("the player can make, list and delete worlds with no world open", async () => {
  const t = await together({ files: {}, targets: [{ name: "amethyst", title: "Amethyst" }] });
  assert.deepEqual(t.core.view.worlds, []);
  assert.match(
    (await t.finished("a bad name is refused", t.core.makeWorld("Dragon/Lands", "amethyst"))) ?? "",
    /^A world's name cannot hold any of /,
  );
  assert.deepEqual(t.core.view.worlds, []);
  assert.equal(
    await t.finished("the world is made", t.core.makeWorld("Dragon Lands", "amethyst")),
    null,
  );
  const listed = (): unknown[] => t.core.view.worlds.map((w) => [text(w.file), w.name, w.target]);
  assert.deepEqual(listed(), [["worlds\\Dragon Lands.mcl", "Dragon Lands", "amethyst"]]);
  assert.equal(await t.finished("the worlds are listed", t.core.refreshWorlds()), null);
  assert.deepEqual(listed(), [["worlds\\Dragon Lands.mcl", "Dragon Lands", "amethyst"]]);

  assert.equal(
    await t.finished(
      "a missing world is not deleted",
      t.core.deleteWorld(latin1("worlds\\Nowhere.mcl")),
    ),
    "There is no world file worlds\\Nowhere.mcl.",
  );
  assert.deepEqual(listed(), [["worlds\\Dragon Lands.mcl", "Dragon Lands", "amethyst"]]);
  assert.equal(
    await t.finished(
      "the world is deleted",
      t.core.deleteWorld(latin1("worlds\\Dragon Lands.mcl")),
    ),
    null,
  );
  assert.deepEqual(t.core.view.worlds, []);
  assert.deepEqual(ok(await t.request({ op: "listWorlds" })).worlds, []);
});

test("the Info page shows the world's figures before and after connecting", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        site: "mud.example.org",
        rest: `<triggers>
<trigger enabled="y" match="You see *" sequence="100"></trigger>
<trigger enabled="y" match="nothing" sequence="100"></trigger>
</triggers>
<aliases>
<alias enabled="y" match="zz" sequence="100"><send>look</send></alias>
</aliases>`,
      }),
    },
  });
  await t.open();
  // The page reads the figures each time it is shown.
  const shown = async () => {
    const figures = ok(await t.request({ op: "worldInfo" }));
    return infoPage(figures, figures);
  };

  const before = await shown();
  assert.equal(before[0]?.rows[0]?.value, "mud.example.org", "the site as entered");
  assert.equal(before[2]?.rows[0]?.value, "n/a");
  assert.equal(before[2]?.rows[1]?.value, "0d 00h 00m 00s");
  assert.equal(before[3]?.rows[0]?.value, "2   (0 matched)");
  assert.equal(before[4]?.rows[0]?.value, "(world is not using compression)");
  assert.equal(before[5]?.rows[0]?.value, "0 bytes (0 Kb)");

  // The proxy reports the address it connected to.
  t.core.connect();
  await t.settle();
  t.wires.last().connect("192.0.2.10");
  await t.settle();
  let received = 0;
  const mud = async (bytes: Uint8Array): Promise<void> => {
    received += bytes.length;
    await t.mud(bytes);
  };
  await mud(latin1("You see a goblin.\r\nYou see a rat.\r\n"));
  await mud(latin1("Rain falls on the road.\r\n".repeat(60)));
  await t.type("zz");
  // The MUD offers compression, turns it on, and sends compressed text in a
  // stream that stays open.
  const plain = "Squeezed tightly, again and again.\r\n".repeat(40);
  const squeezed = zlib.deflateSync(latin1(plain), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
  await mud(new Uint8Array([255, 251, 86]));
  await mud(new Uint8Array([255, 250, 86, 255, 240, ...squeezed]));
  assert.equal(t.sentToMud(), "look\r\n\xff\xfd\x56");
  // A little over an hour passes on the engine's clock.
  t.clock.time += 3_725_000;

  const after = await shown();
  assert.equal(after[0]?.rows[0]?.value, "192.0.2.10");
  assert.notEqual(after[2]?.rows[0]?.value, "n/a");
  assert.equal(after[2]?.rows[1]?.value, "0d 01h 02m 05s");
  assert.equal(after[3]?.rows[0]?.value, "2   (2 matched)");
  assert.equal(after[3]?.rows[2]?.value, "1   (1 used)");
  const ratio = ((squeezed.length / plain.length) * 100).toFixed(1).padStart(6);
  assert.equal(after[4]?.rows[0]?.value, `${ratio}% (lower is better) MCCP v 2`);
  assert.deepEqual(
    [after[4]?.rows[1]?.value, after[4]?.rows[1]?.more?.value],
    [String(squeezed.length), String(plain.length)],
  );
  assert.match(after[4]?.rows[2]?.value ?? "", /\(MCCP active\)$/);
  assert.ok(received > 1024);
  assert.equal(after[5]?.rows[0]?.value, `${received} bytes (1 Kb)`);
  assert.equal(after[5]?.rows[1]?.value, "9 bytes (0 Kb)");
});

test("the player can change, lighten and rename a world's colors, but an empty name is refused", async () => {
  const t = await together();
  await t.open();
  const save = () => t.finished("the world is saved", t.core.saveWorld());

  // A new world has MUSHclient's default colors.
  const first = colourSet(ok(await t.request({ op: "worldColours" })).colours);
  assert.equal(first.normal[2], 0x008000);

  // The player picks a color on the Normal Green swatch.
  const picked = colourSet(
    ok(
      await t.request({
        op: "setColours",
        colours: [swatchChange("normal", 2, 43775)],
        names: [],
      }),
    ).colours,
  );
  assert.deepEqual(picked.normal, first.normal.with(2, 43775));
  assert.equal(await save(), true);

  // The Lighter button under Normal sends the eight normal colors, then sets
  // each one the engine changed.
  const lighter = BUTTONS.normalLighter.effect;
  assert.ok(lighter.kind === "adjust");
  assert.equal(adjustInput(picked, lighter.tables).length, 8);
  const adjusted = ok(
    await t.request({
      op: "adjustColours",
      colours: adjustInput(picked, lighter.tables),
      method: lighter.method,
    }),
  ).colours;
  const sent = colourChanges(picked, adjustOutput(picked, lighter.tables, adjusted));
  assert.equal(sent.length, 8);
  const lit = colourSet(
    ok(await t.request({ op: "setColours", colours: sent, names: [] })).colours,
  );
  assert.deepEqual(
    lit.normal,
    sent.map((c) => c.rgb),
  );
  assert.deepEqual(lit.bold, first.bold);
  assert.equal(await save(), true);

  // The new name shows up in the echo color list on the Commands page.
  const renamed = ok(
    await t.request({
      op: "setColours",
      colours: [],
      names: [{ which: 5, name: encodeText("Danger", t.core.view.encoding) }],
    }),
  ).colours;
  const names = renamed.customNames.map((n) => decodeBytes(n, t.core.view.encoding));
  const echo = pageFields(withCustomColourNames(configPage("commands"), names)).find(
    (f) => f.key === "echo_colour",
  );
  assert.equal(echo?.choices?.[5], "Danger");
  assert.equal(await save(), true);

  const refused = await t.request({
    op: "setColours",
    colours: [],
    names: [{ which: 5, name: new Uint8Array(0) }],
  });
  assert.equal(refused.outcome, "error");
  assert.equal(replyProblem(refused), "A custom colour's name may not be empty.");
  assert.deepEqual(ok(await t.request({ op: "worldColours" })).colours, renamed);

  // The MUD's green text shows in the lighter color.
  await t.connect();
  await t.mud("\x1b[32mgrass\x1b[0m\r\n");
  const grass = t.env.output.views.get(t.env.output.order.at(-1) ?? 0);
  assert.deepEqual(
    grass?.segments.map((s) => [s.text, s.fore]),
    [["grass", "#ffad0a"]],
  );
});

test("saving the colors to a file asks before replacing an existing one", async () => {
  const path = "C:\\MUSHclient\\worlds\\Example MUD colours.mcc";
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile(),
      "worlds\\Example MUD colours.mcc": "an older file",
    },
  });
  await t.open();
  const name = encodeText(path, t.core.view.encoding);

  const first = ok(await t.request({ op: "saveColours", name, replace: false }));
  assert.equal(first.saved, false);
  // The page asks before replacing, in the save dialog's words.
  assert.equal(
    replaceQuestion(decodeBytes(first.path, t.core.view.encoding)),
    "C:\\MUSHclient\\worlds\\Example MUD colours.mcc already exists. Do you want to replace it?",
  );
  assert.equal(await fileText(t, path), "an older file", "nothing was written");

  const second = ok(await t.request({ op: "saveColours", name, replace: true }));
  assert.equal(second.saved, true);
  assert.equal(decodeBytes(second.path, t.core.view.encoding), path);
  const file = await fileText(t, path);
  assert.match(file, /<colours\b/);
  assert.match(file, /<colour seq="3" rgb="green" \/>/);
  assert.doesNotMatch(file, /<world\b/);
});

test("loading a color file sets the world's colors, and a text file is refused with two message boxes", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile(),
      "worlds\\Example MUD colours.mcc": `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<colours>
<ansi>
 <normal>
   <colour seq="3" rgb="#563412" />
 </normal>
</ansi>
<custom>
  <colour seq="4" name="Shout" text="#80FFFF" back="black" />
</custom>
</colours>
</muclient>
`,
      "notes.txt": "These are my notes about the game.\r\n",
    },
  });
  await t.open();
  const encoding = t.core.view.encoding;
  const before = ok(await t.request({ op: "worldColours" })).colours;

  const loaded = ok(
    await t.request({
      op: "loadColours",
      name: encodeText("C:\\MUSHclient\\worlds\\Example MUD colours.mcc", encoding),
    }),
  ).colours;
  assert.equal(colourSet(loaded).normal[2], 0x123456);
  assert.equal(decodeBytes(loaded.customNames[3] ?? new Uint8Array(0), encoding), "Shout");
  // The file sets no other ANSI colors, so the bold ones are unchanged.
  assert.deepEqual(colourSet(loaded).bold, colourSet(before).bold);
  assert.equal(await t.finished("the world is saved", t.core.saveWorld()), true);

  // The page shows the same two message boxes as MUSHclient.
  const refused = await t.request({
    op: "loadColours",
    name: encodeText("C:\\MUSHclient\\notes.txt", encoding),
  });
  assert.equal(refused.outcome, "error");
  assert.deepEqual(messageBoxes(replyProblem(refused) ?? ""), [
    "File does not have a valid MUSHclient XML signature.",
    "The file C:\\MUSHclient\\notes.txt is not in the correct format",
  ]);
  // The page reads the colors again after a refusal, and they are unchanged.
  assert.deepEqual(ok(await t.request({ op: "worldColours" })).colours, loaded);
});

test("the font list offers the engine's fixed-pitch fonts and the world's own font", async () => {
  const t = await together();
  assert.deepEqual(ok(await t.request({ op: "fontFamilies" })).families, []);

  // One face of a family, fixed pitch or proportional.
  const face = (family: string, fixed: boolean): Uint8Array =>
    buildFon([
      buildFnt({
        family,
        height: 7,
        ascent: 6,
        internalLeading: 1,
        fixed,
        width: fixed ? () => 4 : (c) => 2 + (c % 3),
        pixel: (c, x, y) => (c + x + y) % 2 === 0,
      }),
    ]);
  // The player imports font files, which the page sends to the font folder.
  const fonts = worldsImport([
    { name: latin1("tiny.fon"), data: tinyFixedFon() },
    { name: latin1("tahoma.fon"), data: face("Tahoma", false) },
    { name: latin1("dina.fon"), data: face("Dina", true) },
  ]);
  const imported = ok(await t.request({ op: "importFiles", ...fonts, replace: [] }));
  assert.deepEqual(imported.written.map(text), [
    "C:\\Windows\\Fonts\\tiny.fon",
    "C:\\Windows\\Fonts\\tahoma.fon",
    "C:\\Windows\\Fonts\\dina.fon",
  ]);

  // The families are listed even with no world open. They are sorted by name,
  // and each has its pitch.
  const families = ok(await t.request({ op: "fontFamilies" })).families;
  assert.deepEqual(families, [
    { name: "Dina", fixedPitch: true },
    { name: "Tahoma", fixedPitch: false },
    { name: "Tiny Fixed", fixedPitch: true },
  ]);
  assert.deepEqual(fontChoices(families, [], "Courier New"), ["Courier New", "Dina", "Tiny Fixed"]);
});
