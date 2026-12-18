// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The functions that wait for the player (lua_utils.cpp: msgbox, umsgbox,
// inputbox, editbox, listbox, choose, multilistbox, fontpicker, filepicker,
// directorypicker; PickColour; GetClipboard). Each checks its arguments as
// MUSHclient does, builds the request protocol/ask.ts defines for its kind,
// asks the page through the session's asker (which blocks the engine until
// the answer comes) and turns the answer into what MUSHclient's function
// returns for it. Cancel is not an empty string: it is what MUSHclient
// returns when its dialog is dismissed (usually nil).
//
// Without an asker (the page is not cross-origin isolated) each raises a
// Lua error at once. When the player stops the script while it waits, or
// had already asked for a stop before the dialog would be shown, the call
// raises "stopped" and the run ends as stopped: a script that catches the
// error can call no more world functions, and the run is still reported as
// stopped (with "stop and disable" honoured) when it then finishes.

import type { LuaTable, LuaValue } from "../../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import type { PageAnswer } from "../../api/script.ts";
import type { AnswerValue, AskRequest, Choice, InputboxExtra } from "../../../protocol/ask.ts";
import { bytes, luaNumberText, text } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import { markStopping } from "../script-host.ts";
import { ctx, done, lstr, num, raise, type Registry, str } from "./common.ts";

/** Why a function that must wait cannot, in a page without shared memory. */
export function cannotWait(name: string): string {
  return (
    `${name} cannot wait for the player: this page is not cross-origin isolated, ` +
    "so dialogs from scripts are not available"
  );
}

/** Asks the page for the calling owner. A string is a Lua error to raise; a stop ends the run. */
function ask(c: WorldContext, request: AskRequest): PageAnswer | { readonly raise: string } {
  const { s, owner } = ctx(c);
  if (s.asker === null) return { raise: cannotWait(c.name) };
  const plugin = owner === null ? undefined : s.core.model.plugin(owner);
  const answer = s.asker.ask(request, {
    plugin: plugin === undefined ? null : { id: plugin.id, name: bytes(plugin.header.name) },
  });
  return answer;
}

/**
 * The answer, or what ends the call: a raise (no asker), or a stop. On a
 * stop the run is asked to stop and marked as stopping (script-host.ts),
 * and the call raises "stopped". The mark is what makes the run end as
 * stopped even if the script catches the error and finishes.
 */
export function waited(
  c: WorldContext,
  request: AskRequest,
  then: (a: PageAnswer & { status: "answered" | "cancelled" }) => WorldReturn,
): WorldReturn {
  // A stop asked for since the last poll (pressed just after the previous
  // dialog's answer was complete, say) ends the call rather than showing
  // another dialog the player would have to dismiss.
  if (c.host.stopDetail() !== null) {
    markStopping(c.host);
    return raise("stopped");
  }
  const a = ask(c, request);
  if ("raise" in a) return raise(a.raise);
  if (a.status === "stopped") {
    // The page set the stop signal (with its detail) before answering; ask
    // again only if it did not, keeping what the page asked for.
    if (c.host.stopDetail() === null) c.host.requestStop();
    markStopping(c.host);
    return raise("stopped");
  }
  return then(a);
}

/** A Lua value's `lua_isstring` (a string or a number). */
const isStringish = (v: LuaValue | undefined): boolean =>
  v instanceof Uint8Array || typeof v === "number";

/** `lua_tostring` of a string or number. */
const toText = (v: LuaValue): string =>
  v instanceof Uint8Array ? text(v) : typeof v === "number" ? luaNumberText(v) : "";

/** A table argument's pairs in Lua's `next` order: the array part, then the rest. */
function pairsOf(t: LuaTable): (readonly [LuaValue, LuaValue])[] {
  return [...t.array.map((v, i) => [i + 1, v] as const), ...t.keyed];
}

export const isTable = (v: WorldArg): v is LuaTable =>
  v !== null && typeof v === "object" && !(v instanceof Uint8Array) && v.kind === "table";

export function field(t: LuaTable, name: string): LuaValue | undefined {
  for (const [k, v] of t.keyed) if (k instanceof Uint8Array && text(k) === name) return v;
  return undefined;
}

// ------------------------------------------------------------------ msgbox

