// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Text sent to the world line by line: MUSHclient's Edit > Paste to World
// and File > Send File (`SendToMushHelper`, doc.cpp). The page reads the text
// and asks the player to confirm; the engine sends it here:
//
// - the preamble, when not empty, as a line of its own;
// - each line (protocol/input.ts `splitLines`) with the line preamble before
//   it and the line postamble after it, sent as `SendMsg` sends (no alias,
//   no command stack; echoed when the settings say so; logged when the world
//   logs its input);
// - with commented softcode: leading spaces dropped, blank lines dropped,
//   `#` comments dropped when the first line starts with `#` (otherwise
//   anything from `@@` on), the lines joined into one until a line holding
//   only `-`, and what is left sent at the end;
// - after every `perLines` lines sent, a wait of `delay` milliseconds;
// - the postamble, when not empty, as a line of its own, also after a
//   cancel, as MUSHclient sends it after its progress dialog's Cancel.
//
// MUSHclient sleeps through its delays, holding its window; here each wait
// is a timer, and the world's other work goes on between the lines. The
// sending stops (without the postamble) when the connection closes, when the
// MUD turns echo off (a password is being asked for: nothing more is sent
// unseen), and when the world closes. The page hears how it goes in the
// `sendProgress` effect, at most every 100 lines while there is no wait.

import type { SendAction, SendProgressEffect, SendSource } from "../protocol/input.ts";
import { splitLines } from "../protocol/input.ts";
import type { ByteString } from "./api/model.ts";
import { text } from "./script/bytes.ts";

/** What the sender needs of the world's core. */
export interface SendCore {
  readonly connected: boolean;
  readonly facts: { readonly noEcho: boolean };
  readonly model: { readonly options: { on(name: string): boolean } };
  submit(task: { readonly kind: "page"; readonly run: () => void }): void;
  sendSpecial(
    text: ByteString,
    echo: boolean,
    queue: boolean,
    log: boolean,
    history: boolean,
  ): number;
}

export interface SenderDeps {
  post(effect: SendProgressEffect): void;
  /** Runs `run` after `ms` milliseconds; the result cancels it. */
  after(ms: number, run: () => void): { cancel(): void };
}

/** Lines sent in one task when there is no wait between them. */
const SLICE = 100;

/** One line to send, and how many of the counted lines are sent once it is. */
interface Step {
  readonly line: ByteString;
  readonly counted: number;
}

/**
 * The lines to send for a text, as `SendToMushHelper` builds them: each with
 * the count of the text's lines read once it goes (the progress dialog's
 * position), and whether it counts toward the delay.
 */
export function sendSteps(
  body: Uint8Array,
  settings: {
    readonly linePreamble: ByteString;
    readonly linePostamble: ByteString;
    readonly commentedSoftcode: boolean;
  },
): { readonly steps: Step[]; readonly total: number } {
  const lines = splitLines(body).map((l) => text(l));
  const wrap = (s: ByteString): ByteString => settings.linePreamble + s + settings.linePostamble;
  const steps: Step[] = [];
  if (!settings.commentedSoftcode) {
    lines.forEach((l, i) => steps.push({ line: wrap(l), counted: i + 1 }));
    return { steps, total: lines.length };
  }
  let softcode = "";
  let hashCommenting = false;
  let first = true;
  lines.forEach((raw, i) => {
    let str = raw.replace(/^[ \t\r\n\v\f]+/, "");
    if (str === "") return;
    if (first && str[0] === "#") hashCommenting = true;
    first = false;
    if (str === "-") {
      steps.push({ line: wrap(softcode), counted: i + 1 });
      softcode = "";
      return;
    }
    if (hashCommenting) {
      if (str[0] === "#") return;
    } else {
      const at = str.indexOf("@@");
      if (at !== -1) str = str.slice(0, at);
    }
    softcode += str.replace(/^[ \t\r\n\v\f]+/, "");
  });
  steps.push({ line: wrap(softcode), counted: lines.length });
  return { steps, total: lines.length };
}

interface Run {
  readonly core: SendCore;
  readonly source: SendSource;
  readonly steps: Step[];
  readonly total: number;
  readonly postamble: ByteString;
  readonly echo: boolean;
  readonly delay: number;
  readonly perLines: number;
  next: number;
  sinceWait: number;
  timer: { cancel(): void } | null;
}

/** The sending in progress for the open world (one at a time). */
export class WorldSender {
  readonly #deps: SenderDeps;
  #run: Run | null = null;

  constructor(deps: SenderDeps) {
    this.#deps = deps;
  }

  get busy(): boolean {
    return this.#run !== null;
  }

