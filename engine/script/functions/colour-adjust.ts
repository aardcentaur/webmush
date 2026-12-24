// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `AdjustColour (Colour, Method)`: a color made lighter, darker, more or
// less colorful, or inverted, by MUSHclient's own conversion in the module
// (VmHost.adjustColour).

import { done, num, type Registry, toLong, toShort } from "./common.ts";

export const ADJUST_INVERT = 1;
export const ADJUST_LIGHTER = 2;
export const ADJUST_DARKER = 3;
export const ADJUST_LESS_COLOUR = 4;
export const ADJUST_MORE_COLOUR = 5;

export const COLOUR_ADJUST_FUNCTIONS: Registry = {
  "world.AdjustColour": done((c, a) => c.host.adjustColour(toLong(num(a[0])), toShort(num(a[1])))),
};
