// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Stand-ins for the browser, shared by this folder's tests: an environment
// that records what the page posts and which parts of the view changed, and
// sinks that keep what the DOM would show. It holds no tests of its own; it
// is named as a test file so that it is never built into the page.

import assert from "node:assert/strict";
import type { PageToEngine } from "../protocol/messages.ts";
import type { Placement } from "../protocol/surface.ts";
import type { PageControls, PageEnv, SoundSink, ViewPart } from "./core.ts";
import type { LineView, OutputSink } from "./output.ts";
import type { PointerHover, SurfaceSink } from "./surfaces.ts";

/** Keeps the lines as the DOM would: in order, each with its view. */
export class RecordingOutput implements OutputSink {
  order: number[] = [];
  views = new Map<number, LineView>();
  calls: string[] = [];

  begin(): void {}
  end(): void {}

  insert(view: LineView, before: number | null): void {
    const at = before === null ? -1 : this.order.indexOf(before);
    if (at < 0) this.order.push(view.id);
    else this.order.splice(at, 0, view.id);
    this.views.set(view.id, view);
    this.calls.push(`insert ${view.id}`);
  }

  replace(view: LineView): void {
    assert.ok(this.views.has(view.id), `replace of line ${view.id}, which is not shown`);
    this.views.set(view.id, view);
    this.calls.push(`replace ${view.id}`);
  }

  remove(id: number): void {
    this.order = this.order.filter((i) => i !== id);
    this.views.delete(id);
    this.calls.push(`remove ${id}`);
  }

  clear(): void {
    this.order = [];
    this.views.clear();
    this.calls.push("clear");
  }

  /** Each shown line's text, in order. */
  texts(): string[] {
    return this.order.map((id) => this.text(id));
  }

  text(id: number): string {
    return (this.views.get(id)?.segments ?? []).map((s) => s.text).join("");
  }
}

export interface RecordedSurface {
  width: number;
  height: number;
  rgba: Uint8Array | null;
  placement: Placement | null;
  visible: boolean;
  underneath: boolean;
  z: number;
}

/** Keeps each surface as the DOM would show it. */
export class RecordingSurfaces implements SurfaceSink {
  items = new Map<number, RecordedSurface>();
  calls: string[] = [];

