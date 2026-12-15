// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The shared configuration form as rules without the DOM: how a page's
// fields are laid out (MUSHclient's group boxes, one inside another where
// its page nests them, and the controls that share a line), and what each
// field shows (a control with the engine's value or the player's edit,
// disabled with its reason, or an error line in its place). Most pages save
// each field as the player finishes with it: what a field sends, when, and
// what it refuses, the values typed and not yet saved, and the order of
// sends. A page holding script waits for its Save button: its edits are
// kept across pages until saved or discarded. The switches above the item
// lists are saved at once. dom-configform.ts draws it.

import type { Encoding } from "../protocol/envelope.ts";
import type { ItemFields } from "../protocol/requests.ts";
import {
  type ConfigField,
  type ConfigValue,
  fieldChanges,
  type FieldEdits,
  fieldName,
  missingOptions,
  readField,
} from "./configfields.ts";
import {
  type ConfigPage,
  type ConfigPageId,
  pageChanges,
  pageFields,
  valueGetter,
  type ValueOf,
} from "./configpages.ts";

// ---------------------------------------------------------------------------
// Layout

/** A group box with what it holds, or one line of controls. */
export type FormBlock =
  | { readonly kind: "group"; readonly name: string; readonly blocks: FormBlock[] }
  | { readonly kind: "row"; readonly fields: ConfigField[] };

/**
 * The page's fields as MUSHclient's page lays them out: each group box
 * where its first control comes (inside its parent group where the page
 * nests it), controls outside any group at the top level, and a control
 * marked `inline` on the line of the control before it.
 */
export function formLayout(
  fields: readonly ConfigField[],
  parents: Readonly<Record<string, string>> = {},
): FormBlock[] {
  const top: FormBlock[] = [];
  const groups = new Map<string, FormBlock[]>();
  const blocksOf = (group: string): FormBlock[] => {
    if (group === "") return top;
    const known = groups.get(group);
    if (known !== undefined) return known;
    const blocks: FormBlock[] = [];
    groups.set(group, blocks);
    blocksOf(parents[group] ?? "").push({ kind: "group", name: group, blocks });
    return blocks;
  };
  for (const f of fields) {
    const blocks = blocksOf(f.group);
    const last = blocks[blocks.length - 1];
    if (f.inline === true && last !== undefined && last.kind === "row") last.fields.push(f);
    else blocks.push({ kind: "row", fields: [f] });
  }
  return top;
}

// ---------------------------------------------------------------------------
// What a field shows

export type FieldShow =
  | {
      readonly kind: "control";
      readonly field: ConfigField;
      readonly value: ConfigValue;
      /** Not live, or waiting on a flag that is not ticked. */
      readonly disabled: boolean;
      /** The player's edit differs from the engine's value. */
      readonly edited: boolean;
    }
  | { readonly kind: "error"; readonly field: ConfigField; readonly problem: string };

/** Whether two values of a control are the same. */
export function sameValue(a: ConfigValue, b: ConfigValue): boolean {
  if (typeof a === "object" && typeof b === "object") {
    return (
      a.name === b.name &&
      a.height === b.height &&
      a.weight === b.weight &&
      a.italic === b.italic &&
      a.charset === b.charset
    );
  }
  return a === b;
}

/**
 * What a field shows: an error line where the engine's result lacks one of
 * its options (readField's sentence), otherwise a control holding the
 * player's edit or the engine's value, disabled when the field is stored
 * or fixed, or while the flag it waits on is not ticked.
 */
export function showField(
  f: ConfigField,
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
  value: ValueOf,
): FieldShow {
  const read = readField(current, f, encoding);
  if (!read.ok) return { kind: "error", field: f, problem: read.problem };
  const missing = missingOptions(current, f);
  if (missing.length > 0) {
    // A fixed value shown for an option the engine lacks is still an error to report.
    const problem = `${fieldName(f)}: the engine did not give the option ${missing.join(", ")}.`;
    return { kind: "error", field: f, problem };
  }
  const edit = f.state === "live" ? edits[f.key] : undefined;
  const waiting = f.enabledWhen !== undefined && value(f.enabledWhen) !== true;
  return {
    kind: "control",
    field: f,
    value: edit ?? read.value,
    disabled: f.state !== "live" || waiting,
    edited: edit !== undefined && !sameValue(edit, read.value),
  };
}

// ---------------------------------------------------------------------------
// Unsaved edits

/**
 * The player's edits on every page that waits for its Save button, kept
 * while moving between pages until the page is saved or its edits discarded. An edit equal to the engine's
 * value is kept but does not count as a change.
 */
export class ConfigEdits {
  readonly #pages = new Map<ConfigPageId, Record<string, ConfigValue>>();

  /** A page's edits. */
  of(page: ConfigPageId): FieldEdits {
    return this.#pages.get(page) ?? {};
  }

