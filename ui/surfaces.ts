// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Miniwindow surfaces on the page.
//
// The engine works out every place and order; the page keeps what it was told
// (`SurfaceModel`), asks the DOM edge (`SurfaceSink`) to make one canvas per
// surface, and uses the hotspot list only for what must not wait for a busy
// engine: the cursor and the tooltip. Which hotspot an event hits is the
// engine's decision, so pointer events go to the engine with a position in
// the surface's own pixels (`PointerTracker`).

import type { Encoding } from "../protocol/envelope.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type {
  Hotspot,
  Layer,
  Placement,
  PointerEvent as SurfacePointerEvent,
  PointerMessage,
  SurfaceChange,
} from "../protocol/surface.ts";
import { decodeBytes } from "./text.ts";

/** What the page knows of one surface. */
export interface SurfaceState {
  readonly surface: number;
  readonly name: Uint8Array;
  width: number;
  height: number;
  placement: Placement;
  layer: Layer;
  visible: boolean;
  hotspots: readonly Hotspot[];
}

/** The DOM edge: one canvas per surface. */
export interface SurfaceSink {
  create(surface: number, width: number, height: number): void;
  /** Draw the picture (RGBA, rows top first, not premultiplied). */
  pixels(surface: number, width: number, height: number, rgba: Uint8Array): void;
  /** Where and how the picture goes, in output-area pixels. */
  place(surface: number, placement: Placement, width: number, height: number): void;
  visible(surface: number, visible: boolean): void;
  /** Which layer (below or above the text) and the stacking number within it, 1 lowest. */
  stack(surface: number, underneath: boolean, z: number): void;
  remove(surface: number): void;
}

/** A point over a surface: which, and where in its pixels. */
export interface SurfaceHit {
  readonly surface: number;
  readonly x: number;
  readonly y: number;
}

/** The surfaces the page holds, and the changes it has yet to draw. */
export class SurfaceModel {
  #surfaces = new Map<number, SurfaceState>();
  /** The latest pixels per surface, drawn once per frame however many arrive. */
  #pixels = new Map<number, Extract<SurfaceChange, { op: "pixels" }>>();

  get(surface: number): SurfaceState | undefined {
    return this.#surfaces.get(surface);
  }

