// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Shared helpers for this folder's tests (no tests here): the VM-backed
// compile-only script host, and a stand-in script host that records what
// the loader asked of it.

import type {
  ByteString,
  ItemCounts,
  PluginDescription,
  PluginScript,
  PluginScriptHost,
  ScriptOutcome,
} from "../../api/loader.ts";
import { loadVmHost } from "../../vm-host/host.ts";
import { compileOnlyScriptHost } from "./compile-host.ts";
import { fs, path, ROOT } from "./node-support.test.ts";

let cached: Promise<PluginScriptHost | null> | null = null;

/** The compile-only host on the real VM, or null when the module is not built. */
export function luaScriptHost(): Promise<PluginScriptHost | null> {
  if (!cached) {
    cached = fs.existsSync(path.join(ROOT, "vm/dist/webmush-vm.js"))
      ? loadVmHost({ userAgent: "node" }).then((vm) => compileOnlyScriptHost(vm))
      : Promise.resolve(null);
  }
  return cached;
}

export interface StandInOptions {
  /** Refuse to create an engine. */
  noEngine?: boolean;
  run?: (script: ByteString) => ScriptOutcome;
  /** Functions the script defines; undefined: no lookups offered. */
  functions?: readonly string[];
  install?: ScriptOutcome | null;
  /** Items the script adds at load. */
  adds?: Partial<ItemCounts>;
}

/** A script host whose behaviour the test chooses; `log` records each call in order. */
export function standInHost(o: StandInOptions = {}): {
  host: PluginScriptHost;
  log: string[];
  opened: PluginDescription[];
} {
  const log: string[] = [];
  const opened: PluginDescription[] = [];
  const host: PluginScriptHost = {
    open(plugin) {
      log.push(`open ${plugin.header.name}`);
      opened.push(plugin);
      if (o.noEngine) return null;
      const s: PluginScript = {
        run(script, chunk) {
          log.push(`run ${chunk}`);
          return o.run ? o.run(script) : { ok: true };
        },
        counts() {
          log.push("counts");
          const a = o.adds ?? {};
          return {
            triggers: plugin.triggers.length + (a.triggers ?? 0),
            aliases: plugin.aliases.length + (a.aliases ?? 0),
            timers: plugin.timers.length + (a.timers ?? 0),
            variables: plugin.variables.length + (a.variables ?? 0),
          };
        },
      };
      if (o.functions) {
        const fns = o.functions;
        s.hasFunction = (name) => {
          log.push(`has ${name}`);
          return fns.includes(name);
        };
      }
      if (o.install !== null) {
        const r = o.install ?? { ok: true as const };
        s.install = () => {
          log.push("install");
          return r;
        };
      }
      return s;
    },
  };
  return { host, log, opened };
}
