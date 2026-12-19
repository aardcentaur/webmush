// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which byte arrays are handed over (transfer.ts): every Uint8Array field of
// every message is listed below as handed over or copied, so a new byte field
// cannot appear without a decision; and each large one is
// shown to be in the transfer list of a real message.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "./envelope.ts";
import type { EngineToPage, PageToEngine } from "./messages.ts";
import { ENGINE_TO_PAGE, PAGE_TO_ENGINE } from "./messages.ts";
import { REQUESTS } from "./requests.ts";
import { ANSWER_WINDOW } from "./ask.ts";
import { FILE_WINDOW } from "./thread-files.ts";
import { STOP_SIGNAL } from "./stop.ts";
import type { Field, Schema } from "./schema.ts";
import { THREAD_BLOCK } from "./thread.ts";
import { transferables } from "./transfer.ts";

/** Every path to a `bytes` field in a schema, with union members named by their discriminant. */
function bytePaths(schema: Field, path: string): string[] {
  switch (schema.t) {
    case "bytes":
      return [path];
    case "optional":
    case "array":
    case "record":
      return bytePaths(schema.of, schema.t === "array" ? `${path}[]` : path);
    case "object":
      return Object.entries(schema.fields).flatMap(([k, f]) => bytePaths(f, `${path}.${k}`));
    case "union":
      return schema.of.flatMap((member: Schema) => {
        const tag =
          member.t === "object"
            ? Object.entries(member.fields).find(([, f]) => f.t === "literal")
            : undefined;
        const label = tag && tag[1].t === "literal" ? `(${tag[0]}=${String(tag[1].value)})` : "";
        return bytePaths(member, `${path}${label}`);
      });
    default:
      return [];
  }
}

function allBytePaths(): string[] {
  const out: string[] = [];
  for (const [kind, schema] of Object.entries(ENGINE_TO_PAGE)) {
    if (kind !== "reply") out.push(...bytePaths(schema, kind));
  }
  for (const [kind, schema] of Object.entries(PAGE_TO_ENGINE)) {
    if (kind !== "request") out.push(...bytePaths(schema, kind));
  }
  for (const [op, r] of Object.entries(REQUESTS)) {
    out.push(...bytePaths(r.params, `request(${op})`));
    out.push(...bytePaths(r.result, `reply(${op}).result`));
  }
  return [...new Set(out)].sort();
}

/** Large byte fields: handed over. */
const HANDED_OVER = [
  "surface.change(op=pixels).rgba",
  "reply(exportZip).result.zip",
  "reply(exportEverything).result.zip",
  "reply(readFile).result.data",
  "reply(exportFile).result.data",
  "request(importZip).zip",
  "request(importFiles).files[].data",
  "sound.sound(op=play).data",
  "fontFile.answer(kind=file).data",
  "notepad.changes[](op=create).text",
  "notepad.changes[](op=append).text",
  "notepad.changes[](op=replace).text",
  "notepadAction.action(op=edit).text",
  "sendToWorld.action(op=start).text",
  "threadStart.code",
  "threadStart.args",
];

test("every byte field is classified, and the large ones are exactly the handed-over list", () => {
  const found = allBytePaths();
  for (const path of HANDED_OVER) assert.ok(found.includes(path), `${path} is not a byte field`);
  // Print the copied ones, so a reader sees what was decided.
  const copied = found.filter((p) => !HANDED_OVER.includes(p));
  assert.deepEqual(copied, COPIED);
});

