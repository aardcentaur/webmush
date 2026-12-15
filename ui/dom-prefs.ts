// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's own settings for this browser (not the world's), each one value
// in the browser's local storage under its own named key. A browser that
// refuses local storage keeps nothing between visits; the setting still
// holds for this one.

import type { ChoiceStore } from "./pagesettings.ts";

/** One setting in local storage under `key`; null where the browser refuses local storage. */
export function localChoice(key: string): ChoiceStore | null {
  try {
    const s = globalThis.localStorage;
    if (s === undefined || s === null) return null;
    return {
      get: () => {
        try {
          return s.getItem(key);
        } catch {
          return null;
        }
      },
      set: (value) => {
        try {
          if (value === null) s.removeItem(key);
          else s.setItem(key, value);
        } catch {
          // Not kept for the next visit; it still holds for this one.
        }
      },
    };
  } catch {
    return null;
  }
}
