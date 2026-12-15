// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The plugins list, without the DOM, in the manner of MUSHclient's plugins
// dialog: each plugin's name, purpose, author, file, enabled state and
// version, sortable by column; its header for "Show info"; the plugin files
// already in the player's storage; adding one from the player's machine
// (imported into the plugins folder, then installed); and the requests for
// enabling, reloading and removing. A change to the plugin list is followed
// by saving the world, which names its plugins. Removing a plugin keeps its
// file unless the player also asks for the file to be deleted.

import type { Encoding } from "../protocol/envelope.ts";
import type {
  ImportResult,
  LoadMessage,
  MissingCalls,
  PluginInfo,
  PluginLoadReport,
  ReplyMessage,
  StoredFile,
} from "../protocol/requests.ts";
import type { ItemChanger } from "./itemlists.ts";
import type { RequestClient } from "./requests.ts";
import { replyProblem } from "./requests.ts";
import { decodeBytes, encodeText } from "./text.ts";
import { missingText } from "./missing.ts";
import { shownPath } from "./installpath.ts";

/** Where plugin files go in the player's storage, relative to the install folder. */
export const PLUGINS_FOLDER = "worlds\\plugins";

export interface PluginRow {
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly author: string;
  /** The plugin's file, its full path in the store (what is sent to the engine). */
  readonly file: string;
  /** The file as the list shows it: relative to the install folder when inside it. */
  readonly shownFile: string;
  readonly enabled: boolean;
  /** The script language as the file names it (`lua`, `vbscript`), or empty. */
  readonly language: string;
  /** As MUSHclient's list shows it, two decimals. */
  readonly version: string;
  readonly versionNumber: number;
  readonly description: string;
  readonly info: PluginInfo;
}

export type PluginSortKey =
  "name" | "purpose" | "author" | "language" | "file" | "enabled" | "version";

/** MUSHclient's plugin list columns (PluginsDlg.cpp), in its order. */
export const PLUGIN_COLUMNS: readonly { readonly key: PluginSortKey; readonly title: string }[] = [
  { key: "name", title: "Name" },
  { key: "purpose", title: "Purpose" },
  { key: "author", title: "Author" },
  { key: "language", title: "Language" },
  { key: "file", title: "File" },
  { key: "enabled", title: "Enabled" },
  { key: "version", title: "Ver" },
];

const text = (v: unknown, encoding: Encoding): string =>
  v instanceof Uint8Array ? decodeBytes(v, encoding) : "";

export function pluginRow(p: PluginInfo, encoding: Encoding): PluginRow {
  const h = p.header;
  const version = typeof h["version"] === "number" ? h["version"] : 0;
  const file = decodeBytes(p.file, encoding);
  return {
    id: p.id,
    name: decodeBytes(p.name, encoding),
    purpose: text(h["purpose"], encoding),
    author: text(h["author"], encoding),
    file,
    shownFile: shownPath(file),
    enabled: p.enabled,
    language: languageName(decodeBytes(p.language ?? new Uint8Array(0), "windows-1252")),
    version: version.toFixed(2),
    versionNumber: version,
    description: text(h["description"], encoding),
    info: p,
  };
}

/** Sorted by a column; ties by name, as MUSHclient breaks them. */
export function sortPlugins(
  rows: readonly PluginRow[],
  key: PluginSortKey,
  reverse: boolean,
): PluginRow[] {
  const byName = (a: PluginRow, b: PluginRow) =>
    a.name.toLocaleLowerCase().localeCompare(b.name.toLocaleLowerCase());
  const cmp = (a: PluginRow, b: PluginRow): number => {
    switch (key) {
      case "enabled":
        return Number(b.enabled) - Number(a.enabled) || byName(a, b);
      case "version":
        return a.versionNumber - b.versionNumber || byName(a, b);
      case "file":
        return (
          a.shownFile.toLocaleLowerCase().localeCompare(b.shownFile.toLocaleLowerCase()) ||
          byName(a, b)
        );
      default:
        return a[key].toLocaleLowerCase().localeCompare(b[key].toLocaleLowerCase()) || byName(a, b);
    }
  };
  return [...rows].sort((a, b) => (reverse ? -cmp(a, b) : cmp(a, b)));
}