/** Byte fields that are copied: text and names, small, or kept by the sender. */
const COPIED = [
  "ask.from.plugin.name",
  "ask.request(type=choose).choices[].key",
  "ask.request(type=choose).choices[].value",
  "ask.request(type=choose).message",
  "ask.request(type=choose).title",
  "ask.request(type=editbox).default",
  "ask.request(type=editbox).extra.cancelLabel",
  "ask.request(type=editbox).extra.okLabel",
  "ask.request(type=editbox).font",
  "ask.request(type=editbox).message",
  "ask.request(type=editbox).title",
  "ask.request(type=file).defaultExtension",
  "ask.request(type=file).defaultName",
  "ask.request(type=file).filters[].description",
  "ask.request(type=file).filters[].suffix",
  "ask.request(type=file).title",
  "ask.request(type=filter).choices[].key",
  "ask.request(type=filter).choices[].value",
  "ask.request(type=filter).filter",
  "ask.request(type=filter).title",
  "ask.request(type=web).body",
  "ask.request(type=web).headers[].name",
  "ask.request(type=web).headers[].value",
  "ask.request(type=folder).defaultName",
  "ask.request(type=folder).title",
  "ask.request(type=inputbox).default",
  "ask.request(type=inputbox).extra.cancelLabel",
  "ask.request(type=inputbox).extra.okLabel",
  "ask.request(type=inputbox).font",
  "ask.request(type=inputbox).message",
  "ask.request(type=inputbox).title",
  "ask.request(type=listbox).choices[].key",
  "ask.request(type=listbox).choices[].value",
  "ask.request(type=listbox).message",
  "ask.request(type=listbox).title",
  "ask.request(type=localFile).filters[].description",
  "ask.request(type=localFile).filters[].suffix",
  "ask.request(type=localFile).title",
  "ask.request(type=menu).entries[](type=item).label",
  "ask.request(type=menu).entries[](type=submenu).label",
  "ask.request(type=msgbox).message",
  "ask.request(type=msgbox).title",
  "ask.request(type=multilistbox).choices[].key",
  "ask.request(type=multilistbox).choices[].value",
  "ask.request(type=multilistbox).message",
  "ask.request(type=multilistbox).title",
  "ask.request(type=font).name",
  "command.text",
  "effect.effect(effect=clipboard).text",
  "effect.effect(effect=infoBar).runs[].font",
  "effect.effect(effect=infoBar).runs[].text",
  "effect.effect(effect=mainTitle).title",
  "effect.effect(effect=statusText).text",
  "effect.effect(effect=title).title",
  "engineRestarted.disabled.item.name",
  "engineRestarted.disabled.plugin.name",
  "engineRestarting.running.item.name",
  "engineRestarting.running.plugin.name",
  "lines.changes[](op=finish).line.runs[].link.action",
  "lines.changes[](op=finish).line.runs[].link.hint",
  "lines.changes[](op=finish).line.text",
  "lines.changes[](op=open).line.runs[].link.action",
  "lines.changes[](op=open).line.runs[].link.hint",
  "lines.changes[](op=open).line.text",
  "notify.notice(notice=disabled).source.item.name",
  "notify.notice(notice=disabled).source.plugin.name",
  "notify.notice(notice=passwordDropped).file",
  "notify.notice(notice=regexLimit).source.item.name",
  "notify.notice(notice=regexLimit).source.plugin.name",
  "notify.notice(notice=scriptError).message",
  "notify.notice(notice=scriptError).source.item.name",
  "notify.notice(notice=scriptError).source.plugin.name",
  "notify.notice(notice=scriptError).traceback",
  "notify.notice(notice=stopped).source.item.name",
  "notify.notice(notice=stopped).source.plugin.name",
  "openWorld.file",
  "ready.worlds[].file",
  "ready.worlds[].name",
  "ready.worlds[].target",
  "reply(addItem).result.item",
  "reply(createWorld).result.world.file",
  "reply(createWorld).result.world.name",
  "reply(createWorld).result.world.target",
  "reply(exportEverything).result.notCarried[].path",
  "reply(exportEverything).result.notExported[].path",
  "reply(exportEverything).result.notLatest[].path",
  "reply(exportFile).result.name",
  "reply(enableItem).result.item",
  "reply(enablePlugin).result.plugin.file",
  "reply(enablePlugin).result.plugin.header",
  "reply(enablePlugin).result.plugin.name",
  "reply(getItem).result.item",
  "reply(getLine).result.line.runs[].link.action",
  "reply(getLine).result.line.runs[].link.hint",
  "reply(getLine).result.line.text",
  "reply(getOptions).result.options",
  "reply(getPlugin).result.plugin.file",
  "reply(getPlugin).result.plugin.header",
  "reply(getPlugin).result.plugin.name",
  "reply(importFiles).result.failed[].source",
  "reply(importFiles).result.kept[]",
  "reply(importFiles).result.written[]",
  "reply(importZip).result.failed[].source",
  "reply(importZip).result.kept[]",
  "reply(importZip).result.written[]",
  "reply(installPlugin).result.plugin.file",
  "reply(installPlugin).result.plugin.header",
  "reply(installPlugin).result.plugin.name",
  "reply(listFiles).result.files[].path",
  "reply(listItems).result.names[]",
  "reply(listPlugins).result.plugins[].name",
  "reply(listWorlds).result.worlds[].file",
  "reply(listWorlds).result.worlds[].name",
  "reply(listWorlds).result.worlds[].target",
  "reply(logSession).result.name",
  "reply(logSession).result.preamble",
  "reply(openLog).result.path",
  "reply(planImport).result.files[].source",
  "reply(planImport).result.files[].target",
  "reply(planImport).result.folders[]",
  "reply(reloadPlugin).result.plugin.file",
  "reply(reloadPlugin).result.plugin.header",
  "reply(reloadPlugin).result.plugin.name",
  "reply(setOptions).result.options",
  "reply(setColours).result.colours.customNames[]",
  "reply(saveColours).result.path",
  "reply(loadColours).result.colours.customNames[]",
  "reply(worldColours).result.colours.customNames[]",
  "reply(updateItem).result.item",
  "request(addItem).fields",
  "request(createWorld).name",
  "request(createWorld).target",
  "request(deleteFile).path",
  "request(deleteWorld).file",
  "request(exportFile).path",
  "request(deleteItem).name",
  "request(enableItem).name",
  "request(exportZip).folder",
  "request(getItem).name",
  "request(importFiles).files[].folder",
  "request(importFiles).files[].name",
  "request(importFiles).folder",
  "request(importFiles).replace[]",
  "request(importZip).folder",
  "request(importZip).replace[]",
  "request(installPlugin).file",
  "request(listFiles).folder",
  "request(openLog).name",
  "request(openLog).preamble",
  "request(planImport).files[].data",
  "request(planImport).files[].folder",
  "request(planImport).files[].name",
  "request(planImport).folder",
  "request(readFile).path",
  "request(restoreDefault).path",
  "request(setOptions).options",
  "request(setColours).names[].name",
  "request(saveColours).name",
  "request(loadColours).name",
  "request(updateItem).fields",
  "request(updateItem).name",
  "sound.sound(op=play).file",
  "effect.effect(effect=openUrl).url",
  "effect.effect(effect=outputFont).name",
  "effect.effect(effect=inputFont).name",
  "effect.effect(effect=logFile).path",
  "reply(functionMenu).result.extra[]",
  "sendToWorld.action(op=start).settings.preamble",
  "sendToWorld.action(op=start).settings.linePreamble",
  "sendToWorld.action(op=start).settings.linePostamble",
  "sendToWorld.action(op=start).settings.postamble",
  "fontFile.family",
  "fontFile.answer(kind=file).path",
  "fontFile.answer(kind=bitmap).path",
  "fontFile.answer(kind=collection).path",
  "fontFile.answer(kind=tooLarge).path",
  "fontWanted.family",
  "notepad.changes[](op=create).title",
  "notepad.changes[](op=create).properties.path",
  "notepad.changes[](op=create).properties.font.name",
  "notepad.changes[](op=properties).properties.path",
  "notepad.changes[](op=properties).properties.font.name",
  "notepad.changes[](op=saved).path",
  "notepadAction.action(op=save).path",
  "notepadAction.action(op=close).save",
  "effect.effect(effect=outputImage).image.data",
  "effect.effect(effect=commandWindow).action(op=set).text",
  "effect.effect(effect=commandWindow).action(op=replaceSelection).text",
  "effect.effect(effect=commandWindow).action(op=push).text",
  "commandLine.text",
  "commandLine.history[]",
  "status.world(state=failed).file",
  "status.world(state=open).file",
  "status.world(state=open).name",
  "status.world(state=opening).file",
  "surface.change(op=create).name",
  "surface.change(op=pixels).hotspots[].id",
  "surface.change(op=pixels).hotspots[].tooltip",
  "effect.effect(effect=accelerators).accelerators[].send",
  "notify.notice(notice=pluginNotLoaded).report.failure.file",
  "notify.notice(notice=pluginNotLoaded).report.failure.message",
  "notify.notice(notice=pluginNotLoaded).report.failure.type",
  "notify.notice(notice=pluginNotLoaded).report.file",
  "notify.notice(notice=pluginNotLoaded).report.warnings[].file",
  "notify.notice(notice=pluginNotLoaded).report.warnings[].message",
  "notify.notice(notice=pluginNotLoaded).report.warnings[].type",
  "reply(apiCoverage).result.byOwner[].name",
  "reply(enablePlugin).result.plugin.language",
  "reply(getPlugin).result.plugin.language",
  "reply(installPlugin).result.plugin.language",
  "reply(installPlugin).result.warnings[].file",
  "reply(installPlugin).result.warnings[].message",
  "reply(installPlugin).result.warnings[].type",
  "reply(listPlugins).result.notLoaded[].failure.file",
  "reply(listPlugins).result.notLoaded[].failure.message",
  "reply(listPlugins).result.notLoaded[].failure.type",
  "reply(listPlugins).result.notLoaded[].file",
  "reply(listPlugins).result.notLoaded[].warnings[].file",
  "reply(listPlugins).result.notLoaded[].warnings[].message",
  "reply(listPlugins).result.notLoaded[].warnings[].type",
  "reply(listPlugins).result.plugins[].language",
  "reply(reloadPlugin).result.plugin.language",
  "reply(reloadPlugin).result.warnings[].file",
  "reply(reloadPlugin).result.warnings[].message",
  "reply(reloadPlugin).result.warnings[].type",
  "reply(testPattern).result.named[].name",
  "reply(testPattern).result.named[].value",
  "reply(testPattern).result.wildcards[]",
  "request(testPattern).fields",
  "request(testPattern).line",
  "reply(tabComplete).result.completion.line",
  "request(tabComplete).line",
  "ready.worlds[].site",
  "reply(chooseTarget).result.world.file",
  "reply(chooseTarget).result.world.name",
  "reply(chooseTarget).result.world.site",
  "reply(chooseTarget).result.world.target",
  "reply(createWorld).result.world.site",
  "reply(listWorlds).result.worlds[].site",
  "request(chooseTarget).file",
  "request(chooseTarget).target",
  "notify.notice(notice=worldWarnings).report.failure.file",
  "notify.notice(notice=worldWarnings).report.failure.message",
  "notify.notice(notice=worldWarnings).report.failure.type",
  "notify.notice(notice=worldWarnings).report.file",
  "notify.notice(notice=worldWarnings).report.warnings[].file",
  "notify.notice(notice=worldWarnings).report.warnings[].message",
  "notify.notice(notice=worldWarnings).report.warnings[].type",
  "reply(listPlugins).result.worldWarnings.failure.file",
  "reply(listPlugins).result.worldWarnings.failure.message",
  "reply(listPlugins).result.worldWarnings.failure.type",
  "reply(listPlugins).result.worldWarnings.file",
  "reply(listPlugins).result.worldWarnings.warnings[].file",
  "reply(listPlugins).result.worldWarnings.warnings[].message",
  "reply(listPlugins).result.worldWarnings.warnings[].type",
  "reply(planImport).result.topFolders[].folder",
  "reply(planImport).result.topFolders[].zip",
  "reply(planImport).result.files[].site",
  "ready.client.world",
  "reply(clientWorld).result.world",
  "reply(useWorld).result.world",
  "request(useWorld).file",
  "start.client.skipPlugins[]",
  "start.client.world",
  "notify.notice(notice=pluginNotLoaded).report.missing.files[](kind=file).asked",
  "notify.notice(notice=pluginNotLoaded).report.missing.files[](kind=file).resolved",
  "notify.notice(notice=pluginNotLoaded).report.missing.files[](kind=module).folder",
  "notify.notice(notice=pluginNotLoaded).report.missing.files[](kind=module).name",
  "notify.notice(notice=worldWarnings).report.missing.files[](kind=file).asked",
  "notify.notice(notice=worldWarnings).report.missing.files[](kind=file).resolved",
  "notify.notice(notice=worldWarnings).report.missing.files[](kind=module).folder",
  "notify.notice(notice=worldWarnings).report.missing.files[](kind=module).name",
  "reply(listPlugins).result.notLoaded[].missing.files[](kind=file).asked",
  "reply(listPlugins).result.notLoaded[].missing.files[](kind=file).resolved",
  "reply(listPlugins).result.notLoaded[].missing.files[](kind=module).folder",
  "reply(listPlugins).result.notLoaded[].missing.files[](kind=module).name",
  "reply(listPlugins).result.worldWarnings.missing.files[](kind=file).asked",
  "reply(listPlugins).result.worldWarnings.missing.files[](kind=file).resolved",
  "reply(listPlugins).result.worldWarnings.missing.files[](kind=module).folder",
  "reply(listPlugins).result.worldWarnings.missing.files[](kind=module).name",
].sort();

