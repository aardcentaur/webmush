// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// LuaJIT's library extensions on the real VM, in a plugin's state and in the
// world's: what each one adds, the standard behaviour each keeps, Lua's own
// messages for bad arguments at the caller's line, and scripts that replace
// the standard functions afterwards.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "dddddddddddddddddddddddd";

async function world() {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, script: "" }),
      "worlds\\plugins\\chunk.lua": "return y",
      "worlds\\plugins\\shebang.lua": "#!/usr/bin/lua\nreturn 6",
    },
    worldFile: "worlds\\w.mcl",
  });
}

/** Runs `source` in the state and returns the message it raised (through pcall). */
function raised(w: Awaited<ReturnType<typeof world>>, owner: string | null, source: string) {
  const [ok, message] = w.lua(
    owner,
    `local ok, e = pcall (function ()\n${source}\nend)\nreturn ok, e`,
  );
  assert.equal(ok, false, source);
  return message;
}

for (const owner of [P, null]) {
  const where = owner === null ? "the world's state" : "a plugin's state";

  test(`load and loadstring take a string, a chunk name, a mode and an environment (${where})`, async () => {
    const w = await world();
    assert.deepEqual(w.lua(owner, `return load ("return 1 + 1") ()`), [2]);
    assert.deepEqual(w.lua(owner, `return select ("#", load ("return 1"))`), [1]);
    assert.deepEqual(w.lua(owner, `return load (42)`), [
      null,
      `[string "42"]:1: unexpected symbol near '42'`,
    ]);
    assert.deepEqual(w.lua(owner, `return pcall (load ("error ('boom')"))`), [
      false,
      `[string "error ('boom')"]:1: boom`,
    ]);
    assert.deepEqual(w.lua(owner, `return load ("x =", "=named")`), [
      null,
      `named:1: unexpected symbol near '<eof>'`,
    ]);
    // the mode: the chunk's kind must be one of its letters
    assert.deepEqual(w.lua(owner, `return load ("return 1", nil, "t") ()`), [1]);
    assert.deepEqual(w.lua(owner, `return load ("return 1", nil, "bt") ()`), [1]);
    assert.deepEqual(w.lua(owner, `return load ("return 1", nil, "b")`), [
      null,
      "attempt to load chunk with wrong mode",
    ]);
    assert.deepEqual(
      w.lua(
        owner,
        `local d = string.dump (function () return 7 end)
        return load (d, "d", "b") (), load (d, "d", "bt") (), load (d, "d", "t")`,
      ),
      [7, 7, null, "attempt to load chunk with wrong mode"],
    );
    // the environment, and the global one when none is given (not the caller's)
    assert.deepEqual(w.lua(owner, `return load ("return y", "c", "t", { y = 5 }) ()`), [5]);
    assert.deepEqual(w.lua(owner, `return loadstring ("return y", "c", nil, { y = 8 }) ()`), [8]);
    assert.deepEqual(
      w.lua(
        owner,
        `y = "global"
        local f = setfenv (function () return load ("return y") () end, { load = load, y = "mine" })
        return f (), load ("return y", nil, nil, 7) ()`,
      ),
      ["global", "global"],
    );
    // loadstring is the same function under its own name: it takes a reader too
    assert.deepEqual(w.lua(owner, `return loadstring == load`), [false]);
    assert.deepEqual(
      w.lua(
        owner,
        `local done
        return loadstring (function () if not done then done = true return "return 9" end end) ()`,
      ),
      [9],
    );
  });

  test(`load with a reader is unchanged, and takes the mode and environment (${where})`, async () => {
    const w = await world();
    const reader = (pieces: string) =>
      `local pieces, i = { ${pieces} }, 0
       local function r () i = i + 1 return pieces[i] end`;
    assert.deepEqual(w.lua(owner, `${reader(`"return ", "1 +", " 2"`)} return load (r) ()`), [3]);
    // an empty piece ends the chunk, as nil does
    assert.deepEqual(w.lua(owner, `${reader(`"return 4", "", "error"`)} return load (r) ()`), [4]);
    assert.deepEqual(w.lua(owner, `return load (function () return nil end) ()`), []);
    assert.deepEqual(w.lua(owner, `${reader(`"return 4 +"`)} return load (r)`), [
      null,
      "(load):1: unexpected symbol near '<eof>'",
    ]);
    assert.deepEqual(w.lua(owner, `local f, m = load (function () return {} end) return f, m`), [
      null,
      "test:1: reader function must return a string",
    ]);
    assert.deepEqual(
      w.lua(owner, `${reader(`"return z"`)} return load (r, "=r", "t", { z = 1 }) ()`),
      [1],
    );
    assert.deepEqual(w.lua(owner, `${reader(`"return z"`)} return load (r, "=r", "b")`), [
      null,
      "attempt to load chunk with wrong mode",
    ]);
    assert.deepEqual(
      w.lua(
        owner,
        `local d = string.dump (function () return 11 end)
        ${reader("d")} return load (r, "=r", "b") ()`,
      ),
      [11],
    );
  });

  test(`loadfile takes a mode and an environment (${where})`, async () => {
    const w = await world();
    const path = `GetInfo (60) .. "chunk.lua"`;
    assert.deepEqual(w.lua(owner, `y = 2 return loadfile (${path}) ()`), [2]);
    assert.deepEqual(w.lua(owner, `return loadfile (${path}, "t", { y = 3 }) ()`), [3]);
    assert.deepEqual(w.lua(owner, `return loadfile (${path}, "b")`), [
      null,
      "attempt to load chunk with wrong mode",
    ]);
    assert.deepEqual(w.lua(owner, `return loadfile (GetInfo (60) .. "shebang.lua", "t") ()`), [6]);
    const [none, message] = w.lua(owner, `return loadfile (GetInfo (60) .. "none.lua", "t")`);
    assert.equal(none, null);
    assert.match(String(message), /^cannot open .*none\.lua/);
  });

  test(`xpcall passes extra arguments; math.log takes a base; string.rep a separator (${where})`, async () => {
    const w = await world();
    assert.deepEqual(
      w.lua(owner, `return xpcall (function (a, b) return a + b, "x" end, debug.traceback, 2, 3)`),
      [true, 5, "x"],
    );
    assert.deepEqual(
      w.lua(owner, `return xpcall (function (...) return select ("#", ...) end, print, nil, nil)`),
      [true, 2],
    );
    assert.deepEqual(
      w.lua(
        owner,
        `return xpcall (function () error ("e") end, function (m) return "h:" .. m end)`,
      ),
      [false, "h:test:1: e"],
    );
    // An error at level 2 inside the function has no position, as under the C xpcall.
    for (const extra of ["", ", 1"]) {
      assert.deepEqual(
        w.lua(
          owner,
          `return xpcall (function () error ("lvl", 2) end, function (m) return m end${extra})`,
        ),
        [false, "lvl"],
      );
    }
    assert.deepEqual(
      w.lua(owner, `return math.log (8, 2), math.log (1, 10), math.log (math.exp (1))`),
      [3, 0, 1],
    );
    assert.deepEqual(w.lua(owner, `return math.log (100, 10)`), [2]);
    assert.deepEqual(w.lua(owner, `return math.log (8) == math.log ("8")`), [true]);
    assert.deepEqual(w.lua(owner, `return math.log (8, nil) == math.log (8)`), [true]);
    assert.deepEqual(
      w.lua(
        owner,
        `return string.rep ("ab", 3, ","), string.rep ("ab", 3), string.rep ("x", 0, ","),
        string.rep ("x", -1), string.rep ("x", 1, ","), ("a"):rep (2, "-"), string.rep ("x", 2.9),
        string.rep ("x", 2, ""), string.rep (5, "2", 0)`,
      ),
      ["ab,ab,ab", "ababab", "", "", "x", "a-a", "xx", "xx", "505"],
    );
    assert.equal(w.lua(owner, `return type (os.exit)`)[0], "function");
    assert.deepEqual(w.lua(owner, `return type (jit), type (bit)`), ["nil", "table"]);
  });

  test(`bad arguments give Lua's messages, at the caller's line (${where})`, async () => {
    const w = await world();
    const cases: [string, string][] = [
      ["local f = load ()", "test:2: bad argument #1 to 'load' (function expected, got no value)"],
      ["local f = load (nil)", "test:2: bad argument #1 to 'load' (function expected, got nil)"],
      ["local f = load ({})", "test:2: bad argument #1 to 'load' (function expected, got table)"],
      [
        "local f = load ('x', {})",
        "test:2: bad argument #2 to 'load' (string expected, got table)",
      ],
      [
        "local f = loadstring ('x', nil, true)",
        "test:2: bad argument #3 to 'loadstring' (string expected, got boolean)",
      ],
      [
        "local l = load\nlocal f = l (true)",
        "test:3: bad argument #1 to 'l' (function expected, got boolean)",
      ],
      [
        "local f = loadfile ({})",
        "test:2: bad argument #1 to 'loadfile' (string expected, got table)",
      ],
      ["local f = xpcall (print)", "test:2: bad argument #2 to 'xpcall' (value expected)"],
      ["local x = math.log ()", "test:2: bad argument #1 to 'log' (number expected, got no value)"],
      [
        "local x = math.log (2, false)",
        "test:2: bad argument #2 to 'log' (number expected, got boolean)",
      ],
      [
        "local x = math.log ('a')",
        "test:2: bad argument #1 to 'log' (number expected, got string)",
      ],
      [
        "local x = string.rep ()",
        "test:2: bad argument #1 to 'rep' (string expected, got no value)",
      ],
      [
        "local x = string.rep ('a', {})",
        "test:2: bad argument #2 to 'rep' (number expected, got table)",
      ],
      [
        "local x = ('a'):rep ()",
        "test:2: bad argument #1 to 'rep' (number expected, got no value)",
      ],
      [
        "local x = string.rep ('a', 2, {})",
        "test:2: bad argument #3 to 'rep' (string expected, got table)",
      ],
      ["os.exit ({})", "test:2: bad argument #1 to 'exit' (number expected, got table)"],
    ];
    for (const [source, message] of cases) assert.equal(raised(w, owner, source), message, source);
  });

  test(`a wrapper called in a tail position still names itself (${where})`, async () => {
    const w = await world();
    // The caller's frame is gone, so the message has no position, and a
    // method call is numbered as a plain call.
    for (const source of [`return ("x"):rep ({})`, `return string.rep ("x", {})`]) {
      assert.equal(
        raised(w, owner, source),
        "bad argument #2 to 'rep' (number expected, got table)",
        source,
      );
    }
    assert.equal(
      raised(w, owner, `return math.log ({})`),
      "bad argument #1 to 'log' (number expected, got table)",
    );
    // Called from C, a function has no name, as in Lua.
    assert.deepEqual(w.lua(owner, `return pcall (string.rep, "x", {})`), [
      false,
      "bad argument #2 to '?' (number expected, got table)",
    ]);
  });

  test(`xpcall's function with extra arguments is not a tail call (${where})`, async () => {
    const w = await world();
    assert.deepEqual(
      w.lua(owner, `return xpcall (function (a) return getfenv (2) == _G, a end, print, 7)`),
      [true, true, 7],
    );
    assert.deepEqual(
      w.lua(
        owner,
        `return xpcall (function (a) local ok = pcall (getfenv, 2) return ok end, print, 1)`,
      ),
      [true, true],
    );
    // every result, nils included, and none when there are none
    assert.deepEqual(
      w.lua(owner, `return select ("#", xpcall (function (a) return nil, a, nil end, print, 1))`),
      [4],
    );
    assert.deepEqual(w.lua(owner, `return select ("#", xpcall (function (a) end, print, 1))`), [1]);
  });

  test(`math.log with a base is exact for powers (${where})`, async () => {
    const w = await world();
    assert.deepEqual(
      w.lua(
        owner,
        `local bad = {}
        for k = 0, 22 do if math.log (10 ^ k, 10) ~= k then bad[#bad + 1] = "10^" .. k end end
        for k = -1074, 1023 do if math.log (2 ^ k, 2) ~= k then bad[#bad + 1] = "2^" .. k end end
        for _, c in ipairs { { 81, 3, 4 }, { 49, 7, 2 }, { 1024, 4, 5 }, { 1e300, 10, 300 },
          { 0.1, 10, -1 }, { 0.001, 10, -3 } } do
          if math.log (c[1], c[2]) ~= c[3] then bad[#bad + 1] = c[1] .. "," .. c[2] end
        end
        return table.concat (bad, " "), math.floor (math.log (1000, 10))`,
      ),
      ["", 3],
    );
    // Values from a correctly rounded log2 worked out independently, put
    // together as LuaJIT does: log2 (x) * (1 / log2 (base)).
    const cases: [number, number, number][] = [
      [2, 10, 0.3010299956639812],
      [3, 10, 0.47712125471966244],
      [7, 10, 0.8450980400142568],
      [50, 10, 1.6989700043360187],
      [12345, 10, 4.091491094267951],
      [0.5, 10, -0.3010299956639812],
      [5, 3, 1.4649735207179273],
      [10, 3, 2.095903274289385],
      [100, 7, 2.3665893249098766],
      [0.001, 2, -9.965784284662087],
      [3, 2, 1.584962500721156],
      [1.5, 1.25, 1.8170594925112873],
    ];
    for (const [x, base, want] of cases) {
      assert.deepEqual(w.lua(owner, `return math.log (${x}, ${base})`), [want], `${x} ${base}`);
    }
    assert.deepEqual(
      w.lua(owner, `local a, b = math.log (0, 10), math.log (-1, 10) return a == -1/0, b ~= b`),
      [true, true],
    );
  });

  test(`string.rep with a separator and a count that is not a number gives nothing (${where})`, async () => {
    const w = await world();
    assert.deepEqual(w.lua(owner, `return string.rep ("a", 0/0, ","), string.rep ("a", 0/0)`), [
      "",
      "",
    ]);
  });

  test(`a script that replaces the standard functions later changes nothing in the wrappers (${where})`, async () => {
    const w = await world();
    w.lua(
      owner,
      `loadstring = function () error ("replaced") end
       string.rep = nil; setfenv = nil; select = nil`,
    );
    assert.deepEqual(w.lua(owner, `return load ("return 1", "c", "t", { }) ()`), [1]);
    assert.deepEqual(w.lua(owner, `return xpcall (function (a) return a end, print, 4)`), [
      true,
      4,
    ]);
    assert.deepEqual(w.lua(owner, `return math.log (8, 2)`), [3]);
  });
}
