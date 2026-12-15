// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// MUSHclient's output-view arithmetic as the worker answers it from the page's
// reports: the last scroll position, GetInfo (296), SetScroll's limits and what
// OnPluginDrawOutputWindow is passed.

import test from "node:test";
import assert from "node:assert/strict";
import type { PageState } from "../protocol/startup.ts";
import { NO_TEXT_RECTANGLE } from "./miniwin/placement.ts";
import {
  drawArguments,
  highestScroll,
  lastLine,
  scrollPosition,
  scrollTarget,
  type ViewFacts,
} from "./worker-page.ts";

const PAGE: PageState = {
  output: { width: 643, height: 407, columns: 87, rows: 27 },
  font: { family: "monospace", size: 12, charWidth: 7.2, lineHeight: 17.2 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 2,
};

function view(o: Partial<ViewFacts> & { scroll?: PageState["scroll"] } = {}): ViewFacts {
  const page = o.page === undefined ? PAGE : o.page;
  return {
    page: o.scroll === undefined || page === null ? page : { ...page, scroll: o.scroll },
    textRectangle: o.textRectangle ?? NO_TEXT_RECTANGLE,
    lines: o.lines ?? 458,
    lastLineLength: o.lastLineLength ?? 0,
    pixelOffset: o.pixelOffset ?? 1,
    scrollSet: o.scrollSet ?? null,
  };
}

test("the last line counts only when something was received into it", () => {
  assert.equal(lastLine(0, 0), 0);
  assert.equal(lastLine(458, 0), 457);
  assert.equal(lastLine(458, 12), 458);
});

test("the last position: whole lines at the font's height less the text rectangle", () => {
  // a prompt in the last line: 458 rows of 17 pixels, less 407
  assert.equal(highestScroll(view({ lastLineLength: 20 })), 458 * 17 - 407);
  assert.equal(highestScroll(view()), 457 * 17 - 407);
  // a text rectangle 20 pixels in from the top and bottom
  const rect = { ...NO_TEXT_RECTANGLE, left: 0, top: 20, right: 0, bottom: -20 };
  assert.equal(highestScroll(view({ textRectangle: rect })), 457 * 17 - 367);
  // fewer lines than fill the view
  assert.equal(highestScroll(view({ lines: 5 })), 4 * 17 - 407);
  assert.equal(highestScroll(view({ page: null })), null);
});

test("GetInfo (296): MUSHclient's last position at the end whatever the page's pixels", () => {
  const end = 457 * 17 - 407;
  // following the newest line, or scrolled as far as the page goes
  for (const top of [0, end - 31, end, end + 30]) {
    assert.equal(scrollPosition(view({ scroll: { top, frozen: false, atEnd: true } })), end);
  }
  // paused at the end
  assert.equal(scrollPosition(view({ scroll: { top: 5, frozen: true, atEnd: true } })), end);
  // scrolled back: the page's position, kept short of the end
  assert.equal(scrollPosition(view({ scroll: { top: 300, frozen: true, atEnd: false } })), 300);
  assert.equal(
    scrollPosition(view({ scroll: { top: end + 30, frozen: true, atEnd: false } })),
    end - 1,
  );
  // nothing to scroll
  assert.equal(
    scrollPosition(view({ lines: 3, scroll: { top: 0, frozen: false, atEnd: true } })),
    0,
  );
  // a page that does not say whether it is at the end: its position as it is
  assert.equal(scrollPosition(view({ scroll: { top: 6900, frozen: false } })), 6900);
  // not reported at all
  assert.equal(scrollPosition(view()), null);
  // SetScroll's position, until the page reports again
  assert.equal(
    scrollPosition(view({ scrollSet: 40, scroll: { top: 0, frozen: false, atEnd: true } })),
    40,
  );
});

test("SetScroll: -1 is the end, anything else kept from 0 to the end, -2 changes nothing", () => {
  const end = 457 * 17 - 407;
  const v = view({ scroll: { top: 0, frozen: false, atEnd: true } });
  assert.equal(scrollTarget(v, -1), end);
  assert.equal(scrollTarget(v, end + 1000), end);
  assert.equal(scrollTarget(v, 120), 120);
  assert.equal(scrollTarget(v, -50), 0);
  assert.equal(scrollTarget(v, -2), null);
  assert.equal(scrollTarget(view({ lines: 3 }), -1), 0);
});

test("OnPluginDrawOutputWindow: the first line drawn from 1, and the position less pixel_offset", () => {
  assert.deepEqual(
    drawArguments(view({ scroll: { top: 0, frozen: false, atEnd: false } })),
    [1, -1],
  );
  assert.deepEqual(
    drawArguments(view({ scroll: { top: 341, frozen: true, atEnd: false } })),
    [21, 340],
  );
  const end = 457 * 17 - 407;
  assert.deepEqual(
    drawArguments(view({ scroll: { top: 0, frozen: false, atEnd: true }, pixelOffset: 0 })),
    [Math.trunc(end / 17) + 1, end],
  );
  assert.equal(drawArguments(view()), null);
});
