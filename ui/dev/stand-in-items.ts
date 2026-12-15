// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The stand-in worker's triggers, aliases, timers, variables and plugins,
// kept in memory so the page's editors and plugins panel can be tried
// without the engine. It answers the item and plugin requests with the
// engine's rules where the page depends on them: a refusal is a plain
// sentence ending with MUSHclient's description of its result code; a
// label cannot be changed; an item
// without a label gets a name like `*trigger1`; a pattern that does not
// compile is refused (with the browser's regular expressions, not PCRE);
// a plugin is installed from a file in the stand-in's files. A plugin file
// is read only as far as its `<plugin>` element's attributes. Plugin load
// failures carry a fuller reason than the engine gives today, so the page's
// failure box can be seen with one.

import type { Bytes } from "../../protocol/envelope.ts";
import type {
  ItemFields,
  ItemType,
  PluginInfo,
  RequestError,
  RequestOf,
  RequestOp,
} from "../../protocol/requests.ts";

type Answer = { readonly ok: unknown } | { readonly error: RequestError };

const enc = (s: string): Bytes => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const dec = (b: Bytes): string => String.fromCharCode(...b);
const rejected = (message: string): Answer => ({ error: { code: "rejected", message } });
const notFound = (message: string): Answer => ({ error: { code: "not-found", message } });

type Kind = Exclude<ItemType, "variable">;

/** Each kind's fields and their defaults, as the engine's model holds them. */
const DEFAULTS: Record<Kind, Record<string, string | number | boolean>> = {
  trigger: {
    name: "",
    match: "",
    send: "",
    script: "",
    group: "",
    variable: "",
    sound: "",
    enabled: true,
    expand_variables: false,
    ignore_case: false,
    keep_evaluating: false,
    multi_line: false,
    omit_from_log: false,
    omit_from_output: false,
    regexp: false,
    repeat: false,
    sound_if_inactive: false,
    lowercase_wildcard: false,
    temporary: false,
    one_shot: false,
    clipboard_arg: 0,
    colour_change_type: 0,
    custom_colour: 0,
    lines_to_match: 0,
    match_style: 0,
    new_style: 0,
    other_text_colour: 0,
    other_back_colour: 0,
    send_to: 0,
    sequence: 100,
    user: 0,
  },
  alias: {
    name: "",
    match: "",
    send: "",
    script: "",
    group: "",
    variable: "",
    enabled: true,
    expand_variables: false,
    ignore_case: false,
    omit_from_log: false,
    omit_from_command_history: false,
    omit_from_output: false,
    regexp: false,
    menu: false,
    keep_evaluating: false,
    echo_alias: false,
    temporary: false,
    one_shot: false,
    send_to: 0,
    sequence: 100,
    user: 0,
  },
  timer: {
    name: "",
    send: "",
    script: "",
    group: "",
    variable: "",
    enabled: true,
    at_time: false,
    one_shot: false,
    omit_from_output: false,
    omit_from_log: false,
    active_closed: false,
    temporary: false,
    at_hour: 0,
    at_minute: 0,
    at_second: 0,
    every_hour: 0,
    every_minute: 0,
    every_second: 0,
    offset_hour: 0,
    offset_minute: 0,
    offset_second: 0,
    send_to: 0,
    user: 0,
  },
};

type Stored = Record<string, string | number | boolean>;

interface Owned {
  /** By lower-case name; insertion order is creation order. */
  readonly items: Record<Kind, Map<string, Stored>>;
  readonly variables: Map<string, string>;
}

interface Plugin {
  readonly id: string;
  readonly file: string;
  readonly header: Record<string, string | number | boolean>;
  enabled: boolean;
  readonly owned: Owned;
}

const owned = (): Owned => ({
  items: { trigger: new Map(), alias: new Map(), timer: new Map() },
  variables: new Map(),
});

const toFields = (s: Stored): ItemFields => {
  const out: Record<string, Bytes | number | boolean> = {};
  for (const [k, v] of Object.entries(s)) out[k] = typeof v === "string" ? enc(v) : v;
  return out;
};

const LABEL = /^[A-Za-z][A-Za-z0-9_]*$/;

/** MUSHclient's descriptions of the result codes the stand-in gives (scripting/errors.h). */
const BECAUSE: Record<number, string> = {
  30006: "attempt to add a trigger that already exists",
  30007: 'the trigger "match" string cannot be empty',
  30008: "the name of this object is invalid",
  30011: "attempt to add a alias that already exists",
  30012: 'the alias "match" string cannot be empty',
  30018: "attempt to add a timer that already exists",
  30021: "bad regular expression syntax",
  30022: "time given to AddTimer is invalid",
  30027: "trigger sequence value invalid",
  30028: "where to send trigger text to is invalid",
  30031: "there was a parsing or other problem loading the plugin",
};
const because = (code: number): string => BECAUSE[code] ?? `result code ${code}`;

