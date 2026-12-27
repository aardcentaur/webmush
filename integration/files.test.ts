// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The player's files, tested with the page and the engine together. This
// covers keeping the data, a store that fills up, importing and exporting, a
// store that can only be copied out, failures in the browser's storage,
// sending text to the world, and the output font and its files.

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFnt, buildFon, tinyPixel } from "../engine/miniwin/fon-build.test.ts";
import { buildTtf } from "../engine/miniwin/ttf-build.test.ts";
import { unpackBundle } from "../engine/storage/bundle.ts";
import {
  type FakeDir,
  type FakeOrigin,
  fakeOrigin,
  named,
  storeFolder,
} from "../engine/storage/fake-opfs.ts";
import {
  encodeRecord,
  limitFileName,
  limitHandles,
  SAFARI_MEASURED,
} from "../engine/storage/handle-limit.ts";
import { HEADER } from "../engine/storage/header.ts";
import { MemoryBackend } from "../engine/storage/memory-backend.ts";
import type {
  DirectoryLike,
  FileHandleLike,
  OpfsEnvironment,
} from "../engine/storage/opfs-backend.ts";
import { startStorage } from "../engine/storage/start.ts";
import type { SendSettings } from "../protocol/input.ts";
import type { ImportFile } from "../protocol/requests.ts";
import { ExportOnlyFlow, exportOnlyMessage, stepText } from "../ui/exportonly.ts";
import { ImportPlan } from "../ui/files.ts";
import { pluginsToInstall } from "../ui/plugins.ts";
import { replyDetail, replyProblem } from "../ui/requests.ts";
import type { OutputFont } from "../ui/outputfont.ts";
import { type SpaceState, spaceNotice } from "../ui/space.ts";
import { decodeBytes } from "../ui/text.ts";
import { bundleOf, latin1, PAGE, pluginFile, together, worldFile } from "./harness.ts";

const INSTALL = "C:\\MUSHclient\\";
const PLUGINS = `${INSTALL}worlds\\plugins\\`;

/** Decodes a path or name from the store the way the page does. */
const shown = (b: Uint8Array): string => decodeBytes(b, "windows-1252");

/** A plugin with aliases that write a large file, open a log and write a very long line to it. */
const WRITER = pluginFile({
  id: "0123456789abcdef01234567",
  name: "Writer",
  items: `<aliases>
<alias enabled="y" match="write" script="on_write" sequence="100" />
<alias enabled="y" match="logon" script="on_logon" sequence="100" />
<alias enabled="y" match="logbig" script="on_logbig" sequence="100" />
</aliases>`,
  script: `function on_write()
  local f = assert(io.open("big.txt", "w")) f:write(string.rep("x", 30000)) f:close()
end
function on_logon() Note("open " .. OpenLog("logs\\\\session.txt", false)) WriteLog("first line") end
function on_logbig()
  WriteLog(string.rep("y", 100000))
  Simulate(string.rep("z", 100000) .. "\\n")
end`,
});

/** The writer plugin and a world that loads it. */
const WRITER_FILES = {
  "worlds\\Example.mcl": worldFile({ rest: `<include name="writer.xml" plugin="y" />` }),
  "worlds\\plugins\\writer.xml": WRITER,
};

