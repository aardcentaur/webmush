// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The count of new lines on the tab's icon: the badge's text, its shape at
// 16 and 32 pixels and at the device's pixel ratio, the setting kept under
// its own key (on unless kept as off), and the icon drawn again only when
// what it shows changes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  badgeShape,
  badgeText,
  drawsSharp,
  iconSide,
  titleCount,
  UNSEEN_BADGE_KEY,
  UNSEEN_BADGE_LABEL,
  UNSEEN_BADGE_NOTE,
  UnseenBadge,
} from "./favicon.ts";
import type { ChoiceStore } from "./pagesettings.ts";

function memory(value: string | null = null): ChoiceStore & { value: string | null } {
  const m = {
    value,
    get: () => m.value,
    set: (v: string | null) => void (m.value = v),
  };
  return m;
}

test("the badge's text: none for 0, the count up to 99, 99+ above", () => {
  assert.equal(badgeText(0), "");
  assert.equal(badgeText(1), "1");
  assert.equal(badgeText(9), "9");
  assert.equal(badgeText(42), "42");
  assert.equal(badgeText(99), "99");
  assert.equal(badgeText(100), "99+");
  assert.equal(badgeText(123456789), "99+");
  assert.equal(badgeText(2 ** 31 - 1), "99+");
  // A script's SetUnseenLines may set any whole number.
  assert.equal(badgeText(-5), "");
  assert.equal(badgeText(Number.NaN), "");
});

test("the badge's shape: in the bottom right corner, inside the icon, a disc for one digit", () => {
  for (const side of [16, 32, 48, 64]) {
    for (const text of ["7", "42", "99+"]) {
      const b = badgeShape(text, side);
      assert.ok(b.x >= 0 && b.x + b.width === side, `${text} at ${side}: right edge`);
      assert.equal(b.y + b.height, side, `${text} at ${side}: bottom edge`);
      assert.ok(b.y > 0);
      assert.equal(b.textY, b.y + b.height / 2);
      assert.ok(b.height <= side && b.width <= side);
      assert.equal(b.radius, b.height / 2);
      assert.ok(b.fontPx <= b.height, `${text} at ${side}: the text fits the height`);
    }
    const one = badgeShape("7", side);
    assert.equal(one.width, one.height, "one digit is a disc");
    assert.ok(badgeShape("42", side).width > one.width);
    assert.equal(badgeShape("99+", side).width, side);
  }
  // Legible at 16 pixels: a digit at least eight pixels high, 99+ at least six.
  assert.ok(badgeShape("7", 16).fontPx >= 8);
  assert.ok(badgeShape("99+", 16).fontPx >= 6);
});

test("the icon is drawn at the device's pixel ratio: 32 CSS pixels' worth", () => {
  assert.equal(iconSide(1), 32);
  assert.equal(iconSide(2), 64);
  assert.equal(iconSide(1.5), 48);
  assert.equal(iconSide(0), 32);
  assert.equal(iconSide(Number.NaN), 32);
});

test("the setting is on by default and kept under its own key as off, with its label and note", () => {
  assert.equal(UNSEEN_BADGE_KEY, "webmush.showUnseenOnIcon");
  assert.equal(UNSEEN_BADGE_LABEL, "Enable unread message badge");
  assert.equal(UNSEEN_BADGE_NOTE, "Shows a red badge on the icon when there is new output.");
  const store = memory();
  const badge = new UnseenBadge(store);
  assert.equal(badge.on, true);
  badge.setOn(false);
  assert.equal(store.value, "off");
  assert.equal(new UnseenBadge(store).on, false, "kept between visits");
  badge.setOn(true);
  assert.equal(store.value, null);
});

test("the icon is drawn again only when the text it shows changes", () => {
  const badge = new UnseenBadge(memory());
  assert.equal(badge.setCount(0), null, "none to begin with: the plain icon stays");
  assert.equal(badge.setCount(5), "5");
  assert.equal(badge.setCount(5), null);
  assert.equal(badge.setCount(100), "99+");
  assert.equal(badge.setCount(250), null, "still 99+");
  assert.equal(badge.setCount(0), "", "back to the plain icon");
  assert.equal(badge.shown, "");
});

