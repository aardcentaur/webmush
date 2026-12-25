// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Picked files that carry the folder they sat in (a dropped folder, or
// files picked from folders): placed with their folders below the chosen
// folder, their folders planned, one top folder offered for dropping by the
// zip's rule, a zip inside a folder stored as a file, duplicates refused,
// every folder that is not a plain relative path refused, and the folders
// counted against the budget of a browser that limits open files.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EEXIST, EINVAL, EMFILE, plainReason } from "./errors.ts";
import { fakeOrigin } from "./fake-opfs.ts";
import { limitHandles } from "./handle-limit.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { Store } from "./store.ts";
import { bytes, err, memoryStore, ok, read } from "./support.test.ts";
import { folderParts, type PickedFile, planImport, runImport } from "./transfer.ts";
import { zipEntries } from "./zip.ts";

const L = "C:\\MUSHclient\\";
const P = L + "worlds\\plugins\\";

/** A folder `Some_Plugin` dropped as the page gives it: each file with its folder. */
function dropped(top = "Some_Plugin"): PickedFile[] {
  return [
    { folder: top, name: "Some_Plugin.xml", data: bytes("<muclient/>") },
    { folder: `${top}\\modules`, name: "a.lua", data: bytes("return 'a'") },
    { folder: `${top}/modules/deep`, name: "b.lua", data: bytes("return 'b'") },
    { folder: `${top}\\sounds`, name: "c.wav", data: bytes("RIFF") },
  ];
}