test("the page asks to keep the data, then warns as the store runs low and fills up", async () => {
  const backend = new MemoryBackend();
  const t = await together({
    backend,
    kept: { persistent: true, evictionProtected: false },
    files: WRITER_FILES,
  });
  assert.deepEqual(t.core.view.degraded, ["not-persistent"]);
  assert.deepEqual(t.core.view.persistence, { state: "ask" });
  assert.deepEqual(t.core.view.warnings, [], "the page asks instead of warning");

  // The player presses the button and the browser agrees.
  await t.core.askPersistence(() => Promise.resolve(true));
  await t.settle();
  assert.deepEqual(t.core.view.persistence, { state: "granted" });
  assert.deepEqual(t.core.view.warnings, []);
  assert.deepEqual(
    t.pageSent("persistenceResult").map((m) => m.granted),
    [true],
  );
  assert.equal(await t.finished("the store's figures", t.core.checkFiles()), null);
  assert.deepEqual(t.core.view.files, { own: 0, budget: null, limit: null });
  const usage = await t.request({ op: "storageUsage" });
  assert.ok(usage.outcome === "ok");
  assert.equal(usage.result.evictionProtected, true, "the engine recorded the answer");

  await t.open();
  const space = (): SpaceState | null => t.core.view.space;
  assert.equal(space(), null, "nothing is shown while there is room");
  // The quota leaves room for the next write, which fills the store to about 90%.
  backend.quotaBytes = Math.round((backend.bytes() + 30000 + 8192) / 0.9);
  await t.advance(10_000);
  await t.type("write");
  const low = space();
  assert.ok(low !== null && low.level === "low");
  assert.equal(low.quota, backend.quotaBytes);
  assert.ok(low.used >= 0.8 * backend.quotaBytes && low.used < backend.quotaBytes);
  assert.equal(spaceNotice(low)?.tone, "warning");

  // Now there is no room left, so a script's write fails.
  backend.quotaBytes = backend.bytes();
  await t.type("logon");
  await t.type("logbig");
  assert.deepEqual(space(), {
    level: "full",
    used: backend.quotaBytes,
    quota: backend.quotaBytes,
  });
  assert.equal(spaceNotice(space())?.tone, "problem");
  assert.equal(t.engineSent("storageSpace").length, 2, "one message for each change of level");
});

