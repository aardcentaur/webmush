// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.
// Portions ported from Fiendish's MUSHclient.

// Loading a world and its plugins into the core, and saving them back, on
// the store. The XML loader (xml/loader.ts) reads the files exactly as
// MUSHclient does; the steps it leaves to its caller are done here on the
// real engine: patterns compiled with the VM's PCRE, each plugin's script
// run in its own new Lua state, the script functions its items name looked
// up, what exists counted after the script ran, and the install callback
// (through the core's `commitPlugin`). A plugin the loader rejects after its
// owner was made is taken out again (`abandonPlugin`).
//
// MUSHclient reads a world's options and items before its plugins; the
// loader returns the world's description only at the end, so the world file
// is read twice: once for the world, which goes into the model first, then
// again with plugins loading into it.
//
// Saving (`StateSaver`) writes MUSHclient's own files with the XML writer:
// the world file at its path, and each plugin's state file in the state
// folder, named `<world id>-<plugin id>-state.xml`.

import type { CoreForPage, CoreForScripts, StateSaver, WorldLoader } from "../api/core.ts";
import type {
  ItemCounts,
  LoaderDirectories,
  MacroDescription,
  PatternCompiler,
  PluginDescription,
  PluginLoadResult,
  PluginScript,
  PluginScriptHost,
  ScriptOutcome as LoaderScriptOutcome,
  WorldDescription,
} from "../api/loader.ts";
import type { ByteString, OwnerId, PluginModel, WorldModel } from "../api/model.ts";
import type { RegexEngine } from "../api/regex.ts";
import type { Storage } from "../api/storage.ts";
import type { Notice } from "../../protocol/session.ts";
import { bytes, text } from "./bytes.ts";
import type { PluginManager, PluginRecord, SessionDirectories } from "./session.ts";
import type { ScriptHostImpl } from "./script-host.ts";
import {
  applyWorld,
  describeVariables,
  describeWorld,
  emptyWorldDescription,
  fillOwner,
  type IncludedItems,
  noneIncluded,
  pluginHeader,
} from "./world-model.ts";
import { loadPlugin, loadWorld, stateFilePath } from "./xml/loader.ts";
import { MODULE_SEARCHES_SOURCE } from "./preload.ts";
import { saveState, saveWorld } from "./xml/writer.ts";

/** MUSHclient's codes for loading plugins (errors.h). */
export const PLUGIN_CODES = {
  OK: 0,
  BAD_PARAMETER: 30046,
  NO_SUCH_PLUGIN: 30034,
  PLUGIN_FILE_NOT_FOUND: 30030,
  PROBLEMS_LOADING_PLUGIN: 30031,
} as const;

export interface WorldLoaderOptions {
  readonly storage: Storage;
  /** The world file, a Windows-style path on the store ("" for none). */
  readonly worldPath: ByteString;
  readonly dirs: SessionDirectories;
  readonly scripts: ScriptHostImpl;
  /** The VM's regular-expression service, for checking patterns as they load. */
  readonly regex: () => RegexEngine;
  readonly clock: { now(): number };
  /**
   * After the module died: a new VM with the world functions bound, ready
   * for states (the loader makes the states). The loader then calls the
   * core's `restored`.
   */
  readonly rebuildHost?: () => Promise<RegexEngine>;
  /** Told of every load, for diagnostics. */
  readonly onPluginLoad?: (path: ByteString, result: PluginLoadResult) => void;
  /** Told when a rebuild failed (no new module could be made). */
  readonly onRebuildFailed?: (error: unknown) => void;
  /** Tells the player something outside the output (the script-engine error dialog). */
  readonly notify?: (notice: Notice) => void;
  /**
   * Plugin files this client leaves out, however they are asked for: in the
   * world file's list (given the full path the world names), or at run time
   * by `LoadPlugin`, `ReloadPlugin` or the player. Each one passed over is
   * told to `onPluginSkipped` with its full path and who asked for it, once
   * a world load for the world file's own; the world file keeps naming those
   * when it is saved. A run-time load of one loads nothing and gives 0.
   */
  readonly skipPlugin?: (path: ByteString) => boolean;
  readonly onPluginSkipped?: (path: ByteString, askedBy: string) => void;
  /**
   * Told when each plugin's script engine opens (its full path) and when
   * its load is over (its install callbacks run), before `onPluginLoad`;
   * at the end it is given what the module searchers noted in the plugin's
   * state (`MODULE_SEARCHES_SOURCE`'s text), so that what the script asked
   * the store for in between can be put down to it.
   */
  readonly watch?: PluginLoadWatch;
}