  get all(): readonly SurfaceState[] {
    return [...this.#surfaces.values()];
  }

  /** Whether pixels wait to be drawn. */
  get pending(): boolean {
    return this.#pixels.size > 0;
  }

  /** Applies one change. Everything but pixels reaches the sink at once. */
  apply(change: SurfaceChange, sink: SurfaceSink): void {
    if (change.op === "create") {
      if (this.#surfaces.has(change.surface)) return;
      const s: SurfaceState = {
        surface: change.surface,
        name: change.name,
        width: change.width,
        height: change.height,
        placement: change.placement,
        layer: change.layer,
        visible: false,
        hotspots: [],
      };
      this.#surfaces.set(change.surface, s);
      sink.create(s.surface, s.width, s.height);
      sink.place(s.surface, s.placement, s.width, s.height);
      sink.visible(s.surface, false);
      this.#restack(sink);
      return;
    }
    const s = this.#surfaces.get(change.surface);
    if (s === undefined) return;
    switch (change.op) {
      case "pixels":
        s.width = change.width;
        s.height = change.height;
        s.hotspots = change.hotspots;
        this.#pixels.set(s.surface, change);
        break;
      case "move":
        s.placement = change.placement;
        sink.place(s.surface, s.placement, s.width, s.height);
        break;
      case "size":
        s.width = change.width;
        s.height = change.height;
        sink.place(s.surface, s.placement, s.width, s.height);
        break;
      case "show":
        s.visible = true;
        sink.visible(s.surface, true);
        break;
      case "hide":
        s.visible = false;
        sink.visible(s.surface, false);
        break;
      case "layer":
        s.layer = change.layer;
        this.#restack(sink);
        break;
      case "delete":
        this.#surfaces.delete(s.surface);
        this.#pixels.delete(s.surface);
        sink.remove(s.surface);
        break;
    }
  }

  /** Draws the pixels that arrived since the last frame. */
  flush(sink: SurfaceSink): void {
    for (const p of this.#pixels.values()) {
      sink.pixels(p.surface, p.width, p.height, p.rgba);
      const s = this.#surfaces.get(p.surface);
      if (s !== undefined) sink.place(s.surface, s.placement, s.width, s.height);
    }
    this.#pixels.clear();
  }

  /** Back to front: each layer by its order, then by surface number. */
  stacking(): readonly SurfaceState[] {
    return [...this.#surfaces.values()].sort(
      (a, b) =>
        Number(b.layer.underneath) - Number(a.layer.underneath) ||
        a.layer.order - b.layer.order ||
        a.surface - b.surface,
    );
  }

  #restack(sink: SurfaceSink): void {
    let under = 0;
    let over = 0;
    for (const s of this.stacking()) {
      sink.stack(s.surface, s.layer.underneath, s.layer.underneath ? ++under : ++over);
    }
  }

  /**
   * The front-most visible surface under a point of the output area that takes the mouse,
   * and the point in its pixels. As MUSHclient's mouse test over miniwindows, a window drawn
   * underneath the text never takes the mouse (the text above it does: the wheel scrolls
   * the output and a drag selects text), nor does one whose flags say to ignore the mouse.
   */
  hit(x: number, y: number): SurfaceHit | null {
    const order = this.stacking();
    for (let i = order.length - 1; i >= 0; i--) {
      const s = order[i];
      if (s === undefined || !s.visible || !takesMouse(s.layer)) continue;
      const p = s.placement;
      if (x >= p.left && x < p.left + p.width && y >= p.top && y < p.top + p.height) {
        return { surface: s.surface, ...this.toSurface(s, x, y) };
      }
    }
    return null;
  }

  /**
   * A point of the output area in a surface's pixels (outside it while dragging). For a
   * tiled surface these are the unfolded coordinates from its origin, not a position
   * within one tile.
   */
  toSurface(s: SurfaceState, x: number, y: number): { x: number; y: number } {
    const p = s.placement;
    const dx = x - p.left;
    const dy = y - p.top;
    switch (p.fit) {
      case "none":
        return { x: Math.floor(dx), y: Math.floor(dy) };
      // The engine never sends "stretch" (MUSHclient does not stretch a miniwindow's
      // picture; its stretch position modes are drawn at the picture's own size). The
      // page still knows how to do it; nothing here is reached in practice.
      case "stretch":
        return {
          x: Math.floor(p.width > 0 ? (dx * s.width) / p.width : dx),
          y: Math.floor(p.height > 0 ? (dy * s.height) / p.height : dy),
        };
      case "tile":
        // MUSHclient hit-tests a tiled window as one rectangle the size of the whole
        // output area, and its hotspots are in that area's coordinates, so the point is
        // not folded into one tile: it is reported from the area's origin, which is the
        // surface's origin for a tiled window.
        return { x: Math.floor(dx), y: Math.floor(dy) };
    }
  }

  /**
   * The hotspot under a point of a surface: the first in the list that holds it, as in the
   * engine, which takes the first in hotspot id order (MUSHclient's hotspot map). The
   * engine sends the list sorted by id (by code unit, ascending), so the page relies on
   * that order and does not sort.
   */
  hotspotAt(surface: number, x: number, y: number): Hotspot | null {
    const s = this.#surfaces.get(surface);
    if (s === undefined) return null;
    for (let i = 0; i < s.hotspots.length; i++) {
      const h = s.hotspots[i];
      if (h !== undefined && x >= h.left && x < h.right && y >= h.top && y < h.bottom) return h;
    }
    return null;
  }
}

/**
 * Whether a surface of this layer takes the mouse: not one drawn underneath the text, nor
 * one whose miniwindow ignores the mouse (`ignoreMouse`).
 */
export function takesMouse(layer: SurfaceState["layer"]): boolean {
  return !layer.underneath && layer.ignoreMouse !== true;
}

const CURSORS: readonly string[] = [
  "default", // 0 arrow
  "pointer", // 1 hand
  "text", // 2 I-beam
  "crosshair", // 3 cross
  "wait", // 4 wait
  "n-resize", // 5 up arrow (the nearest CSS cursor)
  "nwse-resize", // 6
  "nesw-resize", // 7
  "ew-resize", // 8
  "ns-resize", // 9
  "move", // 10 size all
  "not-allowed", // 11 no
  "help", // 12 help
];

/** MUSHclient's hotspot cursor number as a CSS cursor; -1 hides it. */
export function cursorFor(cursor: number): string {
  if (cursor === -1) return "none";
  return CURSORS[cursor] ?? "default";
}

/** Keys and buttons held, from a DOM event. */
export interface Keys {
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
}

/** The unit of a browser wheel event's delta (`WheelEvent.deltaMode`). */
export type WheelMode = "pixel" | "line" | "page";

/**
 * How much of one wheel notch a browser delta is. A notch of a normal mouse wheel is
 * about 100 pixels (Chrome, Safari), 3 lines (Firefox) or one page (a system set to scroll
 * by pages); a trackpad sends many small pixel deltas that add up to notches.
 */
export function notchesOf(delta: number, mode: WheelMode): number {
  switch (mode) {
    case "pixel":
      return delta / PIXELS_PER_NOTCH;
    case "line":
      return delta / LINES_PER_NOTCH;
    case "page":
      return delta;
  }
}

const PIXELS_PER_NOTCH = 100;
const LINES_PER_NOTCH = 3;
/** One notch as Windows reports it (WHEEL_DELTA), which MUSHclient passes to a hotspot's wheel callback. */
export const WHEEL_DELTA = 120;

/** What the pointer is over, for the cursor and the tooltip. */
export interface Hover {
  readonly surface: number | null;
  readonly cursor: string;
  readonly tooltip: string;
}

/** What is under the pointer, and where the pointer is in output-area pixels. */
export interface PointerHover {
  readonly x: number;
  readonly y: number;
  readonly hover: Hover;
}

/** What the page shows for the pointer. */
export interface PointerLook {
  /** The CSS cursor to set, or null to keep the one shown. */
  readonly cursor: string | null;
  /** The tooltip's text and place, or null to hide it. */
  readonly tooltip: { readonly text: string; readonly left: number; readonly top: number } | null;
}

/**
 * The cursor and tooltip the page shows. A cursor a script set (`SetCursor`)
 * stays until the pointer moves with no button held, as Windows asks a window
 * for its cursor at each move except while the mouse is captured.
 */
export class PointerLooks {
  #script: string | null = null;

