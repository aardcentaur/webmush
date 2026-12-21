// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The mouse over miniwindows: pointer events from the page, the hotspot they
// hit, and the plugin callbacks they run. A port of MUSHclient's output view
// (mushview.cpp, MUSHclient 5.07):
//
// - Mouse_Over_Miniwindow (line 6633): the windows from front to back
//   (drawing order reversed); a window that is not shown, or is drawn
//   underneath, or ignores the mouse, is passed over; the first whose last
//   drawn rectangle holds the point is the one, and in it the first hotspot
//   in id order (the hotspot map's order) that holds the point.
// - Mouse_Move_MiniWindow (6690), Mouse_Down_MiniWindow (6940),
//   Mouse_Up_MiniWindow (7077) and Mouse_Wheel_MiniWindow (7708): which of
//   mouse-over, cancel-mouse-over, mouse-down, cancel-mouse-down, mouse-up,
//   the drag move and release callbacks and the wheel callback run, in what
//   order, with which flags; once a button goes down in a window the mouse
//   is captured: moves go to the drag callback of the hotspot it went down
//   in, and the release ends it, wherever the pointer is.
// - Send_Mouse_Event_To_Plugin (6540): a callback is called with the flags
//   (shift 1, ctrl 2, alt 4 added from the keys held) and the hotspot id;
//   nothing happens for an empty name, a plugin that is gone or disabled, or
//   a function the plugin does not have. For the world's own script the
//   function is looked up once, when the hotspot or handler is added
//   (CMiniWindow::AddHotspot, DragHandler, ScrollwheelHandler); a function
//   defined later is not called.
// - WM_MOUSELEAVE (line 7684): leaving the output area is a move to (-1, -1).
// - OnMouseWheel (line 5196) and Mouse_Wheel_MiniWindow: the page's
//   `wheel` is Windows' zDelta (120 a notch, negative when turned towards
//   the player); the wheel callback's flags are 0x100 when it is negative,
//   and its absolute value (several notches in one message are one call)
//   in the high word.
//
// Every pointer event from the page runs as one task, in arrival order. A
// move that a later move has overtaken (with no other event between them)
// is dropped when its turn comes.

import type { ByteString, MiniwinScripts } from "../api/miniwin.ts";
import type { PointerMessage } from "../../protocol/surface.ts";
import { type Hotspot, MINIWINDOW, type Miniwindows, type WindowMouse } from "./engine.ts";
import type { SurfacePublisher } from "./surfaces.ts";

/** mushview.h. */
export const MW_MOUSE = {
  SHIFT: 0x01,
  CTRL: 0x02,
  ALT: 0x04,
  LH: 0x10,
  RH: 0x20,
  DBL: 0x40,
  NOT_FIRST: 0x80,
  SCROLL_BACK: 0x100,
  MIDDLE: 0x200,
} as const;

type Field =
  | "mouseOver"
  | "cancelMouseOver"
  | "mouseDown"
  | "cancelMouseDown"
  | "mouseUp"
  | "dragMove"
  | "dragRelease"
  | "scrollwheel";

interface Hit {
  readonly window: WindowMouse;
  readonly name: ByteString;
  /** "" when over no hotspot. */
  readonly id: ByteString;
  readonly hotspot: Hotspot | null;
}

const inRect = (
  r: { left: number; top: number; right: number; bottom: number },
  x: number,
  y: number,
): boolean => x >= r.left && x < r.right && y >= r.top && y < r.bottom;

const bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** The mouse over miniwindows. */
export class MiniwinMouse {
  readonly #engine: Miniwindows;
  readonly #scripts: MiniwinScripts;
  readonly #surfaces: SurfacePublisher;
  /** m_sPreviousMiniWindow: the window the mouse was last over or went down in. */
  #previous: ByteString = "";
  /** The view has captured the mouse (a button went down in a miniwindow). */
  #captured = false;
  /** The keys held, as flags, during the event being handled. */
  #keys = 0;
  /** The world's own functions found when its hotspots were added. */
  readonly #worldFound = new Map<string, boolean>();
  /** The latest move not yet run, unless something else came after it. */
  #pendingMove: { stale: boolean } | null = null;
  /** The module died during this event: no more callbacks for it. */
  #dead = false;

  constructor(engine: Miniwindows, scripts: MiniwinScripts, surfaces: SurfacePublisher) {
    this.#engine = engine;
    this.#scripts = scripts;
    this.#surfaces = surfaces;
  }

  /** Whether a button went down in a miniwindow and has not come up. */
  get captured(): boolean {
    return this.#captured;
  }

  // ------------------------------------------------------------ from the page

