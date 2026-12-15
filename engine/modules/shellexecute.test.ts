// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `utils.shellexecute` from Lua on a whole world: the cmd command lines it
// carries out on the store (each shape, quoting and spacing, the working
// folder), what cmd itself would have refused (logged, and true returned as
// Windows returns it), what it does not run at all (nil and Windows'
// "file not found", and a line in the log), and the sequence a plugin's
// backup makes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FILE_NOT_FOUND, PATH_NOT_FOUND, setShellLog } from "../script/functions/shell.ts";
import { INSTALL, testWorld } from "../script/world-testing.test.ts";
import { changeDir } from "../storage/registry.ts";
import { PRODUCTION_MODULES } from "./index.ts";

const logged: string[] = [];
setShellLog((t) => logged.push(t));

async function world(files: Record<string, string> = {}) {
  const w = await testWorld({ files, setup: { modules: PRODUCTION_MODULES } });
  logged.length = 0;
  return w;
}
type W = Awaited<ReturnType<typeof world>>;

/** A Lua string literal. */
const q = (s: string): string => JSON.stringify(s);

/** Calls utils.shellexecute with these arguments; returns what it returned (count first). */
function shell(w: W, ...args: string[]): unknown[] {
  return w.lua(
    null,
    `local function pack(...) return select("#", ...), ... end
     return pack(utils.shellexecute(${args.map(q).join(", ")}))`,
  );
}

const kind = (w: W, p: string): string | null => {
  const st = w.storage.stat(INSTALL + p);
  return "kind" in st && st.kind !== "error" ? st.kind : null;
};
const read = (w: W, p: string): string | null => {
  const d = w.storage.readFile(INSTALL + p);
  return d instanceof Uint8Array ? String.fromCharCode(...d) : null;
};

test("if not exist ... mkdir: makes the folder and its parents once", async () => {
  const w = await world();
  const dir = `${INSTALL}worlds\\plugins\\state\\My Char\\current`;
  const cmd = `/C if not exist "${dir}" mkdir "${dir}" > nul`;
  assert.deepEqual(shell(w, "cmd", cmd), [1, true]);
  assert.equal(kind(w, "worlds\\plugins\\state\\My Char\\current"), "folder");
  assert.deepEqual(logged, []);
  // a second time: the test is true, so nothing is done and nothing is said
  assert.deepEqual(shell(w, "cmd", cmd), [1, true]);
  assert.deepEqual(logged, []);
  // Lua sees the folder at once, as a plugin polling with utils.readdir does
  assert.deepEqual(
    w.lua(null, `local t = utils.readdir(${q(dir)}) return t ~= nil and t.current ~= nil`),
    [true],
  );
});

test("mkdir: relative to the current folder, or to the working folder given", async () => {
  const w = await world({ "worlds\\x.txt": "x" });
  assert.deepEqual(shell(w, "cmd", "/C mkdir db_backups"), [1, true]);
  assert.equal(kind(w, "db_backups"), "folder");
  // it already exists: cmd says so in its window; ShellExecute still succeeded
  assert.deepEqual(shell(w, "cmd", "/C mkdir db_backups"), [1, true]);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /A subdirectory or file .*db_backups already exists\.$/);
  assert.deepEqual(shell(w, "cmd", "/C mkdir sub", "worlds"), [1, true]);
  assert.equal(kind(w, "worlds\\sub"), "folder");
  assert.deepEqual(shell(w, "cmd", "/C mkdir ..\\up", `${INSTALL}worlds\\`), [1, true]);
  assert.equal(kind(w, "up"), "folder");
  // after ChangeDir, relative paths start there
  assert.equal(changeDir(w.storage, `${INSTALL}worlds`), true);
  assert.deepEqual(shell(w, "cmd", "/C mkdir moved"), [1, true]);
  assert.equal(kind(w, "worlds\\moved"), "folder");
  // drive-rooted
  assert.deepEqual(shell(w, "cmd", "/C mkdir \\MUSHclient\\rooted"), [1, true]);
  assert.equal(kind(w, "rooted"), "folder");
  // a working folder that does not exist
  assert.deepEqual(shell(w, "cmd", "/C mkdir a", "nowhere"), [2, null, PATH_NOT_FOUND]);
  assert.match(logged.at(-1)!, /the folder nowhere does not exist/);
});