  #get(surface: number): RecordedSurface {
    const s = this.items.get(surface);
    assert.ok(s !== undefined, `surface ${surface} was never created`);
    return s;
  }

  create(surface: number, width: number, height: number): void {
    this.items.set(surface, {
      width,
      height,
      rgba: null,
      placement: null,
      visible: false,
      underneath: false,
      z: 0,
    });
    this.calls.push(`create ${surface}`);
  }

  pixels(surface: number, width: number, height: number, rgba: Uint8Array): void {
    Object.assign(this.#get(surface), { width, height, rgba });
    this.calls.push(`pixels ${surface}`);
  }

  place(surface: number, placement: Placement): void {
    this.#get(surface).placement = placement;
    this.calls.push(`place ${surface}`);
  }

  visible(surface: number, visible: boolean): void {
    this.#get(surface).visible = visible;
    this.calls.push(`${visible ? "show" : "hide"} ${surface}`);
  }

  stack(surface: number, underneath: boolean, z: number): void {
    Object.assign(this.#get(surface), { underneath, z });
    this.calls.push(`stack ${surface} ${underneath ? "under" : "over"} ${z}`);
  }

  remove(surface: number): void {
    this.items.delete(surface);
    this.calls.push(`remove ${surface}`);
  }
}

/** The browser, as far as `PageCore` sees it. Frames run only when a test says. */
export class FakeEnv implements PageEnv {
  posted: PageToEngine[] = [];
  transferred: ArrayBuffer[][] = [];
  frames: (() => void)[] = [];
  parts: ViewPart[] = [];
  urls: string[] = [];
  debugLines: string[] = [];
  time = 0;
  readonly output = new RecordingOutput();
  readonly surfaces = new RecordingSurfaces();
  readonly played: string[] = [];
  readonly sound: SoundSink = {
    play: (buffer, data, loop, volume, pan) =>
      this.played.push(`play ${buffer} ${data.length} ${loop} ${volume} ${pan}`),
    adjust: (buffer, volume, pan, loop) =>
      this.played.push(`adjust ${buffer} ${volume} ${pan} ${loop}`),
    stop: (buffer) => this.played.push(`stop ${buffer}`),
    cancel: () => this.played.push("cancel"),
  };
  /** What scripts did to the page, in order; the input line as the fake holds it. */
  readonly controlled: string[] = [];
  line: {
    text: string;
    start: number;
    end: number;
    backward?: boolean;
    focused?: boolean;
  } = { text: "", start: 0, end: 0 };
  /** Whether the fake browser opens a tab now (a recent click), as `OpenBrowser` needs. */
  mayOpen = true;
  readonly controls: PageControls = {
    cursor: (css) => this.controlled.push(`cursor ${css}`),
    openUrl: (url) => {
      this.controlled.push(`open ${url} ${this.mayOpen ? "opened" : "refused"}`);
      return this.mayOpen;
    },
    outputImage: (layer, mode, image) =>
      this.controlled.push(
        `image ${layer} ${mode} ${
          image === null ? "none" : `${image.format} ${image.data.length}`
        }`,
      ),
    commandLine: () => this.line,
    setCommandLine: (text, start, end, backward) => {
      const focused = this.line.focused === true ? { focused: true } : {};
      this.line =
        backward === true
          ? { text, start, end, backward, ...focused }
          : { text, start, end, ...focused };
      this.controlled.push(
        `line ${JSON.stringify(text)} ${start} ${end}${backward === true ? " backward" : ""}`,
      );
    },
    scrollOutput: (position, visible) => this.controlled.push(`scroll ${position} ${visible}`),
    pauseOutput: (paused) => this.controlled.push(`pause ${paused}`),
    selectOutput: (start, end) =>
      this.controlled.push(`select ${start.line}:${start.offset} ${end.line}:${end.offset}`),
    menuCommand: (command) => this.controlled.push(`menu ${command}`),
    commandHeight: (height) => this.controlled.push(`input height ${height}`),
    window: (action) => this.controlled.push(`window ${JSON.stringify(action)}`),
  };

  post(message: PageToEngine, transfer: ArrayBuffer[]): void {
    this.posted.push(message);
    this.transferred.push(transfer);
  }

  frame(callback: () => void): void {
    this.frames.push(callback);
  }

  now(): number {
    return this.time;
  }

  changed(part: ViewPart): void {
    this.parts.push(part);
  }

  /** What was under the pointer each time the surfaces changed under it. */
  readonly hovers: PointerHover[] = [];

  hover(at: PointerHover): void {
    this.hovers.push(at);
  }

  openUrl(url: string): void {
    this.urls.push(url);
  }

  debug(level: string, text: string): void {
    this.debugLines.push(`${level}: ${text}`);
  }

  /** Text written to the clipboard; `clipboardRefuses` makes the browser refuse. */
  clipboard: string[] = [];
  clipboardRefuses = false;

  writeClipboard(text: string): Promise<boolean> {
    if (this.clipboardRefuses) return Promise.resolve(false);
    this.clipboard.push(text);
    return Promise.resolve(true);
  }

  /** Callbacks asked for with `later`, with their delays, not yet run. */
  timers: { run: () => void; ms: number }[] = [];

  later(run: () => void, ms: number): void {
    this.timers.push({ run, ms });
  }

  /** Runs the timers due now (not those they ask for in turn); returns how many ran. */
  runTimers(): number {
    const due = this.timers;
    this.timers = [];
    for (const t of due) t.run();
    return due.length;
  }

  /** Runs frames until none is asked for; returns how many ran. */
  runFrames(limit = 10_000): number {
    let n = 0;
    while (this.frames.length > 0 && n < limit) {
      const f = this.frames.shift();
      f?.();
      n++;
    }
    return n;
  }

  /** Takes the messages posted so far. */
  take(): PageToEngine[] {
    const out = this.posted;
    this.posted = [];
    return out;
  }
}
