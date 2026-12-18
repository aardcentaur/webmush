// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The production modules through the real engine as the worker opens a
// world (startWorldEngine with the real VM, core, loader and store; the
// worker passes this same set): a plugin of this test's own writing, named
// by the world file, requires each module by the name a plugin uses, uses
// it, and finds neither a `jit` module nor a global `jit`; its
// `utils.shellexecute` makes a folder on the store.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setShellLog } from "../script/functions/shell.ts";
import { INSTALL, pluginXml, testWorld, worldXml } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { withThreads } from "./thread-testing.test.ts";

const SCRIPT = `
local ffi = require "ffi"
local socket = require "socket.core"
local mime = require "mime.core"
local llthreads = require "llthreads2"
local openssl = require "openssl"

local a = ffi.new("uint32_t[2]", -1)
local p = ffi.cast(ffi.typeof("uint8_t*"), "AB")
Note("ffi " .. a[0] .. " " .. a[1] .. " " .. p[0] .. " " .. tostring(ffi.abi("be")))
Note("socket " .. socket._VERSION .. " " .. tostring(socket.gettime() > 1e9) .. " " ..
  tostring(select(2, socket.tcp())))
Note("mime " .. mime.b64("webmush") .. " " .. mime.unb64("d2VibXVzaA=="))
local th = llthreads.new("return 40 + 2, ...", "x")
th:start()
Note("thread " .. table.concat({ select(2, th:join()) }, " "))
Note("thread " .. tostring(select(2, llthreads.new("return 40 + 2"):start():join())))
Note("openssl " .. type(openssl.ssl) .. " " .. tostring(pcall(openssl.ssl.ctx_new)))
local ok = pcall(require, "jit")
Note("jit " .. tostring(ok) .. " " .. type(jit))
Note("shell " .. tostring(utils.shellexecute("cmd", '/C if not exist "made here" mkdir "made here" > nul')))
local n = 0 for _ in pairs(package.preload) do n = n + 1 end
Note("preloaded " .. n)
`;

test("a world's plugin gets every production module by name, and no jit", async () => {
  const shellLines: string[] = [];
  const previous = setShellLog((t) => shellLines.push(t));
  try {
    await withThreads(async (page) => {
      const w = await testWorld({
        files: {
          "worlds\\modules.mcl": worldXml({ plugins: ["m.xml"] }),
          "worlds\\plugins\\m.xml": pluginXml({
            name: "M",
            id: "0123456789abcdef01234567",
            script: SCRIPT,
          }),
        },
        worldFile: "worlds\\modules.mcl",
        setup: { modules: PRODUCTION_MODULES, threads: page.manager },
      });
      const lines = w.lines();
      const want = [
        "ffi 4294967295 4294967295 65 false",
        "socket LuaSocket 2.0.2 true network is unreachable",
        "mime d2VibXVzaA== webmush",
        "thread 42 x",
        "thread 42",
        "openssl table false",
        "jit false nil",
        "shell true",
        "preloaded 7",
      ];
      for (const line of want) {
        assert.ok(lines.includes(line), `missing "${line}" in ${JSON.stringify(lines)}`);
      }
      const made = w.storage.stat(`${INSTALL}made here`);
      assert.ok("kind" in made && made.kind === "folder");
      assert.deepEqual(shellLines, []);
    });
  } finally {
    setShellLog(previous);
  }
});