test("with the setting off the icon never changes; turned on again it shows the count", () => {
  const badge = new UnseenBadge(memory("off"));
  assert.equal(badge.setCount(5), null);
  assert.equal(badge.setCount(42), null);
  assert.equal(badge.shown, "");
  assert.equal(badge.setOn(true), "42");
  assert.equal(badge.setOn(false), "");
  assert.equal(badge.setCount(7), null);
});

test("the count leading the title: (N) and a space, 999+ above 999, nothing for none or with the setting off", () => {
  assert.equal(titleCount(0, true), "");
  assert.equal(titleCount(1, true), "(1) ");
  assert.equal(titleCount(999, true), "(999) ");
  assert.equal(titleCount(1000, true), "(999+) ");
  assert.equal(titleCount(2.7, true), "(2) ");
  assert.equal(titleCount(0.5, true), "");
  assert.equal(titleCount(-3, true), "");
  assert.equal(titleCount(Number.NaN, true), "");
  assert.equal(titleCount(Number.POSITIVE_INFINITY, true), "(999+) ");
  assert.equal(titleCount(12, false), "");
  assert.equal(`${titleCount(12, true)}Amethyst – WebMUSH`, "(12) Amethyst – WebMUSH");
});

test("the title's count follows the badge's count and setting, past 99 as well", () => {
  const badge = new UnseenBadge(memory());
  assert.equal(badge.titleLead, "");
  badge.setCount(150);
  assert.equal(badge.shown, "99+");
  assert.equal(badge.titleLead, "(150) ");
  badge.setCount(250);
  assert.equal(badge.titleLead, "(250) ", "the badge is still 99+; the title changes");
  badge.setOn(false);
  assert.equal(badge.titleLead, "");
  badge.setOn(true);
  assert.equal(badge.titleLead, "(250) ");
  badge.setCount(0);
  assert.equal(badge.titleLead, "");
});

test("the icon is one SVG file of the page's own, and the pages link it", () => {
  const svg = readFileSync("ui/icon.svg", "utf8");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32"/);
  assert.ok(!/<text|<image|href=/.test(svg), "no words and nothing fetched");
  const pages: readonly (readonly [string, string])[] = [
    ["ui/index.html", "./icon.svg"],
    ["ui/dev/stand-in.html", "../icon.svg"],
    ["ui/dev/skeleton/index.html", "../../icon.svg"],
    ["ui/dev/skeleton/storage.html", "../../icon.svg"],
  ];
  for (const [page, href] of pages) {
    assert.ok(
      readFileSync(page, "utf8").includes(`<link rel="icon" href="${href}" type="image/svg+xml">`),
      page,
    );
  }
});

test("a picture of pixels smaller than the canvas is drawn without smoothing; SVG is drawn as before", () => {
  // A typical MUD's .ico is 16 pixels square; the canvas is 32 CSS pixels at the device's ratio.
  assert.equal(drawsSharp("image/x-icon", "https://h/ui/favicon.ico", 16, 64), true);
  assert.equal(drawsSharp("image/x-icon", "https://h/ui/favicon.ico", 16, 32), true);
  assert.equal(drawsSharp("image/png", "https://h/ui/favicon.png", 64, 64), false, "not smaller");
  assert.equal(drawsSharp("image/png", "https://h/ui/favicon.png", 128, 64), false, "larger");
  assert.equal(drawsSharp("", "https://h/ui/favicon.ico", 16, 64), true, "no type: by address");
  assert.equal(drawsSharp("image/x-icon", "https://h/ui/favicon.ico", 0, 64), false, "no size");
  // WebMUSH's own icon: an SVG 32 wide, smaller than a 64-pixel canvas, still smoothed.
  assert.equal(drawsSharp("image/svg+xml", "https://h/ui/icon.svg", 32, 64), false);
  assert.equal(drawsSharp(" IMAGE/SVG+XML ", "https://h/ui/icon.svg", 32, 64), false);
  assert.equal(drawsSharp("", "https://h/ui/icon.svg?v=2", 32, 64), false, "no type: by address");
});
