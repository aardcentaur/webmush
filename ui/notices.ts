// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notices the page shows beside the output, as rules: which ones stay
// until the player dismisses them and which go by themselves, which are
// one notice counted rather than many lines, which belong together as one
// notice, and what the area shows when folded to one line. A player in the
// middle of a fight must not lose room or attention to old messages, so the
// area holds only what is still worth reading, a repeat is a count, related
// notices are one, and every notice can be dismissed.
//
// Lifetimes, by kind:
// - stays until dismissed: script errors, a trigger's pattern hitting its
//   limit, an item the engine disabled after it failed, storage nearly full,
//   a saved password dropped, plugins that did not load, the world file's
//   warnings, a save that failed;
// - goes by itself after `PASSING_MS`: what the player cannot see otherwise
//   (a script stopped, an item disabled because it was stopped, the world
//   saved from the menu, "No script is running", a menu command the browser or the
//   page refused, such as a clipboard the browser would not give). The last few that went are kept as
//   past notices, shown in the opened list.
// Every notice also goes to the debug log, where it stays.
//
// Groups: the plugins that did not load as a world opened are one notice
// ("3 plugins did not load"), one part per plugin file; a plugin that fails
// again (a script loading it again, or the world opening again) replaces its
// part, and one the player already dismissed stays quiet unless the reason
// changed or the world opens again. Script errors are one
// notice per plugin (or the world's own scripts), one part per error (the
// same item and message), each part counting its repeats; a script error the
// player dismissed stays quiet for the rest of the world's session.

import type { Encoding } from "../protocol/envelope.ts";
import type { Notice, ScriptSource } from "../protocol/session.ts";
import { decodeBytes } from "./text.ts";
import { missingText } from "./missing.ts";
import { describeNotice, describeSource } from "./words.ts";

/** How long a notice that goes by itself stays, in milliseconds. */
export const PASSING_MS = 8000;
/** How many notices that went by themselves are kept to be seen again. */
export const PAST_KEPT = 5;
/** How many notices are kept at most; the oldest go first. */
export const NOTICES_KEPT = 100;
/** How many parts a group keeps at most; the oldest go first. */
export const PARTS_KEPT = 50;

export type NoticeKind =
  Notice["notice"] | "saveFailed" | "saved" | "noScript" | "cannotStop" | "commandRefused";

/** Notices that belong together: their key, and the group's headline for its parts. */
export interface NoticeGroup {
  readonly key: string;
  /** The headline when the group has more than one part. */
  readonly title: (parts: readonly NoticePart[]) => string;
}

/** What the page or the engine has to say. */
export interface NoticeInput {
  readonly kind: NoticeKind;
  /** One short sentence: what the folded area shows. */
  readonly text: string;
  /** The rest, shown when the area is opened (a message, a traceback, a loader's report). */
  readonly detail: string | null;
  /** The same key is the same notice, counted when it comes again; null for never merged. */
  readonly key: string | null;
  /** Stays until dismissed (true) or goes by itself (false). */
  readonly lasting: boolean;
  /** The notice it joins as one part, or none. */
  readonly group?: NoticeGroup;
  /** A short name for the part in its group's headline (a plugin file's name). */
  readonly name?: string;
  /** What makes it fail the same way again, however the file's path was spelled. */
  readonly reason?: string;
  /** For a plugin that did not load: the files it asked for and did not get, one to a line. */
  readonly missing?: string | null;
}

/** One thing a notice says; a notice that is not a group has one. */
export interface NoticePart {
  readonly key: string | null;
  readonly name: string;
  readonly text: string;
  readonly detail: string | null;
  /** The files a plugin asked for and did not get, one to a line, or null. */
  readonly missing: string | null;
  /** How many times it came. */
  readonly count: number;
  readonly at: number;
}

/** What a notice offers besides dismissing it: the World panel's Plugins page. */
export type NoticeAction = "plugins" | "worldWarnings";