/** See `WorldLoaderOptions.watch`. */
export interface PluginLoadWatch {
  begin(source: ByteString): void;
  end(modules: string): void;
  /** Runs the loader's own reads (plugin and include files), which are not the script's asking. */
  quiet<T>(run: () => T): T;
}

/**
 * COM's CO_E_CLASSSTRING as a signed long, and its text from Windows'
 * `FormatMessage`: what `CLSIDFromProgID` returns for a script language no
 * engine is installed for.
 */
const CO_E_CLASSSTRING = -2147221005;
const INVALID_CLASS_STRING = "Invalid class string\r\n";

/** The colour `ShowError` writes in ("darkorange"), as RGB `0x00BBGGRR`. */
const DARK_ORANGE = 0x008cff;

const DEFAULT_LOADER_DIRS = (d: SessionDirectories): LoaderDirectories => ({
  program: d.program,
  worlds: d.worlds,
  plugins: d.plugins,
  state: d.state,
});

/** The parent folder of a Windows path, with its trailing backslash. */
function folderOf(path: ByteString): ByteString {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i < 0 ? "" : path.slice(0, i + 1);
}

export class WorldLoaderImpl implements WorldLoader, PluginManager, StateSaver {
  readonly #o: WorldLoaderOptions;
  #core: (CoreForScripts & Partial<CoreForPage>) | null = null;
  #base: WorldDescription = emptyWorldDescription();
  #included: IncludedItems = noneIncluded();
  readonly #records = new Map<string, PluginRecord>();
  /** Plugins begun in the core during the load in progress, and whether committed. */
  #begun = new Map<string, boolean>();
  /** Plugins the world file names that were passed over, by full path, in the file's order. */
  #skipped: ByteString[] = [];
  /** The plugin whose load `watch` is told of now, by id. */
  #watching: string | null = null;

  constructor(options: WorldLoaderOptions) {
    this.#o = options;
  }

  /** The core this loader loads into (set once the core exists). */
  setCore(core: CoreForScripts & Partial<CoreForPage>): void {
    this.#core = core;
  }

  #need(): CoreForScripts & Partial<CoreForPage> {
    if (this.#core === null) throw new Error("the world loader has no core yet");
    return this.#core;
  }