test("files can be imported, exported, listed and deleted, but a file a log has open cannot be deleted", async () => {
  const t = await together({
    files: {
      ...WRITER_FILES,
      "worlds\\plugins\\helper.xml": pluginFile({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: "Helper" }),
    },
  });
  const world = worldFile({ name: "Old MUD" });
  const picked: ImportFile[] = [
    { name: latin1("Old MUD.mcl"), data: latin1(world) },
    { name: latin1("notes.txt"), data: latin1("hi") },
  ];
  const planned = await t.request({ op: "planImport", files: picked });
  assert.ok(planned.outcome === "ok");
  const plan = new ImportPlan(picked, planned.result);
  assert.deepEqual(
    plan.rows.map((r) => [r.source, r.target, r.status]),
    [
      ["Old MUD.mcl", `${INSTALL}worlds\\Old MUD.mcl`, "new"],
      ["notes.txt", "", "refused"],
    ],
  );
  assert.match(plan.rows[1]?.reason ?? "", /cannot tell which folder .* choose a folder/);

  // The page imports everything the plan accepted.
  const importing = plan.request();
  assert.ok(importing?.op === "importFiles");
  assert.deepEqual(
    importing.files.map((f) => shown(f.name)),
    ["Old MUD.mcl"],
  );
  const imported = await t.request(importing);
  assert.ok(imported.outcome === "ok");
  assert.deepEqual(imported.result.written.map(shown), [`${INSTALL}worlds\\Old MUD.mcl`]);
  assert.deepEqual([imported.result.kept, imported.result.failed], [[], []]);

  const one = await t.request({ op: "exportFile", path: latin1("worlds\\Old MUD.mcl") });
  assert.ok(one.outcome === "ok");
  assert.equal(shown(one.result.name), "Old MUD.mcl");
  assert.deepEqual(one.result.data, latin1(world));
  const zipped = await t.request({ op: "exportZip", folder: new Uint8Array(0), layers: "player" });
  assert.ok(zipped.outcome === "ok");
  const zip = shown(zipped.result.zip);
  assert.ok(zip.startsWith("PK"));
  assert.ok(zip.includes("MUSHclient/worlds/Old MUD.mcl"), "the zip holds the player's file");
  assert.ok(!zip.includes("Example.mcl"), "the zip leaves out the files that came with the client");

  // The player picks a folder for the file the plan refused.
  const folder = latin1("worlds\\plugins");
  const into = await t.request({
    op: "importFiles",
    folder,
    files: [{ name: latin1("notes.txt"), data: latin1("hi") }],
    replace: [],
  });
  assert.ok(into.outcome === "ok");
  assert.deepEqual(into.result.written.map(shown), [`${PLUGINS}notes.txt`]);
  const list = async (): Promise<string[][]> => {
    const listed = await t.request({ op: "listFiles", folder });
    assert.ok(listed.outcome === "ok");
    return listed.result.files.map((f) => [shown(f.path), f.layer, f.state]);
  };
  assert.deepEqual(await list(), [
    ["worlds\\plugins\\helper.xml", "bundle", "default"],
    ["worlds\\plugins\\notes.txt", "player", "own"],
    ["worlds\\plugins\\writer.xml", "bundle", "default"],
  ]);

  // Files that came with the client can be deleted too.
  for (const path of ["worlds\\plugins\\notes.txt", "worlds\\plugins\\helper.xml"]) {
    const gone = await t.request({ op: "deleteFile", path: latin1(path) });
    assert.equal(gone.outcome, "ok", path);
  }
  assert.deepEqual(await list(), [["worlds\\plugins\\writer.xml", "bundle", "default"]]);

  await t.open();
  await t.type("logon");
  assert.deepEqual(t.lines().slice(-1), ["open 0"]);
  const refused = await t.request({ op: "deleteFile", path: latin1("logs\\session.txt") });
  assert.ok(refused.outcome === "error");
  assert.equal(refused.error.code, "rejected");
  assert.match(replyProblem(refused) ?? "", /^logs\\session\.txt is open \(a log being written/);
});

/**
 * Wraps `env` so that `as` can replace each file in the store's folder. It is
 * given the browser's name for the file.
 */
function withFiles(
  env: OpfsEnvironment,
  as: (name: string, file: FileHandleLike) => FileHandleLike,
): OpfsEnvironment {
  const wrap = (d: DirectoryLike): DirectoryLike => ({
    getFileHandle: async (name, options) => as(name, await d.getFileHandle(name, options)),
    getDirectoryHandle: async (name, options) => wrap(await d.getDirectoryHandle(name, options)),
    removeEntry: (name) => d.removeEntry(name),
    keys: () => d.keys(),
  });
  return { ...env, root: async () => wrap(await env.root()) };
}

/**
 * Leaves a record beside the store's folder saying that the browser can hold
 * only `figure` files open at once. A session that hit the limit would leave
 * the same record.
 */
function limitKnown(origin: FakeOrigin, figure: number): void {
  const record = origin.root.file(limitFileName("webmush-store"));
  assert.ok(record !== undefined);
  record.data.truncate(0);
  record.data.write(
    encodeRecord(new Map(), origin.env.browser ?? "", { figure, refused: [], empties: [] }, 0),
    0,
  );
}

/** The browser's name for the file in the store's folder that holds `text`. */
function fileHolding(folder: FakeDir, text: string): string {
  for (const [name, file] of folder.files) {
    const bytes = file.bytes();
    if (bytes.length === HEADER + text.length && shown(bytes.subarray(HEADER)) === text) {
      return name;
    }
  }
  return assert.fail("no file in the store holds this text");
}

test("a store the browser cannot fully open can only be copied out, and each download says what it holds", async () => {
  const bundled = {
    "worlds\\Example.mcl": worldFile(),
    "worlds\\plugins\\helper.xml": pluginFile({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", name: "Helper" }),
  };
  const bundle = unpackBundle(bundleOf(bundled));
  assert.ok(Array.isArray(bundle));
  // In an earlier session the player added two files, one with a second
  // stream, and deleted both files that came with the client.
  const origin = fakeOrigin();
  const earlier = await startStorage({ backend: "browser", bundle }, { opfs: origin.env });
  assert.ok(earlier.kind === "started");
  const farWorld = worldFile({ name: "Far" });
  const farPlugin = pluginFile({ id: "cccccccccccccccccccccccc", name: "Far" });
  for (const [path, text] of [
    ["worlds\\Far.mcl", farWorld],
    ["worlds\\plugins\\far.xml", farPlugin],
    ["worlds\\Far.mcl:Zone.Identifier", "[ZoneTransfer]"],
  ] as const) {
    assert.equal(earlier.storage.writeFile(INSTALL + path, latin1(text)), undefined);
  }
  for (const path of Object.keys(bundled)) {
    assert.equal(earlier.storage.remove(INSTALL + path), undefined);
  }
  await earlier.storage.shutdown();
  const folder = await storeFolder(origin.root);
  const world = fileHolding(folder, farWorld);
  const plugin = fileHolding(folder, farPlugin);

  // The browser can hold fewer files open than the store has. Later on it
  // refuses to open the files in `refused` and returns only half of each file
  // in `halved`.
  limitKnown(origin, 40);
  const refused = new Set<string>();
  const halved = new Set<string>();
  const env = withFiles(limitHandles(origin.env, 40, SAFARI_MEASURED), (name, file) => {
    const read = file.getFile?.bind(file);
    assert.ok(read !== undefined);
    return {
      createSyncAccessHandle: () =>
        refused.has(name)
          ? Promise.reject(named("InvalidStateError", "The object is in an invalid state."))
          : file.createSyncAccessHandle(),
      getFile: async () => {
        const blob = await read();
        return halved.has(name) ? blob.slice(0, blob.size >> 1) : blob;
      },
    };
  });
  const t = await together({
    files: bundled,
    storage: (o) => startStorage({ ...o, backend: "browser" }, { opfs: env }),
  });
  assert.equal(t.core.view.phase, "exportOnly");
  assert.deepEqual(t.core.view.exportOnly, { files: 4, folders: 4 });
  assert.equal(t.engineSent("ready").length, 0);
  assert.match(exportOnlyMessage(4, 4), /^WebMUSH could not open all of its files/);

  const listed = await t.request({ op: "listFiles" });
  assert.ok(listed.outcome === "ok");
  assert.deepEqual(
    listed.result.files.map((f) => [shown(f.path), f.layer, f.state]),
    [
      ["webmush\\defaults.json", "player", "own"],
      ["worlds\\Far.mcl", "player", "own"],
      ["worlds\\Far.mcl:Zone.Identifier", "player", "own"],
      ["worlds\\plugins\\far.xml", "player", "own"],
    ],
  );

  // The player presses the download button.
  const downloads: string[] = [];
  const flow = new ExportOnlyFlow({
    files: 4,
    folders: 4,
    requests: t.core.requests,
    download: (name, zip) => downloads.push(`${name} ${shown(zip.subarray(0, 2))}`),
    changed: () => {},
    now: () => new Date(2026, 11, 1, 10, 0, 0),
  });
  await t.finished("the first download", flow.downloadEverything());
  const whole = flow.step;
  assert.ok(whole.step === "exported");
  assert.equal(whole.files, 3);
  assert.deepEqual([whole.notExported, whole.notLatest], [[], []]);
  assert.deepEqual(
    whole.notCarried.map((x) => x.path),
    ["worlds\\Far.mcl:Zone.Identifier"],
  );
  assert.equal(whole.marks, 2);
  assert.match(stepText(whole) ?? "", /Every one of your files is in it\./);

  // Now the browser refuses a handle for either file, and returns only half of
  // one of them when it is read without a handle.
  refused.add(world).add(plugin);
  halved.add(world);
  await t.finished("the second download", flow.downloadEverything());
  const partial = flow.step;
  assert.ok(partial.step === "exported");
  assert.equal(partial.files, 2);
  assert.deepEqual(
    partial.notExported.map((x) => x.path),
    ["worlds\\Far.mcl"],
  );
  assert.match(
    partial.notExported[0]?.reason ?? "",
    /could not be sure the browser gave all of it/,
  );
  assert.deepEqual(
    partial.notLatest.map((x) => x.path),
    ["worlds\\plugins\\far.xml"],
  );
  assert.equal(partial.marks, 2);
  const said = stepText(partial);
  assert.ok(said !== null && !said.includes("Every one"), "the download is not called complete");
  assert.match(said, /may not hold the latest changes: worlds\\plugins\\far\.xml\./);
  assert.match(said, /is not in the zip: worlds\\Far\.mcl \(/);
  assert.deepEqual(downloads, [
    "webmush-copy-2026-12-01-100000.zip PK",
    "webmush-copy-2026-12-01-100000.zip PK",
  ]);

  // The engine refuses every other request.
  const worlds = await t.request({ op: "listWorlds" });
  assert.ok(worlds.outcome === "error");
  assert.equal(worlds.error.code, "failed");
  assert.match(replyProblem(worlds) ?? "", /only to copy them out in this session/);
  assert.equal(t.core.view.phase, "exportOnly", "the page stays on the panel until reloaded");
});

test("when the browser's storage fails, the page gives a plain sentence with the engine's log line as the detail", async () => {
  // A private file system whose reads throw while `failing` is set.
  let failing = false;
  const env = withFiles(fakeOrigin().env, (_name, file) => ({
    createSyncAccessHandle: async () => {
      const handle = await file.createSyncAccessHandle();
      return {
        read: (buffer, options) => {
          if (failing) throw named("NotReadableError", "the file could not be read");
          return handle.read(buffer, options);
        },
        write: (buffer, options) => handle.write(buffer, options),
        truncate: (size) => handle.truncate(size),
        getSize: () => handle.getSize(),
        flush: () => handle.flush(),
        close: () => handle.close(),
      };
    },
  }));
  const t = await together({
    storage: (o) => startStorage({ ...o, backend: "browser" }, { opfs: env }),
  });
  assert.equal(t.core.view.phase, "ready");
  const kept = await t.request({
    op: "importFiles",
    folder: latin1("logs"),
    files: [{ name: latin1("mine.txt"), data: latin1("my notes") }],
    replace: [],
  });
  assert.equal(kept.outcome, "ok");

  failing = true;
  const reply = await t.request({ op: "exportZip", folder: new Uint8Array(0), layers: "player" });
  failing = false;
  assert.ok(reply.outcome === "error");
  assert.equal(reply.error.code, "failed");
  assert.equal(replyProblem(reply), "The browser's storage could not read or write the file.");
  const detail = replyDetail(reply) ?? "";
  assert.match(detail, /^the browser's storage failed \(exportZip\): /);
  assert.match(detail, /reading mine\.txt: NotReadableError: the file could not be read/);
  assert.match(detail, /during read of s\d{6}, .*\d+ handles open/);
  assert.deepEqual(
    t.core.view.log.filter((l) => l.level === "error").map((l) => l.text),
    [detail],
    "the page's log holds the same line",
  );
});

test("dropping a folder on the plugins list puts its contents in the plugins folder, without the outer folder", async () => {
  const t = await together();
  const folder = latin1("worlds\\plugins");
  // The page has walked the dropped folder and sends each file with the folder it was in.
  const picked: ImportFile[] = [
    { name: latin1("Some_Plugin.xml"), data: latin1("<muclient/>"), folder: latin1("Some_Plugin") },
    { name: latin1("a.lua"), data: latin1("return 1"), folder: latin1("Some_Plugin\\modules") },
    { name: latin1("c.wav"), data: latin1("RIFF"), folder: latin1("Some_Plugin\\sounds") },
  ];
  const planned = await t.request({ op: "planImport", folder, files: picked, dropTopFolder: true });
  assert.ok(planned.outcome === "ok");
  assert.deepEqual(
    planned.result.topFolders.map((f) => [shown(f.zip), shown(f.folder), f.dropped]),
    [["", "Some_Plugin", true]],
  );
  const plan = new ImportPlan(picked, planned.result);
  assert.deepEqual(
    plan.rows.map((r) => [r.source, r.target, r.status]),
    [
      ["Some_Plugin\\Some_Plugin.xml", `${PLUGINS}Some_Plugin.xml`, "new"],
      ["Some_Plugin\\modules\\a.lua", `${PLUGINS}modules\\a.lua`, "new"],
      ["Some_Plugin\\sounds\\c.wav", `${PLUGINS}sounds\\c.wav`, "new"],
    ],
  );
  assert.deepEqual(plan.folders, [`${PLUGINS}modules`, `${PLUGINS}sounds`]);

  const request = plan.request();
  assert.ok(request?.op === "importFiles");
  assert.equal(request.files.length, 3, "every file is sent along with its folder");
  const done = await t.request({ ...request, folder, dropTopFolder: true });
  assert.ok(done.outcome === "ok");
  assert.deepEqual(done.result.written.map(shown), [
    `${PLUGINS}Some_Plugin.xml`,
    `${PLUGINS}modules\\a.lua`,
    `${PLUGINS}sounds\\c.wav`,
  ]);
  assert.deepEqual([done.result.kept, done.result.failed], [[], []]);
  assert.deepEqual(pluginsToInstall(done.result), [`${PLUGINS}Some_Plugin.xml`]);
});

test("a paste goes out ten lines at a time until the player cancels it, then a file is sent and packet debugging is turned on", async () => {
  const t = await together();
  await t.open();
  await t.connect();
  const none = new Uint8Array(0);
  const plain: SendSettings = {
    preamble: none,
    linePreamble: none,
    linePostamble: none,
    postamble: none,
    commentedSoftcode: false,
    delay: 0,
    perLines: 10,
    echo: false,
  };
  const sent = (): string[] => t.sentToMud().split("\r\n").slice(0, -1);
  const before = t.lines().length;

  // The player confirms a paste of twenty lines with the world's paste settings.
  const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\r\n");
  t.core.inputTools.send("paste", latin1(text), {
    ...plain,
    linePreamble: latin1("> "),
    postamble: latin1("@done"),
    delay: 500,
  });
  await t.settle();
  assert.equal(t.core.inputTools.sending, true);
  assert.deepEqual([t.core.inputTools.progress?.sent, t.core.inputTools.progress?.total], [10, 20]);
  assert.deepEqual(
    sent(),
    Array.from({ length: 10 }, (_, i) => `> line ${i + 1}`),
    "ten lines go out before the delay",
  );

  // The player presses Cancel on the progress line.
  t.core.inputTools.cancel();
  await t.settle();
  assert.equal(t.core.inputTools.sending, false);
  assert.equal(t.core.inputTools.progress?.state, "cancelled");
  assert.equal(t.core.inputTools.progress?.sent, 10);
  await t.advance(5000);
  assert.deepEqual(sent().slice(10), ["@done"], "the postamble went but the other lines did not");

  // The player picks a file to send.
  t.core.inputTools.send("file", latin1("say hi\n"), plain);
  await t.settle();
  const done = t.core.inputTools.progress;
  assert.deepEqual([done?.source, done?.state, done?.sent, done?.total], ["file", "done", 1, 1]);
  assert.deepEqual(sent().slice(11), ["say hi"]);
  assert.deepEqual(t.lines().slice(before), [], "nothing is echoed");

  t.core.inputTools.setDebugPackets(true);
  await t.settle();
  assert.equal(t.core.inputTools.debugPackets, true);
  await t.mud("hello world\r\n");
  assert.ok(
    t.core.notepads.pads.some((p) => /Incoming/.test(p.text) && /hello world/.test(p.text)),
    "the packets are dumped to a notepad",
  );
});

test("the page gets the world's output font when the world opens or a script changes it, and drops it when the world closes", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        attributes: `output_font_name="Courier New" output_font_height="10"`,
        rest: `<aliases>
<alias enabled="y" match="bigger" send_to="12" sequence="100"><send>SetOption("output_font_height", 12)</send></alias>
<alias enabled="y" match="same" send_to="12" sequence="100"><send>Note("nothing changes")</send></alias>
</aliases>`,
      }),
    },
  });
  const told = (): number =>
    t.engineSent("effect").filter((m) => m.effect.effect === "outputFont").length;
  const font = (): OutputFont | null => t.core.view.outputFont;
  assert.equal(font(), null, "the page uses its own font before a world opens");
  await t.open();
  assert.deepEqual(font(), {
    name: "Courier New",
    points: 10,
    weight: 0,
    pixelOffset: 1,
    lineSpacing: 0,
  });
  // The engine sends a new world's default font first, then the one the world file names.
  assert.equal(told(), 2);
  await t.type("same");
  assert.equal(told(), 2, "an unchanged font is not sent again");
  await t.type("bigger");
  assert.equal(font()?.points, 12);
  assert.equal(told(), 3);
  t.core.closeWorld();
  await t.settle();
  assert.equal(font(), null, "the page goes back to its own font");
});

