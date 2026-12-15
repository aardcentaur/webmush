// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Miniwindow surfaces.
//
// In the engine a miniwindow is pixels plus fonts, images and hotspots; on the
// page it is a surface: a picture at a place, on a layer, with clickable areas.
// The page never draws into a surface and never interprets drawing calls; the
// engine works out every place and order by MUSHclient's rules and sends the
// result. One miniwindow pixel is one CSS pixel.

import type { Bytes, MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * A clickable area. The page uses it only to change the cursor
 * and show the tooltip at once; which hotspot a pointer event hits is decided
 * by the engine.
 */
export interface Hotspot {
  /** The hotspot's id as the plugin named it. */
  readonly id: Bytes;
  /** In the surface's pixels; `right` and `bottom` are exclusive, already resolved from MUSHclient's "0 or less means from the edge". */
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  /**
   * MUSHclient's cursor number for `WindowAddHotspot` (-1 none, 0 arrow,
   * 1 hand, 2 I-beam, 3 cross, 4 wait, 5 up arrow, 6 to 9 the sizing arrows,
   * 10 size all, 11 no, 12 help). The page maps it to a CSS cursor.
   */
  readonly cursor: number;
  /** Shown on hover; empty for none. */
  readonly tooltip: Bytes;
}

/**
 * Where the picture goes, in the output area's pixels, as the engine worked it
 * out from MUSHclient's position modes.
 *
 * - `none`: drawn at `left`, `top`, at its own size (`width` and `height`
 *   equal the picture's);
 * - `stretch`: scaled to fill the rectangle (the engine has already kept the
 *   aspect ratio where the mode asks for it). The engine does not send it:
 *   MUSHclient does not stretch a miniwindow's picture;
 * - `tile`: repeated to fill the rectangle. Pointer positions over a tiled
 *   surface are reported from its origin without folding them into one tile.
 */
export interface Placement {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly fit: "none" | "stretch" | "tile";
}

/**
 * Which layer and where in it. Back to front: the output's
 * background; surfaces with `underneath`; the output text; every other
 * surface. Within a layer the page orders by `order`, lower first; the
 * engine assigns it from MUSHclient's z-order and name, and re-sends `layer`
 * for every surface whose `order`, `underneath` or `ignoreMouse` changes.
 *
 * A surface drawn `underneath` or with `ignoreMouse` never takes the
 * pointer: the page's hit test passes over it to whatever lies below (a
 * surface behind it, or the output text), as MUSHclient's view passes over
 * such windows.
 */
export interface Layer {
  readonly underneath: boolean;
  readonly order: number;
  /** True when the miniwindow was made with MUSHclient's ignore-mouse flag; absent otherwise. */
  readonly ignoreMouse?: boolean;
}

/**
 * One change to a surface. In the order they happened, with pixels in between
 * .
 *
 * - `create`: a new surface, not yet visible, with no pixels yet. `surface`
 *   is the engine's number for it from now on; `name` is the miniwindow's name.
 * - `pixels`: the picture and the current hotspots. Sent once per task for
 *   each changed visible surface, and at once on `Repaint`.
 *   `rgba` is 8-bit red, green, blue, alpha per pixel, rows top first, not
 *   premultiplied (the layout of the browser's `ImageData`); the engine has
 *   already made the transparent colour of a transparent window fully
 *   transparent. The page owns the bytes (they are handed over, transfer.ts).
 * - `move`: a new placement. `size`: the picture's size changed
 *   (`WindowResize`); new pixels follow.
 * - `show`, `hide`: visibility. A hidden surface gets no pixels until shown.
 * - `layer`: a new layer or order. `delete`: gone; the number is not reused.
 */
export type SurfaceChange =
  | {
      readonly op: "create";
      readonly surface: number;
      readonly name: Bytes;
      readonly width: number;
      readonly height: number;
      readonly placement: Placement;
      readonly layer: Layer;
    }
  | {
      readonly op: "pixels";
      readonly surface: number;
      readonly width: number;
      readonly height: number;
      readonly rgba: Uint8Array;
      readonly hotspots: readonly Hotspot[];
    }
  | { readonly op: "move"; readonly surface: number; readonly placement: Placement }
  | {
      readonly op: "size";
      readonly surface: number;
      readonly width: number;
      readonly height: number;
    }
  | { readonly op: "show"; readonly surface: number }
  | { readonly op: "hide"; readonly surface: number }
  | { readonly op: "layer"; readonly surface: number; readonly layer: Layer }
  | { readonly op: "delete"; readonly surface: number };

/**
 * Engine to page: a miniwindow was created, changed, moved, shown, hidden,
 * re-layered or deleted; its pixels and its hotspots.
 */
export interface SurfaceMessage extends MessageBase<"surface"> {
  readonly change: SurfaceChange;
}

/**
 * What the pointer did over a surface. Touch is reported as
 * the matching mouse events.
 *
 * - `move`: at most one per drawn frame (the engine also drops moves that
 *   have been overtaken);
 * - `down`, `up`: a button pressed or released (`double` on the second press
 *   of a double click);
 * - `leave`: the pointer left the surface;
 * - `wheel`: the wheel turned (`wheel` says which way and how far).
 */
export type PointerEvent = "move" | "down" | "up" | "leave" | "wheel";

/**
 * Page to engine: a mouse or touch event over a surface. The
 * engine decides which hotspot was hit, by MUSHclient's rules, and runs the
 * plugin's callback as a task. So the message carries the position, not a
 * hotspot.
 */
export interface PointerMessage extends MessageBase<"pointer"> {
  readonly surface: number;
  readonly event: PointerEvent;
  /** In the surface's pixels (CSS pixels from its top left corner). */
  readonly x: number;
  readonly y: number;
  /** The button that went down or up; null for other events. */
  readonly button: "left" | "right" | "middle" | null;
  readonly double: boolean;
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  /**
   * For `wheel`: the amount as Windows reports it, which MUSHclient passes to a hotspot's
   * wheel callback: a multiple of 120, 120 per notch, positive when turned away from the
   * player (scrolling up) and negative when turned towards the player (scrolling down);
   * 0 for other events. The page adds up fine scrolling and sends whole notches only.
   */
  readonly wheel: number;
}

const hotspotSchema = s.object({
  id: s.bytes,
  left: s.integer,
  top: s.integer,
  right: s.integer,
  bottom: s.integer,
  cursor: s.integer,
  tooltip: s.bytes,
});
const placementSchema = s.object({
  left: s.number,
  top: s.number,
  width: s.number,
  height: s.number,
  fit: s.oneOf("none", "stretch", "tile"),
});
const layerSchema = s.object({
  underneath: s.boolean,
  order: s.integer,
  ignoreMouse: s.optional(s.boolean),
});
const surfaceChangeSchema = s.union(
  s.object({
    op: s.literal("create"),
    surface: s.integer,
    name: s.bytes,
    width: s.integer,
    height: s.integer,
    placement: placementSchema,
    layer: layerSchema,
  }),
  s.object({
    op: s.literal("pixels"),
    surface: s.integer,
    width: s.integer,
    height: s.integer,
    rgba: s.bytes,
    hotspots: s.array(hotspotSchema),
  }),
  s.object({ op: s.literal("move"), surface: s.integer, placement: placementSchema }),
  s.object({ op: s.literal("size"), surface: s.integer, width: s.integer, height: s.integer }),
  s.object({ op: s.literal("show"), surface: s.integer }),
  s.object({ op: s.literal("hide"), surface: s.integer }),
  s.object({ op: s.literal("layer"), surface: s.integer, layer: layerSchema }),
  s.object({ op: s.literal("delete"), surface: s.integer }),
);
export const surfaceSchema = s.object({
  ...envelopeFields("surface"),
  change: surfaceChangeSchema,
});
export const pointerSchema = s.object({
  ...envelopeFields("pointer"),
  surface: s.integer,
  event: s.oneOf("move", "down", "up", "leave", "wheel"),
  x: s.number,
  y: s.number,
  button: s.union(s.oneOf("left", "right", "middle"), s.nil),
  double: s.boolean,
  shift: s.boolean,
  ctrl: s.boolean,
  alt: s.boolean,
  wheel: s.number,
});

export const surfaceAgree: [
  s.Equal<s.Infer<typeof hotspotSchema>, Hotspot>,
  s.Equal<s.Infer<typeof surfaceChangeSchema>, SurfaceChange>,
  s.Equal<s.Infer<typeof surfaceSchema>, SurfaceMessage>,
  s.Equal<s.Infer<typeof pointerSchema>, PointerMessage>,
] = [true, true, true, true];
