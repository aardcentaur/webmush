// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Import into the player's layer and export from it: where picked files go,
// clashes with existing files and within one import, Windows' name rules,
// zips of a MUSHclient folder, and a whole layer going out and back in.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError } from "./errors.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";
import { exportFile, exportZip, planImport, runImport } from "./transfer.ts";
import { unzipEntries, zipEntries } from "./zip.ts";

const L = "C:\\MUSHclient\\";

test("single files go where MUSHclient keeps them: worlds, plugins; others need a folder", async () => {
  const { store } = await memoryStore();
  const plan = ok(
    await planImport(store, [
      { name: "Amethyst.MCL", data: bytes("<world/>") },
      { name: "mapper.xml", data: bytes("<muclient/>") },
      { name: "helper.lua", data: bytes("return 1") },
      { name: "notes.txt", data: bytes("hi") },
    ]),
  );
  assert.deepEqual(
    plan.files.map((f) => [f.source, f.target, f.status]),
    [
      ["Amethyst.MCL", L + "worlds\\Amethyst.MCL", "new"],
      ["mapper.xml", L + "worlds\\plugins\\mapper.xml", "new"],
      ["helper.lua", L + "worlds\\plugins\\helper.lua", "new"],
      ["notes.txt", "", "refused"],
    ],
  );
  assert.match(plan.files[3]!.error!.detail, /choose a folder/);
  // planning writes nothing
  assert.equal(isError(store.stat(L + "worlds\\Amethyst.MCL")), true);

  const done = ok(
    await runImport(store, [
      { name: "Amethyst.MCL", data: bytes("<world/>") },
      { name: "notes.txt", data: bytes("hi") },
    ]),
  );
  assert.deepEqual(done.written, [L + "worlds\\Amethyst.MCL"]);
  assert.equal(done.failed.length, 1);
  assert.equal(read(store, L + "worlds\\Amethyst.MCL"), "<world/>");

  const into = ok(
    await runImport(store, [{ name: "notes.txt", data: bytes("hi") }], { folder: "logs" }),
  );
  assert.deepEqual(into.written, [L + "logs\\notes.txt"]);
});

test("a clash with an existing file is reported, and replaced only when chosen", async () => {
  const { store } = await memoryStore([
    { path: "worlds\\plugins\\Shipped.xml", kind: "file", data: bytes("bundle") },
  ]);
  write(store, L + "worlds\\Mine.mcl", "old");
  const picked = [
    { name: "MINE.MCL", data: bytes("new world") },
    { name: "shipped.XML", data: bytes("new plugin") },
  ];
  const plan = ok(await planImport(store, picked));
  // the existing names keep their stored case
  assert.deepEqual(
    plan.files.map((f) => [f.target, f.status]),
    [
      [L + "worlds\\Mine.mcl", "replaces"],
      [L + "worlds\\plugins\\Shipped.xml", "replaces"],
    ],
  );

  const none = ok(await runImport(store, picked));
  assert.deepEqual(none.written, []);
  assert.deepEqual(none.kept, [L + "worlds\\Mine.mcl", L + "worlds\\plugins\\Shipped.xml"]);
  assert.equal(read(store, L + "worlds\\Mine.mcl"), "old");

  const one = ok(await runImport(store, picked, { replace: [L + "WORLDS\\mine.mcl"] }));
  assert.deepEqual(one.written, [L + "worlds\\Mine.mcl"]);
  assert.equal(read(store, L + "worlds\\Mine.mcl"), "new world");
  assert.equal(read(store, L + "worlds\\plugins\\Shipped.xml"), "bundle");

  const all = ok(await runImport(store, picked, { replace: "all" }));
  assert.equal(all.written.length, 2);
  assert.equal(read(store, L + "worlds\\plugins\\Shipped.xml"), "new plugin");
  assert.equal(ok(store.stat(L + "worlds\\plugins\\Shipped.xml")).layer, "player");
});