test("when the browser lacks the output font, the page can get a plugin's font file but not a bitmap font", async () => {
  const wide = buildTtf({ family: "WebMUSH Test Wide" });
  const fixedSys = buildFon([
    buildFnt({
      family: "FixedSys",
      height: 8,
      ascent: 7,
      internalLeading: 1,
      fixed: true,
      width: () => 5,
      pixel: tinyPixel,
    }),
  ]);
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        attributes: `output_font_name="WebMUSH Test Wide" output_font_height="10"`,
        rest: `<include name="wide.xml" plugin="y" />
<aliases>
<alias enabled="y" match="fixed" send_to="12" sequence="100"><send>SetAlphaOption("output_font_name", "FixedSys")</send></alias>
<alias enabled="y" match="width" send_to="12" sequence="100"><send>Note("width " .. GetInfo(213))</send></alias>
</aliases>`,
      }),
      "worlds\\plugins\\wide.xml": pluginFile({
        id: "bbbbbbbbbbbbbbbbbbbbbbbb",
        name: "Wide",
        script: `Note("added " .. AddFont(GetPluginInfo(GetPluginID(), 20) .. "wide.ttf"))`,
      }),
      "worlds\\plugins\\wide.ttf": wide,
      "C:\\Windows\\Fonts\\vgafix.fon": fixedSys,
    },
  });
  const asked = (): (string | boolean)[][] =>
    t.pageSent("fontWanted").map((m) => [shown(m.family), m.bold]);
  const logged = (re: RegExp): number => t.core.view.log.filter((l) => re.test(l.text)).length;
  await t.open();
  assert.deepEqual(t.lines(), ["added 0"]);
  assert.equal(t.core.view.outputFont?.name, "WebMUSH Test Wide");

  // The page measures the text and finds that the browser does not have the
  // font, so it asks for the plain face and then the bold one.
  t.core.outputFontMeasured(false);
  await t.settle();
  assert.deepEqual(asked(), [
    ["WebMUSH Test Wide", false],
    ["WebMUSH Test Wide", true],
  ]);
  const files = t.core.fontFiles.take();
  assert.deepEqual(
    files.map((f) => [f.family, f.weight, f.path]),
    [["WebMUSH Test Wide", "400", `${PLUGINS}wide.ttf`]],
  );
  assert.deepEqual(files[0]?.data, wide, "the page gets the whole file");
  assert.deepEqual(
    t.engineSent("fontFile").map((m) => m.answer.kind),
    ["file", "none"],
    "there is no bold face, so the browser makes the plain one bold",
  );
  assert.equal(logged(/using the font file C:\\MUSHclient\\worlds\\plugins\\wide\.ttf/), 1);

  // The browser has loaded the file, and the page measures the output again.
  t.core.updatePageState({
    ...PAGE,
    output: { ...PAGE.output, columns: 61 },
    font: { family: '"WebMUSH Test Wide", monospace', size: 13, charWidth: 13, lineHeight: 17 },
  });
  await t.type("width");
  assert.equal(t.pageSent("pageState").length, 1);
  assert.deepEqual(t.lines().slice(-1), ["width 13"]);

  // A script switches to a font that exists only as a bitmap font file.
  await t.type("fixed");
  assert.equal(t.core.view.outputFont?.name, "FixedSys");
  t.core.outputFontMeasured(false);
  await t.settle();
  assert.deepEqual(asked().slice(2), [
    ["FixedSys", false],
    ["FixedSys", true],
  ]);
  assert.deepEqual(
    t
      .engineSent("fontFile")
      .slice(2)
      .map((m) => [m.answer.kind, m.answer.kind === "bitmap" ? shown(m.answer.path) : ""]),
    [
      ["bitmap", "C:\\Windows\\Fonts\\vgafix.fon"],
      ["bitmap", "C:\\Windows\\Fonts\\vgafix.fon"],
    ],
  );
  assert.equal(
    logged(
      /output font "FixedSys" is a bitmap font \(C:\\Windows\\Fonts\\vgafix\.fon\), which a browser cannot draw as text/,
    ),
    1,
    "logged once, for the face the text is drawn in",
  );
  assert.equal(t.core.fontFiles.take().length, 0);

  t.core.closeWorld();
  await t.settle();
  assert.equal(t.core.view.outputFont, null);
});
