// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A plugin script host that only compiles. Each Lua plugin's script is
// compiled in a new Lua state of the VM (Lua's own loadstring, with the
// chunk name MUSHclient uses), so a script with a syntax error rejects the
// plugin as MUSHclient rejects it. Nothing is run: running a plugin's script
// needs the world functions, and that host is built elsewhere. Scripts in
// other languages are passed as they are.

import type { ByteString, PluginScript, PluginScriptHost } from "../../api/loader.ts";
import type { VmHost } from "../../api/vm.ts";
import { bytesToByteString, byteStringToBytes } from "./parser.ts";

const LOADSTRING = byteStringToBytes("loadstring");

export function compileOnlyScriptHost(vm: VmHost): PluginScriptHost {
  return {
    open(plugin): PluginScript {
      const lua = plugin.header.language === "lua";
      return {
        run(script: ByteString, chunkName: ByteString) {
          if (!lua) return { ok: true };
          const state = vm.createState(plugin.header.id);
          try {
            const r = vm.call(state, LOADSTRING, [
              byteStringToBytes(script),
              byteStringToBytes(chunkName),
            ]);
            if (r.kind !== "ok") return { ok: false, message: r.kind };
            const [fn, message] = r.values;
            if (fn !== null && fn !== undefined) return { ok: true };
            return {
              ok: false,
              message: message instanceof Uint8Array ? bytesToByteString(message) : "",
            };
          } finally {
            vm.closeState(state);
          }
        },
      };
    },
  };
}
