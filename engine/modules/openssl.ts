// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `openssl`, the compiled lua-openssl module that an `ssl.lua` built on it
// asks for when it loads. A page can make no TLS connection of its own, so
// nothing in it works: every member, at any depth (`openssl.ssl`,
// `openssl.x509.store`), reads as a namespace, so that a module that picks
// out the parts it will use while it loads can load; calling anything raises
// the named error (`openssl.ssl.ctx_new is not implemented in WebMUSH yet`),
// so nothing that would need encryption carries on as if it had it. A
// value a script stores in a namespace is kept, as in any table.

import type { ReplacementModule } from "../script/preload.ts";

export const OPENSSL_SOURCE = String.raw`
local tostring, error, setmetatable, rawset = tostring, error, setmetatable, rawset
local NOT_BUILT = " is not implemented in WebMUSH yet"

local function namespace(path)
  return setmetatable({}, {
    __index = function (t, k)
      local child = namespace(path .. "." .. tostring(k))
      rawset(t, k, child)
      return child
    end,
    __call = function ()
      error(path .. NOT_BUILT, 2)
    end,
    __tostring = function ()
      return path .. " (not available in WebMUSH)"
    end,
  })
end

return namespace("openssl")
`;

/** lua-openssl, where nothing can be called. */
export const OPENSSL_MODULE: ReplacementModule = { source: OPENSSL_SOURCE };