/** "Show info": the header's facts, in words, then the description. */
export function pluginInfoLines(row: PluginRow, encoding: Encoding): [string, string][] {
  const h = row.info.header;
  const lines: [string, string][] = [
    ["Name", row.name],
    ["Id", row.id],
    ["Purpose", row.purpose],
    ["Author", row.author],
    ["Version", row.version],
  ];
  const add = (label: string, key: string, show: (v: unknown) => string) => {
    if (key in h) lines.push([label, show(h[key])]);
  };
  add("Needs MUSHclient version", "requires", (v) =>
    typeof v === "number" && v > 0 ? v.toFixed(2) : "any",
  );
  add("Written", "date_written", (v) => text(v, encoding));
  add("Modified", "date_modified", (v) => text(v, encoding));
  add("Sequence", "sequence", (v) => String(v));
  add("Saves its state", "save_state", (v) => (v === true || v === 1 ? "Yes" : "No"));
  lines.push(["File", row.file], ["Enabled", row.enabled ? "Yes" : "No"]);
  return lines.filter(([, v]) => v !== "");
}

/** A script language as MUSHclient's list shows it: `Lua`, `VBscript`, ...; empty for none. */
export function languageName(language: string): string {
  const known: Record<string, string> = {
    lua: "Lua",
    vbscript: "VBscript",
    jscript: "JScript",
    perlscript: "PerlScript",
    python: "Python",
    tclscript: "TclScript",
    phpscript: "PhpScript",
    rubyscript: "RubyScript",
  };
  return known[language.toLowerCase()] ?? language;
}

/** A plugin file of the world that did not load, for the list. */
export interface NotLoadedRow {
  /** The file's full path in the store, as the engine reported it. */
  readonly file: string;
  /** The file as the list shows it: relative to the install folder when inside it. */
  readonly shownFile: string;
  /** The reason in one line: the failure's message and where. */
  readonly reason: string;
  /** The whole report, for the copyable box. */
  readonly report: string;
  /** The files its script asked for and did not get, one to a line, or null. */
  readonly missing: string | null;
}

const show = (b: Uint8Array): string => decodeBytes(b, "windows-1252");

/** One line of the loader's report, as MUSHclient writes it: where, what, and its heading. */
export function loadLine(m: LoadMessage): string {
  return `${show(m.file)}, line ${m.line}: ${show(m.message)} (${show(m.type)})`;
}

/**
 * The loader's report in full, for the player to read and copy: why it did
 * not load first, then every warning (a Lua error in the script among them,
 * with its line in the script).
 */
export function loadReportText(report: PluginLoadReport): string {
  const out: string[] = [];
  if (report.failure !== null) out.push(`Did not load: ${loadLine(report.failure)}`);
  if (report.warnings.length > 0) {
    out.push(report.failure === null ? "Warnings:" : "Before that:");
    for (const w of report.warnings) out.push(`  ${loadLine(w)}`);
  }
  if (out.length === 0) out.push(`${show(report.file)} loaded with no warnings.`);
  return out.join("\n");
}

export function notLoadedRow(report: PluginLoadReport): NotLoadedRow {
  const f = report.failure;
  const script = report.warnings.find((w) => show(w.type) === "Script error");
  const file = show(report.file);
  return {
    file,
    shownFile: shownPath(file),
    reason:
      script !== undefined
        ? show(script.message)
        : f === null
          ? "it did not load"
          : `${show(f.message)} (line ${f.line})`,
    report: loadReportText(report),
    missing: missingText(report.missing),
  };
}

