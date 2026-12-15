// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The interface from TypeScript. Every operation,
// with paths in each accepted form.

import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryBackend } from "./memory-backend.ts";
import { parseMode, Store } from "./store.ts";
import { bytes, err, hex, memoryStore, ok, read, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

/** Every accepted way of naming C:\MUSHclient\logs\forms.txt. */
const FORMS = [
  "C:\\MUSHclient\\logs\\forms.txt",
  "c:\\mushclient\\LOGS\\FORMS.TXT",
  "C:/MUSHclient/logs/forms.txt",
  "C:\\MUSHclient/logs\\forms.txt",
  "C:\\\\MUSHclient\\\\logs\\\\\\forms.txt",
  "D:\\MUSHclient\\logs\\forms.txt",
  "logs\\forms.txt",
  ".\\logs\\forms.txt",
  "logs\\sub\\..\\forms.txt",
  "logs\\.\\forms.txt",
  "C:logs\\forms.txt",
  "\\MUSHclient\\logs\\forms.txt",
  "/MUSHclient/logs/forms.txt",
  "C:\\..\\..\\MUSHclient\\logs\\forms.txt",
  "logs\\forms.txt.",
  "logs\\forms.txt . .",
  "worlds\\..\\logs\\forms.txt",
];

test("every accepted path form names the same file, for every operation", async () => {
  const { store } = await memoryStore();
  write(store, L + "logs\\forms.txt", "forms");
  for (const p of FORMS) {
    assert.equal(read(store, p), "forms", p);
    assert.equal(ok(store.stat(p)).path, "C:\\MUSHclient\\logs\\forms.txt", p);
    assert.equal(ok(store.fullPath(p)), "C:\\MUSHclient\\logs\\forms.txt", p);
    assert.equal(ok(store.sqlite.fullPathname(p)), "C:\\MUSHclient\\logs\\forms.txt", p);
    assert.equal(store.sqlite.access(p, "exists"), true, p);
    assert.deepEqual(
      ok(store.readdir(p)).map((e) => e.name),
      ["forms.txt"],
      p,
    );
    assert.equal(err(store.mkdir(p)).errno, 17, p);
    assert.equal(err(store.rmdir(p)).errno, 41, p);
    const f = ok(store.open(p, "r+b"));
    ok(store.close(f));
    ok(store.rename(p, L + "logs\\moved.txt"));
    ok(store.rename(L + "logs\\moved.txt", L + "logs\\forms.txt"));
  }
  ok(store.remove(FORMS[5]!));
  assert.equal(err(store.stat(FORMS[0]!)).errno, 2);
});

test("bad paths: empty, UNC, invalid characters, not bytes, ':' inside", async () => {
  const { store } = await memoryStore();
  assert.equal(err(store.open("", "r")).errno, 2);
  assert.equal(err(store.open("\\\\server\\share\\x", "r")).errno, 2);
  assert.equal(err(store.open("\\\\?\\C:\\x", "r")).errno, 2);
  for (const c of '<>"|?*\x01\x1f') {
    assert.equal(err(store.open(`a${c}b`, "w")).errno, 22, JSON.stringify(c));
  }
  assert.equal(err(store.open("caf\u0101.txt", "w")).errno, 22);
  assert.equal(err(store.open("ab:c\\d.txt", "w")).errno, 22);
  assert.equal(err(store.mkdir("xy:z")).errno, 22);
});

test("names: case kept as created, compared without case (ASCII); bytes round trip", async () => {
  const { store } = await memoryStore();
  write(store, "logs\\MiXeD.Txt", "1");
  write(store, "logs\\mixed.txt", "2");
  assert.deepEqual(
    ok(store.readdir("logs\\mi*")).map((e) => [e.name, e.size]),
    [["MiXeD.Txt", 1]],
  );
  write(store, "logs\\caf\xe9.txt", "a");
  write(store, "logs\\CAF\xc9.txt", "b"); // not ASCII: a different name (names compare
  // case-insensitively for ASCII letters only)
  assert.deepEqual(
    ok(store.readdir("logs\\caf*")).map((e) => e.name),
    ["CAF\xc9.txt", "caf\xe9.txt"],
  );
  const all = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join("");
  write(store, "logs\\all.bin", all);
  assert.equal(read(store, "logs\\all.bin"), all);
});

test("open modes as the Microsoft C library takes them", () => {
  const m = (s: string) => {
    const r = parseMode(s);
    if ("kind" in r) return r.errno;
    return [r.read, r.write, r.create, r.truncate, r.append, r.text]
      .map((b) => (b ? 1 : 0))
      .join("");
  };
  assert.equal(m("r"), "100001");
  assert.equal(m("rb"), "100000");
  assert.equal(m("r+"), "110001");
  assert.equal(m("rb+"), "110000");
  assert.equal(m("r+b"), "110000");
  assert.equal(m("w"), "011101");
  assert.equal(m("wt"), "011101");
  assert.equal(m("w+b"), "111100");
  assert.equal(m("a"), "011011");
  assert.equal(m("a+"), "111011");
  assert.equal(m("rbc"), "100000");
  assert.equal(m("wbx"), "011100");
  for (const bad of ["", "x", "rr", "r++", "rbt", "rx", "r,ccs=UTF-8", "q"]) {
    assert.equal(m(bad), 22, bad);
  }
});

test("reading, writing, seeking, telling, truncating, flushing, closing", async () => {
  const { store } = await memoryStore();
  const f = ok(store.open("logs\\rw.bin", "w+b"));
  assert.equal(ok(store.write(f, bytes("hello world"))), 11);
  assert.equal(ok(store.tell(f)), 11);
  assert.equal(ok(store.seek(f, 6, "set")), 6);
  const b = new Uint8Array(10);
  assert.equal(str(b.subarray(0, ok(store.read(f, b)))), "world");
  assert.equal(ok(store.read(f, b)), 0);
  assert.equal(ok(store.seek(f, -5, "end")), 6);
  assert.equal(ok(store.seek(f, -1, "cur")), 5);
  assert.equal(err(store.seek(f, -6, "cur")).errno, 22);
  assert.equal(ok(store.seek(f, 20, "set")), 20);
  ok(store.write(f, bytes("!")));
  assert.equal(ok(store.sqlite.size(f)), 21);
  ok(store.seek(f, 11, "set"));
  assert.equal(hex(b.subarray(0, ok(store.read(f, b)))), "00".repeat(9) + "21");
  ok(store.truncate(f, 5));
  ok(store.flush(f));
  ok(store.close(f));
  assert.equal(read(store, "logs\\rw.bin"), "hello");
  assert.equal(err(store.close(f)).errno, 9);
  assert.equal(err(store.read(f, b)).errno, 9);
  assert.equal(err(store.tell(9999)).errno, 9);
  const r = ok(store.open("logs\\rw.bin", "rb"));
  assert.equal(err(store.truncate(r, 0)).errno, 13);
  ok(store.close(r));
  // exclusive create, and delete on close
  assert.equal(err(store.open("logs\\rw.bin", "wx")).errno, 17);
  const d = ok(store.open("logs\\temp.bin", "wbD"));
  ok(store.write(d, bytes("x")));
  ok(store.close(d));
  assert.equal(err(store.stat("logs\\temp.bin")).errno, 2);
});

test("text mode: CR LF on write, back to LF on read, Ctrl-Z ends a read, positions are byte offsets", async () => {
  const { store } = await memoryStore();
  ok(store.writeFile("logs\\t.txt", bytes("a\nb\r\nc"), { text: true }));
  assert.equal(hex(ok(store.readFile("logs\\t.txt"))), hex(bytes("a\r\nb\r\r\nc")));
  assert.equal(str(ok(store.readFile("logs\\t.txt", { text: true }))), "a\nb\r\nc");
  ok(store.writeFile("logs\\t.txt", bytes("d\n"), { text: true, append: true }));
  assert.equal(read(store, "logs\\t.txt"), "a\r\nb\r\r\ncd\r\n");
  // a CR at the end of one read and an LF at the start of the next
  write(store, "logs\\cr.txt", "xy\r\nz");
  const f = ok(store.open("logs\\cr.txt", "r"));
  const two = new Uint8Array(2);
  assert.equal(str(two.subarray(0, ok(store.read(f, two)))), "xy");
  assert.equal(str(two.subarray(0, ok(store.read(f, two)))), "\nz");
  assert.equal(ok(store.tell(f)), 5);
  assert.equal(ok(store.unread(f, 2)), 2, "LF from CR LF gives back two bytes");
  assert.equal(err(store.unread(f, 3)).errno, 22);
  ok(store.close(f));
  // Ctrl-Z
  write(store, "logs\\z.txt", "ab\x1acd");
  const z = ok(store.open("logs\\z.txt", "r"));
  const buf = new Uint8Array(10);
  assert.equal(str(buf.subarray(0, ok(store.read(z, buf)))), "ab");
  assert.equal(ok(store.read(z, buf)), 0);
  assert.equal(ok(store.tell(z)), 2);
  assert.equal(ok(store.seek(z, 3, "set")), 3);
  assert.equal(str(buf.subarray(0, ok(store.read(z, buf)))), "cd");
  ok(store.close(z));
  // "a+" in text mode drops a Ctrl-Z that ends the file; "a" does not
  write(store, "logs\\eof.txt", "x\x1a");
  ok(store.close(ok(store.open("logs\\eof.txt", "a"))));
  assert.equal(read(store, "logs\\eof.txt"), "x\x1a");
  ok(store.close(ok(store.open("logs\\eof.txt", "a+"))));
  assert.equal(read(store, "logs\\eof.txt"), "x");
});

test("stat, readdir, mkdir, rmdir, remove, rename and their errors", async () => {
  const { store } = await memoryStore();
  ok(store.mkdir("logs\\d"));
  assert.equal(err(store.mkdir("logs\\d")).errno, 17);
  assert.equal(err(store.mkdir("logs\\no\\d")).errno, 2);
  write(store, "logs\\d\\f.txt", "f");
  const s = ok(store.stat("logs\\d\\"));
  assert.deepEqual(
    [s.kind, s.path, s.size, s.layer],
    ["folder", "C:\\MUSHclient\\logs\\d\\", 0, "player"],
  );
  assert.equal(err(store.stat("logs\\d\\f.txt\\")).errno, 2);
  assert.equal(ok(store.stat("C:\\")).kind, "folder");
  assert.deepEqual(
    ok(store.readdir("logs\\d\\*")).map((e) => [e.name, e.folder]),
    [
      [".", true],
      ["..", true],
      ["f.txt", false],
    ],
  );
  assert.equal(err(store.readdir("logs\\d\\*.lua")).errno, 2);
  assert.equal(err(store.readdir("logs\\d\\")).errno, 2);
  assert.equal(err(store.readdir("logs\\nope\\*")).errno, 2);
  assert.equal(err(store.readdir("logs\\d\\a|*")).errno, 22);
  const e = ok(store.readdir("logs\\d\\f.txt"))[0]!;
  assert.deepEqual(
    [e.archive, e.hidden, e.readOnly, e.system, e.size],
    [true, false, false, false, 1],
  );
  assert.equal(err(store.rmdir("logs\\d")).errno, 41);
  assert.equal(err(store.rmdir("logs\\d\\f.txt")).errno, 41);
  assert.equal(err(store.rmdir(L)).errno, 41);
  assert.equal(err(store.rmdir("C:\\")).errno, 41);
  assert.equal(err(store.rmdir("logs\\none")).errno, 2);
  assert.equal(err(store.remove("logs\\d")).errno, 13);
  assert.equal(err(store.remove("logs\\none")).errno, 2);
  assert.equal(err(store.rename("logs\\d", "logs\\d\\inner")).errno, 13);
  assert.equal(err(store.rename(L, "C:\\Other")).errno, 13);
  assert.equal(err(store.rename("logs\\none", "logs\\x")).errno, 2);
  write(store, "logs\\other.txt", "o");
  assert.equal(err(store.rename("logs\\other.txt", "logs\\d\\f.txt")).errno, 17);
  assert.equal(err(store.rename("logs\\other.txt", "logs\\none\\x.txt")).errno, 2);
  const open = ok(store.open("logs\\d\\f.txt", "r"));
  assert.equal(err(store.rename("logs\\d", "logs\\e")).errno, 13, "a file under it is open");
  assert.equal(err(store.remove("logs\\d\\f.txt")).errno, 13);
  ok(store.close(open));
  ok(store.rename("logs\\d", "logs\\e"));
  assert.equal(read(store, "logs\\e\\f.txt"), "f");
  ok(store.rename("logs\\e", "logs\\E"));
  assert.deepEqual(
    ok(store.readdir("logs\\e")).map((x) => x.name),
    ["E"],
  );
  ok(store.remove("logs\\E\\f.txt"));
  ok(store.rmdir("logs\\E"));
  assert.equal(err(store.stat("logs\\E")).errno, 2);
  assert.equal(err(store.open("C:\\MUSHclient", "r")).errno, 13);
  assert.equal(err(store.open("C:\\", "r")).errno, 2, "a folder named with a trailing separator");
});

test("SQLite's hooks: open, positional reads and writes, locks, delete, access, temp files", async () => {
  const { store } = await memoryStore();
  const rw = { readWrite: true, create: true, exclusive: false, deleteOnClose: false };
  const ro = { readWrite: false, create: false, exclusive: false, deleteOnClose: false };
  assert.equal(err(store.sqlite.open("worlds\\none\\map.db", rw)).errno, 2);
  assert.equal(err(store.sqlite.open("worlds", rw)).errno, 13);
  assert.equal(err(store.sqlite.open("worlds\\map.db", ro)).errno, 2);
  const a = ok(store.sqlite.open("worlds\\map.db", rw));
  const b = ok(store.sqlite.open("WORLDS\\MAP.DB", rw));
  assert.equal(ok(store.sqlite.identity(a)), ok(store.sqlite.identity(b)));
  assert.equal(
    store.sqlite.access("worlds\\map.db", "exists"),
    false,
    "empty: not existing for SQLite",
  );
  ok(store.sqlite.write(a, new Uint8Array(100).fill(7), 4096));
  assert.equal(ok(store.sqlite.size(b)), 4196);
  const page = new Uint8Array(200);
  assert.equal(ok(store.sqlite.read(b, page, 4096)), 100);
  assert.equal(page[99], 7);
  assert.equal(store.sqlite.access("worlds\\map.db", "readwrite"), true);
  // locks across connections
  assert.equal(ok(store.sqlite.lock(a, 1)), true);
  assert.equal(ok(store.sqlite.lock(b, 1)), true);
  assert.equal(ok(store.sqlite.lock(a, 2)), true);
  assert.equal(ok(store.sqlite.checkReservedLock(b)), true);
  assert.equal(ok(store.sqlite.lock(b, 2)), false);
  assert.equal(ok(store.sqlite.lock(a, 4)), false, "b still reads");
  ok(store.sqlite.unlock(b, 0));
  assert.equal(ok(store.sqlite.lock(a, 4)), true);
  assert.equal(ok(store.sqlite.lock(b, 1)), false);
  ok(store.sqlite.unlock(a, 1));
  assert.equal(ok(store.sqlite.lock(b, 1)), true);
  // the database copied with the C library's calls while SQLite has it open
  const copy = ok(store.readFile("worlds\\map.db"));
  ok(store.writeFile("worlds\\copy.db", copy));
  assert.equal(ok(store.stat("worlds\\copy.db")).size, 4196);
  assert.equal(err(store.sqlite.delete("worlds\\map.db")).errno, 13, "open: as Windows");
  ok(store.sqlite.close(a));
  ok(store.sqlite.close(b));
  ok(store.sqlite.delete("worlds\\map.db"));
  assert.equal(err(store.sqlite.delete("worlds\\map.db")).errno, 2);
  // read-only handles cannot write; exclusive create; delete on close; temp files in memory
  const r = ok(store.sqlite.open("worlds\\copy.db", ro));
  assert.equal(err(store.sqlite.write(r, new Uint8Array(1), 0)).errno, 9);
  ok(store.sqlite.close(r));
  assert.equal(err(store.sqlite.open("worlds\\copy.db", { ...rw, exclusive: true })).errno, 17);
  const j = ok(store.sqlite.open("worlds\\copy.db-journal", { ...rw, deleteOnClose: true }));
  ok(store.sqlite.write(j, bytes("journal"), 0));
  ok(store.sqlite.close(j));
  assert.equal(err(store.stat("worlds\\copy.db-journal")).errno, 2);
  const t = ok(store.sqlite.open(null, rw));
  ok(store.sqlite.write(t, bytes("temp"), 10));
  assert.equal(ok(store.sqlite.size(t)), 14);
  ok(store.sqlite.sync(t));
  ok(store.sqlite.truncate(t, 2));
  assert.equal(ok(store.sqlite.size(t)), 2);
  assert.ok(ok(store.sqlite.identity(t)) < 0);
  ok(store.sqlite.close(t));
});

test("a written and closed file survives a restart on the same backend", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], {}, backend);
  write(store, "worlds\\plugins\\state\\id_state.lua", "x = 1");
  ok(store.mkdir("C:\\outside"));
  write(store, "C:\\outside\\file.txt", "outside the install folder");
  await store.shutdown();
  const again = await Store.open(backend, []);
  assert.equal(read(again, "worlds\\plugins\\state\\id_state.lua"), "x = 1");
  assert.equal(read(again, "C:\\outside\\file.txt"), "outside the install folder");
  assert.deepEqual(again.repairs, []);
  const u = await again.usage();
  assert.deepEqual([u.backend, u.persistent, u.files, u.dataBytes], ["memory", false, 2, 31]);
  assert.ok(u.folders >= 5);
});