test("a dropped folder on the plugins folder: kept under its own name, or with the top folder dropped", async () => {
  const { store } = await memoryStore();
  const kept = ok(await planImport(store, dropped(), { folder: "worlds\\plugins" }));
  assert.deepEqual(kept.topFolders, [{ zip: "", folder: "Some_Plugin", dropped: false }]);
  assert.deepEqual(
    kept.files.map((f) => [f.source, f.target, f.status]),
    [
      ["Some_Plugin\\Some_Plugin.xml", P + "Some_Plugin\\Some_Plugin.xml", "new"],
      ["Some_Plugin\\modules\\a.lua", P + "Some_Plugin\\modules\\a.lua", "new"],
      ["Some_Plugin\\modules\\deep\\b.lua", P + "Some_Plugin\\modules\\deep\\b.lua", "new"],
      ["Some_Plugin\\sounds\\c.wav", P + "Some_Plugin\\sounds\\c.wav", "new"],
    ],
  );
  assert.deepEqual(kept.folders, [
    P + "Some_Plugin",
    P + "Some_Plugin\\modules",
    P + "Some_Plugin\\modules\\deep",
    P + "Some_Plugin\\sounds",
  ]);

  const flat = ok(
    await planImport(store, dropped(), { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.deepEqual(flat.topFolders, [{ zip: "", folder: "Some_Plugin", dropped: true }]);
  assert.deepEqual(
    flat.files.map((f) => f.target),
    [P + "Some_Plugin.xml", P + "modules\\a.lua", P + "modules\\deep\\b.lua", P + "sounds\\c.wav"],
  );
  assert.deepEqual(flat.folders, [P + "modules", P + "modules\\deep", P + "sounds"]);
  const done = ok(
    await runImport(store, dropped(), { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.equal(done.written.length, 4);
  assert.equal(read(store, P + "Some_Plugin.xml"), "<muclient/>");
  assert.equal(read(store, P + "modules\\deep\\b.lua"), "return 'b'");
});

test("a dropped folder on the install folder: names matter there, as for a zip", async () => {
  const { store } = await memoryStore();
  const kept = ok(await planImport(store, dropped(), { folder: "" }));
  assert.deepEqual(kept.topFolders, [{ zip: "", folder: "Some_Plugin", dropped: false }]);
  assert.equal(kept.files[1]!.target, L + "Some_Plugin\\modules\\a.lua");
  const flat = ok(await planImport(store, dropped(), { folder: "", dropTopFolder: true }));
  assert.deepEqual(
    flat.files.map((f) => f.target),
    [L + "Some_Plugin.xml", L + "modules\\a.lua", L + "modules\\deep\\b.lua", L + "sounds\\c.wav"],
  );
  // a top folder holding a folder named lua is a MUSHclient folder's shape in
  // the install folder (not offered, kept); anywhere else it is offered
  const withLua = [
    ...dropped(),
    { folder: "Some_Plugin\\lua", name: "d.lua", data: bytes("return 'd'") },
  ];
  const atRoot = ok(await planImport(store, withLua, { folder: "", dropTopFolder: true }));
  assert.deepEqual(atRoot.topFolders, []);
  assert.equal(atRoot.files[4]!.target, L + "Some_Plugin\\lua\\d.lua");
  const inPlugins = ok(
    await planImport(store, withLua, { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.deepEqual(inPlugins.topFolders, [{ zip: "", folder: "Some_Plugin", dropped: true }]);
  assert.equal(inPlugins.files[4]!.target, P + "lua\\d.lua");
  // a top folder named like one of MUSHclient's: not offered at the root
  const named = ok(await planImport(store, dropped("sounds"), { folder: "" }));
  assert.deepEqual(named.topFolders, []);
});

test("loose files among them, or no chosen folder: no top folder; a zip in a folder is a file", async () => {
  const { store } = await memoryStore();
  const zip = await zipEntries([{ path: "x.txt", kind: "file", data: bytes("x") }]);
  const mixed = [
    ...dropped(),
    { name: "loose.txt", data: bytes("loose") },
    { folder: "Some_Plugin", name: "extra.zip", data: zip },
  ];
  const plan = ok(
    await planImport(store, mixed, { folder: "worlds\\plugins", dropTopFolder: true }),
  );
  assert.deepEqual(plan.topFolders, []);
  assert.deepEqual(plan.files.map((f) => [f.source, f.target, f.status]).slice(4), [
    ["loose.txt", P + "loose.txt", "new"],
    ["Some_Plugin\\extra.zip", P + "Some_Plugin\\extra.zip", "new"],
  ]);
  const done = ok(await runImport(store, mixed, { folder: "worlds\\plugins" }));
  assert.equal(done.written.length, 6);
  assert.equal(ok(store.stat(P + "Some_Plugin\\extra.zip")).size, zip.length);
  // with no folder chosen, a file with a folder has nowhere to go
  const nowhere = ok(await planImport(store, dropped()));
  assert.ok(nowhere.files.every((f) => f.status === "refused"));
  assert.equal(
    plainReason(nowhere.files[0]!.error!),
    "WebMUSH cannot tell which folder this file goes in: choose a folder.",
  );
  assert.deepEqual(nowhere.folders, []);
});

test("two picked files of the same folder and name, case ignored: the later is refused", async () => {
  const { store } = await memoryStore();
  const plan = ok(
    await planImport(
      store,
      [
        { folder: "Some_Plugin\\modules", name: "a.lua", data: bytes("1") },
        { folder: "some_plugin/MODULES", name: "A.LUA", data: bytes("2") },
        { folder: "Some_Plugin\\other", name: "a.lua", data: bytes("3") },
      ],
      { folder: "worlds\\plugins" },
    ),
  );
  assert.deepEqual(
    plan.files.map((f) => [f.source, f.status]),
    [
      ["Some_Plugin\\modules\\a.lua", "new"],
      ["some_plugin\\MODULES\\A.LUA", "refused"],
      ["Some_Plugin\\other\\a.lua", "new"],
    ],
  );
  const e = plan.files[1]!.error!;
  assert.equal(e.errno, EEXIST);
  assert.equal(
    plainReason(e),
    "Another file of this import has the same name (Windows does not tell upper and lower " +
      "case apart).",
  );
});

test("a folder that is not a plain relative path of allowed names: that file is refused", async () => {
  const outside = "Its path would put it outside the folder it is imported into.";
  const cases: Array<[string, string]> = [
    ["..", outside],
    ["Some_Plugin\\..\\..", outside],
    ["a/../b", outside],
    ["C:\\Windows", outside],
    ["C:x", outside],
    ["\\Some_Plugin", outside],
    ["/Some_Plugin", outside],
    ["\\\\server\\share", outside],
    ["//server/share", outside],
    [
      "Some_Plugin\\",
      'The folder it came from (Some_Plugin\\) has an empty or "." part, so ' +
        "WebMUSH cannot place it.",
    ],
    [
      "a\\\\b",
      'The folder it came from (a\\\\b) has an empty or "." part, so WebMUSH cannot ' + "place it.",
    ],
    [
      ".\\a",
      'The folder it came from (.\\a) has an empty or "." part, so WebMUSH cannot place it.',
    ],
    ["a<b", "The folder it came from (a<b) has a name Windows does not allow: a<b."],
    ["mod|s", "The folder it came from (mod|s) has a name Windows does not allow: mod|s."],
    ["a\\b?c", "The folder it came from (a\\b?c) has a name Windows does not allow: b?c."],
    ["x:y", outside], // drive X, relative
    ["ab:c", "The folder it came from (ab:c) has a name Windows does not allow: ab:c."],
    ["CON", "The folder it came from (CON) has a name Windows does not allow: CON."],
    [
      "a\\nul.txt",
      "The folder it came from (a\\nul.txt) has a name Windows does not allow: " + "nul.txt.",
    ],
    ["Com1\\x", "The folder it came from (Com1\\x) has a name Windows does not allow: Com1."],
    [
      "trailing.",
      "The folder it came from (trailing.) has a name Windows does not allow: " + "trailing..",
    ],
    [
      "tab\there",
      "The folder it came from (tab\there) has a name Windows does not allow: " + "tab\there.",
    ],
  ];
  const { store } = await memoryStore();
  for (const [folder, reason] of cases) {
    const e = err(folderParts(folder));
    assert.equal(e.errno, EINVAL, folder);
    assert.equal(plainReason(e), reason, folder);
    const plan = ok(
      await planImport(
        store,
        [
          { folder, name: "x.lua", data: bytes("x") },
          { folder: "fine", name: "y.lua", data: bytes("y") },
        ],
        { folder: "worlds\\plugins" },
      ),
    );
    assert.equal(plan.files[0]!.status, "refused", folder);
    assert.equal(plan.files[0]!.target, "", folder);
    assert.equal(plainReason(plan.files[0]!.error!), reason, folder);
    assert.equal(plan.files[1]!.target, P + "fine\\y.lua", folder);
    // a refused folder offers no top folder and plans no folder of its own
    assert.deepEqual(plan.topFolders, [], folder);
    assert.deepEqual(plan.folders, [P + "fine"], folder);
  }
  assert.deepEqual(folderParts(undefined), []);
  assert.deepEqual(folderParts(""), []);
  assert.deepEqual(folderParts("a/b\\c"), ["a", "b", "c"]);
});

test("the budget counts a dropped folder's folders as a zip's", async () => {
  const o = fakeOrigin();
  // every file keeps a slot of its own, so that each folder and file takes a place
  const store = await Store.open(await openOpfsBackend(limitHandles(o.env, 40)), [], {
    poolTarget: 8,
    packs: false,
  });
  assert.equal(err(await store.prepare(100)).errno, EMFILE); // the limit learned: budget 32
  const files: PickedFile[] = [];
  for (let i = 0; i < 25; i++) {
    files.push({ folder: `Some_Plugin\\modules\\m${i % 5}`, name: `f${i}.lua`, data: bytes("x") });
  }
  // 25 files fit the budget of 32; with MUSHclient, worlds, plugins,
  // Some_Plugin, modules and five module folders they do not
  const plan = ok(await planImport(store, files, { folder: "worlds\\plugins" }));
  assert.ok(plan.files.every((f) => f.status === "refused"));
  assert.deepEqual(plan.folders, []);
  const e = plan.files[0]!.error!;
  assert.equal(e.errno, EMFILE);
  assert.match(plainReason(e), /There are 0 now and this import would add 35, so nothing/);
  const done = ok(await runImport(store, files, { folder: "worlds\\plugins" }));
  assert.equal(done.written.length, 0);
  assert.equal((await store.usage()).ownFiles, 0);
  // fewer folders fit
  const few = files.map((f) => ({ ...f, folder: "Some_Plugin" }));
  const ok2 = ok(await runImport(store, few, { folder: "worlds\\plugins" }));
  assert.equal(ok2.written.length, 25);
  await store.shutdown();
});