test("Windows' name rules: case clashes inside one import, refused names, trailing dots", async () => {
  const { store } = await memoryStore();
  ok(store.mkdir(L + "worlds\\plugins\\taken.xml"));
  const plan = ok(
    await planImport(
      store,
      [
        { name: "a.xml", data: bytes("1") },
        { name: "A.XML", data: bytes("2") },
        { name: "bad|name.xml", data: bytes("3") },
        { name: "dots.xml...", data: bytes("4") },
        { name: "taken.xml", data: bytes("5") },
      ],
      { folder: "worlds\\plugins" },
    ),
  );
  assert.deepEqual(
    plan.files.map((f) => [f.source, f.status, f.error?.errno ?? 0]),
    [
      ["a.xml", "new", 0],
      ["A.XML", "refused", 17],
      ["bad|name.xml", "refused", 22],
      ["dots.xml...", "new", 0],
      ["taken.xml", "refused", 17],
    ],
  );
  assert.equal(plan.files[3]!.target, L + "worlds\\plugins\\dots.xml");
});

test("a zip of a MUSHclient folder lands in the install folder, with its folders", async () => {
  const zip = await zipEntries([
    { path: "MUSHclient", kind: "folder" },
    { path: "MUSHclient\\worlds", kind: "folder" },
    { path: "MUSHclient\\worlds\\Acme.mcl", kind: "file", data: bytes("<world/>") },
    { path: "MUSHclient\\worlds\\plugins\\state\\x_state.xml", kind: "file", data: bytes("s") },
    { path: "MUSHclient\\lua\\mod.lua", kind: "file", data: bytes("return {}") },
    { path: "MUSHclient\\sounds", kind: "folder" },
  ]);
  const { store } = await memoryStore();
  const plan = ok(await planImport(store, [{ name: "backup.zip", data: zip }]));
  assert.deepEqual(
    plan.files.map((f) => f.target),
    [L + "worlds\\Acme.mcl", L + "worlds\\plugins\\state\\x_state.xml", L + "lua\\mod.lua"],
  );
  assert.ok(plan.folders.includes(L + "sounds"));
  assert.equal(plan.files[0]!.source, "backup.zip/worlds/Acme.mcl");
  const done = ok(await runImport(store, [{ name: "backup.zip", data: zip }]));
  assert.equal(done.written.length, 3);
  assert.equal(read(store, L + "lua\\mod.lua"), "return {}");
  assert.equal(ok(store.stat(L + "sounds")).kind, "folder");

  // a zip with the folders at its top is recognised too
  const flat = await zipEntries([{ path: "worlds\\Other.mcl", kind: "file", data: bytes("o") }]);
  const p2 = ok(await planImport(store, [{ name: "flat.zip", data: flat }]));
  assert.equal(p2.files[0]!.target, L + "worlds\\Other.mcl");
});

test("any other zip needs a folder; a damaged zip is refused", async () => {
  const zip = await zipEntries([
    { path: "myplugin\\myplugin.xml", kind: "file", data: bytes("<x/>") },
    { path: "myplugin\\images\\a.png", kind: "file", data: bytes("png") },
  ]);
  const { store } = await memoryStore();
  const plan = ok(await planImport(store, [{ name: "p.zip", data: zip }]));
  assert.deepEqual(
    plan.files.map((f) => f.status),
    ["refused", "refused"],
  );
  const placed = ok(
    await runImport(store, [{ name: "p.zip", data: zip }], { folder: "worlds\\plugins" }),
  );
  assert.deepEqual(placed.written, [
    L + "worlds\\plugins\\myplugin\\myplugin.xml",
    L + "worlds\\plugins\\myplugin\\images\\a.png",
  ]);
  const broken = ok(await planImport(store, [{ name: "bad.zip", data: bytes("PK nonsense") }]));
  assert.equal(broken.files[0]!.status, "refused");
  // a path inside a zip cannot leave its folder
  const evil = await zipEntries([{ path: "..\\..\\x.txt", kind: "file", data: bytes("x") }]);
  const e = ok(await planImport(store, [{ name: "e.zip", data: evil }], { folder: "logs" }));
  assert.equal(e.files[0]!.status, "refused");
});