const BOX_TYPES = ["ok", "abortretryignore", "okcancel", "retrycancel", "yesno", "yesnocancel"];

function msgbox(utf8: boolean) {
  return done((c, a) => {
    const message = str(a[0]);
    const title = str(a[1]);
    const type = str(a[2]);
    const icon = str(a[3]);
    const def = Math.trunc(num(a[4]));
    if (message.length > 1000) return raise("msgbox message too long (max 1000 characters)");
    if (title.length > 100) return raise("msgbox title too long (max 100 characters)");
    if (!BOX_TYPES.includes(type)) return raise("msgbox type unknown");
    const iconKind = ({ "?": "question", "!": "warning", i: "information", ".": "stop" } as const)[
      (icon[0] ?? "").toLowerCase() as "?" | "!" | "i" | "."
    ];
    if (iconKind === undefined) return raise("msgbox icon unknown");
    if (def !== 1 && def !== 2 && def !== 3) {
      return raise("msgbox default button must be 1, 2 or 3");
    }
    return waited(
      c,
      {
        type: "msgbox",
        message: bytes(message),
        title: bytes(title),
        buttons: type as "ok",
        icon: iconKind,
        defaultButton: def,
        utf8,
      },
      (answer) => {
        if (answer.status === "answered") return answer.value as Uint8Array;
        // Dismissed: Windows' result for a box closed without a button (IDOK for
        // a box with only OK, IDCANCEL where there is a Cancel button); a box with
        // neither cannot be dismissed on Windows, and MUSHclient names any other
        // result "other".
        return lstr(type === "ok" ? "ok" : type.endsWith("cancel") ? "cancel" : "other");
      },
    );
  });
}

// ------------------------------------------------------------------ inputbox, editbox

function inputbox(kind: "inputbox" | "editbox") {
  return done((c, a) => {
    const message = str(a[0]);
    const title = str(a[1]);
    const def = str(a[2]);
    const font = str(a[3]);
    const size = Math.trunc(num(a[4]));
    const extra: { -readonly [K in keyof InputboxExtra]: InputboxExtra[K] } = {
      boxWidth: 0,
      boxHeight: 0,
      promptWidth: 0,
      promptHeight: 0,
      replyWidth: 0,
      replyHeight: 0,
      maxLength: 0,
      readOnly: false,
      okLabel: new Uint8Array(),
      cancelLabel: new Uint8Array(),
      okWidth: 0,
      cancelWidth: 0,
      noDefault: false,
    };
    let validate = false;
    const t = a[5];
    if (isTable(t)) {
      const int = (name: string): number | WorldReturn => {
        const v = field(t, name);
        if (v === undefined || v === null) return 0;
        if (typeof v === "number") return Math.trunc(v);
        if (
          v instanceof Uint8Array &&
          Number.isFinite(Number(text(v).trim())) &&
          text(v).trim() !== ""
        ) {
          return Math.trunc(Number(text(v).trim()));
        }
        return raise(`bad argument #-1 to '${kind}' (number expected, got ${typeOf(v)})`);
      };
      const boolean = (name: string): boolean | WorldReturn => {
        const v = field(t, name);
        if (v === undefined || v === null) return false;
        if (typeof v === "boolean") return v;
        if (typeof v === "number") return v !== 0;
        return raise(`bad argument #-1 to '${kind}' (number expected, got ${typeOf(v)})`);
      };
      const string = (name: string): Uint8Array | WorldReturn => {
        const v = field(t, name);
        if (v === undefined || v === null) return new Uint8Array();
        if (isStringish(v)) return bytes(toText(v));
        return raise(`bad argument #-1 to '${kind}' (string expected, got ${typeOf(v)})`);
      };
      const ints: [keyof InputboxExtra, string][] = [
        ["boxWidth", "box_width"],
        ["boxHeight", "box_height"],
        ["promptWidth", "prompt_width"],
        ["promptHeight", "prompt_height"],
        ["replyWidth", "reply_width"],
        ["replyHeight", "reply_height"],
        ["maxLength", "max_length"],
      ];
      for (const [k, n] of ints) {
        const v = int(n);
        if (typeof v !== "number") return v;
        (extra as Record<string, unknown>)[k] = v;
      }
      const ro = boolean("read_only");
      if (typeof ro !== "boolean") return ro;
      extra.readOnly = ro;
      const ok = string("ok_button");
      if (!(ok instanceof Uint8Array)) return ok;
      extra.okLabel = ok;
      const cancel = string("cancel_button");
      if (!(cancel instanceof Uint8Array)) return cancel;
      extra.cancelLabel = cancel;
      const okw = int("ok_button_width");
      if (typeof okw !== "number") return okw;
      extra.okWidth = okw;
      const cw = int("cancel_button_width");
      if (typeof cw !== "number") return cw;
      extra.cancelWidth = cw;
      const nd = boolean("no_default");
      if (typeof nd !== "boolean") return nd;
      extra.noDefault = nd;
      const v = field(t, "validate");
      if (v !== undefined && v !== null) {
        const isFunction =
          typeof v === "object" &&
          !(v instanceof Uint8Array) &&
          v.kind === "placeholder" &&
          v.what === "function";
        if (!isFunction) {
          return raise(`${kind} argument #6 value for 'validate' must be a function`);
        }
        validate = true;
      }
    }
    if (message.length > 1000) return raise(`${kind} message too long (max 1000 characters)`);
    if (title.length > 100) return raise(`${kind} title too long (max 100 characters)`);
    return waited(
      c,
      {
        type: kind,
        message: bytes(message),
        title: bytes(title),
        default: bytes(def),
        font: bytes(font),
        fontSize: size,
        extra,
        validate,
      },
      (answer) => (answer.status === "answered" ? (answer.value as Uint8Array) : null),
    );
  });
}

