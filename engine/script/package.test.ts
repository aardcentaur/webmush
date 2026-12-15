// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The module search paths every state starts with, and `require` through
// them on the store: Lua files in the install folder's lua folder (from the
// bundle and as the player wrote them), dotted names as Windows paths, the
// messages when nothing is found, native libraries that cannot load, and a
// module beside a plugin that adds its own folder to the path at load.

import assert from "node:assert/strict";
import { test } from "node:test";
import { enc, INSTALL, pluginXml, testWorld, worldXml } from "./world-testing.test.ts";
import { MODULE_NOT_FOUND, packagePaths } from "./preload.ts";

const P = "dddddddddddddddddddddddd";

const PATH = ".\\?.lua;C:\\MUSHclient\\lua\\?.lua;C:\\MUSHclient\\lua\\?\\init.lua;";
const CPATH = ".\\?.dll;C:\\MUSHclient\\?.dll;C:\\MUSHclient\\loadall.dll";

async function world(files: Record<string, string> = {}, script = "") {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["sub\\p.xml"] }),
      "worlds\\plugins\\sub\\p.xml": pluginXml({ name: "Pee", id: P, script }),
      ...files,
    },
    worldFile: "worlds\\w.mcl",
  });
}

test("the paths are those of a MUSHclient installed in the install folder", async () => {
  assert.deepEqual(packagePaths("C:\\MUSHclient\\"), { path: PATH, cpath: CPATH });
  assert.deepEqual(packagePaths("D:\\Games\\MC"), {
    path: ".\\?.lua;D:\\Games\\MC\\lua\\?.lua;D:\\Games\\MC\\lua\\?\\init.lua;",
    cpath: ".\\?.dll;D:\\Games\\MC\\?.dll;D:\\Games\\MC\\loadall.dll",
  });
  const w = await world();
  assert.deepEqual(w.lua(null, `return package.path, package.cpath`), [PATH, CPATH]);
  assert.deepEqual(w.lua(P, `return package.path, package.cpath, #package.loaders`), [
    PATH,
    CPATH,
    4,
  ]);
});

test("require finds the lua folder's modules in both layers of the store", async () => {
  const w = await world({
    "lua\\fromBundle.lua": `return { name = ..., where = "bundle" }`,
  });
  assert.deepEqual(w.lua(P, `local m = require "fromBundle"; return m.name, m.where`), [
    "fromBundle",
    "bundle",
  ]);
  assert.equal(
    w.storage.writeFile(`${INSTALL}lua\\written.lua`, enc(`return { where = "player" }`)),
    undefined,
  );
  assert.deepEqual(w.lua(P, `return require("written").where`), ["player"]);
  // a module already loaded is not read again
  assert.deepEqual(w.lua(P, `return require("written") == require("written")`), [true]);
});

test("a dotted name is a Windows path below the lua folder", async () => {
  const w = await world({
    "lua\\a\\b.lua": `return { name = ..., src = debug.getinfo(1, "S").source }`,
    "lua\\pkg\\init.lua": `return { src = debug.getinfo(1, "S").source }`,
    "lua\\pkg\\sub\\init.lua": `return { name = ... }`,
  });
  assert.deepEqual(w.lua(P, `local m = require "a.b"; return m.name, m.src`), [
    "a.b",
    "@C:\\MUSHclient\\lua\\a\\b.lua",
  ]);
  assert.deepEqual(w.lua(P, `return require("pkg").src`), ["@C:\\MUSHclient\\lua\\pkg\\init.lua"]);
  assert.deepEqual(w.lua(P, `return require("pkg.sub").name`), ["pkg.sub"]);
});

test("a relative template starts at the current folder, the program's", async () => {
  const w = await world({ "beside_exe.lua": `return 42` });
  assert.deepEqual(w.lua(null, `return require "beside_exe"`), [42]);
});

