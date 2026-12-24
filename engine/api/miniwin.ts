// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The miniwindow engine as the rest of the engine sees it.
// Types only; the implementation is engine/miniwin.

import type { AnswerValue, MenuAsk } from "../../protocol/ask.ts";
import type { Effect } from "../../protocol/session.ts";
import type { SurfaceChange } from "../../protocol/surface.ts";
import type { ScriptOutcome } from "./script.ts";
import type { ImageResult, LuaValue, ScaledBlend, VmHost } from "./vm.ts";

// Strings: MUSHclient's are byte strings. Names (window, font, image and
// hotspot ids) are JavaScript strings holding one byte per character, as the
// world-function binding passes names; other string arguments may be given
// that way or as bytes.

/** A string holding one byte per UTF-16 code unit (U+0000..U+00FF). */
export type ByteString = string;

/** A string argument that is not a name: bytes, or a byte string. */
export type ByteText = Uint8Array | ByteString;

/** A colour as Windows stores it: 0x00BBGGRR (red in the low byte). */
export type Colorref = number;

/** What an information function returns: a number, a boolean, a byte
 * string, a list of byte strings, or nil (`null`). */
export type MiniwinValue = number | boolean | ByteString | readonly ByteString[] | null;

/** The files WindowLoadImage reads and WindowWrite writes (the world's
 * virtual file system, implemented by engine/storage). Paths are as the plugin gave
 * them. */
export interface MiniwinFiles {
  /** The whole file, or null if there is no such file. */
  read(path: ByteString): Uint8Array | null;
  /** Writes the whole file. 0 when written, eCouldNotOpenFile (30013) if it
   * could not be opened (for example its folder does not exist), or
   * eLogFileBadWrite (30016) if the bytes could not be written to it. */
  write(path: ByteString, bytes: Uint8Array): number;
  /** Where WindowLoadImage also looks for a bitmap with a relative name
   * (`readImageFile` in engine/miniwin/images.ts). Without it there is no
   * search. */
  readonly installFolder?: ByteString;
  /** The full path a path names, as the store resolves it, or null if it
   * cannot. AddFont compares it with the font files loaded when the world
   * opened. Without it the path is compared as given. */
  fullPath?(path: ByteString): ByteString | null;
}

// ---------------------------------------------------------------------------
// Glyph shapes: positions and widths come from the font
// tables; only a character's shape comes from a glyph source.
// ---------------------------------------------------------------------------

/** The font a glyph is drawn in. */
export interface GlyphFont {
  /** The family of the file that answers (after substitution). */
  readonly family: string;
  /** The font file's bytes and face index, or null when the engine has no
   * file at all (a source may then draw nothing). */
  readonly file: Uint8Array | null;
  readonly faceIndex: number;
  readonly bold: boolean;
  readonly italic: boolean;
  /** Bold or italic asked for but not in the file: GDI emboldens or slants. */
  readonly syntheticBold: boolean;
  readonly syntheticItalic: boolean;
  /** Pixels per em. */
  readonly ppem: number;
  /** The font's ascent and descent in pixels (TEXTMETRIC). */
  readonly ascent: number;
  readonly descent: number;
}

/**
 * One character's coverage, as 0..255 per pixel. The image's origin is the
 * top-left of the character cell: the pen's x, and the y of the cell's top
 * (the baseline is `ascent` below it). `left` and `top` place the image
 * relative to that origin and may be negative.
 */
export interface GlyphImage {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly alpha: Uint8Array;
}

/** Draws one character of a font at a size into a small buffer. Must be
 * synchronous. */
export interface GlyphSource {
  /** `unit` is a UTF-16 code unit; null or an empty image draws nothing. */
  draw(font: GlyphFont, unit: number): GlyphImage | null;
}

// ---------------------------------------------------------------------------
// What the page-facing package reads: changed pictures and state changes
// ---------------------------------------------------------------------------

/** What changed in a miniwindow. "pixels": drawing changed its picture;
 * the others are state changes (creating, moving, resizing, showing,
 * hiding, re-layering, deleting), sent as they happen, in order with the
 * pixels. */
export type MiniwinChangeKind =
  | "created"
  | "deleted"
  | "pixels"
  | "resized"
  | "moved"
  | "shown"
  | "hidden"
  | "zorder"
  | "hotspots";

export type MiniwinChangeListener = (name: ByteString, kind: MiniwinChangeKind) => void;

/** A hotspot as WindowAddHotspot made it (rectangle already fixed: a
 * right or bottom of zero or less counted from the window's edge). */