/** Every plugin, in load order, and those of the world that did not load; or why not. */
export async function loadPlugins(
  client: RequestClient,
  encoding: Encoding,
): Promise<
  | {
      readonly rows: PluginRow[];
      readonly notLoaded: NotLoadedRow[];
      /** The world file's own warnings as it opened, in full, or null. */
      readonly worldWarnings: string | null;
    }
  | { readonly problem: string }
> {
  const list = await client.request<"listPlugins">({ op: "listPlugins" });
  if (list.outcome !== "ok") return { problem: replyProblem(list) ?? "" };
  const replies = await Promise.all(
    list.result.plugins.map((p) => client.request<"getPlugin">({ op: "getPlugin", id: p.id })),
  );
  const rows: PluginRow[] = [];
  for (const r of replies) if (r.outcome === "ok") rows.push(pluginRow(r.result.plugin, encoding));
  const ww = list.result.worldWarnings ?? null;
  return {
    rows,
    notLoaded: (list.result.notLoaded ?? []).map(notLoadedRow),
    worldWarnings: ww === null ? null : loadReportText(ww),
  };
}

const callsText = (m: MissingCalls): string =>
  `${m.name} (${m.calls} call${m.calls === 1 ? "" : "s"})`;

const byCalls = (missing: readonly MissingCalls[]): MissingCalls[] =>
  [...missing].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

/**
 * The world functions scripts called that WebMUSH does not have, in words;
 * null while scripts have called none, when the page shows nothing of it.
 */
export function coverageSummary(
  missing: readonly MissingCalls[],
): { readonly heading: string; readonly names: string[] } | null {
  if (missing.length === 0) return null;
  const count = missing.length;
  return {
    heading:
      `Scripts have called ${count} world function${count === 1 ? "" : "s"} that WebMUSH ` +
      "does not have yet (all plugins and the world together, since the world opened):",
    names: byCalls(missing).map(callsText),
  };
}

/** Whose script called missing functions, each with its own list: plugins by name, the world last. */
export function coverageByOwner(
  byOwner: readonly {
    readonly owner: string | null;
    readonly name: Uint8Array;
    readonly missing: readonly MissingCalls[];
  }[],
  encoding: Encoding,
): { readonly owner: string | null; readonly title: string; readonly names: string[] }[] {
  return byOwner
    .map((o) => ({
      owner: o.owner,
      title:
        o.owner === null
          ? "The world's own script"
          : `Plugin “${decodeBytes(o.name, encoding) || o.owner}”`,
      names: byCalls(o.missing).map(callsText),
    }))
    .sort((a, b) =>
      a.owner === null ? 1 : b.owner === null ? -1 : a.title.localeCompare(b.title),
    );
}

// ---------------------------------------------------------------------------
// Plugin files in the player's storage