  /** Sets one field's edit. */
  set(page: ConfigPageId, key: string, value: ConfigValue): void {
    const edits = this.#pages.get(page) ?? {};
    edits[key] = value;
    this.#pages.set(page, edits);
  }

  /** Sets several text fields at once (a button that fills them). */
  fill(page: ConfigPageId, fills: Readonly<Record<string, string>>): void {
    for (const [k, v] of Object.entries(fills)) this.set(page, k, v);
  }

  /** Forgets a page's edits (saved, or put back to the engine's values). */
  clear(page: ConfigPageId): void {
    this.#pages.delete(page);
  }

  /** Forgets every page's edits (the world closed, or the player discarded them all). */
  clearAll(): void {
    this.#pages.clear();
  }

  /** A copy of a page's edits, to put back when a dialog is cancelled. */
  snapshot(page: ConfigPageId): FieldEdits {
    return { ...this.of(page) };
  }

  /** Puts a page's edits back to a snapshot. */
  restore(page: ConfigPageId, snapshot: FieldEdits): void {
    if (Object.keys(snapshot).length === 0) this.#pages.delete(page);
    else this.#pages.set(page, { ...snapshot });
  }
}

/**
 * Whether a page has unsaved edits: an edit that differs from the engine's
 * value, or one that could not be sent as it stands (a number out of range).
 */
export function pageEdited(
  page: ConfigPage,
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): boolean {
  if (Object.keys(edits).length === 0) return false;
  const r = fieldChanges(pageFields(page), current, edits, encoding);
  return "problem" in r || Object.keys(r.changes).length > 0;
}

// ---------------------------------------------------------------------------
// Saving

export type SavePlan =
  | { readonly kind: "nothing" }
  | { readonly kind: "refused"; readonly problem: string }
  | { readonly kind: "send"; readonly changes: ItemFields };

/**
 * What Save does on a page that waits for its button: refuse with the
 * first sentence (each field's own checks, then the page's rule), do
 * nothing when nothing changed, or send only the options that changed.
 */
export function savePlan(
  page: ConfigPage,
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): SavePlan {
  const r = pageChanges(page, current, edits, encoding);
  if ("problem" in r) return { kind: "refused", problem: r.problem };
  if (Object.keys(r.changes).length === 0) return { kind: "nothing" };
  return { kind: "send", changes: r.changes };
}

// ---------------------------------------------------------------------------
// Saving as each field is finished with

/**
 * When a field's edit is sent on a page that saves as it goes: a flag, a
 * choice, a colour or a font the moment it changes; a number or text when
 * the player finishes with it (leaving the field, or Enter in a one-line
 * field), never on each key press.
 */
export function commitsOn(f: ConfigField): "change" | "finish" {
  return f.kind === "number" || f.kind === "text" || f.kind === "multiline" ? "finish" : "change";
}

/**
 * The page's rule for the values the form would hold with some edits, but
 * only when those edits bring the refusal: a world whose own values already
 * break the rule (a speed-walk prefix left blank by its file, say) still
 * takes edits to other fields.
 */
function ruleRefusal(
  page: ConfigPage,
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): string | null {
  if (page.check === undefined) return null;
  const fields = pageFields(page);
  const after = page.check(valueGetter(fields, current, edits, encoding));
  if (after === null) return null;
  const before = page.check(valueGetter(fields, current, {}, encoding));
  return after === before ? null : after;
}

export type FieldCommit =
  | { readonly kind: "nothing" }
  | { readonly kind: "invalid"; readonly problem: string }
  | { readonly kind: "send"; readonly changes: ItemFields };

/**
 * What finishing with some fields sends on a page that saves as it goes:
 * nothing when the values are what the engine holds; a sentence when one
 * is not allowed (the field's own check, then the page's rule, which may
 * name another field: speed walking needs its prefix); otherwise only the
 * options that changed. `edits` is one field's value, or the several a
 * button fills.
 */
export function fieldCommit(
  page: ConfigPage,
  edits: FieldEdits,
  current: ItemFields,
  encoding: Encoding,
): FieldCommit {
  const r = fieldChanges(pageFields(page), current, edits, encoding);
  if ("problem" in r) return { kind: "invalid", problem: r.problem };
  const refusal = ruleRefusal(page, current, edits, encoding);
  if (refusal !== null) return { kind: "invalid", problem: refusal };
  if (Object.keys(r.changes).length === 0) return { kind: "nothing" };
  return { kind: "send", changes: r.changes };
}

/** The page's standing warning for the engine's values (Logging's), or null. */
export function pageWarning(
  page: ConfigPage,
  current: ItemFields,
  encoding: Encoding,
): string | null {
  return page.warning?.(valueGetter(pageFields(page), current, {}, encoding)) ?? null;
}