// --- The large fields really are handed over --------------------------------

const v = PROTOCOL_VERSION;

test("a sound file's bytes are handed over", () => {
  const data = new Uint8Array(44);
  const m: EngineToPage = {
    version: v,
    kind: "sound",
    sound: { op: "play", buffer: 1, file: new Uint8Array(1), data, loop: false, volume: 0, pan: 0 },
  };
  assert.deepEqual(transferables(m), [data.buffer]);
  const stop: EngineToPage = { version: v, kind: "sound", sound: { op: "stop", buffer: 0 } };
  assert.deepEqual(transferables(stop), []);
});

test("a notepad's text and a player's edit are handed over; titles and paths are copied", () => {
  const made = new Uint8Array(30);
  const added = new Uint8Array(10);
  const font = {
    name: new Uint8Array(1),
    size: 9,
    weight: 400,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 0,
  };
  const properties = {
    readOnly: false,
    modified: true,
    path: new Uint8Array(4),
    textColour: 0,
    backColour: 0xffffff,
    font,
    place: { left: 0, top: 0, width: 0, height: 0 },
    asksToSave: true,
    related: true,
  };
  const m: EngineToPage = {
    version: v,
    kind: "notepad",
    changes: [
      { op: "create", id: 1, title: new Uint8Array(2), text: made, properties, front: true },
      { op: "append", id: 1, revision: 2, text: added },
      { op: "properties", id: 1, properties },
    ],
  };
  assert.deepEqual(transferables(m), [made.buffer, added.buffer]);
  const typed = new Uint8Array(3);
  const edit: PageToEngine = {
    version: v,
    kind: "notepadAction",
    action: { op: "edit", id: 1, revision: 2, start: 0, end: 0, text: typed },
  };
  assert.deepEqual(transferables(edit), [typed.buffer]);
  const save: PageToEngine = {
    version: v,
    kind: "notepadAction",
    action: { op: "save", id: 1, path: new Uint8Array(5) },
  };
  assert.deepEqual(transferables(save), []);
});

