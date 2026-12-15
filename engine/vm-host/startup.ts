// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The start-up script run in every new state, as bytes.
//
// Today it holds one wrapper: os.setlocale refusing locale names it cannot
// honour (the C library compiled to WebAssembly accepts any locale name and
// changes nothing, so a script would believe a locale it asked for is in
// force). It returns nil, as a C library without
// that locale does, for every name but "", "C" and "POSIX"; queries (no
// name), those three names, and arguments of the wrong type go to the real
// function, which still raises its own errors (a bad category is checked
// by a query first). The same rule as vm/test/suite.mjs's "honest
// setlocale", under which the Lua suite's strings.lua and literals.lua pass.
//
// Nothing here is left in the globals: the wrapper keeps the real function
// in a local. The chunk is named "=[C]" so that a traceback through the
// wrapper names no file of ours.

const SOURCE = `do
  local setlocale = os.setlocale
  os.setlocale = function (locale, category)
    if (type(locale) == "string" or type(locale) == "number")
        and locale ~= "" and locale ~= "C" and locale ~= "POSIX" then
      setlocale(nil, category)
      return nil
    end
    local result = setlocale(locale, category)
    return result
  end
end
`;

export const STARTUP_SOURCE: Uint8Array = new TextEncoder().encode(SOURCE);
export const STARTUP_CHUNK_NAME: Uint8Array = new TextEncoder().encode("=[C]");