/** The plugin files (`.xml`) among stored files, as paths relative to the install folder, sorted. */
export function pluginFilesIn(files: readonly StoredFile[]): string[] {
  return files
    .map((f) => decodeBytes(f.path, "windows-1252"))
    .filter((p) => /\.xml$/i.test(p))
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

/** The plugin files in the player's storage, or why they could not be listed. */
export async function storedPluginFiles(
  client: RequestClient,
): Promise<{ readonly files: string[] } | { readonly problem: string }> {
  const reply = await client.request<"listFiles">({
    op: "listFiles",
    folder: encodeText(PLUGINS_FOLDER, "windows-1252"),
  });
  if (reply.outcome === "ok") {
    return { files: pluginFilesIn(reply.result.files) };
  }
  // No plugins folder yet: no plugin files.
  if (reply.outcome === "error" && reply.error.code === "not-found") {
    return { files: [] };
  }
  return { problem: replyProblem(reply) ?? "" };
}

/**
 * The plugin files an import left in storage, to install: the `.xml` files
 * it wrote, and those already there that the player chose to keep.
 */
export function pluginsToInstall(result: ImportResult): string[] {
  const show = (b: Uint8Array) => decodeBytes(b, "windows-1252");
  return [...result.written, ...result.kept].map(show).filter((p) => /\.xml$/i.test(p));
}

/** What the other files of an import are for, in words. */
export function otherFilesNote(result: ImportResult): string | null {
  const others =
    result.written.length -
    result.written.filter((b) => /\.xml$/i.test(decodeBytes(b, "windows-1252"))).length;
  if (others === 0) return null;
  return (
    `${others} other file${others === 1 ? " was" : "s were"} put in the plugins folder, in ` +
    "the folders they came in. They are not installed; a plugin that loads them reads them " +
    "from there."
  );
}

// ---------------------------------------------------------------------------
// Changes

export type PluginOutcome =
  | {
      readonly ok: true;
      readonly plugin: PluginInfo | null;
      readonly saved: boolean;
      /** The loader's warnings, in full, or null when there were none. */
      readonly warnings: string | null;
    }
  | {
      readonly ok: false;
      readonly problem: string;
      /** The loader's report on a plugin that did not load, in full. */
      readonly report: string | null;
      /** The files it asked for and did not get, one to a line, or null. */
      readonly missing?: string | null;
    };

/** A refused change: the engine's sentence and, for a load, the loader's report. */
function refused(reply: ReplyMessage): PluginOutcome {
  const load = reply.outcome === "error" ? reply.error.load : undefined;
  return {
    ok: false,
    problem: replyProblem(reply) ?? "",
    report: load === undefined ? null : loadReportText(load),
    missing: missingText(load?.missing),
  };
}

const warningsText = (warnings: readonly LoadMessage[]): string | null =>
  warnings.length === 0 ? null : warnings.map(loadLine).join("\n");

/** Installs a plugin from a file in storage, then saves the world so it loads next time. */
export async function installPlugin(c: ItemChanger, file: string): Promise<PluginOutcome> {
  const reply = await c.requests.request<"installPlugin">({
    op: "installPlugin",
    file: encodeText(file, "windows-1252"),
  });
  if (reply.outcome !== "ok") return refused(reply);
  return {
    ok: true,
    plugin: reply.result.plugin,
    saved: await c.saveWorld(),
    warnings: warningsText(reply.result.warnings ?? []),
  };
}

/** Deletes a file of the player's from storage (a removed plugin's file, when the player asks). */
export async function deleteStoredFile(
  client: RequestClient,
  path: string,
): Promise<string | null> {
  const reply = await client.request<"deleteFile">({
    op: "deleteFile",
    path: encodeText(path, "windows-1252"),
  });
  return reply.outcome === "ok" ? null : (replyProblem(reply) ?? "");
}

/** Enables, disables, reloads or removes a plugin, then saves the world. */
export async function changePlugin(
  c: ItemChanger,
  id: string,
  change: "enable" | "disable" | "reload" | "remove",
): Promise<PluginOutcome> {
  const r = c.requests;
  const reply =
    change === "remove"
      ? await r.request<"removePlugin">({ op: "removePlugin", id })
      : change === "reload"
        ? await r.request<"reloadPlugin">({ op: "reloadPlugin", id })
        : await r.request<"enablePlugin">({ op: "enablePlugin", id, enabled: change === "enable" });
  if (reply.outcome !== "ok") return refused(reply);
  const plugin = "plugin" in reply.result ? reply.result.plugin : null;
  const warnings = "warnings" in reply.result ? warningsText(reply.result.warnings) : null;
  return { ok: true, plugin, saved: await c.saveWorld(), warnings };
}

/**
 * The text of the box shown when a plugin did not load: what was tried, the
 * engine's reason, and the loader's report in full (file and line of each).
 */
export function failureReport(
  file: string,
  action: string,
  problem: string,
  report: string | null = null,
): string {
  return `${action} ${file}\n\n${problem}${report === null ? "" : `\n\n${report}`}`;
}