/**
 * What a field shows while the player is in it or has typed a value not
 * yet saved: the typed value, kept over a fresh read of the engine's
 * options, and the sentence when it was not allowed. Put back to the
 * engine's value by Escape, a save, or the engine's refusal.
 */
export class FieldDrafts {
  readonly #drafts = new Map<
    string,
    { readonly value: ConfigValue; readonly problem: string | null }
  >();

  #id(page: ConfigPageId, key: string): string {
    return `${page}\u0000${key}`;
  }

  /** The player typed: the value is kept, any sentence with it. */
  typed(page: ConfigPageId, key: string, value: ConfigValue): void {
    const id = this.#id(page, key);
    this.#drafts.set(id, { value, problem: this.#drafts.get(id)?.problem ?? null });
  }

  /** A value that was not allowed: kept, with the sentence. */
  invalid(page: ConfigPageId, key: string, value: ConfigValue, problem: string): void {
    this.#drafts.set(this.#id(page, key), { value, problem });
  }

  /** The field shows the engine's value again. */
  drop(page: ConfigPageId, key: string): void {
    this.#drafts.delete(this.#id(page, key));
  }

  has(page: ConfigPageId, key: string): boolean {
    return this.#drafts.has(this.#id(page, key));
  }

  /** The value kept for a field, or undefined. */
  value(page: ConfigPageId, key: string): ConfigValue | undefined {
    return this.#drafts.get(this.#id(page, key))?.value;
  }

  problem(page: ConfigPageId, key: string): string | null {
    return this.#drafts.get(this.#id(page, key))?.problem ?? null;
  }

  /** A page's drafts as edits, for showing its fields. */
  of(page: ConfigPageId, keys: readonly string[]): FieldEdits {
    const out: Record<string, ConfigValue> = {};
    for (const k of keys) {
      const d = this.#drafts.get(this.#id(page, k));
      if (d !== undefined) out[k] = d.value;
    }
    return out;
  }

  /** Forgets every draft (the world closed). */
  clear(): void {
    this.#drafts.clear();
  }
}

/**
 * Sends one after another: each task starts only once the one before it
 * has its answer, so two quick edits cannot cross. A task that fails does
 * not stop the next.
 */
export class CommitQueue {
  #last: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#last.then(task, task);
    this.#last = next.catch(() => undefined);
    return next;
  }
}

/**
 * What saving a field did, in a few words for the live region: the engine's
 * refusal, or a world that could not be saved; null when it was saved, as
 * the field itself shows the new value.
 */
export function fieldSavedWords(
  f: ConfigField,
  o: { readonly problem: string | null; readonly saved: boolean },
): { readonly text: string; readonly ok: boolean } | null {
  const name = fieldName(f);
  if (o.problem !== null) return { text: `Not changed: ${o.problem}`, ok: false };
  return o.saved
    ? null
    : { text: `${name}: changed, but the world could not be saved (see the notices).`, ok: false };
}

/**
 * What a save did, in words: the engine's refusal in its words, or a world
 * that could not be saved; null when it was saved, which the page shows.
 */
export function savedWords(o: { readonly problem: string | null; readonly saved: boolean }): {
  readonly text: string;
  readonly ok: boolean;
} | null {
  if (o.problem !== null) return { text: `Not changed: ${o.problem}`, ok: false };
  if (o.saved) return null;
  return { text: "Changed, but the world could not be saved (see the notices).", ok: false };
}

/** The question before closing the panel with unsaved edits, naming the pages. */
export function closeQuestion(names: readonly string[]): string {
  const list =
    names.length <= 1
      ? names.join("")
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return (
    `${list} ${names.length === 1 ? "has" : "have"} changes that are not saved. ` +
    "Save them before closing?"
  );
}

// ---------------------------------------------------------------------------
// Switches saved at once

/**
 * The option a switch sends when ticked or unticked (the item lists' master
 * switches, the keypad switch): only when it differs from the engine's
 * value, never for a stored or fixed switch.
 */
export function switchChange(
  f: ConfigField,
  on: boolean,
  current: ItemFields,
  encoding: Encoding,
): ItemFields {
  const r = fieldChanges([f], current, { [f.key]: on }, encoding);
  return "changes" in r ? r.changes : {};
}

/**
 * What a switch saved at once did, in words: the refusal, or a world that
 * could not be saved; null when it was saved, as the tick shows.
 */
export function switchWords(
  f: ConfigField,
  on: boolean,
  o: { readonly problem: string | null; readonly saved: boolean },
): { readonly text: string; readonly ok: boolean } | null {
  const name = fieldName(f);
  if (o.problem !== null) return { text: `${name} was not changed: ${o.problem}`, ok: false };
  const done = `${name} ${on ? "ticked" : "unticked"}`;
  return o.saved
    ? null
    : { text: `${done}, but the world could not be saved (see the notices).`, ok: false };
}
