// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The replacement modules every Lua state of a world gets, by the name a
// plugin requires. A script can list the preloaded modules, so this set is
// exactly what WebMUSH supplies; there is deliberately no `jit`, so a plugin
// that tests for LuaJIT takes its standard-Lua path.

import type { ReplacementModules } from "../script/preload.ts";
import { FFI_MODULE } from "./ffi.ts";
import { SOCKET_HTTP_MODULE, SSL_HTTPS_MODULE } from "./http.ts";
import { MIME_CORE_MODULE } from "./mime.ts";
import { OPENSSL_MODULE } from "./openssl.ts";
import { SOCKET_CORE_MODULE } from "./socket.ts";
import { THREADS_MODULE } from "./threads.ts";

export const PRODUCTION_MODULES: ReplacementModules = {
  ffi: FFI_MODULE,
  "socket.core": SOCKET_CORE_MODULE,
  "mime.core": MIME_CORE_MODULE,
  llthreads2: THREADS_MODULE,
  openssl: OPENSSL_MODULE,
  "socket.http": SOCKET_HTTP_MODULE,
  "ssl.https": SSL_HTTPS_MODULE,
};