test("import: room prepared first, folders made, existing files kept unless replaced, nothing outside", async () => {
  const { store } = await memoryStore([], { poolTarget: 4 });
  write(store, "worlds\\keep.mcl", "old");
  const entries = [
    ...Array.from({ length: 60 }, (_, i) => ({
      path: `many\\f${i}.txt`,
      kind: "file" as const,
      data: bytes(`${i}`),
    })),
    { path: "keep.mcl", kind: "file" as const, data: bytes("new") },
    { path: "empty\\folder", kind: "folder" as const },
    { path: "..\\escape.txt", kind: "file" as const, data: bytes("no") },
    { path: "C:\\abs.txt", kind: "file" as const, data: bytes("no") },
    { path: "dev\\nul", kind: "file" as const, data: bytes("no") },
  ];
  const r = ok(await store.importEntries("worlds", entries));
  assert.deepEqual([r.files, r.folders, r.skipped], [60, 1, ["keep.mcl"]]);
  assert.deepEqual(
    r.failed.map((f) => [f.path, f.error.errno]),
    [
      ["..\\escape.txt", 22],
      ["C:\\abs.txt", 22],
      ["dev\\nul", 22],
    ],
  );
  assert.equal(read(store, "worlds\\many\\f59.txt"), "59");
  assert.equal(read(store, "worlds\\keep.mcl"), "old");
  const r2 = ok(
    await store.importEntries("worlds\\new\\place", [
      {
        path: "keep.mcl",
        kind: "file",
        data: bytes("x"),
        modifiedMs: 5,
      },
    ]),
  );
  assert.equal(r2.files, 1);
  assert.equal(ok(store.stat("worlds\\new\\place\\keep.mcl")).modifiedMs, 5);
  const r3 = ok(
    await store.importEntries("worlds", [{ path: "keep.mcl", kind: "file", data: bytes("new") }], {
      replace: true,
    }),
  );
  assert.equal(r3.files, 1);
  assert.equal(read(store, "worlds\\keep.mcl"), "new");
});