  /** A pointer message from the page: queued as a task. */
  pointer(message: PointerMessage): void {
    let mine: { stale: boolean } | null = null;
    if (message.event === "move") {
      if (this.#pendingMove) this.#pendingMove.stale = true;
      mine = { stale: false };
      this.#pendingMove = mine;
    } else this.#pendingMove = null;
    this.#scripts.submit(() => {
      if (mine) {
        if (mine.stale) return;
        if (this.#pendingMove === mine) this.#pendingMove = null;
      }
      this.handle(message);
    });
  }

  /** Handles one pointer message now (inside a task). */
  handle(m: PointerMessage): void {
    this.#keys =
      (m.shift ? MW_MOUSE.SHIFT : 0) | (m.ctrl ? MW_MOUSE.CTRL : 0) | (m.alt ? MW_MOUSE.ALT : 0);
    this.#dead = false;
    const where = this.#surfaces.windowOf(m.surface);
    const x = where ? where.placement.left + m.x : -1;
    const y = where ? where.placement.top + m.y : -1;
    switch (m.event) {
      case "move":
        if (where) this.moveAt(x, y);
        break;
      case "leave":
        this.moveAt(-1, -1);
        break;
      case "down": {
        if (!where) break;
        const button =
          m.button === "right"
            ? MW_MOUSE.RH
            : m.button === "middle"
              ? MW_MOUSE.MIDDLE
              : MW_MOUSE.LH;
        this.downAt(x, y, button | (m.double ? MW_MOUSE.DBL : 0));
        break;
      }
      case "up":
        this.upAt(x, y);
        break;
      case "wheel":
        if (where && m.wheel !== 0) {
          // as OnMouseWheel: (zDelta < 0 ? MW_MOUSE_SCROLL_BACK : 0) | (abs (zDelta) << 16)
          this.wheelAt(x, y, (m.wheel < 0 ? MW_MOUSE.SCROLL_BACK : 0) | (Math.abs(m.wheel) << 16));
        }
        break;
    }
  }

  // ------------------------------------------------------------ for the world functions

