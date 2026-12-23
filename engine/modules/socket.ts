// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `socket.core`: the compiled part of LuaSocket, beneath the Lua files a
// MUSHclient install carries (`socket.lua`, `socket\http.lua` and the rest).
// It is LuaSocket 3.1.0's own C, compiled into the VM module (vm/): its
// module entry point, its exception helpers (`newtry`, `protect`), `skip`,
// and its clock and sleep (`gettime`, `sleep`). A page cannot open sockets,
// so vm/src/luasocket_standins.c stands in for the network parts:
//
// - `tcp` and `udp` return nil and "network is unreachable", as on a machine
//   whose network cannot be reached, so that `socket.http`'s `request`
//   returns nil and that message instead of raising;
// - `dns.toip` and `dns.tohostname` return nil and "host not found";
// - `select` and `dns.gethostname` raise a Lua error naming the function.
//
// Its loader (vm/src/vm.c) registers the table as `socket` in
// `package.loaded` and in the globals, as LuaSocket 2.0.2 does, so that a
// `socket.lua` that calls `module("socket")` extends the same table.
//
// `sleep` asks the host (the VM's import `bridgeSleep`), which waits in the
// worker, so the page's stop control ends it, and limits one sleep to
// MAX_SLEEP seconds.

import type { ReplacementModule } from "../script/preload.ts";

export const SOCKET_CORE_MODULE: ReplacementModule = { native: "socket.core" };

/** The longest a single `socket.sleep` waits, in seconds (`DEFAULT_MAX_SLEEP_MS` in engine/vm-host). */
export const MAX_SLEEP = 10;

/** What `tcp` and `udp` return with nil. */
export const UNREACHABLE = "network is unreachable";

/** What a name lookup returns with nil. */
export const HOST_NOT_FOUND = "host not found";