export interface MiniwinHotspot {
  readonly id: ByteString;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly mouseOver: ByteString;
  readonly cancelMouseOver: ByteString;
  readonly mouseDown: ByteString;
  readonly cancelMouseDown: ByteString;
  readonly mouseUp: ByteString;
  readonly tooltip: ByteString;
  readonly cursor: number;
  readonly flags: number;
  readonly dragMove: ByteString;
  readonly dragRelease: ByteString;
  readonly dragFlags: number;
  /** WindowScrollwheelHandler's callback. */
  readonly scrollwheel: ByteString;
}

/** A miniwindow's state, without its pixels. */
export interface MiniwinState {
  readonly name: ByteString;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** MUSHclient's position mode (0..13) */
  readonly position: number;
  /** MUSHclient's flags (miniwin.* constants) */
  readonly flags: number;
  readonly backgroundColour: Colorref;
  readonly show: boolean;
  readonly zOrder: number;
  /** The plugin that created it (WindowInfo 23). */
  readonly plugin: ByteString;
  readonly hotspots: readonly MiniwinHotspot[];
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/** What the engine is given when it is made. */
export interface MiniwinOptions {
  /** The host's image decoder (VmHost.decodeImage). Without it every image
   * is eUnableToLoadImage. */
  readonly decodeImage?: (image: Uint8Array, swapAlpha: boolean) => ImageResult;
  /** The host's alpha blending (VmHost.blendScaled); false if it could not
   * blend. Without it, or when it answers false, a WindowDrawImageAlpha
   * that has pixels to blend is eUnableToLoadImage. */
  readonly blendScaled?: (blend: ScaledBlend) => boolean;
  /** The host's blend modes (VmHost.blendPixels). Without them a
   * WindowBlendImage that has pixels to blend is eUnableToLoadImage. */
  readonly blendPixels?: VmHost["blendPixels"];
  /** Font files, as bytes. */
  readonly fonts?: readonly Uint8Array[];
  /** Families tried, in order, after Windows' own substitute when a plugin
   * asks for a font the engine does not have. */
  readonly proportionalDefaults?: readonly string[];
  readonly fixedDefaults?: readonly string[];
  /** Gives the names of the world's output and input fonts, asked at each
   * request for a font the engine does not have. Without it there are no
   * names. */
  readonly worldFonts?: () => readonly ByteString[];
  /** Told the first time WindowFont asks for a family the engine does not
   * have, with the name asked for and the family used in its place. */
  readonly fontMissing?: (name: ByteString, fallback: string) => void;
  readonly glyphs?: GlyphSource;
  readonly files?: MiniwinFiles;
  /** The plugin making the current call (WindowInfo 23, hotspots); "" for
   * the world's own script. Default: always "". */
  readonly currentPlugin?: () => ByteString;
  /** Unix seconds, for WindowInfo 21 (creation time). */
  readonly now?: () => number;
  /** MUSHclient's one Mersenne Twister, shared with MtSrand and MtRand, for
   * the dissolve blend and the noise filters. Default: Math.random. */
  readonly random?: { real(): number };
}

/**
 * One method per `Window*` function, with MUSHclient's arguments (numbers as
 * Lua gives them; the engine applies the C conversions: truncation to long
 * or short, floats) and MUSHclient's return codes. Optional arguments take
 * MUSHclient's defaults. Argument type errors are raised by the
 * world-function binding before the call arrives, not by the engine.
 */
export interface MiniwinEngine {
  // windows
  WindowCreate(
    name: ByteString,
    left: number,
    top: number,
    width: number,
    height: number,
    position: number,
    flags: number,
    background: number,
  ): number;
  WindowShow(name: ByteString, show?: boolean): number;
  WindowDelete(name: ByteString): number;
  WindowPosition(
    name: ByteString,
    left: number,
    top: number,
    position: number,
    flags: number,
  ): number;
  WindowSetZOrder(name: ByteString, order: number): number;
  WindowResize(name: ByteString, width: number, height: number, background: number): number;
  WindowInfo(name: ByteString, infoType: number): MiniwinValue;
  WindowList(): MiniwinValue;
  WindowWrite(name: ByteString, fileName: ByteText): number;
  // pixels and shapes
  WindowSetPixel(name: ByteString, x: number, y: number, colour: number): number;
  WindowGetPixel(name: ByteString, x: number, y: number): number;
  WindowRectOp(
    name: ByteString,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    colour1: number,
    colour2?: number,
  ): number;
  WindowCircleOp(
    name: ByteString,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    brushStyle?: number,
    extra1?: number,
    extra2?: number,
    extra3?: number,
    extra4?: number,
  ): number;
  WindowLine(
    name: ByteString,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
  ): number;
  WindowArc(
    name: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
  ): number;
  WindowBezier(
    name: ByteString,
    points: ByteText,
    penColour: number,
    penStyle: number,
    penWidth: number,
  ): number;
  WindowPolygon(
    name: ByteString,
    points: ByteText,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    brushStyle?: number,
    close?: boolean,
    winding?: boolean,
  ): number;
  WindowGradient(
    name: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    startColour: number,
    endColour: number,
    mode: number,
  ): number;
  WindowFilter(
    name: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    operation: number,
    options: number,
  ): number;
  // fonts and text
  WindowFont(
    name: ByteString,
    fontId: ByteString,
    fontName: ByteText,
    size: number,
    bold?: boolean,
    italic?: boolean,
    underline?: boolean,
    strikeout?: boolean,
    charset?: number,
    pitchAndFamily?: number,
  ): number;
  WindowFontInfo(name: ByteString, fontId: ByteString, infoType: number): MiniwinValue;
  WindowFontList(name: ByteString): MiniwinValue;
  WindowText(
    name: ByteString,
    fontId: ByteString,
    text: ByteText,
    left: number,
    top: number,
    right: number,
    bottom: number,
    colour: number,
    unicode?: boolean,
  ): number;
  WindowTextWidth(name: ByteString, fontId: ByteString, text: ByteText, unicode?: boolean): number;
  // images
  WindowLoadImage(name: ByteString, imageId: ByteString, fileName: ByteText): number;
  WindowLoadImageMemory(
    name: ByteString,
    imageId: ByteString,
    buffer: ByteText,
    alpha?: boolean,
  ): number;
  WindowCreateImage(
    name: ByteString,
    imageId: ByteString,
    row1: number,
    row2: number,
    row3: number,
    row4: number,
    row5: number,
    row6: number,
    row7: number,
    row8: number,
  ): number;
  WindowImageFromWindow(name: ByteString, imageId: ByteString, sourceWindow: ByteString): number;
  WindowImageList(name: ByteString): MiniwinValue;
  WindowImageInfo(name: ByteString, imageId: ByteString, infoType: number): MiniwinValue;
  WindowDrawImage(
    name: ByteString,
    imageId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode?: number,
    srcLeft?: number,
    srcTop?: number,
    srcRight?: number,
    srcBottom?: number,
  ): number;
  WindowImageOp(
    name: ByteString,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    imageId: ByteString,
    ellipseWidth?: number,
    ellipseHeight?: number,
  ): number;
  WindowTransformImage(
    name: ByteString,
    imageId: ByteString,
    left: number,
    top: number,
    mode: number,
    mxx: number,
    mxy: number,
    myx: number,
    myy: number,
  ): number;
  WindowBlendImage(
    name: ByteString,
    imageId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode: number,
    opacity?: number,
    srcLeft?: number,
    srcTop?: number,
    srcRight?: number,
    srcBottom?: number,
  ): number;
  WindowMergeImageAlpha(
    name: ByteString,
    imageId: ByteString,
    maskId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode: number,
    opacity?: number,
    srcLeft?: number,
    srcTop?: number,
    srcRight?: number,
    srcBottom?: number,
  ): number;
  WindowDrawImageAlpha(
    name: ByteString,
    imageId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    opacity?: number,
    srcLeft?: number,
    srcTop?: number,
    srcRight?: number | null,
    srcBottom?: number | null,
  ): number;
  WindowGetImageAlpha(
    name: ByteString,
    imageId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    srcLeft?: number,
    srcTop?: number,
  ): number;
  // hotspots
  WindowAddHotspot(
    name: ByteString,
    hotspotId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mouseOver?: ByteString,
    cancelMouseOver?: ByteString,
    mouseDown?: ByteString,
    cancelMouseDown?: ByteString,
    mouseUp?: ByteString,
    tooltip?: ByteText,
    cursor?: number,
    flags?: number,
  ): number;
  WindowDeleteHotspot(name: ByteString, hotspotId: ByteString): number;
  WindowDeleteAllHotspots(name: ByteString): number;
  WindowHotspotList(name: ByteString): MiniwinValue;
  WindowHotspotInfo(name: ByteString, hotspotId: ByteString, infoType: number): MiniwinValue;
  WindowMoveHotspot(
    name: ByteString,
    hotspotId: ByteString,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): number;
  WindowHotspotTooltip(name: ByteString, hotspotId: ByteString, tooltip: ByteText): number;
  WindowDragHandler(
    name: ByteString,
    hotspotId: ByteString,
    moveCallback?: ByteString,
    releaseCallback?: ByteString,
    flags?: number,
  ): number;
  WindowScrollwheelHandler(name: ByteString, hotspotId: ByteString, callback?: ByteString): number;

