// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Start-up: what the browser offers, the two blocks of shared memory, and the
// page's state as the engine holds it.

import { outputColumns } from "./outputfont.ts";
import { type PageFactsFields, sameFacts } from "./pagefacts.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import type { PageFindings, PageState } from "../protocol/startup.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";

/** What the page found, from the facts the DOM edge gathered. */
export function findingsFrom(offer: {
  readonly crossOriginIsolated: boolean;
  readonly sharedArrayBuffer: boolean;
  readonly workers: boolean;
  readonly privateFileSystem: boolean;
}): PageFindings {
  return {
    crossOriginIsolated: offer.crossOriginIsolated && offer.sharedArrayBuffer,
    privateFileSystem: offer.privateFileSystem,
    workers: offer.workers,
  };
}

/**
 * The stop signal and the answer window, or null each when there is no shared
 * memory; and the file block, when a file worker is ready (fileworker.ts).
 */
export interface SharedBlocks {
  readonly stopSignal: SharedArrayBuffer | null;
  readonly answerWindow: SharedArrayBuffer | null;
  readonly fileBlock?: SharedArrayBuffer | null;
}

/**
 * Creates the stop signal and the answer window at the sizes set in
 * protocol/, if the page is cross-origin isolated.
 */
export function createSharedBlocks(found: PageFindings): SharedBlocks {
  if (!found.crossOriginIsolated) return { stopSignal: null, answerWindow: null };
  return {
    stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answerWindow: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
  };
}

/** What the DOM edge measures for the page state. */
export interface Measured {
  readonly width: number;
  readonly height: number;
  /**
   * Where the text is drawn, when it is smaller than the output area (a
   * text rectangle, padding, a scroll bar): the columns and rows are what
   * fits there.
   */
  readonly textWidth?: number;
  readonly textHeight?: number;
  /**
   * The pixels at the left of `textWidth` before the text starts (the
   * world's `pixel_offset`), taken off before counting the columns, as
   * MUSHclient does. Absent: none.
   */
  readonly pixelOffset?: number;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly charWidth: number;
  readonly lineHeight: number;
  readonly focused: boolean;
  readonly dark: boolean;
  readonly devicePixelRatio: number;
  /** The screen, the world window (output and input line), the input line's font, the scroll. */
  readonly screen?: { readonly width: number; readonly height: number };
  readonly frame?: { readonly width: number; readonly height: number };
  readonly inputFont?: { readonly charWidth: number; readonly lineHeight: number };
  /** The input line's text width (see `PageState.inputWidth`). */
  readonly inputWidth?: number;
  /** The info bar's size (see `PageState.infoBar`). */
  readonly infoBar?: { readonly width: number; readonly height: number };
  readonly scroll?: { readonly top: number; readonly frozen: boolean; readonly atEnd?: boolean };
  /** The rest of the page's facts (pagefacts.ts), as they go in the page state. */
  readonly facts?: PageFactsFields;
  /** The page's setting for aliases in a UTF-8 world (see `PageState.aliasesUtf8`); absent is off. */
  readonly aliasesUtf8?: boolean;
}

/** A size in whole CSS pixels. */
function wholeSize(z: { readonly width: number; readonly height: number }) {
  return { width: Math.round(z.width), height: Math.round(z.height) };
}

/** The page state from measurements: sizes in whole CSS pixels, characters that fit whole. */
export function pageStateFrom(m: Measured): PageState {
  const width = Math.max(0, Math.round(m.width));
  const height = Math.max(0, Math.round(m.height));
  const textWidth = Math.max(0, m.textWidth ?? width);
  const textHeight = Math.max(0, m.textHeight ?? height);
  return {
    output: {
      width,
      height,
      columns: outputColumns(textWidth, m.pixelOffset ?? 0, m.charWidth),
      rows: m.lineHeight > 0 ? Math.floor(textHeight / m.lineHeight) : 0,
    },
    font: {
      family: m.fontFamily,
      size: m.fontSize,
      charWidth: m.charWidth,
      lineHeight: m.lineHeight,
    },
    focused: m.focused,
    colourScheme: m.dark ? "dark" : "light",
    devicePixelRatio: m.devicePixelRatio,
    ...(m.screen === undefined
      ? {}
      : { screen: { width: Math.round(m.screen.width), height: Math.round(m.screen.height) } }),
    ...(m.frame === undefined
      ? {}
      : { frame: { width: Math.round(m.frame.width), height: Math.round(m.frame.height) } }),
    ...(m.inputFont === undefined ? {} : { inputFont: { ...m.inputFont } }),
    // A part of a pixel holds no text, so the width is rounded down.
    ...(m.inputWidth === undefined ? {} : { inputWidth: Math.max(0, Math.floor(m.inputWidth)) }),
    ...(m.infoBar === undefined ? {} : { infoBar: wholeSize(m.infoBar) }),
    ...(m.scroll === undefined
      ? {}
      : {
          scroll: {
            top: Math.max(0, Math.round(m.scroll.top)),
            frozen: m.scroll.frozen,
            ...(m.scroll.atEnd === undefined ? {} : { atEnd: m.scroll.atEnd }),
          },
        }),
    ...m.facts,
    ...(m.aliasesUtf8 === true ? { aliasesUtf8: true } : {}),
  };
}

/** Two optional pairs of numbers are the same. */
function samePair<K extends string>(
  a: { readonly [k in K]: number | boolean } | undefined,
  b: { readonly [k in K]: number | boolean } | undefined,
  keys: readonly K[],
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return keys.every((k) => a[k] === b[k]);
}

/** Whether two page states are the same, field by field. */
export function samePageState(a: PageState, b: PageState): boolean {
  return (
    a.output.width === b.output.width &&
    a.output.height === b.output.height &&
    a.output.columns === b.output.columns &&
    a.output.rows === b.output.rows &&
    a.font.family === b.font.family &&
    a.font.size === b.font.size &&
    a.font.charWidth === b.font.charWidth &&
    a.font.lineHeight === b.font.lineHeight &&
    a.focused === b.focused &&
    a.colourScheme === b.colourScheme &&
    a.devicePixelRatio === b.devicePixelRatio &&
    samePair(a.screen, b.screen, ["width", "height"]) &&
    samePair(a.frame, b.frame, ["width", "height"]) &&
    samePair(a.inputFont, b.inputFont, ["charWidth", "lineHeight"]) &&
    a.inputWidth === b.inputWidth &&
    samePair(a.infoBar, b.infoBar, ["width", "height"]) &&
    samePair(a.scroll, b.scroll, ["top", "frozen"]) &&
    a.scroll?.atEnd === b.scroll?.atEnd &&
    sameFacts(a, b) &&
    (a.aliasesUtf8 === true) === (b.aliasesUtf8 === true)
  );
}