  /** `SetCursor`. The empty string is no cursor of the script's own. */
  setCursor(css: string): void {
    this.#script = css === "" ? null : css;
  }

  /** The pointer moved. */
  moved(at: PointerHover, buttonHeld: boolean): PointerLook {
    if (!buttonHeld) this.#script = null;
    return this.refreshed(at);
  }

  /** The surfaces changed under a pointer that did not move. */
  refreshed(at: PointerHover): PointerLook {
    const { x, y, hover } = at;
    return {
      cursor: this.#script === null ? hover.cursor : null,
      tooltip: hover.tooltip === "" ? null : { text: hover.tooltip, left: x + 14, top: y + 18 },
    };
  }
}

/**
 * Turns pointer events over the output area into `pointer` messages.
 *
 * - Moves are thinned: only the latest is kept, and sent at the next frame
 *   (`frame`); any other event sends a waiting move first, so order holds.
 * - A press over a surface captures the pointer: moves and the release go to
 *   that surface, in its pixels, until the button is released, wherever the
 *   pointer is.
 * - Leaving a surface (for another, or for none) sends `leave`.
 */
export class PointerTracker {
  readonly #model: SurfaceModel;
  readonly #send: (message: PointerMessage) => void;
  #pending: PointerMessage | null = null;
  #hover: number | null = null;
  #captured: number | null = null;
  /** The part of a notch turned so far over one surface, in notches, signed like the browser's delta. */
  #notches = 0;
  #notchSurface: number | null = null;
  /** Where the pointer last moved, until it leaves the output area. */
  #last: { x: number; y: number } | null = null;

  constructor(model: SurfaceModel, send: (message: PointerMessage) => void) {
    this.#model = model;
    this.#send = send;
  }

  get captured(): number | null {
    return this.#captured;
  }

  #target(x: number, y: number): SurfaceHit | null {
    if (this.#captured !== null) {
      const s = this.#model.get(this.#captured);
      if (s === undefined) {
        this.#captured = null;
        return this.#model.hit(x, y);
      }
      return { surface: s.surface, ...this.#model.toSurface(s, x, y) };
    }
    return this.#model.hit(x, y);
  }

  #message(
    hit: SurfaceHit,
    event: SurfacePointerEvent,
    keys: Keys,
    extra: Partial<Pick<PointerMessage, "button" | "double" | "wheel">> = {},
  ): PointerMessage {
    return {
      version: PROTOCOL_VERSION,
      kind: "pointer",
      surface: hit.surface,
      event,
      x: hit.x,
      y: hit.y,
      button: extra.button ?? null,
      double: extra.double ?? false,
      shift: keys.shift,
      ctrl: keys.ctrl,
      alt: keys.alt,
      wheel: extra.wheel ?? 0,
    };
  }

