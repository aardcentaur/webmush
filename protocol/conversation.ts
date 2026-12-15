// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Recorded conversations: a scripted exchange between
// the page and the engine, written as JSON, that either side's tests can play
// against the real other side. This file defines the format, turns the JSON
// into real values, and checks a conversation against the message types and
// the protocol's ordering rules at run time. The conversations themselves are
// in protocol/conversations/.
//
// The JSON format (`format: "webmush-conversation"`):
//
//   {
//     "format": "webmush-conversation",
//     "protocol": 1,                 the PROTOCOL_VERSION it was written for
//     "name": "ask-answered",
//     "covers": "what it shows",
//     "steps": [ ... ]               in order
//   }
//
// Each step is one of:
//
//   { "from": "page" | "engine", "send": <message> }
//       a message, exactly as posted. Add "foreign": true for a message that
//       is deliberately not one of this protocol's (an unknown kind, another
//       version): the receiver must ignore and log it, or report a mismatch.
//   { "from": "page", "answer": { "ask": <id>, "status": "answered" |
//       "cancelled" | "stopped", "value": <answer> } }
//       the page writes an answer into the shared answer window and
//       wakes the worker; "value" only when answered. Pieces and their
//       acknowledgements are implied; the engine's `askAck` messages, if
//       any, are written as ordinary steps.
//   { "from": "page", "stop": { "run": <id>, "disable": <boolean> } }
//       the page sets the stop signal for that run, with its detail (stop
//       only, or stop and disable what started the run; stop.ts).
//   { "wait": { "ms": <n> } }
//       the scripted side waits that long before its next step (for
//       example while the other side is busy).
//
// Any step may also have "note": a sentence for the reader.
//
// Values JSON cannot hold are written as one-key objects:
//
//   { "$bytes": "text" }     a Uint8Array; each character is one byte
//                            (U+0000 to U+00FF), so any bytes can be written
//                            with \u escapes
//   { "$shared": <n> }       a new SharedArrayBuffer of n bytes

import type { AnswerValue, AskKind, AskStatus } from "./ask.ts";
import { ASK_KINDS, isAnswerValue } from "./ask.ts";
import { PROTOCOL_VERSION } from "./envelope.ts";
import type { EngineToPage, PageToEngine, Sender } from "./messages.ts";
import { checkMessage } from "./messages.ts";
import * as s from "./schema.ts";

/** One step of a conversation, after `reviveConversation`. */
export type Step =
  | {
      readonly from: Sender;
      readonly send: EngineToPage | PageToEngine | Record<string, unknown>;
      readonly foreign?: true;
      readonly note?: string;
    }
  | {
      readonly from: "page";
      readonly answer: {
        readonly ask: number;
        readonly status: AskStatus;
        readonly value?: AnswerValue;
      };
      readonly note?: string;
    }
  | {
      readonly from: "page";
      readonly stop: { readonly run: number; readonly disable: boolean };
      readonly note?: string;
    }
  | { readonly wait: { readonly ms: number }; readonly note?: string };

/** A conversation, after `reviveConversation`. */
export interface Conversation {
  readonly format: "webmush-conversation";
  readonly protocol: number;
  readonly name: string;
  readonly covers: string;
  readonly steps: readonly Step[];
}

/** Turns the JSON stand-ins (`$bytes`, `$shared`) into real values, everywhere in a value. */
export function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === "$bytes" && typeof record["$bytes"] === "string") {
    return latin1(record["$bytes"]);
  }
  if (keys.length === 1 && keys[0] === "$shared" && Number.isInteger(record["$shared"])) {
    return new SharedArrayBuffer(record["$shared"] as number);
  }
  return Object.fromEntries(keys.map((k) => [k, revive(record[k])]));
}

function latin1(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // A character above U+00FF is not a byte; it is reported by the check
    // below (`$bytes` must hold bytes), so keep the low byte here.
    out[i] = code & 0xff;
  }
  return out;
}

function badBytes(value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => badBytes(v, `${path}[${i}]`));
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const b = record["$bytes"];
  if (Object.keys(record).length === 1 && typeof b === "string") {
    return [...b].some((c) => c.charCodeAt(0) > 0xff)
      ? [`${path}: $bytes holds a character above U+00FF`]
      : [];
  }
  return Object.entries(record).flatMap(([k, v]) => badBytes(v, `${path}.${k}`));
}