test("a font file for the output is handed over; the other answers carry nothing large", () => {
  const data = new Uint8Array(1200);
  const name = new Uint8Array([0x41]);
  const m: EngineToPage = {
    version: v,
    kind: "fontFile",
    family: name,
    bold: false,
    italic: false,
    answer: { kind: "file", path: new Uint8Array(3), data, format: "truetype" },
  };
  assert.deepEqual(transferables(m), [data.buffer]);
  const bitmap: EngineToPage = { ...m, answer: { kind: "bitmap", path: new Uint8Array(3) } };
  assert.deepEqual(transferables(bitmap), []);
  const wanted: PageToEngine = {
    version: v,
    kind: "fontWanted",
    family: name,
    bold: true,
    italic: false,
  };
  assert.deepEqual(transferables(wanted), []);
});

test("a thread's code and arguments are handed over; its shared memory never is", () => {
  const code = new Uint8Array(40);
  const args = new Uint8Array(90);
  const m: EngineToPage = {
    version: v,
    kind: "threadStart",
    id: 1,
    owner: "world",
    code,
    args,
    block: new SharedArrayBuffer(THREAD_BLOCK.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answer: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    files: new SharedArrayBuffer(FILE_WINDOW.BYTES),
    joinable: true,
  };
  assert.deepEqual(transferables(m), [code.buffer, args.buffer]);
  assert.deepEqual(transferables({ version: v, kind: "threadEnd", id: 1 }), []);
});

test("pixels are handed over", () => {
  const rgba = new Uint8Array(4 * 300 * 200);
  const m: EngineToPage = {
    version: v,
    kind: "surface",
    change: { op: "pixels", surface: 1, width: 300, height: 200, rgba, hotspots: [] },
  };
  assert.deepEqual(transferables(m), [rgba.buffer]);
});

test("an exported file's bytes are handed over; a planned import's files are copied", () => {
  const data = new Uint8Array(30);
  const exported: EngineToPage = {
    version: v,
    kind: "reply",
    id: 4,
    op: "exportFile",
    outcome: "ok",
    result: { name: new Uint8Array([97]), data },
  };
  assert.deepEqual(transferables(exported), [data.buffer]);
  const plan: PageToEngine = {
    version: v,
    kind: "request",
    id: 5,
    request: { op: "planImport", files: [{ name: new Uint8Array(1), data: new Uint8Array(9) }] },
  };
  assert.deepEqual(transferables(plan), []);
});

test("a zip export and a file's bytes are handed over in an ok reply, not otherwise", () => {
  const zip = new Uint8Array(10);
  const data = new Uint8Array(20);
  const exported: EngineToPage = {
    version: v,
    kind: "reply",
    id: 1,
    op: "exportZip",
    outcome: "ok",
    result: { zip },
  };
  const read: EngineToPage = {
    version: v,
    kind: "reply",
    id: 2,
    op: "readFile",
    outcome: "ok",
    result: { data },
  };
  const failed: EngineToPage = {
    version: v,
    kind: "reply",
    id: 3,
    op: "readFile",
    outcome: "error",
    error: { code: "not-found", message: "no such file" },
  };
  assert.deepEqual(transferables(exported), [zip.buffer]);
  assert.deepEqual(transferables(read), [data.buffer]);
  assert.deepEqual(transferables(failed), []);
});

test("imported zips and files are handed over, each buffer once", () => {
  const zip = new Uint8Array(10);
  const a = new Uint8Array(5);
  const shared = new Uint8Array(64);
  const b = shared.subarray(0, 8);
  const c = shared.subarray(8, 16);
  const importZip: PageToEngine = {
    version: v,
    kind: "request",
    id: 1,
    request: { op: "importZip", folder: new Uint8Array(0), zip, replace: "all" },
  };
  const importFiles: PageToEngine = {
    version: v,
    kind: "request",
    id: 2,
    request: {
      op: "importFiles",
      folder: new Uint8Array(0),
      replace: [],
      files: [
        { name: new Uint8Array(1), data: a },
        { name: new Uint8Array(1), data: b },
        { name: new Uint8Array(1), data: c },
      ],
    },
  };
  assert.deepEqual(transferables(importZip), [zip.buffer]);
  assert.deepEqual(transferables(importFiles), [a.buffer, shared.buffer]);
});

test("small byte fields and shared memory are never handed over", () => {
  const text = new Uint8Array([104, 105]);
  const lines: EngineToPage = {
    version: v,
    kind: "lines",
    changes: [
      {
        op: "finish",
        line: {
          id: 1,
          kind: "mud",
          text,
          runs: [{ length: 2, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
          ended: true,
          time: 0,
        },
      },
    ],
  };
  assert.deepEqual(transferables(lines), []);
  const start: PageToEngine = {
    version: v,
    kind: "start",
    stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answerWindow: new SharedArrayBuffer(65600),
    servedFrom: "https://webmush.example/",
    found: { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    page: {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "light",
      devicePixelRatio: 1,
    },
  };
  assert.deepEqual(transferables(start), []);
  const pixelsInShared = new Uint8Array(new SharedArrayBuffer(16));
  const surface: EngineToPage = {
    version: v,
    kind: "surface",
    change: { op: "pixels", surface: 1, width: 2, height: 2, rgba: pixelsInShared, hotspots: [] },
  };
  assert.deepEqual(transferables(surface), []);
});