  /** Looks up the world's own callbacks of a hotspot when it is added or
   * given handlers (MUSHclient remembers the dispatch ids then). */
  rememberWorldCallbacks(
    window: ByteString,
    hotspotId: ByteString,
    fields: readonly Field[],
  ): void {
    const w = this.#engine.mouse(window);
    const h = w?.hotspots.get(hotspotId);
    if (!w || !h || w.callbackPlugin !== "") return;
    for (const f of fields) {
      this.#worldFound.set(
        `${window}\u0000${hotspotId}\u0000${f}`,
        h[f] !== "" && this.#scripts.has("", h[f]),
      );
    }
  }

  /** After WindowAddHotspot (methods_miniwindows.cpp line 584): if the mouse
   * is not captured and was last seen inside the new hotspot, the view
   * handles a move at the last mouse position at once. */
  hotspotAdded(window: ByteString, hotspotId: ByteString): void {
    if (this.#captured) return;
    const w = this.#engine.mouse(window);
    const h = w?.hotspots.get(hotspotId);
    if (!w || !h || !inRect(h, w.lastMouseX, w.lastMouseY)) return;
    this.moveAt(this.#lastX, this.#lastY);
  }

  // ------------------------------------------------------------ MUSHclient's handlers

  /** CMUSHclientDoc::m_lastMousePosition. */
  #lastX = 0;
  #lastY = 0;
  /** How many times it was set. */
  #moves = 0;

  /**
   * `GetInfo` 283 and 284: the last position a move was handled at, in the
   * output area's pixels, and how many moves have been handled.
   */
  get lastPosition(): { readonly x: number; readonly y: number; readonly moves: number } {
    return { x: this.#lastX, y: this.#lastY, moves: this.#moves };
  }

  /** Mouse_Over_Miniwindow. */
  #over(x: number, y: number): Hit | null {
    const order = this.#engine.zOrder();
    for (let i = order.length - 1; i >= 0; i--) {
      const name = order[i]!;
      const w = this.#engine.mouse(name);
      if (!w || !w.show) continue;
      if (w.flags & (MINIWINDOW.DRAW_UNDERNEATH | MINIWINDOW.IGNORE_MOUSE)) continue;
      if (!inRect(w.rect, x, y)) continue;
      const rx = x - w.rect.left,
        ry = y - w.rect.top;
      const ids = [...w.hotspots.keys()].sort();
      for (const id of ids) {
        const h = w.hotspots.get(id)!;
        if (inRect(h, rx, ry)) return { window: w, name, id, hotspot: h };
      }
      return { window: w, name, id: "", hotspot: null };
    }
    return null;
  }

  /** Send_Mouse_Event_To_Plugin. The window is marked as executing while
   * the callback runs, and the mark it had before is put back after. */
  #send(w: WindowMouse, field: Field, hotspot: Hotspot, id: ByteString, flags = 0): void {
    const routine = hotspot[field];
    if (routine === "" || this.#dead) return;
    flags |= this.#keys;
    const plugin = w.callbackPlugin;
    if (plugin === "") {
      if (!this.#worldFound.get(`${w.name}\u0000${id}\u0000${field}`)) return;
    } else {
      if (this.#scripts.plugin(plugin) !== "enabled") return;
      if (!this.#scripts.has(plugin, routine)) return;
    }
    this.#holding(w, () => {
      const outcome = this.#scripts.call(plugin, routine, [flags, bytes(id)]);
      if (outcome.kind === "died") this.#dead = true;
    });
  }

  /** Runs `run` with the window marked as executing, so that it cannot be
   * deleted, and puts back the mark it had before (CBoolStateGuard). */
  #holding<T>(w: WindowMouse | null, run: () => T): T {
    if (!w) return run();
    const was = w.executing;
    w.executing = true;
    try {
      return run();
    } finally {
      w.executing = was;
    }
  }

  /** Mouse_Move_MiniWindow. Returns true when over a miniwindow. The window
   * under the pointer cannot be deleted until it returns. */
  moveAt(x: number, y: number): boolean {
    const hit = this.#over(x, y);
    return this.#holding(hit?.window ?? null, () => this.#mouseMove(x, y, hit));
  }

  #mouseMove(x: number, y: number, hit: Hit | null): boolean {
    const mw = hit?.window ?? null;
    const name = hit?.name ?? "";
    let oldOver = "";
    if (mw && hit) {
      mw.lastMouseX = x - mw.rect.left;
      mw.lastMouseY = y - mw.rect.top;
      mw.mouseUpdates++;
      oldOver = mw.mouseOver;
      if (mw.mouseDown === "") mw.mouseOver = hit.id;
    }
    this.#lastX = x;
    this.#lastY = y;
    this.#moves++;
    this.#scripts.mouseMoved?.(x, y, name);

    // a drag: moves go to the hotspot the button went down in
    if (this.#previous !== "") {
      const prev = this.#engine.mouse(this.#previous);
      if (prev) {
        prev.clientMouseX = x;
        prev.clientMouseY = y;
        if (prev.mouseDown !== "") {
          const h = prev.hotspots.get(prev.mouseDown);
          if (h) this.#send(prev, "dragMove", h, prev.mouseDown, prev.flagsOnMouseDown);
          return true;
        }
      }
    }

    // moved to another window (or none): cancel the mouse-over in the old one
    if (name !== this.#previous && this.#previous !== "") {
      const old = this.#engine.mouse(this.#previous);
      if (old) {
        old.lastMouseX = x - old.rect.left;
        old.lastMouseY = y - old.rect.top;
        old.mouseUpdates++;
        if (old.mouseOver !== "") {
          const id = old.mouseOver;
          const h = old.hotspots.get(id);
          old.mouseOver = "";
          if (h) this.#send(old, "cancelMouseOver", h, id);
          this.#previous = "";
        }
      }
    }

    if (mw && hit && !this.#captured) {
      if (
        (hit.hotspot === null || oldOver !== hit.id) &&
        oldOver !== "" &&
        name === this.#previous
      ) {
        const h = mw.hotspots.get(oldOver);
        if (h) this.#send(mw, "cancelMouseOver", h, oldOver);
      }
      // the hotspot again, in case a callback deleted it
      let hs = hit.hotspot ? (mw.hotspots.get(hit.id) ?? null) : null;
      if (hs) {
        if (mw.mouseDown !== "") return true;
        this.#previous = name;
        if (hit.id !== oldOver) {
          this.#send(mw, "mouseOver", hs, hit.id);
        } else if (hs.flags & 1) {
          // flag 1: every move over the hotspot, not only the first
          hs = mw.hotspots.get(hit.id) ?? null;
          if (hs) this.#send(mw, "mouseOver", hs, hit.id, MW_MOUSE.NOT_FIRST);
        }
      }
      return true;
    }
    return false;
  }

  /** Mouse_Down_MiniWindow. The window under the pointer cannot be deleted
   * until it returns. */
  downAt(x: number, y: number, flags: number): boolean {
    const hit = this.#over(x, y);
    return this.#holding(hit?.window ?? null, () => this.#mouseDown(x, y, flags, hit));
  }

  #mouseDown(x: number, y: number, flags: number, hit: Hit | null): boolean {
    const mw = hit?.window ?? null;
    let oldOver = "";
    if (mw && hit) {
      mw.lastMouseX = x - mw.rect.left;
      mw.lastMouseY = y - mw.rect.top;
      mw.mouseUpdates++;
      oldOver = mw.mouseOver;
      mw.mouseDown = hit.id;
    }
    // any button going down cancels a mouse-over
    if (this.#previous !== "") {
      const old = this.#engine.mouse(this.#previous);
      if (old) {
        const oldId = old === mw ? oldOver : old.mouseOver;
        if (oldId !== "") {
          const h = old.hotspots.get(oldId);
          old.mouseOver = "";
          if (h) this.#send(old, "cancelMouseOver", h, oldId);
          this.#previous = "";
        }
      }
    }
    if (mw && hit) {
      mw.mouseOver = "";
      const hs = hit.hotspot ? (mw.hotspots.get(hit.id) ?? null) : null;
      if (hs) {
        mw.flagsOnMouseDown = flags & (MW_MOUSE.LH | MW_MOUSE.RH | MW_MOUSE.DBL | MW_MOUSE.MIDDLE);
        this.#send(mw, "mouseDown", hs, hit.id, flags);
      }
      this.#previous = hit.name;
      this.#captured = true;
      return true;
    }
    return false;
  }

  /** Mouse_Up_MiniWindow. The window under the pointer cannot be deleted
   * until it returns. */
  upAt(x: number, y: number): boolean {
    const hit = this.#over(x, y);
    return this.#holding(hit?.window ?? null, () => this.#mouseUp(x, y, hit));
  }

  #mouseUp(x: number, y: number, hit: Hit | null): boolean {
    const mw = hit?.window ?? null;
    const name = hit?.name ?? "";
    let oldDownHere = "",
      oldDown = "",
      wasElsewhere = false;
    if (mw && hit) {
      mw.lastMouseX = x - mw.rect.left;
      mw.lastMouseY = y - mw.rect.top;
      mw.mouseUpdates++;
      oldDownHere = mw.mouseDown;
      mw.mouseOver = hit.id;
    }
    if (this.#previous !== "") {
      const p = this.#engine.mouse(this.#previous);
      if (p) {
        oldDown = p.mouseDown;
        p.mouseDown = "";
      }
    }
    if (mw) mw.mouseDown = "";

    // the end of a drag: the release callback
    if (this.#previous !== "") {
      const p = this.#engine.mouse(this.#previous);
      if (p) {
        p.clientMouseX = x;
        p.clientMouseY = y;
        if (oldDown !== "") {
          const h = p.hotspots.get(oldDown);
          if (h) this.#send(p, "dragRelease", h, oldDown, p.flagsOnMouseDown);
        }
      }
    }

    // released in another window (or none): cancel the mouse-down
    if (name !== this.#previous && this.#previous !== "") {
      this.#captured = false;
      const old = this.#engine.mouse(this.#previous);
      if (old) {
        old.lastMouseX = x - old.rect.left;
        old.lastMouseY = y - old.rect.top;
        old.mouseUpdates++;
        if (oldDown !== "") {
          const h = old.hotspots.get(oldDown);
          if (h) this.#send(old, "cancelMouseDown", h, oldDown, old.flagsOnMouseDown);
        }
      }
      this.#previous = "";
      wasElsewhere = true;
    }

    if (mw && hit) {
      mw.mouseDown = "";
      this.#captured = false;
      let hs = hit.hotspot ? (mw.hotspots.get(hit.id) ?? null) : null;
      if ((hs === null || oldDownHere !== hit.id) && oldDownHere !== "") {
        const h = mw.hotspots.get(oldDownHere);
        if (h) this.#send(mw, "cancelMouseDown", h, oldDownHere, mw.flagsOnMouseDown);
      }
      hs = hit.hotspot ? (mw.hotspots.get(hit.id) ?? null) : null;
      if (hs && oldDownHere === hit.id) {
        this.#send(mw, "mouseUp", hs, hit.id, mw.flagsOnMouseDown);
      }
      this.#previous = "";
      mw.mouseOver = "";
      this.moveAt(x, y); // no longer down, so perhaps over a hotspot again
      return true;
    }
    this.#captured = false; // the view releases its capture on any button up
    return wasElsewhere;
  }

  /** Mouse_Wheel_MiniWindow. The window under the pointer cannot be deleted
   * until it returns. */
  wheelAt(x: number, y: number, delta: number): boolean {
    const hit = this.#over(x, y);
    if (!hit) return false;
    return this.#holding(hit.window, () => {
      if (hit.hotspot) this.#send(hit.window, "scrollwheel", hit.hotspot, hit.id, delta);
      return true;
    });
  }
}