  /**
   * The page's `sendToWorld`. `alive` says whether `core` is still the open
   * world's; a closed world's core runs nothing more.
   */
  act(action: SendAction, core: SendCore | null, alive: (core: SendCore) => boolean): void {
    if (action.op === "cancel") {
      const run = this.#run;
      if (run === null) return;
      run.timer?.cancel();
      run.timer = null;
      if (!alive(run.core)) this.#end(run, "stopped", "The world closed.");
      else run.core.submit({ kind: "page", run: () => this.#finish(run, "cancelled", null) });
      return;
    }
    const progress = (state: SendProgressEffect["state"], reason: string | null): void =>
      this.#deps.post({
        effect: "sendProgress",
        source: action.source,
        state,
        sent: 0,
        total: 0,
        reason,
      });
    if (this.#run !== null) {
      progress("stopped", "Something is being sent to the world already.");
      return;
    }
    if (core === null) {
      progress("stopped", "No world is open.");
      return;
    }
    const s = action.settings;
    const { steps, total } = sendSteps(action.text, {
      linePreamble: text(s.linePreamble),
      linePostamble: text(s.linePostamble),
      commentedSoftcode: s.commentedSoftcode,
    });
    const run: Run = {
      core,
      source: action.source,
      steps,
      total,
      postamble: text(s.postamble),
      echo: s.echo,
      delay: Math.max(0, Math.min(100000, Math.trunc(s.delay))),
      perLines: Math.max(1, Math.min(100000, Math.trunc(s.perLines))),
      next: 0,
      sinceWait: 0,
      timer: null,
    };
    this.#run = run;
    const preamble = text(s.preamble);
    core.submit({
      kind: "page",
      run: () => {
        if (!this.#fit(run, alive)) return;
        if (preamble !== "") this.#send(run, preamble);
        this.#continue(run, alive);
      },
    });
  }

  /** Whether the sending can go on; when it cannot, it is ended with the reason. */
  #fit(run: Run, alive: (core: SendCore) => boolean): boolean {
    if (this.#run !== run) return false;
    if (!alive(run.core)) {
      this.#end(run, "stopped", "The world closed.");
      return false;
    }
    if (!run.core.connected) {
      this.#end(run, "stopped", "The world is not connected.");
      return false;
    }
    if (run.core.facts.noEcho) {
      this.#end(run, "stopped", "The MUD turned echo off (it is asking for a password).");
      return false;
    }
    return true;
  }

  #send(run: Run, line: ByteString): void {
    const log = run.core.model.options.on("log_input");
    run.core.sendSpecial(line, run.echo, false, log, false);
  }

  /** Sends lines until a wait is due or a slice is done, inside a core task. */
  #continue(run: Run, alive: (core: SendCore) => boolean): void {
    let sentHere = 0;
    while (run.next < run.steps.length) {
      if (!this.#fit(run, alive)) return;
      const step = run.steps[run.next]!;
      run.next++;
      this.#send(run, step.line);
      sentHere++;
      if (run.delay > 0 && ++run.sinceWait >= run.perLines) {
        run.sinceWait = 0;
        this.#progress(run, step.counted);
        this.#wait(run, alive);
        return;
      }
      if (sentHere >= SLICE) {
        this.#progress(run, step.counted);
        run.core.submit({ kind: "page", run: () => this.#continue(run, alive) });
        return;
      }
    }
    if (!this.#fit(run, alive)) return;
    this.#finish(run, "done", null);
  }

  #wait(run: Run, alive: (core: SendCore) => boolean): void {
    run.timer = this.#deps.after(run.delay, () => {
      run.timer = null;
      if (this.#run !== run) return;
      run.core.submit({ kind: "page", run: () => this.#continue(run, alive) });
    });
  }

  #progress(run: Run, sent: number): void {
    this.#deps.post({
      effect: "sendProgress",
      source: run.source,
      state: "sending",
      sent,
      total: run.total,
      reason: null,
    });
  }

  /** Done or cancelled: the postamble goes, as MUSHclient sends it either way. */
  #finish(run: Run, state: "done" | "cancelled", reason: string | null): void {
    if (this.#run !== run) return;
    if (run.postamble !== "" && run.core.connected && !run.core.facts.noEcho) {
      this.#send(run, run.postamble);
    }
    this.#end(run, state, reason);
  }

  #end(run: Run, state: SendProgressEffect["state"], reason: string | null): void {
    if (this.#run !== run) return;
    run.timer?.cancel();
    this.#run = null;
    const counted = run.next === 0 ? 0 : run.steps[run.next - 1]!.counted;
    this.#deps.post({
      effect: "sendProgress",
      source: run.source,
      state,
      sent: state === "done" ? run.total : counted,
      total: run.total,
      reason,
    });
  }
}