/** A notice as the area shows it. */
export interface ShownNotice {
  readonly id: number;
  readonly kind: NoticeKind;
  /** The headline: a single part's text, or the group's title. */
  readonly text: string;
  /** A single part's detail; a group's parts each have their own. */
  readonly detail: string | null;
  /** A single part's missing files (see `NoticePart.missing`). */
  readonly missing: string | null;
  /** How many times a single part came; for a group, how many parts it has. */
  readonly count: number;
  readonly parts: readonly NoticePart[];
  readonly lasting: boolean;
  readonly action: NoticeAction | null;
  /** When it last came (the page's clock). */
  readonly at: number;
  /** When it goes by itself, or null for one that stays. */
  readonly expires: number | null;
}

interface Entry {
  id: number;
  kind: NoticeKind;
  /** The group's key, or the single part's key. */
  key: string | null;
  group: NoticeGroup | null;
  parts: NoticePart[];
  lasting: boolean;
  at: number;
}

const sourceKey = (s: ScriptSource): string =>
  JSON.stringify([s.plugin?.id ?? null, s.item.type, Array.from(s.item.name)]);

/** A plugin file's name without its folders. */
export const baseName = (file: string): string => file.split(/[\\/]/).pop() ?? file;

/**
 * The same file however its path was spelled: MUSHclient's paths ignore
 * case, and a script's `LoadPlugin` names a file from the client's folder
 * where a world file's include names it in full.
 */