test("a zip with one top folder: the plan names it, and it is dropped only when asked", async () => {
  const zip = await zipEntries([
    { path: "MyPlugin", kind: "folder" },
    { path: "MyPlugin\\myplugin.xml", kind: "file", data: bytes("<x/>") },
    { path: "MyPlugin\\images\\a.png", kind: "file", data: bytes("png") },
  ]);
  const picked = [{ name: "p.zip", data: zip }];
  const { store } = await memoryStore();
  const kept = ok(await planImport(store, picked, { folder: "worlds\\plugins" }));
  assert.deepEqual(kept.topFolders, [{ zip: "p.zip", folder: "MyPlugin", dropped: false }]);
  assert.deepEqual(
    kept.files.map((f) => f.target),
    [L + "worlds\\plugins\\MyPlugin\\myplugin.xml", L + "worlds\\plugins\\MyPlugin\\images\\a.png"],
  );
  const dropped = ok(
    await planImport(store, picked, { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.deepEqual(dropped.topFolders, [{ zip: "p.zip", folder: "MyPlugin", dropped: true }]);
  assert.deepEqual(
    dropped.files.map((f) => f.target),
    [L + "worlds\\plugins\\myplugin.xml", L + "worlds\\plugins\\images\\a.png"],
  );
  // the top folder itself is no longer made
  assert.deepEqual(kept.folders, [L + "worlds\\plugins\\MyPlugin"]);
  assert.deepEqual(dropped.folders, []);
  const written = ok(
    await runImport(store, picked, { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.deepEqual(written.written, [
    L + "worlds\\plugins\\myplugin.xml",
    L + "worlds\\plugins\\images\\a.png",
  ]);
  assert.equal(read(store, L + "worlds\\plugins\\myplugin.xml"), "<x/>");

  // not reported: two top folders, or a file at the top
  const cases = [
    [
      { path: "a\\x.txt", kind: "file", data: bytes("x") },
      { path: "b\\y.txt", kind: "file", data: bytes("y") },
    ],
    [
      { path: "a\\x.txt", kind: "file", data: bytes("x") },
      { path: "top.txt", kind: "file", data: bytes("t") },
    ],
  ] as const;
  for (const entries of cases) {
    const z = await zipEntries(entries.map((e) => ({ ...e })));
    const p = ok(await planImport(store, [{ name: "z.zip", data: z }], { folder: "logs" }));
    assert.deepEqual(p.topFolders, [], entries.map((e) => e.path).join());
  }
  // one of MUSHclient's folders, or a zip of a MUSHclient folder: not
  // reported in the install folder itself, reported in any other folder
  const install = [
    [{ path: "Plugins\\x.xml", kind: "file", data: bytes("x") }],
    [{ path: "backup\\worlds\\w.mcl", kind: "file", data: bytes("w") }],
  ] as const;
  for (const entries of install) {
    const z = await zipEntries(entries.map((e) => ({ ...e })));
    const at = (folder: string) => planImport(store, [{ name: "z.zip", data: z }], { folder });
    assert.deepEqual(ok(await at("")).topFolders, [], entries[0].path);
    assert.equal(ok(await at("logs")).topFolders.length, 1, entries[0].path);
  }
  const none = ok(await planImport(store, picked));
  assert.deepEqual(none.topFolders, []);
  // without a folder the option does nothing: the zip still has nowhere to go
  const ignored = ok(await planImport(store, picked, { dropTopFolder: true }));
  assert.deepEqual(
    ignored.files.map((f) => f.status),
    ["refused", "refused"],
  );
});

test("export: the whole layer as a MUSHclient folder, which imports back the same", async () => {
  const { store } = await memoryStore([
    { path: "lua\\shipped.lua", kind: "file", data: bytes("bundle only") },
  ]);
  write(store, L + "worlds\\Acme.mcl", "<world/>");
  write(store, L + "worlds\\plugins\\state\\caf\xe9.xml", "state");
  const zip = ok(await exportZip(store));
  const entries = ok(await unzipEntries(zip));
  const paths = entries.map((e) => e.path);
  assert.ok(paths.includes("MUSHclient\\worlds\\Acme.mcl"));
  assert.ok(paths.includes("MUSHclient\\worlds\\plugins\\state\\caf\xe9.xml"));
  // the bundle's files are not the player's
  assert.ok(!paths.some((p) => p.endsWith("shipped.lua")));
  const merged = ok(await unzipEntries(ok(await exportZip(store, L, { layers: "merged" }))));
  assert.ok(merged.some((e) => e.path === "MUSHclient\\lua\\shipped.lua"));

  const { store: other } = await memoryStore();
  const back = ok(await runImport(other, [{ name: "export.zip", data: zip }]));
  assert.equal(back.failed.length, 0);
  assert.equal(read(other, L + "worlds\\Acme.mcl"), "<world/>");
  assert.equal(read(other, L + "worlds\\plugins\\state\\caf\xe9.xml"), "state");

  // one folder: its own name on top
  const sub = ok(await unzipEntries(ok(await exportZip(store, "worlds\\plugins"))));
  assert.equal(sub[0]!.path, "plugins");
  assert.ok(sub.some((e) => e.path === "plugins\\state\\caf\xe9.xml"));
});

test("export one file: its stored name and bytes; a folder or a missing file is an error", async () => {
  const { store } = await memoryStore();
  write(store, L + "logs\\Session.TXT", "line\r\n");
  const f = ok(exportFile(store, "logs\\session.txt"));
  assert.equal(f.name, "Session.TXT");
  assert.equal(str(f.data), "line\r\n");
  assert.equal(err(exportFile(store, "logs")).errno, 22);
  assert.equal(err(exportFile(store, "logs\\none.txt")).errno, 2);
});

test("the top folder is offered by its shape away from the install folder, by its names in it", async () => {
  const file = (path: string) => ({ path, kind: "file" as const, data: bytes(path) });
  const shapes = {
    flat: [file("Some_Plugin.xml"), file("lua\\a.lua"), file("modules\\b.lua")],
    top: [file("Some-Plugin-main\\Some_Plugin.xml"), file("Some-Plugin-main\\modules\\b.lua")],
    marker: [
      file("Some-Plugin-main\\Some_Plugin.xml"),
      file("Some-Plugin-main\\lua\\a.lua"),
      file("Some-Plugin-main\\modules\\b.lua"),
    ],
  };
  const P = L + "worlds\\plugins\\";
  const plan = async (entries: typeof shapes.flat, folder: string, drop: boolean) => {
    const { store } = await memoryStore();
    const zip = await zipEntries(entries);
    return ok(
      await planImport(store, [{ name: "s.zip", data: zip }], { folder, dropTopFolder: drop }),
    );
  };
  // flat: nothing to drop anywhere; its folders are kept as they are
  for (const [folder, base] of [
    ["worlds\\plugins", P],
    ["", L],
  ] as const) {
    const p = await plan(shapes.flat, folder, true);
    assert.deepEqual(p.topFolders, []);
    assert.deepEqual(
      p.files.map((f) => f.target),
      [base + "Some_Plugin.xml", base + "lua\\a.lua", base + "modules\\b.lua"],
    );
  }
  // one top folder, and one holding a folder named lua: into the plugins
  // folder both are offered and dropped when asked, whatever is inside
  for (const shape of [shapes.top, shapes.marker]) {
    const kept = await plan(shape, "worlds\\plugins", false);
    assert.deepEqual(kept.topFolders, [
      { zip: "s.zip", folder: "Some-Plugin-main", dropped: false },
    ]);
    assert.ok(kept.files.every((f) => f.target.startsWith(P + "Some-Plugin-main\\")));
    const dropped = await plan(shape, "worlds\\plugins", true);
    assert.deepEqual(dropped.topFolders, [
      { zip: "s.zip", folder: "Some-Plugin-main", dropped: true },
    ]);
    assert.deepEqual(
      dropped.files.map((f) => f.target),
      shape.map((e) => P + e.path.slice("Some-Plugin-main\\".length)),
    );
  }
  // into the install folder: one top folder is offered; one that wraps a
  // folder named like MUSHclient's own is the shape of a MUSHclient folder
  // and is not, so it is kept
  const rootTop = await plan(shapes.top, "", true);
  assert.deepEqual(rootTop.topFolders, [
    { zip: "s.zip", folder: "Some-Plugin-main", dropped: true },
  ]);
  assert.deepEqual(
    rootTop.files.map((f) => f.target),
    [L + "Some_Plugin.xml", L + "modules\\b.lua"],
  );
  const rootMarker = await plan(shapes.marker, "", true);
  assert.deepEqual(rootMarker.topFolders, []);
  assert.deepEqual(
    rootMarker.files.map((f) => f.target),
    shapes.marker.map((e) => L + e.path),
  );
});

test("a planned target is exactly the path it resolves to: names Windows would change are refused", async () => {
  /** Plans a zip of one entry into `folder`. */
  const planOne = async (path: string, folder: string, kind: "file" | "folder" = "file") => {
    const { store } = await memoryStore();
    const zip = await zipEntries(
      kind === "file" ? [{ path, kind, data: bytes("x") }] : [{ path, kind }],
    );
    return ok(await planImport(store, [{ name: "t.zip", data: zip }], { folder }));
  };
  const DEVICE = /is a device in Windows, not a file/;
  const STREAM = /Windows reads a colon in a name as a stream of another file/;
  const TRAILING = /Windows drops dots and spaces at the end of a name/;
  const ITSELF = /would be the folder it is imported into/;
  const cases: Array<[string, RegExp | null]> = [
    ["NUL", DEVICE],
    ["nul.txt", DEVICE],
    ["a\\NUL", DEVICE],
    ["CON.lua", DEVICE],
    ["aa:a", STREAM],
    ["aa:N", STREAM],
    ["aa.:", TRAILING],
    ["aa :", TRAILING],
    ["a..:", TRAILING],
    [".", ITSELF],
    ["... ", ITSELF],
    [".. ", ITSELF],
    ["..:", null],
    ["x\\.:", null],
  ];
  for (const folder of ["worlds\\plugins", "brand_new"]) {
    const base = L + folder + "\\";
    for (const [name, reason] of cases) {
      const p = await planOne(name, folder);
      const what = `${JSON.stringify(name)} into ${folder}`;
      assert.deepEqual(
        p.files.map((f) => [f.status, f.target]),
        [["refused", ""]],
        what,
      );
      const e = p.files[0]!.error!;
      if (reason === null) assert.equal(e.errno, 22, what);
      else assert.match(e.detail, reason, what);
      assert.ok(
        p.folders.every((d) => d.length > base.length),
        what,
      );
    }
    // names whose target is already what it resolves to still go in
    for (const [name, target] of [
      ["plain.lua", "plain.lua"],
      ["a.lua.", "a.lua"],
    ] as const) {
      const p = await planOne(name, folder);
      assert.deepEqual(
        p.files.map((f) => [f.status, f.target]),
        [["new", base + target]],
      );
    }
  }
  // a folder entry is held to the same rule
  for (const [name, reason] of [
    ["sub:x", STREAM],
    ["sub.:", TRAILING],
    ["AUX", DEVICE],
  ] as const) {
    const p = await planOne(name, "brand_new", "folder");
    assert.deepEqual(
      p.files.map((f) => [f.status, f.target]),
      [["refused", ""]],
      name,
    );
    assert.match(p.files[0]!.error!.detail, reason, name);
    assert.deepEqual(p.folders, [], name);
  }
});
