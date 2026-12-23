// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Miniwindows to the page: watches the engine's "changed" notifications and
// produces the surface messages (protocol/surface.ts) and the text
// rectangle effect (protocol/session.ts).
//
// When things are sent: MUSHclient paints after a script returns (a drawing
// call changes the window's bitmap; the view is painted later) and at once
// on Repaint. So everything a task changed is sent together when the task
// ends (`flush`), in the order it happened per window, and Repaint (and
// WindowMenu, whose pop-up menu lets Windows paint first) calls `flush` in
// the middle of a script:
//
// - surfaces deleted during the task: `delete`, in the order they went;
// - for each window, in creation order: `create` the first time it is seen
//   (a new surface number; a window deleted and made again gets a new one),
//   then `size`, `move` and `layer` where they changed since last sent,
//   then `show` or `hide` where its visibility changed, then `pixels` if
//   it is visible and its picture or hotspots changed since its pixels
//   were last sent: once, however many calls changed it. A hidden window
//   sends no pixels until it is shown.
// - the text rectangle, if TextRectangle was called or the output area's
//   size changed.
//
// BufferedRepaint sends at once too, but only when the interval it is given
// has passed since surfaces were last sent. SetBufferedRepaintPaused holds
// that back. Neither delays what is sent when the task ends.
//
// Where each window goes is computed by placement.ts at every flush, as
// MUSHclient computes it at every paint. Visible means shown and not hidden
// for lack of room. Layers: `underneath` from the draw-underneath flag,
// `ignoreMouse` (present only when true) from the ignore-mouse flag, and
// `order` the window's place in MUSHclient's drawing order (z-order, then
// name) counted from 1; a surface whose layer changes is sent `layer` again
// (WindowCreate on an existing window and WindowPosition change the flags).

import type { ByteString, MiniwinChangeKind, MiniwinPage, MiniwinTaskEnd } from "../api/miniwin.ts";
import type { Hotspot, Layer, Placement, SurfaceChange } from "../../protocol/surface.ts";
import { MINIWINDOW, type Miniwindows } from "./engine.ts";
import {
  NO_TEXT_RECTANGLE,
  type OutputSize,
  resolveTextRectangle,
  type TextRectangleSettings,
} from "./placement.ts";

const bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** The output area, as the page reports it: pixels and characters. */
export interface OutputArea extends OutputSize {
  readonly columns: number;
  readonly rows: number;
}

interface Sent {
  readonly surface: number;
  width: number;
  height: number;
  placement: Placement;
  layer: Layer;
  visible: boolean;
}

interface Tracked {
  sent: Sent | null;
  /** The picture or the hotspots changed since the last pixels message. */
  dirty: boolean;
}

const samePlacement = (a: Placement, b: Placement): boolean =>
  a.left === b.left &&
  a.top === b.top &&
  a.width === b.width &&
  a.height === b.height &&
  a.fit === b.fit;

/** Sends miniwindows to the page. */
export class SurfacePublisher {
  readonly #engine: Miniwindows;
  readonly #page: MiniwinPage;
  readonly #tracked = new Map<ByteString, Tracked>();
  /** Surfaces to delete at the next flush, in the order they went. */
  #gone: number[] = [];
  #next = 1;
  #area: OutputArea = { width: 0, height: 0, columns: 0, rows: 0 };
  #text: TextRectangleSettings = NO_TEXT_RECTANGLE;
  #textDirty = false;
  readonly #stop: (() => void)[] = [];
  /** The clock, in milliseconds. */
  readonly #now: () => number;
  /** When a surface message was last sent, by that clock. */
  #sentAt = -Infinity;
  /** The smallest interval of the BufferedRepaint calls not yet answered by a
   * repaint, in seconds, or null when there are none. */
  #interval: number | null = null;
  #paused = false;

