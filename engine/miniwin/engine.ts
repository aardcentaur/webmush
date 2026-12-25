// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The miniwindow engine: named miniwindows with their fonts, images and
// hotspots, and one method per Window* function. Types: engine/api/miniwin.ts.
//
// Structure, validation order, return codes and argument defaults follow
// MUSHclient (external/mushclient-fiendish): miniwindow.cpp,
// scripting/methods/methods_miniwindows.cpp and scripting/lua_methods.cpp.
// It draws by itself (gdi.ts, edge.ts, pixelops.ts) and sends nothing
// anywhere: listeners hear "changed".

import type {
  ByteString,
  ByteText,
  GlyphFont,
  GlyphSource,
  MiniwinChangeKind,
  MiniwinChangeListener,
  MiniwinEngine,
  MiniwinFiles,
  MiniwinHotspot,
  MiniwinOptions,
  MiniwinState,
  MiniwinValue,
} from "../api/miniwin.ts";
import type { ScaledBlend } from "../api/vm.ts";
import { dibFromBitmap, dibFromSurface, dibToSurface } from "./dib.ts";
import { drawEdge } from "./edge.ts";
import { isSfnt } from "./fontfile.ts";
import { ansiUnits, type Font, FontLibrary, FALLBACK_FAMILY, utf8Units } from "./fonts.ts";
import { type Brush, Gdi, newDeviceContext, type Pen, type ShapeKind } from "./gdi.ts";
import {
  type Bitmap,
  bitmapFromImage,
  deviceBitmap,
  encodeBmp,
  encodePng,
  type ImageDecoder,
  monoImage,
  readImageFile,
} from "./images.ts";
import {
  BLEND_MODES,
  blendBuffers,
  type BlendPixels,
  filterBuffer,
  normalizeOpacity,
  type RandomSource,
  simpleOpacity,
  u8,
} from "./pixelops.ts";
import { layoutWindows, type OutputSize, type WindowLayout, type WindowRect } from "./placement.ts";
import { colorref, type Point, Surface } from "./raster.ts";

/** MUSHclient's return codes (scripting/errors.h). */
export const E = {
  eOK: 0,
  eNoNameSpecified: 30003,
  eInvalidObjectLabel: 30008,
  eCouldNotOpenFile: 30013,
  eLogFileBadWrite: 30016,
  eUnknownOption: 30025,
  eBadParameter: 30046,
  eFileNotFound: 30051,
  eCannotAddFont: 30065,
  ePenStyleNotValid: 30066,
  eUnableToLoadImage: 30067,
  eImageNotInstalled: 30068,
  eInvalidNumberOfPoints: 30069,
  eInvalidPoint: 30070,
  eHotspotPluginChanged: 30071,
  eItemInUse: 30063,
  eHotspotNotInstalled: 30072,
  eNoSuchWindow: 30073,
  eBrushStyleNotValid: 30074,
} as const;

// --- C conversions of Lua numbers, as MUSHclient's C++ receives them
/** double to long. The fraction is dropped. A number that does not fit
 * becomes the lowest long, as the Windows compiler converts it. */
const L = (d: number): number => (fitsLong(d) ? Math.trunc(d) | 0 : -2147483648);
/** double to short. */
const H = (d: number): number => (L(d) << 16) >> 16;
/** double to float. */
const F = (d: number): number => Math.fround(d);

const INT_MAX = 0x7fffffff;

/** Whether a number truncates to a C long: finite, and inside the 32-bit
 * range once its fraction is dropped. The image functions refuse a
 * coordinate that does not (eBadParameter). */
export const fitsLong = (d: number): boolean => d > -2147483649 && d < 2147483648;

const bytesOf = (t: ByteText): Uint8Array =>
  typeof t === "string" ? Uint8Array.from(t, (c) => c.charCodeAt(0) & 0xff) : t;
function textOf(t: ByteText): ByteString {
  if (typeof t === "string") return t;
  let s = "";
  for (let i = 0; i < t.length; i += 8192) s += String.fromCharCode(...t.subarray(i, i + 8192));
  return s;
}

/** MUSHclient's CheckLabel(name, true): a letter, then letters, digits,
 * underscores and full stops. */
const badLabel = (s: string): boolean => s.length > 0 && !/^[A-Za-z][A-Za-z0-9_.]*$/.test(s);

/** A hotspot as the engine keeps it. */
export interface Hotspot {
  left: number;
  top: number;
  right: number;
  bottom: number;
  mouseOver: string;
  cancelMouseOver: string;
  mouseDown: string;
  cancelMouseDown: string;
  mouseUp: string;
  tooltip: string;
  cursor: number;
  flags: number;
  dragMove: string;
  dragRelease: string;
  dragFlags: number;
  scrollwheel: string;
}

/** miniwindow.h flags. */
export const MINIWINDOW = {
  DRAW_UNDERNEATH: 0x01,
  ABSOLUTE_LOCATION: 0x02,
  TRANSPARENT: 0x04,
  IGNORE_MOUSE: 0x08,
  KEEP_HOTSPOTS: 0x10,
} as const;

/** A window's mouse state (CMiniWindow's members that the view's mouse
 * handlers read and write), for mouse.ts. */
export interface WindowMouse {
  readonly name: string;
  readonly show: boolean;
  readonly flags: number;
  /** Where it was last drawn (m_rect), in output-area pixels. */
  readonly rect: WindowRect;
  readonly hotspots: ReadonlyMap<string, Hotspot>;
  /** The plugin whose functions the hotspots call (m_sCallbackPlugin). */
  readonly callbackPlugin: string;
  mouseOver: string;
  mouseDown: string;
  flagsOnMouseDown: number;
  lastMouseX: number;
  lastMouseY: number;
  mouseUpdates: number;
  clientMouseX: number;
  clientMouseY: number;
  /** A callback of this window is running, or a mouse handler has it under
   * the pointer (m_bExecutingScript). It cannot be deleted. */
  executing: boolean;
  /** A WindowAddHotspot on this window is running (m_pAddingHotspot). */
  addingHotspot: boolean;
}

class Window implements WindowMouse {
  readonly name: string;
  left = 0;
  top = 0;
  width = 0;
  height = 0;
  position = 0;
  flags = 0;
  background = 0;
  show = false;
  tempHide = false;
  zOrder = 0;
  plugin = "";
  callbackPlugin = "";
  mouseOver = "";
  mouseDown = "";
  flagsOnMouseDown = 0;
  lastMouseX = 0;
  lastMouseY = 0;
  mouseUpdates = 0;
  clientMouseX = 0;
  clientMouseY = 0;
  executing = false;
  addingHotspot = false;
  rect: WindowRect = { left: 0, top: 0, right: 0, bottom: 0 };
  created = 0;
  /** The bitmap. It is at least one pixel each way, also where `width` or
   * `height` is 0. */
  surface = new Surface(1, 1);
  gdi = new Gdi(this.surface, newDeviceContext());
  readonly fonts = new Map<string, Font>();
  readonly images = new Map<string, Bitmap>();
  readonly hotspots = new Map<string, Hotspot>();

  constructor(name: string) {
    this.name = name;
  }

  /** miniwindow.cpp FixRight: a right of zero or less counts from the right edge. */
  fixRight(r: number): number {
    return r <= 0 ? this.width + r : r;
  }
  fixBottom(b: number): number {
    return b <= 0 ? this.height + b : b;
  }
  deleteAllHotspots(): void {
    this.hotspots.clear();
    this.mouseOver = "";
    this.mouseDown = "";
    this.callbackPlugin = "";
  }
}

/** ValidatePenStyle. A dashed pen wider than 1 needs a cap or join flag, as
 * in Fiendish's MUSHclient. Unknown styles, caps and joins are refused. */
function validPen(style: number, width: number): boolean {
  const st = style & 0x0f,
    cap = style & 0xf00,
    join = style & 0xf000;
  if (st === 1 || st === 2 || st === 3 || st === 4) {
    if (width > 1 && cap === 0 && join === 0) return false;
  } else if (st !== 0 && st !== 5 && st !== 6) return false;
  return (
    (cap === 0 || cap === 0x100 || cap === 0x200) &&
    (join === 0 || join === 0x1000 || join === 0x2000)
  );
}