export const fileKey = (file: string): string =>
  file
    .replace(/\//g, "\\")
    .toLowerCase()
    .replace(/^[a-z]:\\mushclient\\/, "");

const PLUGINS_GROUP: NoticeGroup = {
  key: "pluginNotLoaded",
  title: (parts) => `${parts.length} plugins did not load: ${parts.map((p) => p.name).join(", ")}.`,
};

/** An engine's notice as the area takes it. */
export function noticeFromEngine(n: Notice, encoding: Encoding): NoticeInput {
  const { text, detail } = describeNotice(n, encoding);
  switch (n.notice) {
    case "scriptError": {
      // The folded line names only where the error was; the message and its
      // traceback, often many lines, wait for the opened list.
      const where = describeSource(n.source, encoding);
      const message = decodeBytes(n.message, encoding);
      const owner =
        n.source.plugin === null
          ? "the world's scripts"
          : `plugin “${decodeBytes(n.source.plugin.name, encoding)}”`;
      return {
        kind: n.notice,
        text: `Script error in ${where}.`,
        detail:
          n.traceback === null ? message : `${message}\n${decodeBytes(n.traceback, encoding)}`,
        key: `scriptError:${sourceKey(n.source)}:${Array.from(n.message).join(",")}`,
        lasting: true,
        group: {
          key: `scriptErrors:${n.source.plugin?.id ?? ""}`,
          title: (parts) => `${parts.length} script errors in ${owner}.`,
        },
      };
    }
    case "stopped":
      return { kind: n.notice, text, detail, key: null, lasting: false };
    case "disabled":
      // Disabled after the player's own stop: a confirmation. After the engine failed: news.
      return { kind: n.notice, text, detail, key: null, lasting: n.because === "module-died" };
    case "regexLimit":
      return {
        kind: n.notice,
        text,
        detail,
        key: `regexLimit:${sourceKey(n.source)}`,
        lasting: true,
      };
    case "storageNearlyFull":
      return { kind: n.notice, text, detail, key: "storageNearlyFull", lasting: true };
    case "passwordDropped":
      return { kind: n.notice, text, detail, key: null, lasting: true };
    case "pluginNotLoaded": {
      const file = decodeBytes(n.report.file, "windows-1252");
      const f = n.report.failure;
      const reason = [...n.report.warnings, ...(f === null ? [] : [f])]
        .map(
          (m) => `${m.line} ${decodeBytes(m.type, encoding)} ${decodeBytes(m.message, encoding)}`,
        )
        .join("\n");
      return {
        reason,
        kind: n.notice,
        text,
        detail,
        key: `pluginNotLoaded:${fileKey(file)}`,
        lasting: true,
        group: PLUGINS_GROUP,
        name: baseName(file),
        missing: missingText(n.report.missing),
      };
    }
    case "worldWarnings":
      return { kind: n.notice, text, detail, key: "worldWarnings", lasting: true };
  }
}

/**
 * The notices of a session: those showing, the few that went by themselves,
 * and what the player dismissed that stays quiet when it comes again (each
 * still goes to the debug log). Times are the page's clock.
 */
export class NoticeBoard {
  #entries: Entry[] = [];
  #past: ShownNotice[] = [];
  /** Script errors the player dismissed. */
  #muted = new Set<string>();
  /** Plugin load failures of this opening, by part key, with what each said. */
  #failed = new Map<string, string>();
  #next = 1;
  /** How many notices stayed quiet because the player had dismissed them. */
  quieted = 0;

  /** Adds a notice; false when it stays quiet. */
  add(input: NoticeInput, now: number): boolean {
    const partKey = input.key;
    const part: NoticePart = {
      key: partKey,
      name: input.name ?? input.text,
      text: input.text,
      detail: input.detail,
      missing: input.missing ?? null,
      count: 1,
      at: now,
    };
    const entryKey = input.group?.key ?? partKey;
    const i = entryKey === null ? -1 : this.#entries.findIndex((e) => e.key === entryKey);
    const was = this.#entries[i];
    const showing = was?.parts.find((p) => p.key !== null && p.key === partKey);
    let before: string | undefined;
    if (input.kind === "pluginNotLoaded" && partKey !== null) {
      const said = input.reason ?? `${input.text}\n${input.detail ?? ""}`;
      before = this.#failed.get(partKey);
      this.#failed.set(partKey, said);
      before = before === said ? said : undefined;
    }
    if (partKey !== null && showing === undefined) {
      // A script error dismissed, or a plugin failing again in the same
      // opening for the same reason after its notice was dismissed.
      if (this.#muted.has(partKey) || before !== undefined) {
        this.quieted++;
        return false;
      }
    }
    if (was === undefined) {
      this.#entries.push({
        id: this.#next++,
        kind: input.kind,
        key: entryKey,
        group: input.group ?? null,
        parts: [part],
        lasting: input.lasting,
        at: now,
      });
      if (this.#entries.length > NOTICES_KEPT) this.#entries.splice(0, 1);
      return true;
    }
    this.#entries.splice(i, 1);
    if (showing === undefined) {
      was.parts = [...was.parts, part].slice(-PARTS_KEPT);
    } else {
      // A plugin's failure replaces what it said before; anything else is counted.
      const count = input.kind === "pluginNotLoaded" ? showing.count : showing.count + 1;
      was.parts = [...was.parts.filter((p) => p !== showing), { ...part, count }];
    }
    was.at = now;
    was.lasting = was.lasting || input.lasting;
    this.#entries.push(was);
    return true;
  }

  /** The notices showing, oldest first. */
  get shown(): readonly ShownNotice[] {
    return this.#entries.map(shownOf);
  }

  /** The last few notices that went by themselves, oldest first. */
  get past(): readonly ShownNotice[] {
    return this.#past;
  }

  /** The player dismissed one notice. */
  dismiss(id: number): void {
    const i = this.#entries.findIndex((e) => e.id === id);
    const e = this.#entries[i];
    if (e === undefined) return;
    this.#entries.splice(i, 1);
    this.#mute(e);
  }

  /** The player cleared them all. */
  dismissAll(): void {
    for (const e of this.#entries) this.#mute(e);
    this.#entries = [];
  }

  #mute(e: Entry): void {
    if (e.kind !== "scriptError") return;
    for (const p of e.parts) if (p.key !== null) this.#muted.add(p.key);
  }

  /** Notices that go by themselves and are due go to the past ones; true if any went. */
  expire(now: number): boolean {
    const due = this.#entries.filter((e) => !e.lasting && e.at + PASSING_MS <= now);
    if (due.length === 0) return false;
    this.#entries = this.#entries.filter((e) => !due.includes(e));
    this.#past = [...this.#past, ...due.map(shownOf)].slice(-PAST_KEPT);
    return true;
  }

  /** When the next notice goes by itself, or null. */
  nextExpiry(): number | null {
    let next: number | null = null;
    for (const e of this.#entries) {
      if (e.lasting) continue;
      const at = e.at + PASSING_MS;
      if (next === null || at < next) next = at;
    }
    return next;
  }

  /**
   * A world is opening: a new load attempt. A plugin that fails again is
   * told again (replacing its part if its notice is still showing), and
   * script errors the player dismissed may speak again. Notices still
   * showing stay: the engine does not always repeat what it said.
   */
  worldOpening(): void {
    this.#muted.clear();
    this.#failed.clear();
  }
}

