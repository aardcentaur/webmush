// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The start table of limit-table.test.ts with refusals that linger into
// the next load as well (a reload's new worker finding a file still
// refused): no file of the store's refused where a figure was known at the
// start of a load, at most a group at a first meeting, nothing written in
// the store's folder where it did not open normally, and normal once the
// holder has gone wherever the store fits.

import { tableTest } from "./limit-cells.test.ts";

tableTest("reload");