  #flush(): void {
    const p = this.#pending;
    this.#pending = null;
    if (p !== null) this.#send(p);
  }

  /** Sends leave for the surface the pointer was over, if it changed. */
  #enter(surface: number | null, keys: Keys): void {
    const old = this.#hover;
    if (old === surface) return;
    this.#hover = surface;
    if (old !== null && old !== this.#captured && this.#model.get(old) !== undefined) {
      this.#flush();
      this.#send(this.#message({ surface: old, x: -1, y: -1 }, "leave", keys));
    }
  }

  #hoverOf(hit: SurfaceHit | null, encoding: Encoding): Hover {
    if (hit === null) return { surface: null, cursor: "", tooltip: "" };
    const h = this.#model.hotspotAt(hit.surface, hit.x, hit.y);
    return {
      surface: hit.surface,
      cursor: h === null ? "default" : cursorFor(h.cursor),
      tooltip: h === null ? "" : decodeBytes(h.tooltip, encoding),
    };
  }

  /** The pointer moved to (x, y) in output-area pixels. */
  move(x: number, y: number, keys: Keys, encoding: Encoding): Hover {
    this.#last = { x, y };
    const hit = this.#target(x, y);
    const under = this.#captured ?? hit?.surface ?? null;
    this.#enter(under, keys);
    if (hit !== null) this.#pending = this.#message(hit, "move", keys);
    return this.#hoverOf(hit, encoding);
  }

  /** A button went down. Returns the surface it went down on, if any. */
  down(
    x: number,
    y: number,
    button: "left" | "right" | "middle",
    double: boolean,
    keys: Keys,
  ): number | null {
    this.#flush();
    const hit = this.#model.hit(x, y);
    if (hit === null) return null;
    this.#enter(hit.surface, keys);
    if (this.#captured === null) this.#captured = hit.surface;
    this.#send(this.#message(hit, "down", keys, { button, double }));
    return hit.surface;
  }

  /** A button was released. The captured surface gets it, wherever the pointer is. */
  up(x: number, y: number, button: "left" | "right" | "middle", keys: Keys): void {
    this.#flush();
    const hit = this.#target(x, y);
    this.#captured = null;
    if (hit !== null) this.#send(this.#message(hit, "up", keys, { button }));
    this.#enter(this.#model.hit(x, y)?.surface ?? null, keys);
  }

  /**
   * The wheel turned over (x, y); `delta` is the browser's (positive towards the player,
   * scrolling down) in `mode`. Returns true if a surface took it (the page must not scroll).
   *
   * The engine gets whole notches in Windows' units, one message per notch of 120 (as
   * Windows calls MUSHclient once per notch), negative towards the player, positive away.
   * Fine scrolling (a trackpad) is added up per surface, and messages go out each time a
   * whole notch has gathered; the remainder waits for the next event. A change of direction or of surface
   * drops the remainder, so a flick the other way is not eaten by what came before.
   */
  wheel(x: number, y: number, delta: number, mode: WheelMode, keys: Keys): boolean {
    const hit = this.#target(x, y);
    if (hit === null || delta === 0 || !Number.isFinite(delta)) return false;
    const n = notchesOf(delta, mode);
    if (this.#notchSurface !== hit.surface || Math.sign(n) !== Math.sign(this.#notches)) {
      this.#notches = 0;
    }
    this.#notchSurface = hit.surface;
    this.#notches += n;
    // a small allowance for floating point (3 events of 100/3 pixels make a notch)
    const whole = Math.trunc(this.#notches + Math.sign(this.#notches) * 1e-9);
    if (whole === 0) return true;
    this.#notches -= whole;
    this.#flush();
    // Windows: positive when the wheel is rotated away from the player
    const one = -Math.sign(whole) * WHEEL_DELTA;
    for (let i = 0; i < Math.abs(whole); i++) {
      this.#send(this.#message(hit, "wheel", keys, { wheel: one }));
    }
    return true;
  }

  /** The pointer left the output area. A drag in progress keeps its surface. */
  leave(keys: Keys): void {
    this.#last = null;
    if (this.#captured !== null) return;
    this.#flush();
    this.#enter(null, keys);
  }

  /**
   * What is under the pointer where it last moved, worked out again after the
   * surfaces changed. Null once it has left the output area. Nothing is sent.
   */
  refresh(encoding: Encoding): PointerHover | null {
    const last = this.#last;
    if (last === null) return null;
    return { ...last, hover: this.#hoverOf(this.#target(last.x, last.y), encoding) };
  }

  /** Once per drawn frame: send the latest move, if any. */
  frame(): void {
    this.#flush();
  }

  /** Whether a move waits for the next frame. */
  get pending(): boolean {
    return this.#pending !== null;
  }
}
