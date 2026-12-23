// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `mime.core` is the compiled part of LuaSocket's MIME support. The
// `mime.lua` that ships with MUSHclient loads it. It is LuaSocket 3.1.0's own
// C, compiled into the VM module (vm/), with the filters `b64`, `unb64`, `qp`,
// `unqp`, `qpwrp`, `wrp`, `eol` and `dot`. Its loader (vm/src/vm.c) registers
// the table as `mime` in `package.loaded` and in the globals, as LuaSocket
// 2.0.2 does, so that a `mime.lua` that calls `module("mime")` extends the
// same table.

import type { ReplacementModule } from "../script/preload.ts";

export const MIME_CORE_MODULE: ReplacementModule = { native: "mime.core" };