function typeOf(v: LuaValue): string {
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "lightuserdata" ? "userdata" : v.what;
}

// ------------------------------------------------------------------ listbox, choose, multilistbox

/** The choices of a table, as `gen_choose` reads them; a string is an error to raise. */
function choicesOf(t: WorldArg): { choices: Choice[]; keys: LuaValue[] } | string {
  if (!isTable(t)) return "must have table of choices as 3rd argument";
  const choices: Choice[] = [];
  const keys: LuaValue[] = [];
  for (const [k, v] of pairsOf(t)) {
    if (!isStringish(k)) return "table must have string or number keys";
    if (!isStringish(v)) return "table must have string or number values";
    choices.push({ key: k as Uint8Array | number, value: bytes(toText(v)) });
    keys.push(k);
  }
  return { choices, keys };
}

const sameKey = (a: LuaValue, b: LuaValue): boolean =>
  typeof a === "number"
    ? a === b
    : a instanceof Uint8Array && b instanceof Uint8Array && text(a) === text(b);

function chooser(kind: "listbox" | "choose") {
  return done((c, a) => {
    const message = str(a[0]);
    const title = str(a[1]);
    const def = a[3];
    const haveDefault = c.argumentCount >= 4 && def !== null && def !== undefined;
    if (haveDefault && !(typeof def === "number" || def instanceof Uint8Array)) {
      return raise("default key must be string or number");
    }
    const shown = message.replace(/&/g, "&&");
    if (shown.length > 1000) return raise("message too long (max 1000 characters)");
    if (title.length > 100) return raise("title too long (max 100 characters)");
    const got = choicesOf(a[2]);
    if (typeof got === "string") return raise(got);
    let index: number | null = null;
    if (haveDefault) {
      got.keys.forEach((k, i) => {
        if (sameKey(def as LuaValue, k)) index = i;
      });
    }
    return waited(
      c,
      {
        type: kind,
        message: bytes(message),
        title: bytes(title),
        choices: got.choices,
        default: index,
      },
      (answer) => {
        if (answer.status !== "answered") return null;
        const i = answer.value;
        if (typeof i !== "number") return null;
        return got.keys[i] ?? null;
      },
    );
  });
}