test("quoting and spacing variants of the same commands", async () => {
  const w = await world();
  const variants: [string, string, string][] = [
    ["cmd", `/C mkdir "a b"`, "a b"],
    ["CMD.EXE", `  /c   MKDIR   "c d"  `, "c d"],
    ["cmd", `/C md e`, "e"],
    ["cmd", `/C mkdir f>nul`, "f"],
    ["cmd", `/C mkdir g 2>nul`, "g"],
    ["cmd", `/C mkdir h >nul 2>&1`, "h"],
    ["cmd", `/C mkdir "i"j`, "ij"],
    ["C:\\Windows\\System32\\cmd.exe", `/C mkdir k`, "k"],
    ["cmd", `/C "mkdir "l m""`, "l m"],
    ["cmd", `/C if not exist l mkdir n`, "n"],
    ["cmd", `/C IF NOT EXIST "o" MD "o" > NUL`, "o"],
  ];
  for (const [file, params, made] of variants) {
    assert.deepEqual(shell(w, file, params, "", "open"), [1, true], params);
    assert.equal(kind(w, made), "folder", params);
  }
  // the test that finds something does nothing
  assert.deepEqual(shell(w, "cmd", `/C if not exist "a b" mkdir "p"`), [1, true]);
  assert.equal(kind(w, "p"), null);
  assert.deepEqual(logged, []);
});