/** The `<plugin>` element's attributes, or null when the file has none. */
function pluginAttributes(text: string): Record<string, string> | null {
  const m = /<plugin\b([^>]*)>/i.exec(text);
  if (m === null) return null;
  const out: Record<string, string> = {};
  for (const a of (m[1] ?? "").matchAll(/([A-Za-z_]+)\s*=\s*"([^"]*)"/g)) {
    out[(a[1] ?? "").toLowerCase()] = a[2] ?? "";
  }
  return out;
}

export class StandInItems {
  readonly #world = owned();
  readonly #plugins: Plugin[] = [];
  readonly #readFile: (path: string) => Bytes | undefined;
  #unique = 0;

  /** `readFile` gives a file of the stand-in's store by full path, for installing plugins. */
  constructor(readFile: (path: string) => Bytes | undefined) {
    this.#readFile = readFile;
  }

  #owner(id: string | null): Owned | undefined {
    return id === null ? this.#world : this.#plugins.find((p) => p.id === id)?.owned;
  }

  #find(o: Owned, type: Kind, name: string): [string, Stored] | undefined {
    const key = name.toLowerCase();
    const s = o.items[type];
    const direct = s.get(key);
    return direct !== undefined ? [key, direct] : [...s].find(([, v]) => v["name"] === name);
  }

  /** Checks and converts edited fields as the engine does. */
  #fields(type: Kind, fields: ItemFields): Stored | string {
    const d = DEFAULTS[type];
    const out: Stored = {};
    for (const [k, v] of Object.entries(fields)) {
      if (!(k in d)) return `A ${type} has no field ${k}.`;
      const want = typeof d[k];
      if (want === "string") {
        if (!(v instanceof Uint8Array)) return `${k} must be text.`;
        out[k] = dec(v);
      } else if (want === "boolean") {
        if (typeof v === "boolean") out[k] = v;
        else if (v === 0 || v === 1) out[k] = v === 1;
        else return `${k} must be true or false.`;
      } else {
        if (typeof v !== "number" || !Number.isFinite(v)) return `${k} must be a number.`;
        out[k] = v;
      }
    }
    return out;
  }

  /** The result code the stand-in's checks give for a complete item, or 0. */
  #check(type: Kind, item: Stored): number {
    if (type === "timer") {
      const every =
        (Number(item["every_hour"]) * 60 + Number(item["every_minute"])) * 60 +
        Number(item["every_second"]);
      return item["at_time"] !== true && every <= 0 ? 30022 : 0;
    }
    if (item["match"] === "") return type === "trigger" ? 30007 : 30012;
    if (Number(item["sequence"]) < 0 || Number(item["sequence"]) > 10000) return 30027;
    if (Number(item["send_to"]) < 0 || Number(item["send_to"]) > 14) return 30028;
    if (item["regexp"] === true) {
      try {
        new RegExp(String(item["match"]));
      } catch {
        return 30021;
      }
    }
    return 0;
  }

  /** Adds an item to the world's store directly (for the stand-in's own world). */
  seed(
    owner: string | null,
    type: ItemType,
    fields: Record<string, string | number | boolean>,
  ): void {
    const o = this.#owner(owner);
    if (o === undefined) return;
    if (type === "variable") {
      o.variables.set(String(fields["name"]), String(fields["contents"] ?? ""));
      return;
    }
    const item = { ...DEFAULTS[type], ...fields };
    const label = String(item["name"]);
    o.items[type].set(label === "" ? `*${type}${++this.#unique}` : label.toLowerCase(), item);
  }

  /** The plugins loaded now: each one's file (a full path) and name. */
  loadedPlugins(): { readonly file: string; readonly name: string }[] {
    return this.#plugins.map((p) => ({ file: p.file, name: String(p.header["name"]) }));
  }

  /** Installs a plugin from a file without a request (for the stand-in's own world). */
  seedPlugin(file: string): void {
    this.#install(file);
  }

  #install(path: string): Answer {
    const data = this.#readFile(path);
    if (data === undefined) return notFound(`There is no plugin file ${path}.`);
    const text = dec(data);
    const a = pluginAttributes(text);
    const fail = (why: string): Answer => ({
      error: {
        code: "rejected",
        message: `The plugin was not loaded: ${because(30031)} (${path}, line 1: ${why}).`,
        load: {
          file: enc(path),
          failure: { file: enc(path), line: 1, type: enc("Cannot load"), message: enc(why) },
          warnings: [],
        },
      },
    });
    if (a === null) return fail("there is no <plugin> element; is this a plugin file?");
    const id = (a["id"] ?? "").toLowerCase();
    if (!/^[0-9a-f]{24}$/.test(id)) {
      return fail(`the plugin id "${a["id"] ?? ""}" is not 24 hex digits`);
    }
    if ((a["name"] ?? "") === "") return fail("the plugin has no name");
    if (this.#plugins.some((p) => p.id === id)) {
      return fail(`a plugin with id ${id} is installed already`);
    }
    const description =
      /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i.exec(text)?.[1] ?? "";
    const p: Plugin = {
      id,
      file: path,
      enabled: true,
      owned: owned(),
      header: {
        id,
        name: a["name"] ?? "",
        author: a["author"] ?? "",
        purpose: a["purpose"] ?? "",
        description: description.trim(),
        version: Number(a["version"] ?? 0) || 0,
        requires: Number(a["requires"] ?? 0) || 0,
        date_written: a["date_written"] ?? "",
        date_modified: a["date_modified"] ?? "",
        sequence: Number(a["sequence"] ?? 5000) || 5000,
        save_state: /^(y|yes|1|true)$/i.test(a["save_state"] ?? ""),
        source: path,
      },
    };
    // Its triggers: each `<trigger match="...">` with a send, enough to show a plugin's list.
    for (const t of text.matchAll(/<trigger\b([^>]*)>/gi)) {
      const ta: Record<string, string> = {};
      for (const m of (t[1] ?? "").matchAll(/([A-Za-z_]+)\s*=\s*"([^"]*)"/g)) {
        ta[(m[1] ?? "").toLowerCase()] = m[2] ?? "";
      }
      const item: Stored = {
        ...DEFAULTS.trigger,
        match: ta["match"] ?? "",
        name: ta["name"] ?? "",
      };
      if (ta["group"] !== undefined) item["group"] = ta["group"];
      if (ta["sequence"] !== undefined) item["sequence"] = Number(ta["sequence"]);
      p.owned.items.trigger.set(
        item["name"] === "" ? `*trigger${++this.#unique}` : String(item["name"]).toLowerCase(),
        item,
      );
    }
    this.#plugins.push(p);
    return { ok: { plugin: this.#info(p), warnings: [] } };
  }

  #info(p: Plugin): PluginInfo {
    return {
      id: p.id,
      name: enc(String(p.header["name"])),
      enabled: p.enabled,
      language: enc("lua"),
      file: enc(p.file),
      header: toFields(p.header),
    };
  }

  /** The answer to an item or plugin request, or null for any other request. */
  answer(r: RequestOf<RequestOp>): Answer | null {
    switch (r.op) {
      case "listItems": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        if (r.type === "variable") return { ok: { names: [...o.variables.keys()].map(enc) } };
        const all = [...o.items[r.type]];
        if (r.type !== "timer") {
          all.sort(
            ([, a], [, b]) =>
              Number(a["sequence"]) - Number(b["sequence"]) ||
              (String(a["match"]) < String(b["match"]) ? -1 : 1),
          );
        }
        return { ok: { names: all.map(([k]) => enc(k)) } };
      }
      case "getItem": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        const name = dec(r.name);
        if (r.type === "variable") {
          const v = o.variables.get(name);
          return v === undefined
            ? notFound(`There is no variable ${name}.`)
            : { ok: { item: { name: r.name, contents: enc(v) } } };
        }
        const found = this.#find(o, r.type, name);
        return found === undefined
          ? notFound(`There is no ${r.type} ${name}.`)
          : { ok: { item: toFields(found[1]) } };
      }
      case "addItem": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        if (r.type === "variable") {
          const name = r.fields["name"];
          const contents = r.fields["contents"] ?? new Uint8Array(0);
          if (!(name instanceof Uint8Array) || !(contents instanceof Uint8Array)) {
            return rejected("A variable is a name and its contents, both text.");
          }
          const n = dec(name);
          if (!LABEL.test(n)) return rejected(`${n} cannot be a variable's name.`);
          if (o.variables.has(n)) return rejected(`There is a variable ${n} already.`);
          o.variables.set(n, dec(contents));
          return { ok: { item: { name, contents } } };
        }
        const f = this.#fields(r.type, r.fields);
        if (typeof f === "string") return rejected(f);
        const item = { ...DEFAULTS[r.type], ...f };
        const label = String(item["name"]).trim();
        if (label !== "" && !LABEL.test(label)) {
          return rejected(`The ${r.type} was not added: ${because(30008)}.`);
        }
        if (label !== "" && o.items[r.type].has(label.toLowerCase())) {
          const code = r.type === "trigger" ? 30006 : r.type === "alias" ? 30011 : 30018;
          return rejected(`The ${r.type} was not added: ${because(code)}.`);
        }
        const code = this.#check(r.type, item);
        if (code !== 0) return rejected(`The ${r.type} was not added: ${because(code)}.`);
        o.items[r.type].set(
          label === "" ? `*${r.type}${++this.#unique}` : label.toLowerCase(),
          item,
        );
        return { ok: { item: toFields(item) } };
      }
      case "updateItem": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        const name = dec(r.name);
        if (r.type === "variable") {
          if (!o.variables.has(name)) return notFound(`There is no variable ${name}.`);
          const c = r.fields["contents"];
          if (!(c instanceof Uint8Array) || Object.keys(r.fields).some((k) => k !== "contents")) {
            return rejected("Only a variable's contents can be changed.");
          }
          o.variables.set(name, dec(c));
          return { ok: { item: { name: r.name, contents: c } } };
        }
        const found = this.#find(o, r.type, name);
        if (found === undefined) return notFound(`There is no ${r.type} ${name}.`);
        const f = this.#fields(r.type, r.fields);
        if (typeof f === "string") return rejected(f);
        const next = { ...found[1], ...f };
        const code = this.#check(r.type, next);
        if (code !== 0) return rejected(`The ${r.type} ${name} was not changed: ${because(code)}.`);
        // A label may be given, changed or cleared; the item is filed under it.
        const label = String(next["name"]).trim();
        if (label !== "" && !LABEL.test(label)) {
          return rejected(`The ${r.type} ${name} was not changed: ${because(30008)}.`);
        }
        const key = label === "" ? found[0] : label.toLowerCase();
        if (key !== found[0] && o.items[r.type].has(key)) {
          return rejected(
            `The ${r.type} ${name} was not changed: there is one of that label already.`,
          );
        }
        o.items[r.type].delete(found[0]);
        o.items[r.type].set(key, next);
        return { ok: { item: toFields(next) } };
      }
      case "deleteItem": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        const name = dec(r.name);
        if (r.type === "variable") {
          return o.variables.delete(name) ? { ok: {} } : notFound(`There is no variable ${name}.`);
        }
        const found = this.#find(o, r.type, name);
        if (found === undefined) return notFound(`There is no ${r.type} ${name}.`);
        o.items[r.type].delete(found[0]);
        return { ok: {} };
      }
      case "enableItem": {
        const o = this.#owner(r.owner);
        if (o === undefined) return notFound(`There is no plugin ${r.owner}.`);
        const found = this.#find(o, r.type, dec(r.name));
        if (found === undefined) return notFound(`There is no ${r.type} ${dec(r.name)}.`);
        found[1]["enabled"] = r.enabled;
        return { ok: { item: toFields(found[1]) } };
      }
      case "listPlugins":
        return {
          ok: {
            plugins: this.#plugins.map((p) => ({
              id: p.id,
              name: enc(String(p.header["name"])),
              enabled: p.enabled,
              language: enc("lua"),
            })),
            notLoaded: [],
            worldWarnings: null,
          },
        };
      case "getPlugin": {
        const p = this.#plugins.find((x) => x.id === r.id);
        return p === undefined
          ? notFound(`There is no plugin ${r.id}.`)
          : { ok: { plugin: this.#info(p) } };
      }
      case "installPlugin": {
        const path = dec(r.file);
        return this.#install(/^[A-Za-z]:\\/.test(path) ? path : `C:\\MUSHclient\\${path}`);
      }
      case "removePlugin": {
        const i = this.#plugins.findIndex((p) => p.id === r.id);
        if (i < 0) return notFound(`There is no plugin ${r.id}.`);
        this.#plugins.splice(i, 1);
        return { ok: {} };
      }
      case "enablePlugin": {
        const p = this.#plugins.find((x) => x.id === r.id);
        if (p === undefined) return notFound(`There is no plugin ${r.id}.`);
        p.enabled = r.enabled;
        return { ok: { plugin: this.#info(p) } };
      }
      case "reloadPlugin": {
        const i = this.#plugins.findIndex((p) => p.id === r.id);
        const p = this.#plugins[i];
        if (p === undefined) return notFound(`There is no plugin ${r.id}.`);
        this.#plugins.splice(i, 1);
        return this.#install(p.file);
      }
      case "apiCoverage":
        return {
          ok: {
            missing: [
              { name: "AddMapperComment", calls: 2 },
              { name: "Activate", calls: 1 },
            ],
            byOwner: [{ owner: null, name: enc(""), missing: [{ name: "Activate", calls: 1 }] }],
          },
        };
      default:
        return null;
    }
  }
}
