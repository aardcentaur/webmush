// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// One world's miniwindows, wired together: the engine, the surfaces sent to
// the page, the mouse, the world functions, and the fonts and glyphs.
//
// What the worker's start-up provides (types in engine/api/miniwin.ts):
//
//   const session = new MiniwinSession({
//     page,      // MiniwinPage: wraps each change in a `surface` message and
//                // each text rectangle in an `effect` message, and posts it,
//                // handing the pixel bytes over
//     tasks,     // MiniwinTaskEnd: calls its listener at the end of every task
//     scripts,   // MiniwinScripts: submit a task; plugin state; has; call a
//                // callback as the core calls one (errors reported there)
//     asker,     // MiniwinAsker: the waiting call for WindowMenu
//     files,     // MiniwinFiles: the store, for WindowLoadImage and WindowWrite
//     decodeImage, // the VM host's decodeImage
//     fonts,     // MiniwinFontStore: the font files the engine starts
//                // with (fontFolderStore in fonts-runtime.ts makes one over
//                // a folder of the store); plugins add more with AddFont,
//                // read through `files`
//     localFonts, // MiniwinLocalFonts: the install folder's font files,
//                // loaded next as AddFont loads a file
//     localFontFailed, // told the path of each of those that does not load
//     worldFonts, // gives the names of the world's output and input fonts
//     fontMissing, // told once of each missing family WindowFont asks for
//     random,    // the world's random generator, for the noise filters and
//                // the dissolve blend
//     glyphs,    // glyphSourceFor(self, []) from fonts-runtime.ts
//     worldOwner // the label the world's own Lua state was created with
//   });
//   bindWorldFunctions(host, { registries: [..., session.registry] });
//   // when the page reports its state (inside a task):
//   session.setOutputArea(page.output);
//   // each `pointer` message from the page:
//   session.mouse.pointer(message);

import type {
  ByteString,
  GlyphSource,
  MiniwinAsker,
  MiniwinFiles,
  MiniwinFontStore,
  MiniwinLocalFonts,
  MiniwinOptions,
  MiniwinPage,
  MiniwinScripts,
  MiniwinTaskEnd,
} from "../api/miniwin.ts";
import type { WorldRegistry } from "../api/world.ts";
import { Miniwindows } from "./engine.ts";
import { loadLocalFonts, loadShippedFonts } from "./fonts-runtime.ts";
import { MiniwinMouse } from "./mouse.ts";
import { createMiniwinRegistry } from "./registry.ts";
import { type OutputArea, SurfacePublisher } from "./surfaces.ts";

export interface MiniwinSessionOptions {
  readonly page: MiniwinPage;
  readonly tasks?: MiniwinTaskEnd;
  readonly scripts: MiniwinScripts;
  readonly asker?: MiniwinAsker;
  readonly files?: MiniwinFiles;
  readonly decodeImage?: MiniwinOptions["decodeImage"];
  readonly blendScaled?: MiniwinOptions["blendScaled"];
  readonly blendPixels?: MiniwinOptions["blendPixels"];
  readonly fonts?: MiniwinFontStore;
  /** The install folder's font files, loaded after `fonts`, before any script runs. */
  readonly localFonts?: MiniwinLocalFonts;
  /** Told the full path of each of `localFonts` that cannot be read as a font. */
  readonly localFontFailed?: (path: string) => void;
  readonly worldFonts?: MiniwinOptions["worldFonts"];
  readonly fontMissing?: MiniwinOptions["fontMissing"];
  readonly glyphs?: GlyphSource;
  /** The owner label of the world's own Lua state (`VmState.owner`);
   * every other owner is a plugin's ID. Default "world". */
  readonly worldOwner?: string;
  /** The clock, in milliseconds since 1970 (WindowInfo 21, BufferedRepaint). */
  readonly now?: () => number;
  /** The generator MtSrand and MtRand use in this world. */
  readonly random?: MiniwinOptions["random"];
  /**
   * Called after each `TextRectangle` call, inside the script's run: the
   * worker has the core work out the wrap column again and send the window
   * size, as MUSHclient's TextRectangle does (this folder cannot reach the
   * core itself).
   */
  readonly onTextRectangle?: () => void;
}

export class MiniwinSession {
  readonly engine: Miniwindows;
  readonly surfaces: SurfacePublisher;
  readonly mouse: MiniwinMouse;
  readonly registry: WorldRegistry;
  readonly asker: MiniwinAsker | null;
  /** The families of the `fonts` files that loaded at start. The install
   * folder's files and AddFont add more, and `engine.fontFamilies()` lists
   * them all. */
  readonly fontFamilies: readonly string[];
  readonly #worldOwner: string;
  readonly #onTextRectangle: (() => void) | null;
  #current: ByteString = "";

  constructor(options: MiniwinSessionOptions) {
    this.#worldOwner = options.worldOwner ?? "world";
    this.#onTextRectangle = options.onTextRectangle ?? null;
    const now = options.now ?? (() => Date.now());
    this.engine = new Miniwindows({
      ...(options.decodeImage ? { decodeImage: options.decodeImage } : {}),
      ...(options.blendScaled ? { blendScaled: options.blendScaled } : {}),
      ...(options.blendPixels ? { blendPixels: options.blendPixels } : {}),
      ...(options.glyphs ? { glyphs: options.glyphs } : {}),
      ...(options.files ? { files: options.files } : {}),
      ...(options.worldFonts ? { worldFonts: options.worldFonts } : {}),
      ...(options.fontMissing ? { fontMissing: options.fontMissing } : {}),
      ...(options.random ? { random: options.random } : {}),
      now: () => Math.floor(now() / 1000),
      currentPlugin: () => this.#current,
    });
    this.fontFamilies = options.fonts ? loadShippedFonts(this.engine, options.fonts) : [];
    if (options.localFonts) {
      const failed = options.localFontFailed;
      loadLocalFonts(this.engine, options.localFonts, (path) => failed?.(path));
    }
    this.asker = options.asker ?? null;
    this.surfaces = new SurfacePublisher(this.engine, options.page, options.tasks, now);
    this.mouse = new MiniwinMouse(this.engine, options.scripts, this.surfaces);
    this.registry = createMiniwinRegistry(this);
  }

  /** The plugin ID for a Lua state's owner: "" for the world. */
  pluginOf(owner: string): ByteString {
    return owner === this.#worldOwner ? "" : owner;
  }

  /** Runs `run` with `plugin` as the engine's current plugin. */
  asPlugin<T>(plugin: ByteString, run: () => T): T {
    const saved = this.#current;
    this.#current = plugin;
    try {
      return run();
    } finally {
      this.#current = saved;
    }
  }

  /** The output area changed size (the page's state). Sent at the end of
   * the task, with every window moved as MUSHclient would place it. */
  setOutputArea(area: OutputArea): void {
    this.surfaces.setOutputArea(area);
  }

  /** `TextRectangle` was called: the start-up's hook runs. */
  textRectangleCalled(): void {
    this.#onTextRectangle?.();
  }

  /** Sends what changed now, before any wait for the page. */
  flush(): void {
    this.surfaces.flush();
  }

  dispose(): void {
    this.surfaces.dispose();
  }
}
