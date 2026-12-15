// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The lists of triggers, aliases, timers and variables, without the DOM:
// each item as a row with MUSHclient's columns, sorting by a column (by
// sequence first, as MUSHclient does), filtering by text and by group, and
// the requests that read and change them. A change to the world's own items
// is followed by saving the world; a plugin's items are shown but not
// changed here, because nothing would keep the change (the plugin's file is
// not rewritten, and the world file does not hold them).

import type { Encoding } from "../protocol/envelope.ts";
import type {
  ItemFields,
  ItemType,
  Owner,
  PatternError,
  ReplyMessage,
} from "../protocol/requests.ts";
import type { RequestClient } from "./requests.ts";
import { replyProblem } from "./requests.ts";
import { byteString, decodeBytes } from "./text.ts";

export interface ItemRow {
  /** The engine's name for the item, as `listItems` gave it: requests name it by this. */
  readonly name: Uint8Array;
  /** The same as a string, for identity. */
  readonly id: string;
  readonly label: string;
  /** Trigger or alias: what it matches; timer: when it fires; variable: its contents. */
  readonly what: string;
  /** Timers: "Every" or "At". */
  readonly type: string;
  readonly send: string;
  readonly sequence: number | null;
  readonly group: string;
  /** Null for variables, which are not enabled or disabled. */
  readonly enabled: boolean | null;
  readonly fields: ItemFields;
}

export interface Column {
  readonly key: SortKey;
  readonly title: string;
}

export type SortKey = "what" | "type" | "sequence" | "send" | "label" | "group" | "enabled";

/** MUSHclient's list columns for each kind, then whether it is enabled. */
export const COLUMNS: Readonly<Record<ItemType, readonly Column[]>> = {
  trigger: [
    { key: "what", title: "Trigger" },
    { key: "sequence", title: "Seq" },
    { key: "send", title: "Send" },
    { key: "label", title: "Label" },
    { key: "group", title: "Group" },
    { key: "enabled", title: "Enabled" },
  ],
  alias: [
    { key: "what", title: "Alias" },
    { key: "sequence", title: "Seq" },
    { key: "send", title: "Send" },
    { key: "label", title: "Label" },
    { key: "group", title: "Group" },
    { key: "enabled", title: "Enabled" },
  ],
  timer: [
    { key: "type", title: "Type" },
    { key: "what", title: "When" },
    { key: "send", title: "Send" },
    { key: "label", title: "Label" },
    { key: "group", title: "Group" },
    { key: "enabled", title: "Enabled" },
  ],
  variable: [
    { key: "label", title: "Name" },
    { key: "what", title: "Contents" },
  ],
};

const n = (v: unknown): number => (typeof v === "number" ? v : typeof v === "boolean" ? +v : 0);
const pad = (x: number): string => String(Math.floor(x)).padStart(2, "0");

/** A time as MUSHclient's timer list shows it: hours, minutes and seconds (with any fraction). */
export function timeText(h: number, m: number, s: number): string {
  const hundredths = Math.floor(s * 100 + 1e-6);
  const whole = Math.floor(hundredths / 100);
  const frac = hundredths % 100;
  return `${pad(h)}:${pad(m)}:${pad(whole)}${frac > 0 ? `.${String(frac).padStart(2, "0")}` : ""}`;
}

/** An item's row. */
export function itemRow(
  type: ItemType,
  name: Uint8Array,
  f: ItemFields,
  encoding: Encoding,
): ItemRow {
  const t = (k: string): string => {
    const v = f[k];
    return v instanceof Uint8Array ? decodeBytes(v, encoding) : "";
  };
  const base = { name, id: byteString(name), fields: f };
  if (type === "variable") {
    return {
      ...base,
      label: t("name") || decodeBytes(name, encoding),
      what: t("contents"),
      type: "",
      send: "",
      sequence: null,
      group: "",
      enabled: null,
    };
  }
  const at = f["at_time"] === true || f["at_time"] === 1;
  const when =
    type !== "timer"
      ? t("match")
      : at
        ? timeText(n(f["at_hour"]), n(f["at_minute"]), n(f["at_second"]))
        : timeText(n(f["every_hour"]), n(f["every_minute"]), n(f["every_second"]));
  return {
    ...base,
    label: t("name"),
    what: when,
    type: type === "timer" ? (at ? "At" : "Every") : "",
    send: t("send"),
    sequence: type === "timer" ? null : n(f["sequence"]),
    group: t("group"),
    enabled: f["enabled"] === true || f["enabled"] === 1,
  };
}

export interface ListView {
  readonly sort: SortKey;
  readonly reverse: boolean;
  readonly text: string;
  /** "" for every group; NO_GROUP for items without one. */
  readonly group: string;
}

/** The group filter's value for items that have no group. */
export const NO_GROUP = "\u0000none";

export const DEFAULT_VIEW: ListView = { sort: "sequence", reverse: false, text: "", group: "" };

const fold = (s: string): string => s.toLocaleLowerCase();

function compareBy(key: SortKey, a: ItemRow, b: ItemRow): number {
  switch (key) {
    case "sequence":
      return (a.sequence ?? 0) - (b.sequence ?? 0);
    case "enabled":
      return Number(b.enabled) - Number(a.enabled);
    default:
      return fold(a[key]).localeCompare(fold(b[key]));
  }
}

/**
 * The rows the list shows: those that pass the filters, sorted by the
 * chosen column, then (as MUSHclient breaks ties) by sequence and what
 * they match.
 */