  /**
   * A plugin's path as the store resolves it: one file, one name, whether a
   * world names it in full or a script loads it by a relative path.
   */
  #fullPath(path: ByteString): ByteString {
    const full = this.#o.storage.fullPath(path);
    return typeof full === "string" ? full : path;
  }

  /** Starts telling `watch` of a plugin's load. */
  #watchBegin(id: string, source: ByteString): void {
    this.#watchEnd();
    const watch = this.#o.watch;
    if (watch === undefined) return;
    this.#watching = id;
    watch.begin(this.#fullPath(source));
  }

  /** Ends the load `watch` is told of: the module searchers' note is read from its state. */
  #watchEnd(): void {
    const watch = this.#o.watch;
    const id = this.#watching;
    if (watch === undefined || id === null) return;
    this.#watching = null;
    const read =
      this.#o.scripts.state(id) === undefined
        ? null
        : this.#o.scripts.run(id, MODULE_SEARCHES_SOURCE, "=WebMUSH module searches");
    const note = read !== null && read.kind === "ok" ? read.values[0] : undefined;
    watch.end(note instanceof Uint8Array ? text(note) : typeof note === "string" ? note : "");
  }

  #readFile = (path: ByteString): Uint8Array | null => {
    const read = () => this.#o.storage.readFile(path);
    const r = this.#o.watch === undefined ? read() : this.#o.watch.quiet(read);
    return r instanceof Uint8Array ? r : null;
  };

  #compilePattern: PatternCompiler = (pattern, options) => {
    const regex = this.#o.regex();
    const r = regex.compile(pattern, options);
    if (r.kind === "ok") {
      regex.free(r.regex);
      return { kind: "ok" };
    }
    return { kind: "error", message: r.message, offset: r.offset };
  };

  // ------------------------------------------------------------ loading

  /** The description the world was last loaded from (for saving what the model lacks). */
  get worldDescription(): WorldDescription {
    return this.#base;
  }

  /** The world's keypad and print styles as `ImportXML` left them, kept for the next save. */
  setKeypadAndPrinting(
    keypad: WorldDescription["keypad"],
    printing: WorldDescription["printing"],
  ): void {
    this.#base = { ...this.#base, keypad, printing };
  }

  /**
   * The world's macros as they now stand (the player changed them), kept for
   * the next save in place of those the file was loaded with.
   */
  setMacros(macros: readonly MacroDescription[]): void {
    this.#base = { ...this.#base, macros };
  }

  /**
   * The world's keypad strings as they now stand (the player changed them),
   * kept for the next save in place of those the file was loaded with.
   */
  setKeypad(keypad: WorldDescription["keypad"]): void {
    this.#base = { ...this.#base, keypad };
  }

  loadWorld(core: CoreForScripts): void {
    this.#core = core;
    this.#records.clear();
    this.#included = noneIncluded();
    if (this.#o.worldPath === "") return;
    const loaderDirs = DEFAULT_LOADER_DIRS(this.#o.dirs);
    // The world itself first: options, items and variables.
    const first = loadWorld(this.#o.worldPath, {
      readFile: this.#readFile,
      dirs: loaderDirs,
      newWorldId: () => core.model.worldId,
    });
    if (!first.ok || first.world === null) return;
    this.#base = first.world;
    applyWorld(core.model, first.world, this.#included);
    // Then again, with its plugins loading into the world as it now stands.
    this.#begun = new Map();
    this.#skipped = [];
    const skip = this.#o.skipPlugin;
    const second = loadWorld(this.#o.worldPath, {
      readFile: this.#readFile,
      dirs: loaderDirs,
      newWorldId: () => core.model.worldId,
      utf8: core.model.options.getNumber("utf_8") === 1,
      compilePattern: this.#compilePattern,
      scriptHost: this.#scriptHost(),
      ...(skip === undefined
        ? {}
        : {
            skipPlugin: (path: ByteString) => {
              if (!skip(path)) return false;
              const full = this.#fullPath(path);
              if (!this.#skipped.some((p) => p.toLowerCase() === full.toLowerCase())) {
                this.#skipped.push(full);
                this.#o.onPluginSkipped?.(full, "the world file");
              }
              return true;
            },
          }),
    });
    this.#watchEnd();
    for (const load of second.pluginLoads) {
      this.#o.onPluginLoad?.(this.#fullPath(load.name), load.result);
    }
    this.#settle(second.plugins);
  }

  loadWorldScript(core: CoreForScripts): void {
    const options = core.model.options;
    if (options.getNumber("enable_scripts") !== 1) return;
    const language = (options.getAlpha("script_language") ?? "").toLowerCase();
    if (language !== "" && language !== "lua") return;
    this.#o.scripts.createState(null);
    const file = options.getAlpha("script_filename") ?? "";
    if (file === "") return;
    const path = /^[A-Za-z]:|^[\\/]/.test(file) ? file : this.#o.dirs.program + file;
    const source = this.#readFile(path);
    if (source === null) {
      core.note(`Cannot open script file ${file}`, { fore: 0x0000ff, back: 0, flags: 0 });
      return;
    }
    const outcome = core.runAs(null, () => this.#o.scripts.run(null, text(source), "Script file"));
    if (outcome.kind === "error") {
      const lines = ["Compile error", `World: ${options.getAlpha("name") ?? ""}`, outcome.message];
      for (const line of lines) core.note(line, { fore: 0x0045ff, back: 0, flags: 0 });
    }
  }

  rebuild(): void {
    const rebuild = this.#o.rebuildHost;
    if (rebuild === undefined) return;
    rebuild().then(
      (regex) => {
        const core = this.#need();
        core.restored?.(null, regex);
      },
      (error: unknown) => this.#o.onRebuildFailed?.(error),
    );
  }

  /** Plugins the loader accepted but never opened a script engine for (no script). */
  #settle(loaded: readonly PluginDescription[]): void {
    const core = this.#need();
    // Rejected after being begun: taken out again.
    for (const [id, committed] of this.#begun) {
      if (!committed && !loaded.some((p) => p.header.id === id)) {
        core.abandonPlugin(id);
        this.#records.delete(id);
      }
    }
    for (const p of loaded) {
      const id = p.header.id;
      if (this.#begun.get(id) === true) continue;
      if (!this.#begun.has(id)) {
        const made = core.beginPlugin(pluginHeader(p));
        if (typeof made === "number") continue;
        fillOwner(made, p, noneIncluded());
      }
      this.#record(p);
      core.commitPlugin(id);
    }
    this.#begun = new Map();
  }

  #record(p: PluginDescription): void {
    // MUSHclient knows these from the moment the plugin object is made
    // (its constructor sets the install time), before its script runs, so
    // they are recorded when its script engine is opened and kept at install
    if (this.#records.has(p.header.id)) return;
    this.#records.set(p.header.id, {
      language: p.header.language,
      directory: p.header.directory,
      script: p.script,
      installed: this.#o.clock.now(),
    });
  }

  record(id: string): PluginRecord | undefined {
    const exact = this.#records.get(id);
    if (exact !== undefined) return exact;
    const lower = id.toLowerCase();
    for (const [k, v] of this.#records) if (k.toLowerCase() === lower) return v;
    return undefined;
  }

  /** The loader's script host: each plugin's owner in the core, with its own state. */
  #scriptHost(): PluginScriptHost {
    const core = this.#need();
    const scripts = this.#o.scripts;
    return {
      open: (plugin: PluginDescription): PluginScript | null => {
        // CScriptEngine::CreateScriptEngine: only Lua is run by MUSHclient
        // itself; any other language is a Windows script engine found by its
        // name, and a page has none
        if (plugin.header.language !== "lua") {
          this.#noScriptEngine(core, plugin);
          return null;
        }
        const made = core.beginPlugin(pluginHeader(plugin));
        if (typeof made === "number") return null;
        const id = made.id;
        this.#watchBegin(id, plugin.header.source);
        this.#begun.set(id, false);
        fillOwner(made, plugin, noneIncluded());
        this.#record(plugin);
        return {
          run: (script: ByteString, chunkName: ByteString): LoaderScriptOutcome => {
            // The plugin is the current plugin while its script runs at load.
            const outcome = core.runAs(id, () => scripts.run(id, script, chunkName));
            if (outcome.kind === "ok") return { ok: true };
            if (outcome.kind === "error") return { ok: false, message: outcome.message };
            if (outcome.kind === "stopped") return { ok: false, message: "stopped" };
            if (outcome.kind === "died") return { ok: false, message: outcome.description };
            return { ok: false, message: "no script state" };
          },
          hasFunction: (name: ByteString): boolean => scripts.has(id, name),
          install: (): LoaderScriptOutcome => {
            this.#record(plugin);
            this.#begun.set(id, true);
            core.commitPlugin(id);
            return { ok: true };
          },
          counts: (): ItemCounts => countsOf(core.model.plugin(id) ?? made),
        };
      },
    };
  }

  /**
   * CScriptEngine::ShowError for a script language with no engine:
   * `CLSIDFromProgID` fails, and the error is shown in the output window
   * (darkorange on black) when the world sends script errors there, or else
   * in the script-error dialog. The loader then rejects the plugin with
   * "Could not initialise script engine". Under Wine MUSHclient skips the
   * message; on Windows without the engine it is shown, as here.
   */
  #noScriptEngine(core: CoreForScripts, plugin: PluginDescription): void {
    const options = core.model.options;
    const event = `finding CLSID of scripting language "${plugin.header.language}"`;
    const raisedBy = `Plugin: ${plugin.header.name} (called from world: ${
      options.getAlpha("name") ?? ""
    })`;
    const description = `Error ${CO_E_CLASSSTRING} occurred when ${event}:\n\n${INVALID_CLASS_STRING}`;
    if (options.getNumber("script_errors_to_output_window") === 1) {
      const style = { fore: DARK_ORANGE, back: 0, flags: 0 };
      for (const line of [event, raisedBy, description]) core.note(line, style);
      return;
    }
    this.#o.notify?.({
      notice: "scriptError",
      source: {
        plugin: { id: plugin.header.id, name: bytes(plugin.header.name) },
        item: { type: "script", name: bytes(`Plugin: ${plugin.header.name}`) },
      },
      message: bytes(`${event}\n${raisedBy}\n${description}`),
      traceback: null,
    });
  }

  // ------------------------------------------------------------ the plugin functions

  loadPlugin(path: ByteString, askedBy?: OwnerId): number {
    const loaded = this.#load(path, askedBy);
    return loaded === "skipped" ? PLUGIN_CODES.OK : loaded;
  }

  /**
   * Loads a plugin file. A load that succeeds marks the world changed and
   * tells the plugins the list changed. A file this client leaves out loads
   * nothing and gives "skipped".
   */
  #load(path: ByteString, askedBy: OwnerId | undefined): number | "skipped" {
    const core = this.#need();
    if (this.#o.skipPlugin?.(path) === true) {
      this.#o.onPluginSkipped?.(this.#fullPath(path), this.#asker(core, askedBy));
      return "skipped";
    }
    this.#begun = new Map();
    const result = loadPlugin(path, {
      readFile: this.#readFile,
      dirs: DEFAULT_LOADER_DIRS(this.#o.dirs),
      worldId: core.model.worldId,
      worldPath: this.#o.worldPath,
      utf8: core.model.options.getNumber("utf_8") === 1,
      compilePattern: this.#compilePattern,
      scriptHost: this.#scriptHost(),
      loadedPlugins: core.model.plugins.map((p) => ({
        id: p.id,
        name: p.header.name,
        sequence: p.header.sequence,
      })),
    });
    this.#watchEnd();
    this.#o.onPluginLoad?.(this.#fullPath(path), result);
    this.#settle(result.code === 0 && result.plugin !== null ? [result.plugin] : []);
    if (result.code !== 0) return result.code;
    core.setModified(true);
    core.pluginListChanged();
    return PLUGIN_CODES.OK;
  }

  /** Who asked for a plugin to be loaded, in words for the log. */
  #asker(core: CoreForScripts, askedBy: OwnerId | undefined): string {
    if (askedBy === undefined) return "the player";
    if (askedBy === null) return "the world's script";
    const p = core.model.plugin(askedBy);
    return p === undefined ? `the plugin ${askedBy}` : `the plugin ${p.header.name} (${p.id})`;
  }

  /**
   * A plugin by id, or by name (as `ReloadPlugin` and `UnloadPlugin` look).
   * The calling plugin, and a plugin with a script call in progress at any
   * depth, are refused with 30046.
   */
  #find(idOrName: string, current: OwnerId): PluginModel | number {
    const core = this.#need();
    let p: PluginModel | undefined =
      idOrName.length === 24 ? core.model.plugin(idOrName) : undefined;
    if (p === undefined && idOrName.length > 0) {
      p = core.model.plugins.find((x) => x.header.name.toLowerCase() === idOrName.toLowerCase());
    }
    if (p === undefined) return PLUGIN_CODES.NO_SUCH_PLUGIN;
    if (current !== null && p.id.toLowerCase() === current.toLowerCase()) {
      return PLUGIN_CODES.BAD_PARAMETER;
    }
    if (this.#o.scripts.running(p.id)) return PLUGIN_CODES.BAD_PARAMETER;
    return p;
  }

  reloadPlugin(idOrName: string, current: OwnerId = null): number {
    const core = this.#need();
    const p = this.#find(idOrName, current);
    if (typeof p === "number") return p;
    const source = p.header.source;
    core.removePlugin(p.id);
    this.#records.delete(p.id);
    const loaded = this.#load(source, current);
    if (loaded === PLUGIN_CODES.OK) return PLUGIN_CODES.OK;
    // The plugin was removed and nothing took its place.
    core.setModified(true);
    core.pluginListChanged();
    return loaded === "skipped" ? PLUGIN_CODES.OK : loaded;
  }

  unloadPlugin(idOrName: string, current: OwnerId = null): number {
    const core = this.#need();
    const p = this.#find(idOrName, current);
    if (typeof p === "number") return p;
    core.removePlugin(p.id);
    this.#records.delete(p.id);
    core.pluginListChanged();
    core.setModified(true);
    return PLUGIN_CODES.OK;
  }

  // ------------------------------------------------------------ saving

  /** Writes a whole file, making any missing folders on its path first. */
  #write(path: ByteString, data: Uint8Array): void {
    const storage = this.#o.storage;
    const first = storage.writeFile(path, data);
    if (first === undefined || first.errno !== 2) return;
    const parts = folderOf(path)
      .split("\\")
      .filter((x) => x !== "");
    let at = "";
    for (const part of parts) {
      at += (at === "" ? "" : "\\") + part;
      if (/^[A-Za-z]:$/.test(at)) continue;
      const s = storage.stat(at);
      if ("errno" in s) storage.mkdir(at);
    }
    storage.writeFile(path, data);
  }

  saveWorld(world: WorldModel): void {
    if (this.#o.worldPath === "") return;
    const described = describeWorld(world, this.#base, this.#included);
    // The plugins passed over at load are still the world's: named again, after its own.
    const loaded = new Set(described.plugins.map((p) => this.#fullPath(p).toLowerCase()));
    const kept = this.#skipped.filter((p) => !loaded.has(p.toLowerCase()));
    const d =
      kept.length === 0 ? described : { ...described, plugins: [...described.plugins, ...kept] };
    this.#write(
      this.#o.worldPath,
      saveWorld(d, { pluginsDir: this.#o.dirs.plugins, now: new Date(this.#o.clock.now()) }),
    );
  }

  savePluginState(world: WorldModel, plugin: PluginModel): void {
    const path = stateFilePath(this.#o.dirs.state, world.worldId, plugin.id);
    const data = saveState(
      { name: plugin.header.name, variables: describeVariables(plugin) },
      world.options.getAlpha("name") ?? "",
      { now: new Date(this.#o.clock.now()) },
    );
    this.#write(path, data);
  }
}

function countsOf(owner: {
  triggers: { names(): readonly string[] };
  aliases: { names(): readonly string[] };
  timers: { names(): readonly string[] };
  variables: { names(): readonly string[] };
}): ItemCounts {
  return {
    triggers: owner.triggers.names().length,
    aliases: owner.aliases.names().length,
    timers: owner.timers.names().length,
    variables: owner.variables.names().length,
  };
}

/** Bytes of a byte string, re-exported for callers building store files. */
export const toFileBytes = bytes;
