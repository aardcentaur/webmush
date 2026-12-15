// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The About box's texts, fixed when the client is built. The build writes
// this module's output itself (ui/about-text.js, from tools/build/about-files.mjs,
// and again for a named build in tools/bundle/preloaded-client.mjs) with every text
// of the box in it; this source holds none, so a page that was not built that
// way shows an empty box rather than wrong words.

import type { AboutText } from "./about.ts";

export const ABOUT_TEXT: AboutText | null = null;