export function visibleRows(rows: readonly ItemRow[], view: ListView): ItemRow[] {
  const text = fold(view.text.trim());
  const shown = rows.filter((r) => {
    if (view.group === NO_GROUP ? r.group !== "" : view.group !== "" && r.group !== view.group) {
      return false;
    }
    if (text === "") return true;
    const script = r.fields["script"];
    const hay = [
      r.what,
      r.send,
      r.label,
      r.group,
      script instanceof Uint8Array ? byteString(script) : "",
    ];
    return hay.some((h) => fold(h).includes(text));
  });
  return shown.sort((a, b) => {
    const first = compareBy(view.sort, a, b);
    const c = first !== 0 ? first : compareBy("sequence", a, b) || compareBy("what", a, b);
    return view.reverse ? -c : c;
  });
}

/** The groups the rows use, sorted, for the group filter. */
export function groupsOf(rows: readonly ItemRow[]): string[] {
  return [...new Set(rows.map((r) => r.group).filter((g) => g !== ""))].sort((a, b) =>
    fold(a).localeCompare(fold(b)),
  );
}

/** Clicking a column: sort by it, or reverse when it already sorts by it. */
export function sortBy(view: ListView, key: SortKey): ListView {
  return { ...view, sort: key, reverse: view.sort === key ? !view.reverse : false };
}

// ---------------------------------------------------------------------------
// Requests

/** Why a request failed, for the player: the engine's own sentence. */
function why(reply: Parameters<typeof replyProblem>[0]): string {
  return replyProblem(reply) ?? "";
}

/** A reason as a sentence: the engine's reasons end with a full stop, the page's own may not. */
export function sentence(text: string): string {
  const t = text.trim();
  return t === "" || /[.!?]$/.test(t) ? t : `${t}.`;
}

/** Every item of one kind and owner, as rows, or why they could not be read. */
export async function loadRows(
  client: RequestClient,
  type: ItemType,
  owner: Owner,
  encoding: Encoding,
): Promise<{ readonly rows: ItemRow[] } | { readonly problem: string }> {
  const list = await client.request<"listItems">({ op: "listItems", type, owner });
  if (list.outcome !== "ok") return { problem: why(list) };
  const replies = await Promise.all(
    list.result.names.map((name) =>
      client.request<"getItem">({ op: "getItem", type, owner, name }),
    ),
  );
  const rows: ItemRow[] = [];
  replies.forEach((r, i) => {
    const name = list.result.names[i];
    // An item deleted between the two requests is simply left out.
    if (name !== undefined && r.outcome === "ok") {
      rows.push(itemRow(type, name, r.result.item, encoding));
    }
  });
  return { rows };
}

/** What the page needs to change items: the requests, and saving the world after. */
export interface ItemChanger {
  readonly requests: RequestClient;
  /** Saves the world; false when it could not (the page says so in its notices). */
  saveWorld(): Promise<boolean>;
}

export type ChangeOutcome =
  | { readonly ok: true; readonly item: ItemFields | null; readonly saved: boolean }
  | {
      readonly ok: false;
      readonly problem: string;
      /** A pattern PCRE refused: its message and where it stopped. */
      readonly pattern?: PatternError;
    };

/** A refused change, with PCRE's words when the pattern was refused. */
function refusedChange(reply: ReplyMessage): ChangeOutcome {
  const pattern = reply.outcome === "error" ? reply.error.pattern : undefined;
  return { ok: false, problem: why(reply), ...(pattern === undefined ? {} : { pattern }) };
}

async function saved(c: ItemChanger, owner: Owner): Promise<boolean> {
  return owner === null ? await c.saveWorld() : true;
}

/** Adds an item, or changes one (`name` is the engine's name for it), then saves the world. */
export async function storeItem(
  c: ItemChanger,
  type: ItemType,
  owner: Owner,
  name: Uint8Array | null,
  fields: ItemFields,
): Promise<ChangeOutcome> {
  const reply =
    name === null
      ? await c.requests.request<"addItem">({ op: "addItem", type, owner, fields })
      : await c.requests.request<"updateItem">({ op: "updateItem", type, owner, name, fields });
  if (reply.outcome !== "ok") return refusedChange(reply);
  return { ok: true, item: reply.result.item, saved: await saved(c, owner) };
}

/** Deletes an item, then saves the world. */
export async function removeItem(
  c: ItemChanger,
  type: ItemType,
  owner: Owner,
  name: Uint8Array,
): Promise<ChangeOutcome> {
  const reply = await c.requests.request<"deleteItem">({ op: "deleteItem", type, owner, name });
  if (reply.outcome !== "ok") return { ok: false, problem: why(reply) };
  return { ok: true, item: null, saved: await saved(c, owner) };
}

/** Enables or disables a trigger, alias or timer, then saves the world. */
export async function switchItem(
  c: ItemChanger,
  type: Exclude<ItemType, "variable">,
  owner: Owner,
  name: Uint8Array,
  enabled: boolean,
): Promise<ChangeOutcome> {
  const reply = await c.requests.request<"enableItem">({
    op: "enableItem",
    type,
    owner,
    name,
    enabled,
  });
  if (reply.outcome !== "ok") return { ok: false, problem: why(reply) };
  return { ok: true, item: reply.result.item, saved: await saved(c, owner) };
}

/** The question asked before deleting, naming the item. */
export function deleteItemQuestion(type: ItemType, row: ItemRow): string {
  const what =
    type === "variable" || row.label !== ""
      ? `“${row.label}”`
      : type === "timer"
        ? `firing ${row.type.toLowerCase()} ${row.what}`
        : `matching “${row.what}”`;
  return `Delete the ${type} ${what}? This cannot be undone.`;
}