  // --- for the page-facing package and the binding

  /** Calls `listener` after each change to a miniwindow. Returns a function
   * that removes it. */
  onChanged(listener: MiniwinChangeListener): () => void;
  /** The names of the miniwindows, in creation order. */
  names(): readonly ByteString[];
  /** A miniwindow's state, or null if there is none of that name. */
  state(name: ByteString): MiniwinState | null;
  /** A copy of a miniwindow's pixels as RGBA bytes (alpha 255), top row
   * first, width x height; null if there is none of that name. */
  pixels(
    name: ByteString,
  ): { readonly width: number; readonly height: number; readonly rgba: Uint8Array } | null;
}

// ---------------------------------------------------------------------------
// What the worker's start-up gives the miniwindow package (engine/miniwin
// session.ts): the page, the end of each task, the scripts, the waiting
// call, and the shipped fonts.
// ---------------------------------------------------------------------------

/** Where surface changes and the text rectangle go: the start-up wraps each
 * in its page message (`surface`, `effect`) and posts it, handing over the
 * pixel bytes (the page owns them). */
export interface MiniwinPage {
  surface(change: SurfaceChange): void;
  effect(effect: Extract<Effect, { readonly effect: "textRectangle" }>): void;
}

/** The end of each task (a chunk of bytes, a command, a timer check, a
 * page event...). The listener runs after the task's last script, before
 * the next task. Returns a function that removes it. */
export interface MiniwinTaskEnd {
  onTaskEnd(listener: () => void): () => void;
}

/**
 * The scripts, for hotspot callbacks. Plugin ids are byte strings; "" is the
 * world's own script.
 */
export interface MiniwinScripts {
  /** Queues `run` as a task: it runs after the tasks before it, alone. */
  submit(run: () => void): void;
  /** "enabled", "disabled", or "absent" (no such plugin). The world ("") is
   * always "enabled". */
  plugin(id: ByteString): "enabled" | "disabled" | "absent";
  /** Whether the plugin's (or world's) script has a function of this name
   * (MUSHclient's GetDispid). */
  has(plugin: ByteString, name: ByteString): boolean;
  /**
   * Calls `name(args...)` in the plugin's state with that plugin current, as
   * the core calls any plugin callback: an error, a stop, a stop-and-disable
   * or the module dying is reported and handled there (the player is told,
   * the plugin disabled, the task abandoned). Returns how it ended.
   */
  call(plugin: ByteString, name: ByteString, args: readonly LuaValue[]): ScriptOutcome;
  /** OnPluginMouseMoved in every plugin (x, y in output-area pixels; the
   * miniwindow under the mouse or ""). Optional. */
  mouseMoved?(x: number, y: number, window: ByteString): void;
}

/** How a waiting call ended: answered with a value, cancelled by the
 * player, stopped from the page (the script then ends as a stopped script
 * does), or impossible (no shared memory: a Lua error with this message). */
export type MiniwinAskResult =
  | { readonly status: "answered"; readonly value: AnswerValue }
  | { readonly status: "cancelled" }
  | { readonly status: "stopped" }
  | { readonly status: "unavailable"; readonly message: string };

/** The waiting call for WindowMenu: posts the request for the calling
 * plugin ("" for the world) and sleeps until the page answers. */
export interface MiniwinAsker {
  ask(request: MenuAsk, plugin: ByteString): MiniwinAskResult;
}

/** The fonts WebMUSH ships, in the store. */
export interface MiniwinFontStore {
  /** The shipped font files: their paths in the store and which default
   * each family serves when a plugin asks for a font that is not there. */
  list(): readonly { readonly path: ByteString; readonly role: "proportional" | "fixed" }[];
  /** The file's bytes, or null if it cannot be read. */
  read(path: ByteString): Uint8Array | null;
}

/** The font files in the install folder, loaded when a world opens as AddFont loads a file. */
export interface MiniwinLocalFonts {
  /** Their full paths, in the order they are loaded. */
  list(): readonly ByteString[];
  /** The file's bytes, or null if it cannot be read. */
  read(path: ByteString): Uint8Array | null;
}