/** MakeAPen: CreatePen, or ExtCreatePen (geometric) when an end cap or join
 * is given. */
function makePen(colour: number, style: number, width: number): Pen {
  const ext = (style & 0xf00) !== 0 || (style & 0xf000) !== 0;
  const caps = ["round", "square", "flat"] as const;
  const joins = ["round", "bevel", "miter"] as const;
  return {
    colour: colorref(colour),
    style: style & 0x0f,
    width: width < 1 ? 1 : width,
    geometric: ext || width > 1,
    cap: caps[(style & 0xf00) >> 8] ?? "round",
    join: joins[(style & 0xf000) >> 12] ?? "round",
  };
}

/** ValidateBrushStyle (miniwindow.cpp). Null for an unknown style. */
function makeBrush(style: number, penColour: number, brushColour: number): Brush | null {
  if (style === 0) return { kind: "solid", colour: colorref(brushColour) };
  if (style === 1) return { kind: "null" };
  if (style >= 2 && style <= 7) return { kind: "hatch", style, colour: colorref(penColour) };
  if (style >= 8 && style <= 12) return { kind: "pattern", style };
  return null;
}

/** StringToVector(Points, ",") with trimming, then each item must be
 * IsStringNumber(item, true): an optional sign and digits. Null for a bad
 * point. */
function parsePoints(points: string): { count: number; pts: Point[] | null } {
  const t = points.trim();
  const items = t ? t.split(",").map((x) => x.trim()) : [];
  const pts: Point[] = [];
  for (let i = 0; i + 1 < items.length; i += 2) {
    if (!/^[+-]?[0-9]+$/.test(items[i]!) || !/^[+-]?[0-9]+$/.test(items[i + 1]!)) {
      return { count: items.length, pts: null };
    }
    pts.push([parseInt(items[i]!, 10), parseInt(items[i + 1]!, 10)]);
  }
  return { count: items.length, pts };
}