/** The JSON as parsed, revived. Check it with `checkConversation` first. */
export function reviveConversation(json: unknown): Conversation {
  return revive(json) as Conversation;
}

const stepSchema = s.union(
  s.object({
    from: s.oneOf("page", "engine"),
    send: s.custom("a message", (v): v is unknown => typeof v === "object" && v !== null),
    foreign: s.optional(s.literal(true)),
    note: s.optional(s.string),
  }),
  s.object({
    from: s.literal("page"),
    answer: s.object({
      ask: s.integer,
      status: s.oneOf("answered", "cancelled", "stopped"),
      value: s.optional(s.custom("an answer value", isAnswerValue)),
    }),
    note: s.optional(s.string),
  }),
  s.object({
    from: s.literal("page"),
    stop: s.object({ run: s.integer, disable: s.boolean }),
    note: s.optional(s.string),
  }),
  s.object({ wait: s.object({ ms: s.number }), note: s.optional(s.string) }),
);

const conversationSchema = s.object({
  format: s.literal("webmush-conversation"),
  protocol: s.literal(PROTOCOL_VERSION),
  name: s.string,
  covers: s.string,
  steps: s.array(s.custom("a step", (_v): _v is unknown => true)),
});

/**
 * Checks a conversation as parsed from JSON (before or after reviving).
 * Returns the problems, each naming its step; empty means it is valid.
 *
 * Besides every message's type, it checks the protocol's rules for
 * order: the page starts with `start`; request ids are unique
 * and each request gets exactly one reply with its op, "restarted"
 * only for requests pending at a restart, and every request pending at a
 * restart gets it; one ask at a time, nothing from the engine while it waits
 * but `paused`, and only `askAck` between an answer and `resumed`, whose
 * status matches; an answer's value fits its kind (ASK_KINDS);
 * line ids rise, a finished or dropped line is not opened again, and a line's
 * runs cover its text exactly.
 */
export function checkConversation(json: unknown): string[] {
  const value = revive(json);
  const head = s.check(conversationSchema, value);
  if (head.length > 0) return [...badBytes(json, "$"), ...head];
  const steps = (value as { steps: unknown[] }).steps;
  const rawSteps = (json as { steps: unknown[] }).steps;
  const out: string[] = [];
  const state = new Sequence();
  steps.forEach((step, i) => {
    const at = `step ${i + 1}`;
    const shape = [...badBytes(rawSteps[i], at), ...s.check(stepSchema, step, at)];
    if (shape.length > 0) {
      out.push(...shape);
      return;
    }
    out.push(...state.take(step as Step, i === 0).map((p) => `${at}: ${p}`));
  });
  out.push(...state.finish());
  return out;
}

/** Follows the order rules through a conversation. */
class Sequence {
  #started = false;
  #requests = new Map<number, { op: string; replied: boolean; atRestart: boolean }>();
  #asks = new Map<number, AskKind>();
  #waiting: { id: number; answered: AskStatus | null } | null = null;
  #lastLine = -Infinity;
  #closedLines = new Set<number>();

  take(step: Step, first: boolean): string[] {
    if ("wait" in step) return [];
    if ("stop" in step) return step.stop.run > 0 ? [] : ["a stop names run 0 (nothing running)"];
    if ("answer" in step) return this.#answer(step.answer);
    if (step.foreign === true) {
      const problems = checkMessage(step.from, step.send);
      return problems.length > 0
        ? []
        : ["marked foreign, but it is a valid message of this protocol"];
    }
    const problems = checkMessage(step.from, step.send);
    if (problems.length > 0) return problems;
    return step.from === "page"
      ? this.#fromPage(step.send as PageToEngine, first)
      : this.#fromEngine(step.send as EngineToPage);
  }

