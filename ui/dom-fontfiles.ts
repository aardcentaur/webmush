// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Font files for the output given to the browser (outputfontfile.ts says
// which and why): each a `FontFace` made from the file's bytes, under the
// world's font name and the weight it was asked for, added to the page's
// font set. The browser decodes it in its own time; `loaded` is called once
// it can draw it (the page then measures again), `failed` when it refuses
// the file. They are removed when the world closes, so that the next world's
// font is measured without them.

import type { FontToRegister } from "./outputfontfile.ts";

const registered = new Set<FontFace>();

/** Removes every font file given to the browser. */
export function removeFontFiles(): void {
  for (const face of registered) document.fonts.delete(face);
  registered.clear();
}

export function registerFontFiles(
  files: readonly FontToRegister[],
  loaded: (file: FontToRegister) => void,
  failed: (file: FontToRegister, why: string) => void,
): void {
  for (const file of files) {
    let face: FontFace;
    try {
      // The bytes came in a message of their own (handed over): no copy is needed.
      const data = file.data as Uint8Array<ArrayBuffer>;
      face = new FontFace(file.family, data, { weight: file.weight, style: "normal" });
      document.fonts.add(face);
      registered.add(face);
    } catch (e) {
      failed(file, e instanceof Error ? e.message : String(e));
      continue;
    }
    face.load().then(
      () => loaded(file),
      (e: unknown) => failed(file, e instanceof Error ? e.message : String(e)),
    );
  }
}
