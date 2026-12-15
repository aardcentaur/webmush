// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Key presses named as MUSHclient names them, and the key names a page can
// never be sent.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CANONICAL_KEY_NAMES } from "../protocol/keys.ts";
import {
  acceleratorName,
  reachability,
  REACHABLE_KEY_NAMES,
  RESERVED_KEYS,
  UNREACHABLE_KEY_NAMES,
} from "./keys.ts";

const press = (code: string, key: string, mods = "") => ({
  code,
  key,
  shift: mods.includes("s"),
  ctrl: mods.includes("c"),
  alt: mods.includes("a"),
  meta: mods.includes("m"),
});

test("key presses are named as AcceleratorList names them, modifiers Shift, Ctrl, Alt in order", () => {
  assert.equal(acceleratorName(press("F5", "F5")), "F5");
  assert.equal(acceleratorName(press("F5", "F5", "acs")), "Shift+Ctrl+Alt+F5");
  assert.equal(acceleratorName(press("KeyK", "k", "c")), "Ctrl+K");
  assert.equal(acceleratorName(press("KeyK", "K", "s")), "Shift+K");
  assert.equal(acceleratorName(press("Digit1", "!", "s")), "Shift+1");
  assert.equal(acceleratorName(press("Numpad7", "7")), "Numpad7");
  // Num Lock off: the keypad sends what its label says, as on Windows.
  assert.equal(acceleratorName(press("Numpad7", "Home")), "Home");
  assert.equal(acceleratorName(press("Numpad5", "Clear")), "Clear");
  assert.equal(acceleratorName(press("NumpadDecimal", ".")), "Decimal");
  assert.equal(acceleratorName(press("NumpadAdd", "+")), "Add");
  assert.equal(acceleratorName(press("Equal", "=")), "Plus");
  assert.equal(acceleratorName(press("Escape", "Escape")), "Esc");
  assert.equal(acceleratorName(press("ArrowUp", "ArrowUp", "a")), "Alt+Up");
  assert.equal(acceleratorName(press("AltLeft", "Alt", "a")), "Alt+Menu");
  // With Command held, never: those keys are the browser's and the system's.
  assert.equal(acceleratorName(press("KeyC", "c", "m")), null);
  assert.equal(acceleratorName(press("MediaPlayPause", "MediaPlayPause")), null);
});

test("every name the page produces is one of MUSHclient's; the rest are listed as unreachable", () => {
  for (const n of REACHABLE_KEY_NAMES) assert.ok(CANONICAL_KEY_NAMES.includes(n), n);
  assert.deepEqual(
    [...UNREACHABLE_KEY_NAMES].sort(),
    [
      "Accept",
      "Attn",
      "Cancel",
      "Crsel",
      "Ereof",
      "Execute",
      "Exsel",
      "Final",
      "Junja",
      "LButton",
      "LControl",
      "LMenu",
      "LShift",
      "LWin",
      "MButton",
      "ModeChange",
      "Noname",
      "Oem_clear",
      "Pa1",
      "Play",
      "Print",
      "ProcessKey",
      "RButton",
      "RControl",
      "RMenu",
      "RShift",
      "RWin",
      "Select",
      "Separator",
      "Zoom",
    ].sort(),
  );
  assert.equal(reachability("F5"), null);
  assert.match(reachability("LButton") ?? "", /no key press in a browser is named LButton/);
  assert.match(reachability("Ctrl+W") ?? "", /reserve this key/);
  assert.match(reachability("Ctrl+") ?? "", /only modifiers/);
  assert.ok(RESERVED_KEYS.other.every((k) => reachability(k) !== null));
});