const multilistbox = done((c, a) => {
  const message = str(a[0]);
  const title = str(a[1]);
  const defaults = a[3];
  const haveDefaults = c.argumentCount >= 4 && defaults !== null && defaults !== undefined;
  if (haveDefaults && !isTable(defaults)) return raise("defaults must be a table, or nil");
  const shown = message.replace(/&/g, "&&");
  if (shown.length > 1000) return raise("message too long (max 1000 characters)");
  if (title.length > 100) return raise("title too long (max 100 characters)");
  const got = choicesOf(a[2]);
  if (typeof got === "string") return raise(got);
  const chosen: number[] = [];
  if (haveDefaults && isTable(defaults)) {
    const d = pairsOf(defaults);
    got.keys.forEach((k, i) => {
      const hit = d.find(([dk]) => sameKey(k, dk));
      if (hit !== undefined && hit[1] !== null && hit[1] !== false) chosen.push(i);
    });
  }
  return waited(
    c,
    {
      type: "multilistbox",
      message: bytes(message),
      title: bytes(title),
      choices: got.choices,
      defaults: chosen,
    },
    (answer) => {
      if (answer.status !== "answered") return null;
      const t = answer.value;
      const picked = isTable(t as WorldArg) ? (t as LuaTable).array : [];
      // set<int> order: indexes ascending, each once
      const indexes = [...new Set(picked.filter((x): x is number => typeof x === "number"))].sort(
        (x, y) => x - y,
      );
      const keyed: (readonly [LuaValue, LuaValue])[] = [];
      for (const i of indexes) {
        const k = got.keys[i];
        if (k !== undefined) keyed.push([k, true]);
      }
      return { kind: "table", array: [], keyed };
    },
  );
});

// ------------------------------------------------------------------ pickers

const fontpicker = done((c, a) =>
  waited(
    c,
    {
      type: "font",
      name: bytes(str(a[0])),
      size: Math.trunc(num(a[1])),
      colour: Math.trunc(num(a[2])),
    },
    (answer) => (answer.status === "answered" ? (answer.value as LuaValue) : null),
  ),
);

const filepicker = done((c, a) => {
  const t = a[3];
  const filters: { suffix: Uint8Array; description: Uint8Array }[] = [];
  if (c.argumentCount >= 4 && t !== null && t !== undefined) {
    if (!isTable(t)) return raise("argument 4 must be a table of filters, or nil");
    for (const [k, v] of pairsOf(t)) {
      if (!(k instanceof Uint8Array) || !(v instanceof Uint8Array)) {
        return raise("table of filters must be suffix/description pair");
      }
      filters.push({ suffix: k, description: v });
    }
  }
  return waited(
    c,
    {
      type: "file",
      title: bytes(str(a[0])),
      defaultName: bytes(str(a[1])),
      defaultExtension: bytes(str(a[2])),
      filters,
      save: a[4] === true,
    },
    (answer) => (answer.status === "answered" ? (answer.value as Uint8Array) : null),
  );
});

const directorypicker = done((c, a) =>
  waited(c, { type: "folder", title: bytes(str(a[0])), defaultName: bytes(str(a[1])) }, (answer) =>
    answer.status === "answered" ? (answer.value as Uint8Array) : null,
  ),
);

const pickColour = done((c, a) => {
  const suggested = Math.trunc(num(a[0]));
  return waited(c, { type: "colour", suggested: suggested === -1 ? null : suggested }, (answer) =>
    answer.status === "answered" ? (answer.value as number) : -1,
  );
});

const getClipboard = done((c) =>
  waited(c, { type: "clipboard" }, (answer) =>
    // A clipboard the browser would not give is empty to the script, as
    // MUSHclient's GetClipboard gives an empty string when it holds no text.
    answer.status === "answered" ? (answer.value as Uint8Array) : lstr(""),
  ),
);

/** For tests: whether a session has a page to ask. */
export function canAsk(s: ScriptSession): boolean {
  return s.asker !== null;
}

/** The answer kinds, re-exported for the adapter. */
export type { AnswerValue };

export const ASK_FUNCTIONS: Registry = {
  "utils.msgbox": msgbox(false),
  "utils.umsgbox": msgbox(true),
  "utils.inputbox": inputbox("inputbox"),
  "utils.editbox": inputbox("editbox"),
  "utils.listbox": chooser("listbox"),
  "utils.choose": chooser("choose"),
  "utils.multilistbox": multilistbox,
  "utils.fontpicker": fontpicker,
  "utils.filepicker": filepicker,
  "utils.directorypicker": directorypicker,
  "world.PickColour": pickColour,
  "world.GetClipboard": getClipboard,
};