test("what is not run: nil, file not found, and a line in the log naming it", async () => {
  const w = await world({ "a\\f.txt": "x" });
  const refused: string[][] = [
    ["zip.exe", "-r backup.zip db"],
    ["notepad", ""],
    ["http://www.example.com/"],
    ["C:\\MUSHclient\\worlds\\x.mcl"],
    ["cmd", "/C del a\\f.txt"],
    ["cmd", "/K mkdir x"],
    ["cmd", "/C mkdir x & del a\\f.txt"],
    ["cmd", "/C mkdir x | more"],
    ["cmd", "/C dir > listing.txt"],
    ["cmd", "/C mkdir %TEMP%\\x"],
    ["cmd", "/C mkdir a b"],
    ["cmd", "/C mkdir x*"],
    ["cmd", '/C mkdir "unclosed'],
    ["cmd", "/C xcopy /E a b"],
    ["cmd", "/C xcopy /E /I /Y a b"],
    ["cmd", "/C xcopy /E /I a"],
    ["cmd", "/C rmdir /s a"],
    ["cmd", "/C rmdir a"],
    ["cmd", "/C rename a"],
    ["cmd", "/C ren *.txt *.bak"],
    ["cmd", ""],
    ["cmd", "/C mkdir x", "", "runas"],
    ["cmd", "/C mkdir x", "", "explore"],
  ];
  for (const args of refused) {
    logged.length = 0;
    assert.deepEqual(shell(w, ...args), [2, null, FILE_NOT_FOUND], args.join(" "));
    assert.equal(logged.length, 1, args.join(" "));
    assert.match(logged[0]!, /^utils\.shellexecute \(.*\): not run: /);
    assert.ok(logged[0]!.includes(args[0]!), logged[0]);
  }
  assert.equal(kind(w, "x"), null);
  assert.equal(read(w, "a\\f.txt"), "x");
  // a zero byte ends a C string
  assert.deepEqual(
    w.lua(null, `return select("#", utils.shellexecute("cmd", "/C mkdir y\\0 & del a\\\\f.txt"))`),
    [1],
  );
  assert.equal(kind(w, "y"), "folder");
  // the arguments are checked as MUSHclient's are
  const r = w.lua(null, `return pcall(utils.shellexecute)`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /bad argument #1 to '.*' \(string expected, got no value\)/);
});

test("xcopy /E /I: copies a tree into a new folder, empty folders too", async () => {
  const w = await world({
    "src\\a.txt": "A",
    "src\\sub\\b.txt": "B",
    "src\\sub\\deeper\\c.txt": "C",
  });
  assert.equal(w.storage.mkdir(`${INSTALL}src\\empty`), undefined);
  assert.deepEqual(
    shell(w, "cmd", `/C xcopy /E /I "${INSTALL}src" "${INSTALL}copies\\one" > nul`),
    [1, true],
  );
  assert.equal(read(w, "copies\\one\\a.txt"), "A");
  assert.equal(read(w, "copies\\one\\sub\\b.txt"), "B");
  assert.equal(read(w, "copies\\one\\sub\\deeper\\c.txt"), "C");
  assert.equal(kind(w, "copies\\one\\empty"), "folder");
  assert.deepEqual(logged, []);
  // switches in another order and case, after the paths
  assert.deepEqual(shell(w, "cmd", `/C xcopy src two /i/e`), [1, true]);
  assert.equal(read(w, "two\\sub\\deeper\\c.txt"), "C");
});

test("xcopy into a folder that exists: merges, and leaves a file already there", async () => {
  const w = await world({ "src\\a.txt": "new A", "src\\b.txt": "B", "dst\\a.txt": "old A" });
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I src dst`), [1, true]);
  assert.equal(read(w, "dst\\a.txt"), "old A");
  assert.equal(read(w, "dst\\b.txt"), "B");
  assert.ok(logged.some((l) => /Overwrite .*a\.txt \(Yes\/No\/All\)\? was not answered/.test(l)));
  assert.ok(logged.some((l) => /1 File\(s\) copied$/.test(l)));
});

test("xcopy refusals: no source, a cycle, a file onto a folder's place, too many files", async () => {
  const files: Record<string, string> = { "src\\a.txt": "A", "file.txt": "F" };
  for (let i = 0; i < 70; i++) files[`many\\f${i}.txt`] = String(i);
  const w = await world(files);
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I missing out`), [1, true]);
  assert.equal(kind(w, "out"), null);
  assert.match(logged.join("\n"), /File not found - .*missing/);
  logged.length = 0;
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I src src\\inner`), [1, true]);
  assert.equal(kind(w, "src\\inner"), null);
  assert.match(logged.join("\n"), /Cannot perform a cyclic copy/);
  logged.length = 0;
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I src file.txt`), [1, true]);
  assert.equal(read(w, "file.txt"), "F");
  logged.length = 0;
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I file.txt elsewhere`), [1, true]);
  assert.equal(kind(w, "elsewhere"), null);
  assert.match(logged.join("\n"), /would ask whether .* is a file or a folder/);
  logged.length = 0;
  const room = w.storage.roomForNewFiles();
  assert.ok(room < 71, `the store has room for ${room}`);
  assert.deepEqual(shell(w, "cmd", `/C xcopy /E /I many many2`), [1, true]);
  assert.equal(kind(w, "many2"), null);
  assert.match(
    logged.join("\n"),
    /The copy needs 71 new files and folders .* nothing was copied\./,
  );
});

test("rename: a folder or file to a new name in the same folder", async () => {
  const w = await world({ "b\\one\\x.txt": "x", "b\\two\\y.txt": "y", "b\\f.txt": "f" });
  assert.deepEqual(shell(w, "cmd", `/C rename "${INSTALL}b\\one" "three" > nul`), [1, true]);
  assert.equal(kind(w, "b\\one"), null);
  assert.equal(read(w, "b\\three\\x.txt"), "x");
  assert.deepEqual(shell(w, "cmd", `/C ren f.txt g.txt`, "b"), [1, true]);
  assert.equal(read(w, "b\\g.txt"), "f");
  assert.deepEqual(logged, []);
  // refused by rename itself
  assert.deepEqual(shell(w, "cmd", `/C rename b\\three two`), [1, true]);
  assert.match(logged.at(-1)!, /A duplicate file name exists, or the file cannot be found\.$/);
  assert.deepEqual(shell(w, "cmd", `/C rename b\\three b\\four`), [1, true]);
  assert.match(logged.at(-1)!, /The syntax of the command is incorrect\.$/);
  assert.deepEqual(shell(w, "cmd", `/C rename b\\none four`), [1, true]);
  assert.match(logged.at(-1)!, /The system cannot find the file specified\.$/);
  assert.equal(read(w, "b\\three\\x.txt"), "x");
  assert.equal(read(w, "b\\two\\y.txt"), "y");
  // only the case changes
  assert.deepEqual(shell(w, "cmd", `/C rename b\\three Three`), [1, true]);
  const st = w.storage.stat(`${INSTALL}b\\three`);
  assert.ok(!("errno" in st) && st.name === "Three");
});

test("rmdir /s /q: removes a tree, never WebMUSH's own files", async () => {
  const w = await world({ "keep\\bundled.txt": "bundled", "keep\\inner\\also.txt": "b" });
  w.lua(
    null,
    `assert(os.execute == nil or true)
     local function put(p, s) local f = assert(io.open(p, "w")) f:write(s) f:close() end
     assert(utils.shellexecute("cmd", "/C mkdir tree\\\\a\\\\b"))
     put("tree\\\\a\\\\one.txt", "1") put("tree\\\\a\\\\b\\\\two.txt", "2") put("tree\\\\top.txt", "t")
     put("keep\\\\mine.txt", "m")`,
  );
  assert.equal(read(w, "tree\\a\\b\\two.txt"), "2");
  assert.deepEqual(shell(w, "cmd", `/C rmdir /s /q "${INSTALL}tree" > nul`), [1, true]);
  assert.equal(kind(w, "tree"), null);
  assert.deepEqual(logged, []);
  // the bundle's files stay, with the folders that hold them; the player's file goes
  assert.deepEqual(shell(w, "cmd", `/C rd /Q /S keep`), [1, true]);
  assert.equal(read(w, "keep\\bundled.txt"), "bundled");
  assert.equal(read(w, "keep\\inner\\also.txt"), "b");
  assert.equal(read(w, "keep\\mine.txt"), null);
  assert.match(
    logged.join("\n"),
    /keep\\bundled\.txt is one of WebMUSH's own files and was left in place/,
  );
  logged.length = 0;
  assert.deepEqual(shell(w, "cmd", `/C rmdir /s /q gone`), [1, true]);
  assert.match(logged.at(-1)!, /The system cannot find the file specified\.$/);
  assert.deepEqual(shell(w, "cmd", `/C rmdir /s /q keep\\bundled.txt`), [1, true]);
  assert.match(logged.at(-1)!, /The directory name is invalid\.$/);
});

test("a backup's sequence: make folders, copy a tree, rotate by renaming, delete, restore", async () => {
  const w = await world();
  w.lua(
    null,
    `local base = GetInfo(66) .. "worlds\\\\plugins\\\\state\\\\"
     local current = base .. "current"
     local function run(cmd)
       assert(utils.shellexecute("cmd", "/C " .. cmd, GetInfo(64), "open", 0))
     end
     local function put(p, s) local f = assert(io.open(p, "w")) f:write(s) f:close() end
     local function get(p) local f = assert(io.open(p, "r")) local s = f:read("*a") f:close() return s end
     for _, d in ipairs { base, base .. "backups", current } do
       run('if not exist "' .. d .. '" mkdir "' .. d .. '" > nul')
     end
     put(current .. "\\\\inventory.lua", "items = 1")
     run('mkdir "' .. current .. '\\\\items" > nul')
     put(current .. "\\\\items\\\\bag.lua", "bag = 2")
     -- back up, rotate the backup's name, change the state
     run('xcopy /E /I "' .. current .. '" "' .. base .. 'backups\\\\backup_1" > nul')
     run('rename "' .. base .. 'backups\\\\backup_1" "backup_2" > nul')
     put(current .. "\\\\inventory.lua", "items = 99")
     -- restore: remove the current state, copy the backup back
     run('rmdir /s /q "' .. current .. '" > nul')
     assert(utils.readdir(current) == nil)
     run('xcopy /E /I "' .. base .. 'backups\\\\backup_2" "' .. current .. '" > nul')
     restored = get(current .. "\\\\inventory.lua") .. "; " .. get(current .. "\\\\items\\\\bag.lua")`,
  );
  assert.deepEqual(w.lua(null, `return restored`), ["items = 1; bag = 2"]);
  assert.equal(kind(w, "worlds\\plugins\\state\\backups\\backup_1"), null);
  assert.equal(read(w, "worlds\\plugins\\state\\backups\\backup_2\\items\\bag.lua"), "bag = 2");
  assert.deepEqual(logged, []);
});