test("shutdown closes open files and releases the backend", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], {}, backend);
  const f = ok(store.open("logs\\open.txt", "w"));
  ok(store.write(f, bytes("unclosed but written")));
  await store.shutdown();
  assert.equal(backend.closed, true);
  const again = await Store.open(backend, []);
  assert.equal(read(again, "logs\\open.txt"), "unclosed but written");
});

test("streams, bundle-only folders and names, full paths of missing files, spare slots trimmed", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(
    [
      { path: "sounds\\empty", kind: "folder" },
      { path: "lua\\Bundled.lua", kind: "file", data: bytes("b") },
    ],
    { poolTarget: 16 },
    backend,
  );
  // a stream's stat and removal; a stream of a folder or of a missing file
  write(store, "logs\\base.txt", "base");
  write(store, "logs\\base.txt:side", "side");
  const s = ok(store.stat("logs\\base.txt:side"));
  assert.deepEqual([s.path, s.size], ["C:\\MUSHclient\\logs\\base.txt:side", 4]);
  assert.equal(err(store.stat("logs\\base.txt:none")).errno, 2);
  ok(store.remove("logs\\base.txt:side"));
  assert.equal(err(store.remove("logs\\base.txt:side")).errno, 2);
  assert.equal(err(store.open("logs:side", "w")).errno, 13);
  assert.equal(err(store.open("logs\\none.txt:side", "r")).errno, 2);
  assert.equal(read(store, "logs\\base.txt"), "base");
  // a stream on a bundle file copies the file up first
  write(store, "lua\\Bundled.lua:extra", "x");
  assert.equal(ok(store.stat("lua\\Bundled.lua")).layer, "player");
  assert.equal(read(store, "lua\\Bundled.lua"), "b");
  // an empty bundle folder removed, and a bundle file renamed in case only
  ok(store.rmdir("sounds\\empty"));
  assert.equal(err(store.stat("sounds\\empty")).errno, 2);
  write(store, "lua\\Other.lua", "o");
  ok(store.remove("lua\\Bundled.lua"));
  await store.shutdown();
  const s2 = await Store.open(
    backend,
    [
      {
        path: "lua\\Bundled.lua",
        kind: "file",
        data: bytes("b"),
      },
    ],
    {
      poolTarget: 4,
      maxSpare: 4,
    },
  );
  assert.equal(err(s2.stat("lua\\Bundled.lua")).errno, 2);
  // full paths: existing names in stored case, the rest as written
  assert.equal(ok(s2.fullPath("LUA\\other.LUA")), "C:\\MUSHclient\\lua\\Other.lua");
  assert.equal(ok(s2.fullPath("lua\\Other.lua\\x\\y")), "C:\\MUSHclient\\lua\\Other.lua\\x\\y");
  assert.equal(ok(s2.fullPath("Lua\\New\\")), "C:\\MUSHclient\\lua\\New\\");
  assert.equal(ok(s2.fullPath("logs\\a:b")), "C:\\MUSHclient\\logs\\a:b");
  assert.equal(s2.roomForNewFiles(), 4, "spare slots above maxSpare are deleted at start");
  assert.ok((await s2.usage()).slots < 20);
  const s3 = await Store.open(new MemoryBackend(), [
    {
      path: "lua\\Case.lua",
      kind: "file",
      data: bytes("c"),
    },
  ]);
  ok(s3.rename("lua\\case.lua", "lua\\CASE.lua"));
  assert.deepEqual(
    ok(s3.readdir("lua\\c*")).map((e) => [e.name, e.size]),
    [["CASE.lua", 1]],
  );
  ok(s3.rename("lua", "LUA"));
  assert.deepEqual(
    ok(s3.readdir("C:\\MUSHclient\\lu*")).map((e) => e.name),
    ["LUA"],
  );
});

test("a move that needs more room than is ready fails with ENOSPC and changes nothing", async () => {
  const bundle = Array.from({ length: 20 }, (_, i) => ({
    path: `lua\\pack\\m${i}.lua`,
    kind: "file" as const,
    data: bytes(`${i}`),
  }));
  const { store } = await memoryStore(bundle, { poolTarget: 6 });
  assert.equal(err(store.rename("lua\\pack", "lua\\pack2")).errno, 28);
  assert.equal(read(store, "lua\\pack\\m19.lua"), "19");
  assert.equal(err(store.stat("lua\\pack2")).errno, 2);
  ok(await store.prepare(30));
  ok(store.rename("lua\\pack", "lua\\pack2"));
  assert.equal(read(store, "lua\\pack2\\m19.lua"), "19");
});