  finish(): string[] {
    const out: string[] = [];
    for (const [id, r] of this.#requests) {
      if (!r.replied) out.push(`end: request ${id} (${r.op}) never got its reply`);
    }
    if (this.#waiting !== null) out.push(`end: ask ${this.#waiting.id} never ended`);
    return out;
  }

  #fromPage(m: PageToEngine, first: boolean): string[] {
    const out: string[] = [];
    if (m.kind === "start") {
      if (this.#started) out.push("a second start");
      this.#started = true;
    } else if (!this.#started && first) {
      out.push("the page's first message must be start");
    }
    if (m.kind === "request") {
      if (this.#requests.has(m.id)) out.push(`request id ${m.id} used twice`);
      this.#requests.set(m.id, { op: m.request.op, replied: false, atRestart: false });
    }
    return out;
  }

  #fromEngine(m: EngineToPage): string[] {
    const out: string[] = [];
    const w = this.#waiting;
    if (w !== null) {
      if (w.answered === null && m.kind !== "paused") {
        out.push(`the engine sent ${m.kind} while asleep in ask ${w.id}`);
      }
      if (w.answered !== null && m.kind !== "askAck" && m.kind !== "resumed") {
        out.push(`the engine sent ${m.kind} before resuming from ask ${w.id}`);
      }
    }
    switch (m.kind) {
      case "ask":
        if (w !== null) out.push(`ask ${m.id} while ask ${w.id} is open (one at a time)`);
        if (this.#asks.has(m.id)) out.push(`ask id ${m.id} used twice`);
        this.#asks.set(m.id, m.request.type);
        this.#waiting = { id: m.id, answered: null };
        break;
      case "paused":
        if (w === null || w.id !== m.ask) out.push(`paused for ${m.ask}, which is not waiting`);
        break;
      case "askAck":
        if (w === null || w.id !== m.ask || w.answered === null) {
          out.push(`askAck for ${m.ask}, which is not being answered`);
        }
        break;
      case "resumed":
        if (w === null || w.id !== m.ask || w.answered === null) {
          out.push(`resumed from ${m.ask}, which was not answered`);
        } else if (w.answered !== m.status) {
          out.push(`resumed with ${m.status}, but the page wrote ${w.answered}`);
        }
        this.#waiting = null;
        break;
      case "reply": {
        const r = this.#requests.get(m.id);
        if (r === undefined) out.push(`reply ${m.id} to no request`);
        else if (r.replied) out.push(`second reply to request ${m.id}`);
        else if (r.op !== m.op) out.push(`reply ${m.id} is for ${m.op}, the request was ${r.op}`);
        else if (m.outcome === "restarted" && !r.atRestart) {
          out.push(`reply ${m.id} says restarted, but no restart was under way`);
        }
        if (r !== undefined) r.replied = true;
        break;
      }
      case "engineRestarting":
        for (const r of this.#requests.values()) if (!r.replied) r.atRestart = true;
        break;
      case "engineRestarted":
        for (const [id, r] of this.#requests) {
          if (r.atRestart && !r.replied) {
            out.push(`request ${id} was pending at the restart and was not answered "restarted"`);
          }
        }
        break;
      case "lines":
        for (const c of m.changes) {
          if (c.op !== "open" && c.op !== "finish") continue;
          const id = c.line.id;
          const covered = c.line.runs.reduce((n, r) => n + r.length, 0);
          if (covered !== c.line.text.length) {
            out.push(`line ${id}: runs cover ${covered} bytes of ${c.line.text.length}`);
          }
          if (this.#closedLines.has(id)) out.push(`line ${id} was already finished or dropped`);
          else if (id < this.#lastLine) out.push(`line ${id} after line ${this.#lastLine}`);
          this.#lastLine = Math.max(this.#lastLine, id);
          if (c.op === "finish") this.#closedLines.add(id);
        }
        for (const c of m.changes) if (c.op === "drop") this.#closedLines.add(c.id);
        break;
      default:
        break;
    }
    return out;
  }

  #answer(a: { ask: number; status: AskStatus; value?: AnswerValue }): string[] {
    const w = this.#waiting;
    if (w === null || w.id !== a.ask || w.answered !== null) {
      return [`an answer to ask ${a.ask}, which is not waiting`];
    }
    w.answered = a.status;
    const kind = this.#asks.get(a.ask);
    if (a.status !== "answered") {
      return a.value === undefined ? [] : [`a ${a.status} answer carries a value`];
    }
    if (a.value === undefined) return ["an answered ask without a value"];
    if (kind === undefined) return [];
    return s.check(ASK_KINDS[kind].answer, a.value, "$.answer.value");
  }
}