test("a module that is nowhere: the files looked for, written as on Windows", async () => {
  const w = await world();
  const [ok, message] = w.lua(P, `return pcall(require, "x.y")`) as [boolean, string];
  assert.equal(ok, false);
  assert.equal(
    message,
    "module 'x.y' not found:" +
      "\n\tno field package.preload['x.y']" +
      "\n\tno file '.\\x\\y.lua'" +
      "\n\tno file 'C:\\MUSHclient\\lua\\x\\y.lua'" +
      "\n\tno file 'C:\\MUSHclient\\lua\\x\\y\\init.lua'" +
      "\n\tno file '.\\x\\y.dll'" +
      "\n\tno file 'C:\\MUSHclient\\x\\y.dll'" +
      "\n\tno file 'C:\\MUSHclient\\loadall.dll'" +
      "\n\tno file '.\\x.dll'" +
      "\n\tno file 'C:\\MUSHclient\\x.dll'" +
      "\n\tno file 'C:\\MUSHclient\\loadall.dll'",
  );
  // the error has no position: it is raised by require, a C function
  assert.deepEqual(w.lua(P, `return select(2, pcall(require, "nothing")):sub(1, 7)`), ["module "]);
});

test("a module file that does not compile: Lua's message, with the Windows file name", async () => {
  const w = await world({ "lua\\bad\\mod.lua": `return {` });
  const [message] = w.lua(P, `return select(2, pcall(require, "bad.mod"))`) as [string];
  assert.match(
    message,
    /^error loading module 'bad\.mod' from file 'C:\\MUSHclient\\lua\\bad\\mod\.lua':\n\tC:\\MUSHclient\\lua\\bad\\mod\.lua:1: /,
  );
});

test("a native library is found and then fails to load, as a missing DLL does on Windows", async () => {
  // the current folder is the program's, so the first template finds it
  const w = await world({ "clib.dll": "MZ" });
  const [message] = w.lua(P, `return select(2, pcall(require, "clib"))`) as [string];
  assert.equal(
    message,
    `error loading module 'clib' from file '.\\clib.dll':\n\t${MODULE_NOT_FOUND}`,
  );
  // the all-in-one searcher: the root's library, for a dotted name
  const [root] = w.lua(P, `return select(2, pcall(require, "clib.part"))`) as [string];
  assert.equal(
    root,
    `error loading module 'clib.part' from file '.\\clib.dll':\n\t${MODULE_NOT_FOUND}`,
  );
  assert.deepEqual(
    w.lua(P, `return package.loadlib("C:\\\\MUSHclient\\\\clib.dll", "luaopen_clib")`),
    [null, MODULE_NOT_FOUND, "open"],
  );
  assert.deepEqual(w.lua(P, `return package.loadlib("nowhere.dll", "f")`), [
    null,
    MODULE_NOT_FOUND,
    "open",
  ]);
  assert.deepEqual(w.lua(P, `return select(2, pcall(package.loadlib, "x"))`), [
    "bad argument #2 to 'loadlib' (string expected, got no value)",
  ]);
  assert.deepEqual(w.lua(P, `return select(2, pcall(package.loadlib))`), [
    "bad argument #1 to 'loadlib' (string expected, got no value)",
  ]);
});

test("a path that is not a string, as Lua reports it", async () => {
  const w = await world();
  assert.deepEqual(w.lua(P, `package.path = nil; return select(2, pcall(require, "zz"))`), [
    "'package.path' must be a string",
  ]);
});

test("a module beside the plugin, after the plugin adds its own folder at load", async () => {
  const w = await world(
    { "worlds\\plugins\\sub\\helper.lua": `return { here = true }` },
    `local dir = GetPluginInfo (GetPluginID (), 20)
     package.path = dir .. "?.lua;" .. package.path
     helper = require "helper"`,
  );
  assert.deepEqual(w.lua(P, `return helper.here, package.path`), [
    true,
    `C:\\MUSHclient\\worlds\\plugins\\sub\\?.lua;${PATH}`,
  ]);
});