function shownOf(e: Entry): ShownNotice {
  const only = e.parts.length === 1 ? e.parts[0] : undefined;
  return {
    id: e.id,
    kind: e.kind,
    text:
      only !== undefined || e.group === null
        ? ((only ?? e.parts[0])?.text ?? "")
        : e.group.title(e.parts),
    detail: only?.detail ?? null,
    missing: only?.missing ?? null,
    count: only?.count ?? e.parts.length,
    parts: e.parts,
    lasting: e.lasting,
    action:
      e.kind === "pluginNotLoaded"
        ? "plugins"
        : e.kind === "worldWarnings"
          ? "worldWarnings"
          : null,
    at: e.at,
    expires: e.lasting ? null : e.at + PASSING_MS,
  };
}

/** A count in words: "3 times" for a repeat, "" for once. */
export function timesText(count: number): string {
  return count < 2 ? "" : `${count.toLocaleString("en")} times`;
}

/** The folded line's count for a notice: a single part's repeats, or "" for a group. */
export function noticeTimes(n: ShownNotice): string {
  return n.parts.length === 1 ? timesText(n.count) : "";
}

/** The label of what a notice offers, or null. */
export function actionLabel(action: NoticeAction | null): string | null {
  if (action === "plugins") return "Show why";
  if (action === "worldWarnings") return "Show them";
  return null;
}

/** What the folded area shows: the newest notice and how many more there are; null for nothing. */
export function folded(
  shown: readonly ShownNotice[],
): { readonly newest: ShownNotice; readonly more: number; readonly moreText: string } | null {
  const newest = shown[shown.length - 1];
  if (newest === undefined) return null;
  const more = shown.length - 1;
  return { newest, more, moreText: more === 0 ? "" : `and ${more.toLocaleString("en")} more` };
}

/**
 * How a message line's sentence ends: "working" (an action under way, replaced
 * by its result), "done" (a confirmation: it goes by itself after a short
 * time), "problem" (something failed or only partly worked: it stays until
 * closed).
 */
export type MessageTone = "working" | "done" | "problem";

/** How long a message line's sentence stays, in milliseconds; null for until closed. */
export function messageLifetime(tone: MessageTone): number | null {
  return tone === "done" ? PASSING_MS : null;
}

/** The tone of a change's result: a refusal, or a change that could not be saved, is a problem. */
export function outcomeTone(ok: boolean, saved: boolean): MessageTone {
  return ok && saved ? "done" : "problem";
}

/**
 * What a message line says after the player changed something they can see
 * (an item added, edited, deleted, enabled): nothing when it was made and the
 * world saved, since the change itself shows; the refusal in its words; or
 * that the world could not be saved, which nothing else on the page shows.
 * `what` names the change ("Enabled “x”").
 */
export function changeMessage(
  what: string,
  o:
    | { readonly ok: true; readonly saved: boolean }
    | {
        readonly ok: false;
        readonly problem: string;
      },
): { readonly text: string; readonly tone: MessageTone } | null {
  if (!o.ok) return { text: o.problem, tone: "problem" };
  if (o.saved) return null;
  return { text: `${what}, but the world could not be saved (see the notices).`, tone: "problem" };
}