  constructor(
    engine: Miniwindows,
    page: MiniwinPage,
    tasks?: MiniwinTaskEnd,
    now: () => number = () => Date.now(),
  ) {
    this.#engine = engine;
    this.#page = {
      surface: (change) => {
        this.#sentAt = now();
        page.surface(change);
      },
      effect: (effect) => page.effect(effect),
    };
    this.#now = now;
    for (const n of engine.names()) this.#tracked.set(n, { sent: null, dirty: true });
    this.#stop.push(engine.onChanged((name, kind) => this.#changed(name, kind)));
    if (tasks) this.#stop.push(tasks.onTaskEnd(() => this.#taskEnded()));
  }

  /** Stops listening. */
  dispose(): void {
    for (const s of this.#stop.splice(0)) s();
  }

  #changed(name: ByteString, kind: MiniwinChangeKind): void {
    if (kind === "deleted") {
      const t = this.#tracked.get(name);
      if (t?.sent) this.#gone.push(t.sent.surface);
      this.#tracked.delete(name);
      return;
    }
    let t = this.#tracked.get(name);
    if (!t) {
      t = { sent: null, dirty: true };
      this.#tracked.set(name, t);
    }
    if (kind === "pixels" || kind === "hotspots" || kind === "resized" || kind === "created") {
      t.dirty = true;
    }
  }

  /** The output area's size changed (the page's state). Sent at the next flush. */
  setOutputArea(area: OutputArea): void {
    this.#area = area;
    this.#textDirty = true;
  }

  get outputArea(): OutputArea {
    return this.#area;
  }

  /** TextRectangle's settings changed. Sent at the next flush. */
  setTextRectangle(settings: TextRectangleSettings): void {
    this.#text = settings;
    this.#textDirty = true;
  }

  get textRectangle(): TextRectangleSettings {
    return this.#text;
  }

  /** The surface number a window was given, or null if none yet. */
  surfaceOf(name: ByteString): number | null {
    return this.#tracked.get(name)?.sent?.surface ?? null;
  }

  /** The window a surface shows and where the page was told to put it;
   * null for a surface that is gone. */
  windowOf(surface: number): { name: ByteString; placement: Placement } | null {
    for (const [name, t] of this.#tracked) {
      if (t.sent?.surface === surface) return { name, placement: t.sent.placement };
    }
    return null;
  }

  /** What Repaint does. It sends the changes now, which answers every
   * BufferedRepaint. */
  repaint(): void {
    this.#interval = null;
    this.flush();
  }

  /** What BufferedRepaint does. It repaints now if `interval` seconds have passed
   * since surfaces were last sent. The smallest interval asked for counts. */
  requestRepaint(interval: number): void {
    this.#interval = Math.min(this.#interval ?? Infinity, interval);
    this.#repaintIfDue();
  }

  /** What SetBufferedRepaintPaused does. A request made while paused is kept, also past
   * the end of the task, and looked at again when the pause ends. */
  pauseRepaints(paused: boolean): void {
    this.#paused = paused;
    this.#repaintIfDue();
  }

  #repaintIfDue(): void {
    if (this.#paused || this.#interval === null) return;
    if ((this.#now() - this.#sentAt) / 1000 >= this.#interval) this.repaint();
  }

  #taskEnded(): void {
    this.flush();
    if (!this.#paused) this.#interval = null;
  }

  /** Sends everything changed since the last flush, now. */
  flush(): void {
    const page = this.#page;
    for (const surface of this.#gone) page.surface({ op: "delete", surface });
    this.#gone = [];
    const layout = this.#engine.layout(this.#area);
    const order = new Map(this.#engine.zOrder().map((n, i) => [n, i + 1]));
    for (const name of this.#engine.names()) {
      const t = this.#tracked.get(name);
      const state = this.#engine.state(name);
      const where = layout.get(name);
      if (!t || !state || !where) continue;
      const layer: Layer = {
        underneath: (state.flags & MINIWINDOW.DRAW_UNDERNEATH) !== 0,
        order: order.get(name) ?? 0,
        ...((state.flags & MINIWINDOW.IGNORE_MOUSE) !== 0 ? { ignoreMouse: true } : {}),
      };
      let sent = t.sent;
      if (!sent) {
        sent = {
          surface: this.#next++,
          width: state.width,
          height: state.height,
          placement: where.placement,
          layer,
          visible: false,
        };
        t.sent = sent;
        t.dirty = true;
        page.surface({
          op: "create",
          surface: sent.surface,
          name: bytes(name),
          width: state.width,
          height: state.height,
          placement: where.placement,
          layer,
        });
      } else {
        if (sent.width !== state.width || sent.height !== state.height) {
          sent.width = state.width;
          sent.height = state.height;
          page.surface({
            op: "size",
            surface: sent.surface,
            width: state.width,
            height: state.height,
          });
        }
        if (!samePlacement(sent.placement, where.placement)) {
          sent.placement = where.placement;
          page.surface({ op: "move", surface: sent.surface, placement: where.placement });
        }
        if (
          sent.layer.underneath !== layer.underneath ||
          sent.layer.order !== layer.order ||
          sent.layer.ignoreMouse !== layer.ignoreMouse
        ) {
          sent.layer = layer;
          page.surface({ op: "layer", surface: sent.surface, layer });
        }
      }
      if (where.visible !== sent.visible) {
        sent.visible = where.visible;
        page.surface({ op: where.visible ? "show" : "hide", surface: sent.surface });
      }
      if (sent.visible && t.dirty) {
        t.dirty = false;
        page.surface(this.#pixels(name, sent.surface));
      }
    }
    if (this.#textDirty) {
      this.#textDirty = false;
      this.#sendText();
    }
  }

  /** The pixels message: a copy the page owns; a transparent window's
   * background colour made fully transparent (Blit_Bitmap, mushview.cpp
   * line 806: the mask is built from the exact background colour; tiling
   * does not use it). */
  #pixels(name: ByteString, surface: number): Extract<SurfaceChange, { op: "pixels" }> {
    const state = this.#engine.state(name)!;
    const pic = this.#engine.pixels(name)!;
    const rgba = pic.rgba;
    if ((state.flags & MINIWINDOW.TRANSPARENT) !== 0 && state.position !== 13) {
      const bg = state.backgroundColour;
      const r = bg & 0xff,
        g = (bg >>> 8) & 0xff,
        b = (bg >>> 16) & 0xff;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] === r && rgba[i + 1] === g && rgba[i + 2] === b) rgba[i + 3] = 0;
      }
    }
    // in MUSHclient's order: by id, as its hotspot map keeps them
    const hotspots: Hotspot[] = state.hotspots.map((h) => ({
      id: bytes(h.id),
      left: h.left,
      top: h.top,
      right: h.right,
      bottom: h.bottom,
      cursor: h.cursor,
      tooltip: bytes(h.tooltip),
    }));
    return { op: "pixels", surface, width: pic.width, height: pic.height, rgba, hotspots };
  }

  /** The text rectangle, resolved to output-area pixels (GetTextRectangle).
   * With no rectangle set the text fills the area and MUSHclient draws no
   * border and no outside fill, so those are sent as none (width 0, offset
   * 0, the null brush 1). */
  #sendText(): void {
    const t = this.#text;
    const r = resolveTextRectangle(t, this.#area);
    const none = t.left === 0 && t.top === 0 && t.right === 0 && t.bottom === 0;
    this.#page.effect({
      effect: "textRectangle",
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      borderOffset: none ? 0 : t.borderOffset,
      borderColour: t.borderColour & 0xffffff,
      borderWidth: none ? 0 : t.borderWidth,
      outsideFillColour: t.outsideFillColour & 0xffffff,
      outsideFillStyle: none ? 1 : t.outsideFillStyle,
    });
  }
}