/** A path with A to Z lower-cased, as MUSHclient's set of added font names compares. */
function lowerAscii(p: string): string {
  return p.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** The engine. See MiniwinEngine for the interface. */
export class Miniwindows implements MiniwinEngine {
  readonly #windows = new Map<string, Window>();
  readonly #listeners = new Set<MiniwinChangeListener>();
  readonly #fonts = new FontLibrary();
  /** AddFont's paths that added a font: lower-cased, to the path as first given. */
  readonly #addedFonts = new Map<string, string>();
  /** The full paths of the font files loaded when the world opened, lower-cased. */
  readonly #localFonts = new Set<string>();
  /** The missing families that `#fontMissing` was told of, lower-cased. */
  readonly #missingFonts = new Set<string>();
  readonly #fontMissing: ((name: ByteString, fallback: string) => void) | null;
  readonly #decodeImage: ImageDecoder | null;
  readonly #blendScaled: ((blend: ScaledBlend) => boolean) | null;
  readonly #blendPixels: BlendPixels;
  readonly #glyphs: GlyphSource | null;
  readonly #files: MiniwinFiles | null;
  readonly #plugin: () => string;
  readonly #now: () => number;
  /** The generator for the dissolve blend and the noise filters. In a world it
   * is the one MtSrand and MtRand use. */
  readonly random: RandomSource;

  constructor(options: MiniwinOptions = {}) {
    this.#decodeImage = options.decodeImage ?? null;
    this.#blendScaled = options.blendScaled ?? null;
    this.#blendPixels = options.blendPixels ?? (() => false);
    this.#glyphs = options.glyphs ?? null;
    this.#files = options.files ?? null;
    this.#fontMissing = options.fontMissing ?? null;
    this.#plugin = options.currentPlugin ?? (() => "");
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.random = options.random ?? { real: () => Math.random() };
    for (const f of options.fonts ?? []) this.#fonts.add(f);
    this.#fonts.proportionalDefaults = [...(options.proportionalDefaults ?? [])];
    this.#fonts.fixedDefaults = [...(options.fixedDefaults ?? [])];
    if (options.worldFonts) this.#fonts.worldFonts = options.worldFonts;
  }

  /** Adds a font file after start-up: TrueType, OpenType, a collection, or
   * a Windows bitmap font. Returns the families it holds; throws when the
   * bytes are not a font this engine reads. A glyph source that can prepare
   * a file ahead of drawing (the browser's) is given it now. */
  addFont(bytes: Uint8Array): string[] {
    const families = this.#fonts.add(bytes);
    const prepare = (this.#glyphs as { prepare?: (file: Uint8Array) => void } | null)?.prepare;
    if (prepare && isSfnt(bytes)) prepare.call(this.#glyphs, bytes);
    return families;
  }

  /**
   * Loads a font file when the world opens, as AddFont loads a file, and
   * remembers its full path so that a later AddFont of it adds nothing more.
   * Returns its families, none when the bytes hold no font this engine reads.
   */
  loadFontFile(path: string, bytes: Uint8Array): string[] {
    let families: string[] = [];
    try {
      families = this.addFont(bytes);
    } catch {
      // not a font this reader understands
    }
    if (families.length) this.#localFonts.add(lowerAscii(path));
    return families;
  }

  /**
   * AddFont (methods_output.cpp CMUSHclientDoc::AddFont, doc.cpp
   * AddSpecialFont): an empty path is eBadParameter; a path added before
   * (case ignored, as MUSHclient's set of added names compares) is eOK at
   * once; otherwise the file is read from the store by the path as given
   * and added. Windows answers eFileNotFound when AddFontResourceEx adds no
   * font, which is the answer here for a missing file and for one this
   * engine cannot read (not a font; a 32-bit or vector bitmap font). A file
   * loaded when the world opened is eOK without adding its faces again. Only
   * a success is remembered.
   */
  AddFont(path: ByteText): number {
    const p = textOf(path);
    if (p.length === 0) return E.eBadParameter;
    const k = lowerAscii(p);
    if (this.#addedFonts.has(k)) return E.eOK;
    const bytes = this.#files?.read(p) ?? null;
    if (!bytes) return E.eFileNotFound;
    if (this.#localFonts.has(lowerAscii(this.#files?.fullPath?.(p) ?? p))) {
      this.#addedFonts.set(k, p);
      return E.eOK;
    }
    try {
      if (!this.addFont(bytes).length) return E.eFileNotFound;
    } catch {
      return E.eFileNotFound;
    }
    this.#addedFonts.set(k, p);
    return E.eOK;
  }

  /**
   * `GetInfo (76)`: the first of AddFont's paths in the order of MUSHclient's
   * set of them, which compares without regard to case; "" when none.
   */
  firstAddedFont(): string {
    let first: string | null = null;
    for (const k of this.#addedFonts.keys()) if (first === null || k < first) first = k;
    return first === null ? "" : (this.#addedFonts.get(first) ?? "");
  }

  /** The families the engine can measure and draw (utils.getfontfamilies):
   * every family of a font file it holds, in the order added; with no font
   * file at all, the built-in fallback font's name. */
  fontFamilies(): string[] {
    const list = this.#fonts.families();
    return list.length ? list : [FALLBACK_FAMILY];
  }

  /**
   * utils.glyph_available: the index of a UTF-16 code unit's glyph in the
   * font a request for `face` gets (a substitute when the engine has no such
   * family, as Windows' font mapper substitutes), or 0 when that font has no
   * glyph for it, as GetGlyphIndicesW marks a missing one. Bitmap fonts and
   * the built-in fallback font have no glyph table to look in: 0.
   */
  glyphIndex(face: string, unit: number): number {
    const font = this.#fonts.create({
      name: face,
      size: 5,
      bold: false,
      italic: false,
      underline: false,
      strikeout: false,
      charset: 1,
      pitchAndFamily: 0,
    });
    return font.file === null ? 0 : font.file.glyphFor(unit & 0xffff);
  }

  /**
   * The family WindowFont gives for a name with fixed pitch asked for, which
   * is how MUSHclient makes its output and input fonts
   * (`MUSHCLIENT_FONT_FAMILY`).
   */
  fixedPitchFamily(name: string): string {
    return this.#fonts.substituteFor({
      name,
      size: 10,
      bold: false,
      italic: false,
      underline: false,
      strikeout: false,
      charset: 1,
      pitchAndFamily: 1,
    });
  }

  /** The families tried, after Windows' own substitute, for a font the
   * engine does not have (proportional, then fixed pitch). */
  setFontDefaults(proportional: readonly string[], fixed: readonly string[]): void {
    this.#fonts.proportionalDefaults = [...proportional];
    this.#fonts.fixedDefaults = [...fixed];
  }

  // ------------------------------------------------------------ changes

  onChanged(listener: MiniwinChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(name: string, kind: MiniwinChangeKind): void {
    for (const l of this.#listeners) l(name, kind);
  }

  names(): readonly string[] {
    return [...this.#windows.keys()];
  }

  state(name: string): MiniwinState | null {
    const w = this.#windows.get(name);
    if (!w) return null;
    const hotspots: MiniwinHotspot[] = [...w.hotspots]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, h]) => ({
        id,
        ...h,
      }));
    return {
      name,
      left: w.left,
      top: w.top,
      width: w.width,
      height: w.height,
      position: w.position,
      flags: w.flags,
      backgroundColour: colorref(w.background),
      show: w.show,
      zOrder: w.zOrder,
      plugin: w.plugin,
      hotspots,
    };
  }

  /** The window's pixels at the size the script asked for, so none when a side
   * is 0. */
  pixels(name: string): { width: number; height: number; rgba: Uint8Array } | null {
    const w = this.#windows.get(name);
    if (!w) return null;
    const count = w.width * w.height,
      rgba = new Uint8Array(count * 4);
    for (let i = 0; i < count; i++) {
      const c = w.surface.px[i]!;
      rgba[i * 4] = c & 0xff;
      rgba[i * 4 + 1] = (c >>> 8) & 0xff;
      rgba[i * 4 + 2] = (c >>> 16) & 0xff;
      rgba[i * 4 + 3] = 255;
    }
    return { width: w.width, height: w.height, rgba };
  }

  /** The window's COLORREF pixels themselves (no copy): for tests and the
   * compatibility adapter. */
  surface(name: string): Surface | null {
    return this.#windows.get(name)?.surface ?? null;
  }

  /** A window's bitmap, which MUSHclient makes at least 1 by 1. */
  static #bitmap(width: number, height: number): Surface {
    return new Surface(Math.max(width, 1), Math.max(height, 1));
  }

  #win(name: string): Window | undefined {
    return this.#windows.get(name);
  }

  // ------------------------------------------------------------ windows

  WindowCreate(
    name: string,
    left: number,
    top: number,
    width: number,
    height: number,
    position: number,
    flags: number,
    background: number,
  ): number {
    const Left = L(left),
      Top = L(top),
      Width = L(width),
      Height = L(height),
      Flags = L(flags),
      Bg = L(background);
    if (name.length === 0) return E.eNoNameSpecified;
    if (Width < 0 || Height < 0) return E.eBadParameter;
    let w = this.#windows.get(name);
    const isNew = !w;
    if (!w) {
      w = new Window(name);
      this.#windows.set(name, w);
      w.created = this.#now();
    }
    w.left = Left;
    w.top = Top;
    w.width = Width;
    w.height = Height;
    w.position = H(position);
    w.flags = Flags;
    w.background = Bg;
    w.surface = Miniwindows.#bitmap(Width, Height);
    w.gdi = new Gdi(w.surface, newDeviceContext());
    w.gdi.fillSolidRect(0, 0, Width, Height, colorref(Bg));
    w.show = false;
    if ((Flags & MINIWINDOW.KEEP_HOTSPOTS) === 0) w.deleteAllHotspots();
    w.plugin = this.#plugin();
    this.#changed(name, isNew ? "created" : "resized");
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowShow(name: string, show = true): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.show = show;
    this.#changed(name, show ? "shown" : "hidden");
    return E.eOK;
  }

  WindowDelete(name: string): number {
    const w = this.#windows.get(name);
    if (!w) return E.eNoSuchWindow;
    if (w.executing) return E.eItemInUse; // in use by a callback or a mouse handler
    this.#windows.delete(name);
    this.#changed(name, "deleted");
    return E.eOK;
  }

  WindowPosition(name: string, left: number, top: number, position: number, flags: number): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.left = L(left);
    w.top = L(top);
    w.position = H(position);
    w.flags = L(flags);
    this.#changed(name, "moved");
    return E.eOK;
  }

  WindowSetZOrder(name: string, order: number): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.zOrder = L(order);
    this.#changed(name, "zorder");
    return E.eOK;
  }

  WindowInfo(name: string, infoType: number): MiniwinValue {
    const w = this.#win(name);
    if (!w) return null;
    switch (L(infoType)) {
      case 1:
        return w.left;
      case 2:
        return w.top;
      case 3:
        return w.width;
      case 4:
        return w.height;
      case 5:
        return w.show;
      case 6:
        return w.tempHide;
      case 7:
        return w.position;
      case 8:
        return w.flags;
      case 9:
        return w.background;
      // 10..13: where the window was last drawn on the output area
      case 10:
        return w.rect.left;
      case 11:
        return w.rect.top;
      case 12:
        return w.rect.right;
      case 13:
        return w.rect.bottom;
      // 14..18: the mouse, as the pointer events from the page left it
      case 14:
        return w.lastMouseX;
      case 15:
        return w.lastMouseY;
      case 16:
        return w.mouseUpdates;
      case 17:
        return w.clientMouseX;
      case 18:
        return w.clientMouseY;
      case 19:
        return w.mouseOver;
      case 20:
        return w.mouseDown;
      case 21: // the creation time, as Unix seconds
        return w.created;
      case 22:
        return w.zOrder;
      case 23:
        return w.plugin;
      default:
        return null;
    }
  }

  WindowList(): MiniwinValue {
    if (!this.#windows.size) return null;
    return [...this.#windows.keys()].sort();
  }

  WindowResize(name: string, width: number, height: number, background: number): number {
    const Width = L(width),
      Height = L(height);
    if (Width < 0 || Height < 0) return E.eBadParameter;
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    if (Width === w.width && Height === w.height) return E.eOK;
    const old = w.surface;
    const s = Miniwindows.#bitmap(Width, Height);
    w.surface = s;
    w.gdi = new Gdi(w.surface, w.gdi.dc);
    w.gdi.fillSolidRect(0, 0, Width, Height, colorref(L(background)));
    // The copy has the window's old size, so nothing is copied from a window
    // with a side of 0, although its bitmap has pixels.
    for (let y = 0; y < Math.min(w.height, s.height); y++) {
      for (let x = 0; x < Math.min(w.width, s.width); x++) {
        s.px[y * s.width + x] = old.px[y * old.width + x]!;
      }
    }
    w.width = Width;
    w.height = Height;
    this.#changed(name, "resized");
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** WindowWrite. The name is checked without the white space around it, and the
   * file is opened by the name as given. */
  WindowWrite(name: string, fileName: ByteText): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const path = textOf(fileName),
      f = path.trim();
    if (!f) return E.eNoNameSpecified;
    if (f.length < 5) return E.eBadParameter;
    const ext = f.slice(-4).toLowerCase();
    if (ext !== ".bmp" && ext !== ".png") return E.eBadParameter;
    // As in Fiendish's MUSHclient, a window with a side of 0 writes no file.
    if (w.width === 0 || w.height === 0) return E.eUnableToLoadImage;
    const encode = ext === ".bmp" ? encodeBmp : encodePng;
    const bytes = encode(w.width, w.height, w.surface.px);
    return this.#files?.write(path, bytes) ?? E.eCouldNotOpenFile;
  }

  // ------------------------------------------------------------ pixels

  WindowSetPixel(name: string, x: number, y: number, colour: number): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.surface.set(L(x), L(y), colorref(L(colour)));
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** -2 for no window, -1 outside it. */
  WindowGetPixel(name: string, x: number, y: number): number {
    const w = this.#win(name);
    if (!w) return -2;
    return w.surface.get(L(x), L(y));
  }

  WindowRectOp(
    name: string,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    colour1: number,
    colour2 = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const Left = L(left),
      Top = L(top),
      R = w.fixRight(L(right)),
      B = w.fixBottom(L(bottom));
    const c1 = L(colour1),
      c2 = L(colour2),
      g = w.gdi;
    switch (H(action)) {
      case 1:
        g.frameRect(Left, Top, R, B, colorref(c1));
        break;
      case 2:
        g.fillRect(Left, Top, R, B, colorref(c1));
        break;
      case 3:
        g.invertRect(Left, Top, R, B);
        break;
      case 4:
        g.draw3dRect(Left, Top, R, B, colorref(c1), colorref(c2));
        break;
      case 5: // DrawEdge: RectOp (miniwindow.cpp) validates the edge and flags
        if (c1 !== 5 && c1 !== 6 && c1 !== 9 && c1 !== 10) return E.eBadParameter;
        if ((c2 & 0xff) > 0x1f) return E.eBadParameter;
        drawEdge(w.surface, Left, Top, R, B, c1, c2);
        break;
      case 6:
        g.floodFill(Left, Top, colorref(c1), colorref(c2), false);
        break;
      case 7:
        g.floodFill(Left, Top, colorref(c1), colorref(c2), true);
        break;
      default:
        return E.eUnknownOption;
    }
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** CircleOp and Polygon set the DC from the brush (miniwindow.cpp lines
   * 549..566): hatch background, pattern text and background, and an
   * opaque background mode unless the brush colour is -1. */
  #brushDc(w: Window, brushStyle: number, penColour: number, brushColour: number): void {
    const dc = w.gdi.dc;
    if (brushStyle > 1 && brushStyle <= 7) dc.bkColour = colorref(brushColour);
    else if (brushStyle > 7) {
      dc.textColour = colorref(brushColour);
      dc.bkColour = colorref(penColour);
    }
    dc.bkOpaque = brushColour !== -1;
  }

  WindowCircleOp(
    name: string,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    brushStyle = 0,
    extra1 = 0,
    extra2 = 0,
    extra3 = 0,
    extra4 = 0,
  ): number {
    if (name.length === 0) return E.eNoNameSpecified;
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const pc = L(penColour),
      ps = L(penStyle),
      pw = L(penWidth),
      bc = L(brushColour),
      bs = L(brushStyle);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    const brush = makeBrush(bs, pc, bc);
    if (!brush) return E.eBrushStyleNotValid;
    this.#brushDc(w, bs, pc, bc);
    const kinds: Record<number, ShapeKind> = {
      1: "ellipse",
      2: "rectangle",
      3: "roundrect",
      4: "chord",
      5: "pie",
    };
    const kind = kinds[H(action)];
    if (!kind) return E.eUnknownOption;
    w.gdi.shape(
      kind,
      [L(left), L(top), w.fixRight(L(right)), w.fixBottom(L(bottom))],
      makePen(pc, ps, pw),
      brush,
      [L(extra1), L(extra2), L(extra3), L(extra4)],
    );
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** WindowLine: end points are not adjusted from the edges (since 4.38). */
  WindowLine(
    name: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const ps = L(penStyle),
      pw = L(penWidth);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    w.gdi.dc.bkOpaque = false;
    w.gdi.stroke(
      [
        [L(x1), L(y1)],
        [L(x2), L(y2)],
      ],
      makePen(L(penColour), ps, pw),
      false,
    );
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowArc(
    name: string,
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
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const ps = L(penStyle),
      pw = L(penWidth);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    w.gdi.dc.bkOpaque = false;
    w.gdi.arc(
      [L(left), L(top), w.fixRight(L(right)), w.fixBottom(L(bottom))],
      [L(x1), L(y1)],
      [w.fixRight(L(x2)), w.fixBottom(L(y2))],
      makePen(L(penColour), ps, pw),
    );
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** Bezier: 3n + 1 points, at least 4 (eInvalidNumberOfPoints), each a
   * whole number (eInvalidPoint). */
  WindowBezier(
    name: string,
    points: ByteText,
    penColour: number,
    penStyle: number,
    penWidth: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const ps = L(penStyle),
      pw = L(penWidth);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    const { count, pts } = parsePoints(textOf(points));
    if (count < 8 || count % 6 !== 2) return E.eInvalidNumberOfPoints;
    if (!pts) return E.eInvalidPoint;
    w.gdi.dc.bkOpaque = false;
    w.gdi.bezier(pts, makePen(L(penColour), ps, pw));
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowPolygon(
    name: string,
    points: ByteText,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    brushStyle = 0,
    close = false,
    winding = false,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const pc = L(penColour),
      ps = H(penStyle),
      pw = L(penWidth),
      bc = L(brushColour),
      bs = L(brushStyle);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    const brush = makeBrush(bs, pc, bc);
    if (!brush) return E.eBrushStyleNotValid;
    const { count, pts } = parsePoints(textOf(points));
    if (count < 4 || count % 2) return E.eInvalidNumberOfPoints;
    if (!pts) return E.eInvalidPoint;
    const pen = makePen(pc, ps, pw);
    this.#brushDc(w, bs, pc, bc);
    if (close) w.gdi.polygon(pts, pen, brush, winding ? "winding" : "alternate");
    else w.gdi.stroke(pts, pen, false);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowGradient(
    name: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    startColour: number,
    endColour: number,
    mode: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const Left = L(left),
      Top = L(top),
      R = w.fixRight(L(right)),
      B = w.fixBottom(L(bottom)),
      Mode = H(mode);
    const width = R - Left,
      height = B - Top;
    if (width <= 0 || height <= 0) return E.eOK;
    if (Mode === 3) {
      w.gdi.texture(Left, Top, R, B, L(startColour));
    } else if (Mode === 1 || Mode === 2) {
      w.gdi.gradient(Left, Top, R, B, L(startColour), L(endColour), Mode);
    } else return E.eUnknownOption;
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowFilter(
    name: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    operation: number,
    options: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    let Left = L(left),
      Top = L(top),
      Right = L(right),
      Bottom = L(bottom);
    if (Left < 0) Left = 0;
    if (Top < 0) Top = 0;
    if (Right > w.width) Right = w.width;
    if (Bottom > w.height) Bottom = w.height;
    const width = w.fixRight(Right) - Left,
      height = w.fixBottom(Bottom) - Top;
    if (width < 1 || height < 1) return E.eOK;
    const dib = dibFromSurface(w.surface, Left, Top, width, height);
    if (!filterBuffer(dib.buf, width, height, dib.perLine, H(operation), options, this.#rng())) {
      return E.eUnknownOption;
    }
    dibToSurface(w.surface, Left, Top, width, height, dib);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  #rng(): RandomSource {
    return this.random;
  }

  // ------------------------------------------------------------ fonts and text

  WindowFont(
    name: string,
    fontId: string,
    fontName: ByteText,
    size: number,
    bold = false,
    italic = false,
    underline = false,
    strikeout = false,
    charset = 1,
    pitchAndFamily = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.fonts.delete(fontId);
    const face = textOf(fontName);
    // no font name and size zero: delete the font (CMiniWindow::Font, miniwindow.cpp)
    if (face.length === 0 && size === 0) return E.eOK;
    const font = this.#makeFont(
      face,
      size,
      bold,
      italic,
      underline,
      strikeout,
      charset,
      pitchAndFamily,
    );
    w.fonts.set(fontId, font);
    const missing = lowerAscii(face);
    if (font.substitute && face !== "" && !this.#missingFonts.has(missing)) {
      this.#missingFonts.add(missing);
      this.#fontMissing?.(face, font.face);
    }
    return E.eOK;
  }

  /** The font WindowFont makes for these arguments. */
  #makeFont(
    face: ByteString,
    size: number,
    bold: boolean,
    italic: boolean,
    underline: boolean,
    strikeout: boolean,
    charset: number,
    pitchAndFamily: number,
  ): Font {
    return this.#fonts.create({
      name: face,
      size,
      bold,
      italic,
      underline,
      strikeout,
      charset: H(charset),
      pitchAndFamily: H(pitchAndFamily),
    });
  }

  /**
   * WindowTextWidth in the font WindowFont would make from these arguments,
   * with no window. The function returned measures one text each call.
   */
  textMeasure(
    fontName: ByteText,
    size: number,
    bold: boolean,
    italic: boolean,
    charset: number,
    pitchAndFamily: number,
  ): (text: ByteText, unicode: boolean) => number {
    const f = this.#makeFont(
      textOf(fontName),
      size,
      bold,
      italic,
      false,
      false,
      charset,
      pitchAndFamily,
    );
    return (text, unicode) => Miniwindows.#textWidth(f, text, unicode);
  }

  WindowFontInfo(name: string, fontId: string, infoType: number): MiniwinValue {
    const w = this.#win(name);
    if (!w) return null;
    const f = w.fonts.get(fontId);
    if (!f) return null;
    const m = f.metrics;
    const fields = [
      m.height,
      m.ascent,
      m.descent,
      m.internalLeading,
      m.externalLeading,
      m.aveCharWidth,
      m.maxCharWidth,
      m.weight,
      m.overhang,
      m.digitizedAspectX,
      m.digitizedAspectY,
      m.firstChar,
      m.lastChar,
      m.defaultChar,
      m.breakChar,
      m.italic,
      m.underlined,
      m.struckOut,
      m.pitchAndFamily,
      m.charSet,
    ];
    const t = L(infoType);
    if (t >= 1 && t <= 20) return fields[t - 1]!;
    if (t === 21) return f.face;
    return null;
  }

  WindowFontList(name: string): MiniwinValue {
    const w = this.#win(name);
    if (!w || !w.fonts.size) return null;
    return [...w.fonts.keys()].sort();
  }

  /** The text as GDI receives it: Windows-1252 code units, or UTF-8 decoded
   * (null when MUSHclient's UTF-8 check fails). */
  static #units(text: Uint8Array, unicode: boolean): number[] | null {
    return unicode ? utf8Units(text) : ansiUnits(text);
  }

  /** WindowText returns min(text width, FixRight(Right) - Left), so it can
   * be negative. No window gives -1, no font -2 and bad UTF-8 -3. */
  WindowText(
    name: string,
    fontId: string,
    text: ByteText,
    left: number,
    top: number,
    right: number,
    bottom: number,
    colour: number,
    unicode = false,
  ): number {
    if (name.length === 0) return -1;
    const w = this.#win(name);
    if (!w) return -1;
    const f = w.fonts.get(fontId);
    if (!f) return -2;
    const bytes = bytesOf(text);
    if (bytes.length === 0) return 0;
    const units = Miniwindows.#units(bytes, unicode);
    if (!units) return -3;
    const Left = L(left),
      Top = L(top),
      R = w.fixRight(L(right)),
      B = w.fixBottom(L(bottom));
    const c = colorref(L(colour));
    w.gdi.dc.textColour = c;
    w.gdi.dc.bkOpaque = false;
    this.#drawText(w, f, units, Left, Top, [Left, Top, R, B], c);
    this.#changed(name, "pixels");
    return Math.min(f.width(units), R - Left);
  }

  WindowTextWidth(name: string, fontId: string, text: ByteText, unicode = false): number {
    const w = this.#win(name);
    if (!w) return -1;
    const f = w.fonts.get(fontId);
    if (!f) return -2;
    return Miniwindows.#textWidth(f, text, unicode);
  }

  /** A text's width in a font, or -3 for bad UTF-8. */
  static #textWidth(f: Font, text: ByteText, unicode: boolean): number {
    const bytes = bytesOf(text);
    if (bytes.length === 0) return 0;
    const units = Miniwindows.#units(bytes, unicode);
    if (!units) return -3;
    return f.width(units);
  }

  /** ExtTextOut with ETO_CLIPPED at (x, y), TA_LEFT | TA_TOP: each character
   * at the pen position the font tables give, its shape from the glyph
   * source, blended over the window by its coverage; then underline and
   * strikeout as bars across the whole width. */
  #drawText(
    w: Window,
    f: Font,
    units: readonly number[],
    x: number,
    y: number,
    clip: readonly [number, number, number, number],
    colour: number,
  ): void {
    const s = w.surface;
    const cl = Math.max(clip[0], 0),
      ct = Math.max(clip[1], 0);
    const cr = Math.min(clip[2], s.width),
      cb = Math.min(clip[3], s.height);
    if (cr <= cl || cb <= ct) return;
    const blend = (px: number, py: number, a: number): void => {
      if (a <= 0 || px < cl || px >= cr || py < ct || py >= cb) return;
      const i = py * s.width + px;
      if (a >= 255) {
        s.px[i] = colour;
        return;
      }
      const d = s.px[i]!;
      let out = 0;
      for (let k = 0; k < 24; k += 8) {
        const sc = (colour >>> k) & 0xff,
          dc = (d >>> k) & 0xff;
        out |= Math.round((sc * a + dc * (255 - a)) / 255) << k;
      }
      s.px[i] = out;
    };
    const glyphs = this.#glyphs;
    const gf: GlyphFont = {
      family: f.face,
      file: f.file ? f.file.bytes : null,
      faceIndex: f.file ? f.file.faceIndex : 0,
      bold: f.bold,
      italic: f.italic,
      syntheticBold: f.syntheticBold,
      syntheticItalic: f.syntheticItalic,
      ppem: f.ppem,
      ascent: f.metrics.ascent,
      descent: f.metrics.descent,
    };
    let pen = x;
    for (const u of units) {
      const img = f.bitmapGlyph ? f.bitmapGlyph(u) : glyphs ? glyphs.draw(gf, u) : null;
      if (img) {
        for (let j = 0; j < img.height; j++) {
          for (let i = 0; i < img.width; i++) {
            blend(pen + img.left + i, y + img.top + j, img.alpha[j * img.width + i]!);
          }
        }
      }
      pen += f.advance(u);
    }
    const line = (top: number, h: number): void =>
      s.fill(Math.max(x, cl), Math.max(top, ct), Math.min(pen, cr), Math.min(top + h, cb), colour);
    if ((f.underline || f.strikeout) && f.file) {
      const file = f.file,
        sc = f.ppem / file.unitsPerEm,
        base = y + f.metrics.ascent;
      const bar = (pos: number, size: number): void =>
        line(base - Math.round(pos * sc), Math.max(1, Math.round(size * sc)));
      if (f.underline) bar(file.underlinePosition, file.underlineThickness);
      if (f.strikeout) bar(file.os2.strikeoutPosition, file.os2.strikeoutSize);
    } else if ((f.underline || f.strikeout) && f.bars) {
      const b = f.bars;
      if (f.underline) line(y + b.underline, b.size);
      if (f.strikeout) line(y + b.strikeout, b.size);
    }
  }

  // ------------------------------------------------------------ images

  /** Decodes an image with the host's decoder. Returns it or an error code. */
  #decode(bytes: Uint8Array, swapAlpha: boolean): Bitmap | number {
    if (!this.#decodeImage) return E.eUnableToLoadImage;
    const r = this.#decodeImage(bytes, swapAlpha);
    return r.ok ? bitmapFromImage(r) : r.code;
  }

  /**
   * WindowLoadImage. The file is found and decoded as Fiendish's MUSHclient
   * does it. A missing file is eFileNotFound whatever its name, where Nick
   * Gammon's MUSHclient checks the name's length and extension first. An empty
   * name deletes the image and returns 0. A relative ".bmp" name is also
   * looked for in the install folder (`readImageFile`). The image format is
   * determined by the file's first few bytes, whereas Nick Gammon's MUSHclient
   * uses the file extension. Anything but BMP, PNG or TGA is
   * eUnableToLoadImage. A load that fails leaves the old image in place. A name
   * of only white space counts as empty. Any other is used as given.
   */
  WindowLoadImage(name: string, imageId: string, fileName: ByteText): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const f = textOf(fileName);
    if (!f.trim()) {
      w.images.delete(imageId);
      return E.eOK;
    }
    const files = this.#files;
    const bytes = files
      ? readImageFile(f, files.installFolder ?? null, (p) => files.read(p))
      : null;
    if (!bytes) return E.eFileNotFound;
    const bm = this.#decode(bytes, false);
    if (typeof bm === "number") return bm;
    w.images.set(imageId, bm);
    return E.eOK;
  }

  /**
   * WindowLoadImageMemory, as Fiendish's MUSHclient decodes the bytes. As in
   * WindowLoadImage, the image format is determined by the first few bytes,
   * so BMP and TGA load too, whereas Nick Gammon's MUSHclient reads only PNG
   * from memory. `alpha` moves the fourth byte of each 32-bit pixel to the
   * front. A load that fails leaves the old image in place.
   */
  WindowLoadImageMemory(name: string, imageId: string, buffer: ByteText, alpha = false): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const bm = this.#decode(bytesOf(buffer), alpha);
    if (typeof bm === "number") return bm;
    w.images.set(imageId, bm);
    return E.eOK;
  }

  WindowImageList(name: string): MiniwinValue {
    const w = this.#win(name);
    if (!w || !w.images.size) return null;
    return [...w.images.keys()].sort();
  }

  /** 1 bmType (0), 2 width, 3 height, 4 bytes per row, 5 planes, 6 bits per pixel. */
  WindowImageInfo(name: string, imageId: string, infoType: number): MiniwinValue {
    const w = this.#win(name);
    if (!w) return null;
    const bm = w.images.get(imageId);
    if (!bm) return null;
    switch (L(infoType)) {
      case 1:
        return 0;
      case 2:
        return bm.width;
      case 3:
        return bm.height;
      case 4:
        return bm.widthBytes;
      case 5:
        return 1;
      case 6:
        return bm.bpp;
      default:
        return null;
    }
  }

  WindowCreateImage(
    name: string,
    imageId: string,
    ...rows: [number, number, number, number, number, number, number, number]
  ): number {
    if (name.length === 0) return E.eNoNameSpecified;
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.images.delete(imageId);
    w.images.set(imageId, monoImage(rows.map(L).reverse()));
    return E.eOK;
  }

  WindowImageFromWindow(name: string, imageId: string, sourceWindow: string): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const src = this.#win(sourceWindow);
    if (!src) return E.eNoSuchWindow;
    const px = src.surface.px.subarray(0, src.width * src.height);
    w.images.delete(imageId);
    w.images.set(imageId, deviceBitmap(src.width, src.height, px));
    return E.eOK;
  }

  WindowDrawImage(
    name: string,
    imageId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode = 1,
    srcLeft = 0,
    srcTop = 0,
    srcRight = 0,
    srcBottom = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    w.gdi.dc.bkOpaque = false;
    let SrcRight = L(srcRight),
      SrcBottom = L(srcBottom);
    const SrcLeft = L(srcLeft),
      SrcTop = L(srcTop),
      Left = L(left),
      Top = L(top);
    if (SrcRight <= 0) SrcRight = bm.width + SrcRight;
    if (SrcBottom <= 0) SrcBottom = bm.height + SrcBottom;
    const width = SrcRight - SrcLeft,
      height = SrcBottom - SrcTop;
    const Mode = H(mode);
    if (width > 0 && height > 0) {
      if (width > INT_MAX || height > INT_MAX) return E.eBadParameter;
      switch (Mode) {
        case 1:
          w.gdi.bitblt(bm, Left, Top, width, height, SrcLeft, SrcTop, false);
          break;
        case 2: {
          const dw = w.fixRight(L(right)) - Left,
            dh = w.fixBottom(L(bottom)) - Top;
          if (dw === 0 || dh === 0) return E.eOK;
          if (!fitsLong(dw) || !fitsLong(dh)) return E.eBadParameter;
          w.gdi.stretchblt(bm, Left, Top, dw, dh, SrcLeft, SrcTop, width, height);
          break;
        }
        case 3:
          w.gdi.bitblt(bm, Left, Top, width, height, SrcLeft, SrcTop, true);
          break;
        default:
          return E.eBadParameter;
      }
      this.#changed(name, "pixels");
    }
    return E.eOK;
  }

  /** ImageOp: the image as a pattern brush; the DC's colours are set before
   * the pen is checked. */
  WindowImageOp(
    name: string,
    action: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    penColour: number,
    penStyle: number,
    penWidth: number,
    brushColour: number,
    imageId: string,
    ellipseWidth = 0,
    ellipseHeight = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    const dc = w.gdi.dc,
      pc = L(penColour),
      ps = L(penStyle),
      pw = L(penWidth);
    dc.bkOpaque = true;
    dc.textColour = colorref(L(brushColour));
    dc.bkColour = colorref(pc);
    if (!validPen(ps, pw)) return E.ePenStyleNotValid;
    const kinds: Record<number, ShapeKind> = { 1: "ellipse", 2: "rectangle", 3: "roundrect" };
    const kind = kinds[H(action)];
    if (!kind) return E.eUnknownOption;
    w.gdi.shape(
      kind,
      [L(left), L(top), w.fixRight(L(right)), w.fixBottom(L(bottom))],
      makePen(pc, ps, pw),
      { kind: "bitmap", bitmap: bm },
      [L(ellipseWidth), L(ellipseHeight), 0, 0],
    );
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowTransformImage(
    name: string,
    imageId: string,
    left: number,
    top: number,
    mode: number,
    mxx: number,
    mxy: number,
    myx: number,
    myy: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    w.gdi.dc.bkOpaque = false;
    if (bm.width <= 0 || bm.height <= 0) return E.eOK;
    // Windows refuses a transform that cannot be inverted.
    if (F(mxx) * F(myy) - F(myx) * F(mxy) === 0) return E.eBadParameter;
    const Mode = H(mode);
    if (Mode !== 1 && Mode !== 3) return E.eBadParameter;
    // XFORM: eM11 = Mxx, eM21 = Mxy, eM12 = Myx, eM22 = Myy
    // (CMiniWindow::TransformImage, miniwindow.cpp)
    w.gdi.transformBlt(bm, [F(mxx), F(myx), F(mxy), F(myy), F(left), F(top)], Mode === 3);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** The source rectangle shared by BlendImage and MergeImageAlpha: clipped
   * to the image, right and bottom of zero or less from its edges. */
  static #srcRect(
    bm: Bitmap,
    sl: number,
    st: number,
    sr: number,
    sb: number,
  ): [number, number, number, number] {
    if (sl < 0) sl = 0;
    if (st < 0) st = 0;
    if (sr > bm.width) sr = bm.width;
    if (sb > bm.height) sb = bm.height;
    if (sr <= 0) sr = bm.width + sr;
    if (sb <= 0) sb = bm.height + sb;
    return [sl, st, sr, sb];
  }

  /** The destination rectangle: clipped to the window, then FixRight. */
  static #dstRect(
    w: Window,
    l: number,
    t: number,
    r: number,
    b: number,
  ): [number, number, number, number] {
    if (l < 0) l = 0;
    if (t < 0) t = 0;
    if (r > w.width) r = w.width;
    if (b > w.height) b = w.height;
    return [l, t, w.fixRight(r) - l, w.fixBottom(b) - t];
  }

  WindowBlendImage(
    name: string,
    imageId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode: number,
    givenOpacity = 1,
    srcLeft = 0,
    srcTop = 0,
    srcRight = 0,
    srcBottom = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const [Left, Top, width0, height0] = Miniwindows.#dstRect(
      w,
      L(left),
      L(top),
      L(right),
      L(bottom),
    );
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    const opacity = normalizeOpacity(givenOpacity);
    if (opacity === null) return E.eBadParameter;
    const [sl, st, sr, sb] = Miniwindows.#srcRect(
      bm,
      L(srcLeft),
      L(srcTop),
      L(srcRight),
      L(srcBottom),
    );
    const width = Math.min(width0, sr - sl),
      height = Math.min(height0, sb - st);
    if (width <= 0 || height <= 0) return E.eOK;
    const Mode = H(mode);
    if (Mode < 1 || Mode > BLEND_MODES) return E.eUnknownOption;
    const A = dibFromBitmap(bm, sl, st, width, height);
    const B = dibFromSurface(w.surface, Left, Top, width, height);
    const blend = this.#blendPixels;
    if (!blendBuffers(A.buf, B.buf, height, B.perLine, Mode, opacity, this.#rng(), blend)) {
      return E.eUnableToLoadImage;
    }
    // At opacity 0 the window is left as it is, in every mode. The blend
    // above has still drawn dissolve's random numbers.
    if (opacity === 0.0) return E.eOK;
    dibToSurface(w.surface, Left, Top, width, height, B);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  WindowMergeImageAlpha(
    name: string,
    imageId: string,
    maskId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mode: number,
    givenOpacity = 1,
    srcLeft = 0,
    srcTop = 0,
    srcRight = 0,
    srcBottom = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const [Left, Top, width0, height0] = Miniwindows.#dstRect(
      w,
      L(left),
      L(top),
      L(right),
      L(bottom),
    );
    const opacity = normalizeOpacity(givenOpacity);
    if (opacity === null) return E.eBadParameter;
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    const mask = w.images.get(maskId);
    if (!mask) return E.eImageNotInstalled;
    const [sl, st, sr0, sb0] = Miniwindows.#srcRect(
      bm,
      L(srcLeft),
      L(srcTop),
      L(srcRight),
      L(srcBottom),
    );
    const width = Math.min(width0, sr0 - sl),
      height = Math.min(height0, sb0 - st);
    if (width <= 0 || height <= 0) return E.eOK;
    if (mask.width < sl + width || mask.height < st + height) return E.eBadParameter;
    const A = dibFromBitmap(bm, sl, st, width, height);
    const B = dibFromSurface(w.surface, Left, Top, width, height);
    const M = dibFromBitmap(mask, sl, st, width, height);
    const pA = A.buf,
      pB = B.buf,
      pM = M.buf,
      per = B.perLine,
      count = pB.length;
    const blendMask = (a: number, b: number, m: number): number =>
      u8(Math.trunc((a * m + b * (255 - m)) / 255));
    const Mode = H(mode);
    if (Mode === 0) {
      for (let i = 0; i < count; i++) {
        const v = blendMask(pA[i]!, pB[i]!, pM[i]!);
        pB[i] = opacity < 1.0 ? simpleOpacity(pB[i]!, v, opacity) : v;
      }
    } else if (Mode === 1) {
      // the colour to treat as transparent: GetPixel(A_DC, 0, 0), the
      // top-left pixel of the part copied (MergeImageAlpha, miniwindow.cpp)
      const rowTop = (height - 1) * per;
      const opaque = pA[rowTop + 2]! | (pA[rowTop + 1]! << 8) | (pA[rowTop]! << 16);
      for (let row = 0; row < height; row++) {
        const base = row * per;
        for (let i = 0; i < per - 2; i += 3) {
          let bA = pA[base + i]!,
            gA = pA[base + i + 1]!,
            rA = pA[base + i + 2]!;
          const bB = pB[base + i]!,
            gB = pB[base + i + 1]!,
            rB = pB[base + i + 2]!;
          if ((rA | (gA << 8) | (bA << 16)) === opaque) [rA, gA, bA] = [rB, gB, bB];
          const vb = blendMask(bA, bB, pM[base + i]!),
            vg = blendMask(gA, gB, pM[base + i + 1]!),
            vr = blendMask(rA, rB, pM[base + i + 2]!);
          pB[base + i] = opacity < 1.0 ? simpleOpacity(bB, vb, opacity) : vb;
          pB[base + i + 1] = opacity < 1.0 ? simpleOpacity(gB, vg, opacity) : vg;
          pB[base + i + 2] = opacity < 1.0 ? simpleOpacity(rB, vr, opacity) : vr;
        }
      }
    } else return E.eUnknownOption;
    dibToSurface(w.surface, Left, Top, width, height, B);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /**
   * DrawImageAlpha with the source rectangle given: the rectangle
   * [srcLeft, srcRight) x [srcTop, srcBottom) of the image, which must lie
   * inside it and not be empty (eBadParameter), fills the destination
   * rectangle, which may start left of or above the window; only the part
   * inside the window is drawn.
   */
  #drawImageAlphaScaled(
    w: Window,
    imageId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    givenOpacity: number,
    srcLeft: number,
    srcTop: number,
    srcRight: number,
    srcBottom: number,
  ): number {
    const opacity = normalizeOpacity(givenOpacity);
    if (opacity === null) return E.eBadParameter;
    const bm = w.images.get(imageId);
    if (!bm) return E.eImageNotInstalled;
    if (srcRight <= 0) srcRight = bm.width + srcRight;
    if (srcBottom <= 0) srcBottom = bm.height + srcBottom;
    if (
      srcLeft < 0 ||
      srcTop < 0 ||
      srcRight > bm.width ||
      srcBottom > bm.height ||
      srcLeft >= srcRight ||
      srcTop >= srcBottom
    ) {
      return E.eBadParameter;
    }
    const fixedRight = w.fixRight(right),
      fixedBottom = w.fixBottom(bottom);
    const width = fixedRight - left,
      height = fixedBottom - top;
    if (width <= 0 || height <= 0) return E.eOK;
    if (width > INT_MAX || height > INT_MAX) return E.eBadParameter;
    const visibleLeft = Math.max(left, 0),
      visibleTop = Math.max(top, 0);
    const visibleRight = Math.min(fixedRight, w.width),
      visibleBottom = Math.min(fixedBottom, w.height);
    if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return E.eOK;
    if (opacity === 0.0) return E.eOK;
    // Only a 32-bit image from a file has an alpha channel; any other is
    // opaque, a one-bit image as black (0) and white (1).
    let image = bm.rgb;
    if (bm.bits) {
      image = new Uint32Array(bm.bits.length);
      for (let i = 0; i < image.length; i++) image[i] = bm.bits[i] ? 0xffffff : 0;
    }
    const drawn = this.#blendScaled?.({
      image,
      imageWidth: bm.width,
      alpha: bm.captured ? null : bm.alpha,
      sourceLeft: srcLeft,
      sourceTop: srcTop,
      sourceWidth: srcRight - srcLeft,
      sourceHeight: srcBottom - srcTop,
      scaledWidth: width,
      scaledHeight: height,
      offsetX: visibleLeft - left,
      offsetY: visibleTop - top,
      width: visibleRight - visibleLeft,
      height: visibleBottom - visibleTop,
      target: w.surface.px,
      targetStride: w.surface.width,
      targetLeft: visibleLeft,
      targetTop: visibleTop,
      opacity,
    });
    if (!drawn) return E.eUnableToLoadImage;
    this.#changed(w.name, "pixels");
    return E.eOK;
  }

  /**
   * DrawImageAlpha: an image blended into the window by its own alpha.
   *
   * Without `srcRight` and `srcBottom` a 32-bit image is drawn at its own
   * size from (`srcLeft`, `srcTop`). With both, the source rectangle they
   * close is drawn to fill the whole destination rectangle, at whatever size
   * that is, and an image of any depth is taken (one with no alpha channel as
   * fully opaque); a right or bottom of zero or less counts from the image's
   * edge. One without the other is eBadParameter.
   */
  WindowDrawImageAlpha(
    name: string,
    imageId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    givenOpacity = 1,
    srcLeft = 0,
    srcTop = 0,
    srcRight: number | null = null,
    srcBottom: number | null = null,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    if (srcRight !== null || srcBottom !== null) {
      if (srcRight === null || srcBottom === null) return E.eBadParameter;
      if (!fitsLong(srcRight) || !fitsLong(srcBottom)) return E.eBadParameter;
      return this.#drawImageAlphaScaled(
        w,
        imageId,
        L(left),
        L(top),
        L(right),
        L(bottom),
        givenOpacity,
        L(srcLeft),
        L(srcTop),
        L(srcRight),
        L(srcBottom),
      );
    }
    const [Left, Top, width, height] = Miniwindows.#dstRect(
      w,
      L(left),
      L(top),
      L(right),
      L(bottom),
    );
    const opacity = normalizeOpacity(givenOpacity);
    if (opacity === null) return E.eBadParameter;
    const bm = w.images.get(imageId);
    if (!bm || bm.bpp !== 32) return E.eImageNotInstalled;
    const sl = Math.max(L(srcLeft), 0),
      st = Math.max(L(srcTop), 0);
    if (width <= 0 || height <= 0) return E.eOK;
    // Only the part of the destination that the image reaches is blended. At
    // opacity 0 nothing shows, so nothing needs blending.
    const reachedWidth = Math.min(width, bm.width - sl),
      reachedHeight = Math.min(height, bm.height - st);
    if (reachedWidth > 0 && reachedHeight > 0 && bm.alpha && opacity !== 0.0) {
      const drawn = this.#blendScaled?.({
        image: bm.rgb,
        imageWidth: bm.width,
        alpha: bm.alpha,
        sourceLeft: sl,
        sourceTop: st,
        sourceWidth: reachedWidth,
        sourceHeight: reachedHeight,
        scaledWidth: reachedWidth,
        scaledHeight: reachedHeight,
        offsetX: 0,
        offsetY: 0,
        width: reachedWidth,
        height: reachedHeight,
        target: w.surface.px,
        targetStride: w.surface.width,
        targetLeft: Left,
        targetTop: Top,
        opacity,
      });
      if (!drawn) return E.eUnableToLoadImage;
    }
    this.#changed(name, "pixels");
    return E.eOK;
  }

  /** GetImageAlpha: draws a 32-bit image's alpha as grey. The window's
   * pixels are not read first. */
  WindowGetImageAlpha(
    name: string,
    imageId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    srcLeft = 0,
    srcTop = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const [Left, Top, width, height] = Miniwindows.#dstRect(
      w,
      L(left),
      L(top),
      L(right),
      L(bottom),
    );
    const bm = w.images.get(imageId);
    if (!bm || bm.bpp !== 32) return E.eImageNotInstalled;
    const sl = Math.max(L(srcLeft), 0),
      st = Math.max(L(srcTop), 0);
    if (width <= 0 || height <= 0) return E.eOK;
    const A = dibFromBitmap(bm, sl, st, width, height, 32);
    const out = new Uint8Array(A.buf.length);
    for (let i = 0; i < out.length; i += 4) out[i] = out[i + 1] = out[i + 2] = A.buf[i + 3]!;
    dibToSurface(w.surface, Left, Top, width, height, { buf: out, perLine: A.perLine }, 32);
    this.#changed(name, "pixels");
    return E.eOK;
  }

  // ------------------------------------------------------------ hotspots

  WindowAddHotspot(
    name: string,
    hotspotId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
    mouseOver = "",
    cancelMouseOver = "",
    mouseDown = "",
    cancelMouseDown = "",
    mouseUp = "",
    tooltip: ByteText = "",
    cursor = 0,
    flags = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    for (const s of [mouseOver, cancelMouseOver, mouseDown, cancelMouseDown, mouseUp]) {
      if (badLabel(s)) return E.eInvalidObjectLabel;
    }
    const plugin = this.#plugin();
    if (w.callbackPlugin && w.callbackPlugin !== plugin) return E.eHotspotPluginChanged;
    w.callbackPlugin = plugin;
    if (w.hotspots.delete(hotspotId)) {
      if (w.mouseOver === hotspotId) w.mouseOver = "";
      if (w.mouseDown === hotspotId) w.mouseDown = "";
    }
    w.hotspots.set(hotspotId, {
      left: L(left),
      top: L(top),
      right: w.fixRight(L(right)),
      bottom: w.fixBottom(L(bottom)),
      mouseOver,
      cancelMouseOver,
      mouseDown,
      cancelMouseDown,
      mouseUp,
      tooltip: textOf(tooltip),
      cursor: L(cursor),
      flags: L(flags),
      dragMove: "",
      dragRelease: "",
      dragFlags: 0,
      scrollwheel: "",
    });
    this.#changed(name, "hotspots");
    return E.eOK;
  }

  WindowDeleteHotspot(name: string, hotspotId: string): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    if (!w.hotspots.delete(hotspotId)) return E.eHotspotNotInstalled;
    if (w.mouseOver === hotspotId) w.mouseOver = "";
    if (w.mouseDown === hotspotId) w.mouseDown = "";
    if (!w.hotspots.size) w.callbackPlugin = "";
    this.#changed(name, "hotspots");
    return E.eOK;
  }

  WindowDeleteAllHotspots(name: string): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    w.deleteAllHotspots();
    this.#changed(name, "hotspots");
    return E.eOK;
  }

  WindowHotspotList(name: string): MiniwinValue {
    const w = this.#win(name);
    if (!w || !w.hotspots.size) return null;
    return [...w.hotspots.keys()].sort();
  }

  WindowHotspotInfo(name: string, hotspotId: string, infoType: number): MiniwinValue {
    const w = this.#win(name);
    if (!w) return null;
    const h = w.hotspots.get(hotspotId);
    if (!h) return null;
    const fields = [
      h.left,
      h.top,
      h.right,
      h.bottom,
      h.mouseOver,
      h.cancelMouseOver,
      h.mouseDown,
      h.cancelMouseDown,
      h.mouseUp,
      h.tooltip,
      h.cursor,
      h.flags,
      h.dragMove,
      h.dragRelease,
      h.dragFlags,
    ];
    const t = L(infoType);
    return t >= 1 && t <= fields.length ? fields[t - 1]! : null;
  }

  WindowMoveHotspot(
    name: string,
    hotspotId: string,
    left: number,
    top: number,
    right: number,
    bottom: number,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const h = w.hotspots.get(hotspotId);
    if (!h) return E.eHotspotNotInstalled;
    h.left = L(left);
    h.top = L(top);
    h.right = w.fixRight(L(right));
    h.bottom = w.fixBottom(L(bottom));
    this.#changed(name, "hotspots");
    return E.eOK;
  }

  WindowHotspotTooltip(name: string, hotspotId: string, tooltip: ByteText): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    const h = w.hotspots.get(hotspotId);
    if (!h) return E.eHotspotNotInstalled;
    h.tooltip = textOf(tooltip);
    this.#changed(name, "hotspots");
    return E.eOK;
  }

  /** CMiniWindow::DragHandler: the callbacks checked as labels, the plugin as
   * for WindowAddHotspot, then the hotspot. */
  WindowDragHandler(
    name: string,
    hotspotId: string,
    moveCallback = "",
    releaseCallback = "",
    flags = 0,
  ): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    if (badLabel(moveCallback) || badLabel(releaseCallback)) return E.eInvalidObjectLabel;
    if (w.callbackPlugin && w.callbackPlugin !== this.#plugin()) return E.eHotspotPluginChanged;
    const h = w.hotspots.get(hotspotId);
    if (!h) return E.eHotspotNotInstalled;
    h.dragMove = moveCallback;
    h.dragRelease = releaseCallback;
    h.dragFlags = L(flags);
    return E.eOK;
  }

  /** CMiniWindow::ScrollwheelHandler (miniwindow.cpp). */
  WindowScrollwheelHandler(name: string, hotspotId: string, moveCallback = ""): number {
    const w = this.#win(name);
    if (!w) return E.eNoSuchWindow;
    if (badLabel(moveCallback)) return E.eInvalidObjectLabel;
    if (w.callbackPlugin && w.callbackPlugin !== this.#plugin()) return E.eHotspotPluginChanged;
    const h = w.hotspots.get(hotspotId);
    if (!h) return E.eHotspotNotInstalled;
    h.scrollwheel = moveCallback;
    return E.eOK;
  }

  // ------------------------------------------------------------ for the view

  /** The windows in drawing order, back to front (CMUSHclientDoc::SortWindows
   * and lessWindow, doc.cpp): by z-order, lower first; equal
   * z-orders by name, in byte order as std::string compares. */
  zOrder(): string[] {
    return [...this.#windows.values()]
      .sort((a, b) =>
        a.zOrder !== b.zOrder
          ? a.zOrder - b.zOrder
          : a.name < b.name
            ? -1
            : a.name > b.name
              ? 1
              : 0,
      )
      .map((w) => w.name);
  }

  /** A window's mouse state, or null if there is none of that name. */
  mouse(name: string): WindowMouse | null {
    return this.#windows.get(name) ?? null;
  }

  /**
   * Works out where every window goes on an output area of `size`, as
   * MUSHclient does each time it paints (placement.ts), and keeps each
   * window's rectangle and "temporarily hidden" flag for WindowInfo 6 and
   * 10..13, the mouse and WindowMenu. Returns the layout of every window.
   */
  layout(size: OutputSize): Map<string, WindowLayout> {
    const order = this.zOrder().map((n) => this.#windows.get(n)!);
    const result = layoutWindows(
      order.map((w) => ({
        name: w.name,
        left: w.left,
        top: w.top,
        width: w.width,
        height: w.height,
        position: w.position,
        flags: w.flags,
        show: w.show,
        rect: w.rect,
      })),
      size,
    );
    for (const w of order) {
      const r = result.get(w.name)!;
      w.rect = r.rect;
      w.tempHide = r.tempHide;
    }
    return result;
  }
}
