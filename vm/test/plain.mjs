// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/plain.mjs -- the state with stock Lua only
// (vm_new_plain), vm_run_setup and its table H, LuaSocket 3.1.0's socket.core
// and mime.core compiled into the module (with src/luasocket_standins.c for the
// network parts) and socket.sleep through the import bridgeSleep, and the
// private host functions (table 2 of the world table), which are in no global
// and no table a script can reach.
// Every test runs on a fresh instance of the production module.
import { Instance, OUTCOME, pass } from './lib.mjs';

const firstLine = (s) => String(s || '').split('\n')[0];
const SOCKET_KEYS = [
  '_VERSION', '__unload', 'connect', 'dns', 'gettime', 'newtry', 'protect', 'select', 'skip',
  'sleep', 'tcp', 'tcp4', 'tcp6', 'udp', 'udp4', 'udp6',
];

// The bytes of a world table (src/world.c): "MW", format 1, u16 function count, each function as
// u8 table, u8 name length, the name, u8 0 declared arguments, u8 0 checked, u8 0 variadic kind;
// then u32 length 0 of the constant tables
function worldTable(functions) {
  const out = [0x4d, 0x57, 1, functions.length & 255, functions.length >> 8];
  for (const [table, name] of functions) {
    out.push(table, name.length, ...Buffer.from(name), 0, 0, 0);
  }
  out.push(0, 0, 0, 0);
  return Uint8Array.from(out);
}

export async function run() {
  const rows = [];

  // ---- the plain state
  {
    const inst = await Instance.create();
    const full = inst.newState();
    const plain = inst.newPlainState();
    const probe = `
local names = { "string", "table", "io", "os", "math", "debug", "package", "coroutine", "print", "lpeg", "rex", "bit", "bc", "sqlite3", "utils", "world", "compress", "Note", "error_code" }
local t = {}
for _, n in ipairs(names) do t[#t + 1] = n .. "=" .. type(_G[n]) end
print(table.concat(t, " "))`;
    const a = inst.run(plain, probe);
    const b = inst.run(full, probe);
    const want = 'string=table table=table io=table os=table math=table debug=table package=table coroutine=table print=function '
      + 'lpeg=nil rex=nil bit=nil bc=nil sqlite3=nil utils=nil world=nil compress=nil Note=nil error_code=nil\n';
    const ok = a.ok && a.out === want && b.ok && /lpeg=table rex=table bit=table bc=table sqlite3=table utils=table/.test(b.out);
    rows.push(pass('plain.libraries', ok, a.out.trim() || firstLine(a.error),
      'vm_new_plain: string, table, io, os, math, debug, package, coroutine and print only; none of lpeg, rex, bit, bc, sqlite3, utils, world (vm_new has the libraries, and world once a table is loaded)'));
    const c = inst.run(plain, 'print("from a plain state", 1 + 1, string.rep("x", 3), pcall(error, "e"))');
    rows.push(pass('plain.print-and-run', c.ok && c.out === 'from a plain state\t2\txxx\tfalse\te\n', c.out.trim() || firstLine(c.error),
      'print goes to the host as it does in every state, and the state runs chunks'));
    const stop = inst.run(plain, 'print(type(debug.sethook), type(io.open), type(os.clock))');
    rows.push(pass('plain.stock-functions', stop.ok && stop.out === 'function\tfunction\tfunction\n', stop.out.trim(),
      'the stock libraries work'));
    inst.close(full); inst.close(plain);
  }

  // ---- os.clock keeps counting past 2^31 microseconds, in both kinds of state
  {
    const inst = await Instance.create();
    const states = [inst.newState(), inst.newPlainState()];
    const real = performance.now;
    const out = [];
    try {
      for (const seconds of [0, 2147, 2148, 86400]) {
        performance.now = () => real.call(performance) + seconds * 1000;
        for (const L of states) out.push(inst.run(L, 'print(os.clock())').out.trim());
      }
    } finally {
      performance.now = real;
    }
    const got = out.map(Number);
    const ok = got.length === 8 && got.every((n, i) => n >= 0 && (i === 0 || n >= got[i - 1]))
      && got[2] >= 2147 && got[4] >= 2148 && got[6] >= 86400 && got[7] < 86400 + 60;
    rows.push(pass('os.clock.long-uptime', ok, out.join(' '),
      'os.clock reads the host\'s timer as a double: with the timer moved on 2,147 s, 2,148 s and a day it still counts up (the C library\'s clock() returns -1 from 2,148 s)'));
    for (const L of states) inst.close(L);
  }

  // ---- vm_run passes no argument; vm_run_setup passes the table H
  {
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const a = inst.run(L, 'print(select("#", ...))');
    const b = inst.run(L, 'print(select("#", ...), type((...)), type(select(1, ...)))', '=setup', '_vm_run_setup');
    rows.push(pass('setup.argument', a.ok && a.out === '0\n' && b.ok && b.out === '1\ttable\ttable\n',
      `${a.out.trim()} | ${b.out.trim() || firstLine(b.error)}`,
      'vm_run calls the chunk with no argument; vm_run_setup with one, a table'));
    const c = inst.run(L, 'local H = ... local n = 0 for k in pairs(H) do n = n + 1 end local m = 0 for k in pairs(H.native) do m = m + 1 end local h = 0 for k in pairs(H.host) do h = h + 1 end print(n, m, h, type(H.native), type(H.host), H.native["socket.core"] ~= nil, H.native["mime.core"] ~= nil)', '=setup', '_vm_run_setup');
    rows.push(pass('setup.shape', c.ok && c.out === '2\t2\t0\ttable\ttable\ttrue\ttrue\n', c.out.trim() || firstLine(c.error),
      'H has native (two loaders: socket.core and mime.core) and host (empty when the world table has no private function)'));
    const d = inst.run(L, 'print(select("#", ...), (...).native == (select(1, ...)).native)', '=setup', '_vm_run_setup');
    const e = inst.run(L, 'print(select("#", ...))', '=again', '_vm_run_setup');
    rows.push(pass('setup.new-table-each-time', d.ok && e.ok && e.out === '1\n', `${d.out.trim()} | ${e.out.trim()}`, 'each call of vm_run_setup builds a new H'));
    const f = inst.run(L, 'return +', '=bad', '_vm_run_setup');
    const g = inst.run(L, 'error("boom", 0)', '=err', '_vm_run_setup');
    const h = inst.run(L, 'return 7, "x"', '=ret', '_vm_run_setup');
    rows.push(pass('setup.outcomes', f.status === OUTCOME.syntax && g.status === OUTCOME.error && g.error.split('\n')[0] === 'boom' && h.ok,
      `syntax ${f.status}, error ${g.status} "${firstLine(g.error)}", ok ${h.status}`,
      'a syntax error, a run-time error and return values come back as they do from vm_run'));
    inst.close(L);
  }

  // ---- socket.core, compiled in
  {
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const r = inst.run(L, `
local H = ...
local loader = H.native["socket.core"]
local info = debug.getinfo(loader, "S")
local before = rawget(_G, "socket")
local s = loader("socket.core")
local keys = {}
for k in pairs(s) do keys[#keys + 1] = k end
table.sort(keys)
print(type(loader), info.what, before == nil, s == _G.socket, s == package.loaded.socket, s._VERSION, table.concat(keys, ","))
print(type(s.dns.toip), type(s.dns.tohostname), type(s.dns.gethostname), select(2, s.tcp()), select(2, s.udp()), s.dns.toip("example.com"))
print(pcall(s.select, {}, {}, 0))
print(pcall(s.dns.gethostname))
print(type(s.gettime()), s.gettime() > 1.7e9, s.gettime() - os.time() < 2)
`, '=setup', '_vm_run_setup');
    const lines = r.out.split('\n');
    const keys = SOCKET_KEYS.join(',');
    const ok = r.ok && lines[0] === `function\tC\ttrue\ttrue\ttrue\tLuaSocket 3.1.0\t${keys}`
      && lines[1] === 'function\tfunction\tfunction\tnetwork is unreachable\tnetwork is unreachable\tnil\thost not found'
      && lines[2] === "false\tsocket.core.select is not implemented in WebMUSH yet"
      && lines[3] === 'false\tsocket.core.dns.gethostname is not implemented in WebMUSH yet'
      && lines[4] === 'number\ttrue\ttrue';
    rows.push(pass('socket.core', ok, r.ok ? lines.join(' | ') : firstLine(r.error),
      "H.native['socket.core'] is a C function; calling it returns LuaSocket's table (_VERSION, gettime, sleep, newtry, protect, skip, connect, tcp, tcp4, tcp6, udp, udp4, udp6, dns, select, and LuaSocket's __unload) and sets the global socket and package.loaded.socket, as luaL_openlib does; the network parts fail as the stand-ins say"));
    const e = inst.run(L, `
local s = require "socket.core"
`, '=nopreload');
    rows.push(pass('socket.core.not-a-global-loader', !e.ok, firstLine(e.error),
      'a plain state has no socket.core until a set-up chunk registers it: it is not in package.preload or the searchers'));
    inst.close(L);
  }

  // ---- socket.core registers in the table that is there, as luaL_openlib does
  {
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const r = inst.run(L, `
local loader = (...).native["socket.core"]
socket = { mine = 1 }
print(loader() == socket, socket.mine, package.loaded.socket == socket, type(socket.newtry), type(socket.dns))
local loaded = { theirs = 2 }
package.loaded.socket, _G.socket = loaded, 5
print(loader() == loaded, socket, type(loaded.newtry), loaded._VERSION)
package.loaded.socket = nil
print(pcall(loader))
`, '=setup', '_vm_run_setup');
    rows.push(pass('socket.core.registration', r.ok && r.out === "true\t1\ttrue\tfunction\ttable\ntrue\t5\tfunction\tLuaSocket 3.1.0\nfalse\tname conflict for module 'socket'\n",
      r.ok ? r.out.trim().split('\n').join(' | ') : firstLine(r.error),
      'the loader extends package.loaded.socket, or else the global socket, and refuses a global socket that is not a table'));
    inst.close(L);
  }

  // ---- newtry and protect with errors of every kind
  {
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const r = inst.run(L, `
local s = (...).native["socket.core"]("socket.core")
local try = s.newtry()
local ok, ex = pcall(try, nil, "msg")
print(ok, type(ex), ex[1], getmetatable(ex), s.protect(function () error(ex) end)())
for _, e in ipairs { { "mine" }, print, coroutine.create(function () end), 42, true } do
  local ok, got = pcall(s.protect(function () error(e, 0) end))
  local ok2, got2 = pcall(s.newtry(function () error(e, 0) end), nil, "msg")
  print(ok, got == e, ok2, got2 == e)
end
print(pcall(s.protect(function () error() end)))
print(pcall(s.newtry(function () error("late", 0) end), nil, "msg"))
print(pcall(s.newtry(42), nil, "msg"))
`, '=setup', '_vm_run_setup');
    const want = 'false\ttable\tmsg\tfalse\tnil\tmsg\n' + 'false\ttrue\tfalse\ttrue\n'.repeat(5) + 'false\tnil\nfalse\tlate\nfalse\tattempt to call a number value\n';
    rows.push(pass('socket.exceptions', r.ok && r.out === want, r.ok ? r.out.trim().split('\n').join(' | ') : firstLine(r.error),
      "protect turns newtry's exception into nil and its message, and raises any other error again, a table included. An error in a finalizer takes the exception's place."));
    const deep = inst.run(L, `
local s = socket
local depth = 0
local try
try = s.newtry(function () depth = depth + 1 try(nil, "again") end)
print(select(2, pcall(try, nil, "x")), depth > 100)
print(select(2, pcall(s.protect(function () try(nil, "x") end))))
local p
p = s.protect(function () return p() end)
print(select(2, pcall(p)))
local function r() return r() + 1 end
print((select(2, pcall(s.protect(r))):gsub("^.-: ", "")), (select(2, pcall(s.newtry(r), nil, "x")):gsub("^.-: ", "")))
for i = 1, 20000 do pcall(s.newtry(function () error({}) end), nil, i) end
`);
    const after = inst.run(L, 'print(socket.protect(function () socket.newtry()(nil, "msg") end)())');
    rows.push(pass('socket.exceptions.deep', deep.ok && deep.out === 'C stack overflow\ttrue\nC stack overflow\nC stack overflow\nstack overflow\tstack overflow\n' && after.ok && after.out === 'nil\tmsg\n',
      deep.ok ? deep.out.trim().split('\n').join(' | ') : firstLine(deep.error),
      'a finalizer that triggers its own try, a protected function that calls itself and endless Lua recursion in either are Lua errors, and the state works afterwards'));
    inst.close(L);
  }

  // ---- socket.core also in a full state
  {
    const inst = await Instance.create();
    const L = inst.newState();
    const r = inst.run(L, 'local s = (...).native["socket.core"]("socket.core") print(s._VERSION, s == socket, s.protect(function () return 1, 2 end)())', '=setup', '_vm_run_setup');
    rows.push(pass('socket.core.full-state', r.ok && r.out === 'LuaSocket 3.1.0\ttrue\t1\t2\n', r.out.trim() || firstLine(r.error),
      'the same loader works in a state with the MUSHclient libraries'));
    inst.close(L);
  }

  // ---- socket.sleep: through the host, without one, and at the edges
  {
    const seen = [];
    const inst = await Instance.create(undefined, {
      bridgeSleep: (ms) => { seen.push(ms); return 1; },
    });
    const L = inst.newPlainState();
    const r = inst.run(L, `
local s = (...).native["socket.core"]("socket.core")
s.sleep(0.25) s.sleep(1.5) s.sleep("2") s.sleep(0) s.sleep(-1) s.sleep(-1e300) s.sleep(0/0) s.sleep(-math.huge)
s.sleep(1e300) s.sleep(math.huge)
print(select("#", s.sleep(0.001)), pcall(s.sleep, "x"))
print(pcall(function () local x = s.sleep() return x end))
`, '=setup', '_vm_run_setup');
    const lines = r.out.split('\n');
    const fin = seen.slice(0, 3);
    const rest = seen.slice(3);
    const ok = r.ok && JSON.stringify(fin) === '[250,1500,2000]'
      && rest.length === 3 && rest[0] > 1e9 && rest[1] > 1e9 && rest[2] === 1 && rest.every((x) => Number.isFinite(x))
      && lines[0].startsWith('0\tfalse\tbad argument #1 to \'?\' (number expected, got string)')
      && lines[1] === "false\tsetup:6: bad argument #1 to 'sleep' (number expected, got no value)";
    // the order: 0.25, 1.5, "2", [0, -1, -1e300, NaN, -inf: not passed], 1e300, inf, 0.001 (1 ms)
    rows.push(pass('socket.sleep.bridge', ok, r.ok ? `host asked for ${seen.map((x) => x > 1e9 ? 'a huge time' : x).join(', ')} ms` : firstLine(r.error),
      'socket.sleep asks the host (bridgeSleep) for the milliseconds given; a time that is not positive (zero, negative, NaN, minus infinity) is not a sleep and the host is not asked; a huge time or infinity is passed on as a finite number without a trap (the host limits it); the call returns nothing'));
    inst.close(L);
  }
  {
    // no host sleep: the module watches the clock, and does so for a short sleep only here
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const r = inst.run(L, `
local s = (...).native["socket.core"]("socket.core")
local t0 = os.clock()
s.sleep(0) s.sleep(-5) s.sleep(0/0) s.sleep(-math.huge) s.sleep(-1e300)
print(os.clock() - t0 < 0.02)
s.sleep(0.05)
`, '=setup', '_vm_run_setup');
    rows.push(pass('socket.sleep.no-host', r.ok && r.out === 'true\n' && r.ms >= 45 && r.ms < 1000, `${r.out.trim() || firstLine(r.error)}; ${r.ms.toFixed(0)} ms in all`,
      'without Module.bridgeSleep the module waits on the clock (a 50 ms sleep took that long) and a time that is not positive does not wait'));
    inst.close(L);
  }
  {
    // the clock loop polls the stop check: a request seen while asleep ends the run
    let polls = 0;
    const inst = await Instance.create(undefined, {
      bridgeRunBegin: () => {}, bridgeRunEnd: () => {},
      bridgePollStop: () => (++polls > 50 ? 1 : 0),
    });
    inst.M._vm_set_hook_count(0, 10000);
    const L = inst.newPlainState();
    const r = inst.run(L, `(...).native["socket.core"]("socket.core").sleep(5) print("not reached")`, '=setup', '_vm_run_setup');
    rows.push(pass('socket.sleep.no-host-stop', r.status === OUTCOME.stopped && r.ms < 2000, `outcome ${r.status} after ${r.ms.toFixed(0)} ms (${polls} polls)`,
      'without a host sleep, a 5 s socket.sleep watches the clock and the page\'s stop control ends it'));
    inst.close(L);
  }

  // ---- mime.core, compiled in
  // runs `code` in a set-up chunk with `m`, the library, and `show`, which prints values with %q
  const MIME = `
local loader = (...).native["mime.core"]
local m = loader("mime.core")
local function show(...)
  local t = {}
  for i = 1, select("#", ...) do
    local v = select(i, ...)
    t[i] = type(v) == "string" and v:gsub("[^\\32-\\126]", function (c) return ("<%02X>"):format(c:byte()) end) or tostring(v)
  end
  print(table.concat(t, "|"))
end
`;
  {
    const inst = await Instance.create();
    const cases = async (id, code, want, detail) => {
      const L = inst.newPlainState();
      const r = inst.run(L, MIME + code, '=setup', '_vm_run_setup');
      const got = r.out.trimEnd().split('\n');
      rows.push(pass(id, r.ok && JSON.stringify(got) === JSON.stringify(want), r.ok ? got.join(' ; ') : firstLine(r.error), detail));
      inst.close(L);
    };
    await cases('mime.core', `
local keys = {} for k in pairs(m) do keys[#keys + 1] = k end table.sort(keys)
show(debug.getinfo(loader, "S").what, m == _G.mime, m == package.loaded.mime, m._VERSION, table.concat(keys, ","))`,
      ['C|true|true|MIME 1.0.3|_VERSION,b64,dot,eol,qp,qpwrp,unb64,unqp,wrp'],
      "H.native['mime.core'] is a C function, and calling it returns the table with the eight filters and sets the global mime and package.loaded.mime");
    await cases('mime.core.registration', `
package.loaded.mime, _G.mime = nil, { mine = 1 }
show(loader() == mime, mime.mine, package.loaded.mime == mime, type(mime.qp))
local loaded = { theirs = 2 }
package.loaded.mime, _G.mime = loaded, 5
show(loader() == loaded, mime, type(loaded.b64), loaded._VERSION)
package.loaded.mime = nil
show(pcall(loader))`,
      ['true|1|true|function', 'true|5|function|MIME 1.0.3', "false|name conflict for module 'mime'"],
      'the loader extends package.loaded.mime, or else the global mime, and refuses a global mime that is not a table, as luaL_openlib does');
    await cases('mime.b64', `
show(m.b64("f")) show(m.b64("fo")) show(m.b64("foo")) show(m.b64("foob", "ar!")) show(m.b64("", ""))
show(m.b64("")) show(m.b64(nil)) show(m.b64("\\0ab"))
show(m.b64(("abc"):rep(1000)) == ("YWJj"):rep(1000), m.b64(("abc"):rep(1000), nil) == ("YWJj"):rep(1000))`,
      ['Zg==|nil', 'Zm8=|nil', 'Zm9v|nil', 'Zm9vYmFy|!', '|', 'nil|nil', 'nil|nil', 'AGFi|nil', 'true|true'],
      'three bytes become four characters and "=" pads the end (RFC 2045 section 6.8). With a second argument the bytes left over come back. One argument also works with 4,000 characters of output.');
    await cases('mime.unb64', `
show(m.unb64("Zg==")) show(m.unb64("Zm8=")) show(m.unb64("Zm9", "vYg")) show(m.unb64("Zm 9v\\r\\nYmFy*!"))
show(m.unb64("Zm9vY")) show(m.unb64("AGFi")) show(m.unb64(nil))
show(m.unb64(("YWJj"):rep(1000)) == ("abc"):rep(1000), m.unb64(("YWJj"):rep(1000), nil) == ("abc"):rep(1000))`,
      ['f|nil', 'fo|nil', 'foo|Yg', 'foobar|nil', 'foo|nil', '<00>ab|nil', 'nil|nil', 'true|true'],
      'Base64 decoded. Characters outside the alphabet are ignored, and data that starts with a zero byte is returned.');
    await cases('mime.qp', `
show(m.qp("a=b\\r\\n")) show(m.qp("\\233")) show(m.qp("a b \\r\\n")) show(m.qp("a "))
show(m.qp("a ", "")) show(m.qp("a ", "\\r\\nb")) show(m.qp("a\\r\\nb", nil, "=0D=0A")) show(m.qp("a\\nb")) show(m.qp(nil))
show(m.qp(("a="):rep(1000)) == ("a=3D"):rep(1000))`,
      ['a=3Db<0D><0A>|nil', '=E9|nil', 'a b=20<0D><0A>|nil', 'a=20=<0D><0A>|nil',
        'a| ', 'a=20<0D><0A>b|', 'a=0D=0Ab|nil', 'a=0Ab|nil', 'nil|nil', 'true'],
      '"=" and bytes outside 33 to 126 become =XX, a space stays only inside a line, and CRLF becomes the marker (RFC 2045 section 6.7). A space at the end of a chunk is left over.');
    await cases('mime.unqp', `
show(m.unqp("a=3Db=\\r\\nc")) show(m.unqp("=E9=e9")) show(m.unqp("a=", "")) show(m.unqp("a=", "3Db"))
show(m.unqp("a=")) show(m.unqp("=ZZ")) show(m.unqp(nil))
show(m.unqp(("a=3D"):rep(1000)) == ("a="):rep(1000))`,
      ['a=bc|nil', '<E9><E9>|nil', 'a|=', 'a=b|', 'a|nil', '=ZZ|nil', 'nil|nil', 'true'],
      'quoted-printable decoded. A soft line break disappears. An unfinished escape is left over, or dropped at the end of the data. An invalid one stays.');
    await cases('mime.wrp', `
show(m.wrp(5, "abcdefg", 5)) show(m.wrp(3, "hijk", 5)) show(m.wrp(5, "ab\\ncd", 5)) show(m.wrp(3, nil, 5)) show(m.wrp(5, nil, 5))
show(m.wrp(76, ("x"):rep(80)))`,
      ['abcde<0D><0A>fg|3', 'hij<0D><0A>k|4', 'ab<0D><0A>cd|3', '<0D><0A>|5', 'nil|5', `${'x'.repeat(76)}<0D><0A>xxxx|72`],
      'lines are at most the length given, 76 by default. The number returned is the room left in the last line, and the end of the data ends an open line.');
    await cases('mime.qpwrp', `
show(m.qpwrp(5, "ab=3Dcd", 5)) show(m.qpwrp(5, "a\\r\\nb", 5)) show(m.qpwrp(3, nil, 5)) show(m.qpwrp(5, nil, 5))`,
      ['ab=<0D><0A>=3Dc=<0D><0A>d|4', 'a<0D><0A>b|4', '=<0D><0A>|5', 'nil|5'],
      'soft line breaks keep each line within the length, their "=" included, and never split an =XX (RFC 2045 section 6.7)');
    await cases('mime.eol', `
show(m.eol(0, "a\\nb\\rc\\r\\nd\\n\\ne")) show(m.eol(0, "a\\r")) show(m.eol(13, "\\nb")) show(m.eol(0, "a\\r\\nb", "\\n")) show(m.eol(0, nil))`,
      ['a<0D><0A>b<0D><0A>c<0D><0A>d<0D><0A><0D><0A>e|0', 'a<0D><0A>|13', 'b|0', 'a<0A>b|0', 'nil|0'],
      'LF, CR and CRLF each become one marker, CRLF by default, also when a CRLF is split between two chunks');
    await cases('mime.dot', `
show(m.dot(2, ".a\\r\\n.b\\r\\nc.")) show(m.dot(0, ".x\\r\\n")) show(m.dot(2, ".")) show(m.dot(0, nil))`,
      ['..a<0D><0A>..b<0D><0A>c.|0', '.x<0D><0A>|2', '..|0', 'nil|2'],
      'a dot at the start of a line is doubled, and the state carries the start of a line to the next chunk');
    await cases('mime.arguments', `
show(m.b64(12, 3)) show(m.wrp("2", 345, "2"))
for _, name in ipairs { "b64", "unb64", "qp", "unqp" } do show(pcall(m[name], {})) show(pcall(m[name], "a", {})) end
for _, name in ipairs { "wrp", "qpwrp", "eol", "dot" } do show(pcall(m[name])) show(pcall(m[name], 0, {})) end`,
      ['MTIz|', '34<0D><0A>5|1',
        ...[1, 2, 3, 4].flatMap(() => ["false|bad argument #1 to '?' (string expected, got table)", "false|bad argument #2 to '?' (string expected, got table)"]),
        ...[1, 2, 3, 4].flatMap(() => ["false|bad argument #1 to '?' (number expected, got no value)", "false|bad argument #2 to '?' (string expected, got table)"])],
      'a number stands for its text and the reverse, and any other type is a Lua error');
  }

  // ---- mime.core with large and malformed input
  {
    const inst = await Instance.create();
    const L = inst.newPlainState();
    const r = inst.run(L, `${MIME}
local calls = 0
local function try(f, ...) calls = calls + 1 return f(...) end
local all = {} for i = 0, 255 do all[i + 1] = string.char(i) end
all = table.concat(all)
for _, big in ipairs { ("a=\\r\\n. \\n"):rep(300000), all:rep(8000), ("="):rep(2000001), (" "):rep(2000001), ("\\r"):rep(500000) } do
  for _, name in ipairs { "b64", "unb64", "qp", "unqp" } do
    try(m[name], big) try(m[name], big, nil) try(m[name], big, big) try(m[name], big, "")
  end
  for _, n in ipairs { 0, -1, 1, -2^31, 2^31, 2^40, 1e300, 1/0, -1/0, 0/0 } do
    try(m.wrp, n, big, n) try(m.qpwrp, n, big, n) try(m.eol, n, big) try(m.dot, n, big)
    try(m.wrp, n, nil, n) try(m.qpwrp, n, nil, n)
  end
  collectgarbage()
end
m.eol(0, ("\\n"):rep(1000), ("x"):rep(10000)) m.qp(("\\r\\n"):rep(1000), nil, ("x"):rep(10000))
print(calls)`, '=setup', '_vm_run_setup');
    const after = inst.run(L, 'print((mime.b64("foobar")), (mime.unb64("Zm9vYmFy")), pcall(error, "e"))');
    rows.push(pass('mime.large-and-malformed', r.ok && r.out === '380\n' && after.ok && after.out === 'Zm9vYmFy\tfoobar\tfalse\te\n',
      r.ok ? `${r.out.trim()} calls in ${r.ms.toFixed(0)} ms` : firstLine(r.error),
      'every filter with megabytes of text, all byte values, runs of "=" and of spaces, and line lengths and contexts of zero, below zero, past the integers, infinite and not a number. The state works afterwards.'));
    inst.close(L);
  }

  // ---- table 2 of the world table: private host functions
  {
    const calls = [];
    const inst = await Instance.create(undefined, {
      vmWorldCall: (_L, _main, index) => { calls.push(index); return 0; },
    });
    const bytes = worldTable([[0, 'WorldFn'], [1, 'UtilsFn'], [2, 'HostPing'], [2, 'HostOther']]);
    const p = inst.M._malloc(bytes.length);
    inst.M.HEAPU8.set(bytes, p);
    const rc = inst.M._vm_world_load(p, bytes.length);
    const loaded = inst.M._vm_world_loaded();
    const bad = worldTable([[3, 'Nope']]);
    const q = inst.M._malloc(bad.length);
    inst.M.HEAPU8.set(bad, q);
    const rejected = inst.M._vm_world_load(q, bad.length);
    rows.push(pass('host.table-format', rc === 0 && loaded === 4 && rejected === -2, `load ${rc}, ${loaded} functions; table byte 3 refused: ${rejected}`,
      'a world table with functions in table 2 loads (0..2 are valid); table byte 3 is malformed'));
    const full = inst.newState();
    const plain = inst.newPlainState();
    const walk = `
local seen, found = {}, {}
local function visit(t, path)
  if seen[t] then return end
  seen[t] = true
  for k, v in pairs(t) do
    if type(k) == "string" and (k == "HostPing" or k == "HostOther") then found[#found + 1] = path .. "." .. k end
    if type(v) == "table" then visit(v, path .. "." .. tostring(k)) end
  end
end
visit(_G, "_G") visit(package.loaded, "loaded") visit(debug.getregistry(), "registry")
print(#found, table.concat(found, " "), type(world.WorldFn), type(utils.UtilsFn), type(WorldFn), rawget(_G, "HostPing"), rawget(world, "HostPing"), rawget(utils, "HostPing"), package.loaded.world.HostPing)`;
    const a = inst.run(full, walk);
    rows.push(pass('host.not-reachable', a.ok && a.out === '0\t\tfunction\tfunction\tfunction\tnil\tnil\tnil\tnil\n', a.out.trim() || firstLine(a.error),
      'in a state with the world functions, a table-2 function is in no global, not in world or utils, not in package.loaded, and not in the registry (searched through every table); table 0 and 1 functions are'));
    const b = inst.run(full, 'local H = ... local n = {} for k, v in pairs(H.host) do n[#n + 1] = k .. ":" .. type(v) end table.sort(n) print(table.concat(n, " "))', '=setup', '_vm_run_setup');
    rows.push(pass('host.in-H.host', b.ok && b.out === 'HostOther:function HostPing:function\n', b.out.trim() || firstLine(b.error),
      'H.host holds exactly the table-2 functions, by name'));
    const c = inst.run(plain, 'local H = ... local n = {} for k, v in pairs(H.host) do n[#n + 1] = k end table.sort(n) print(table.concat(n, " "), type(world), type(WorldFn), (select(2, pcall(H.host.HostPing))))', '=setup', '_vm_run_setup');
    rows.push(pass('host.in-a-plain-state', c.ok && c.out === 'HostOther HostPing\tnil\tnil\tnil\n', c.out.trim() || firstLine(c.error),
      'a plain state has no world functions but its set-up chunk gets the private ones, and calling one reaches the host (the name table is made on demand)'));
    const before = calls.length;
    const d = inst.run(full, 'local H = ... H.host.HostOther() H.host.HostPing() print(1)', '=setup', '_vm_run_setup');
    rows.push(pass('host.call', d.ok && calls.length === before + 2 && calls.slice(before).join() === '3,2', `host calls ${calls.join(',')}`,
      'a private function calls the host with its index in the table, as a world function does (HostOther is 3, HostPing 2)'));
    const e = inst.run(full, 'local n = 0 for k in pairs(world) do n = n + 1 end for k in pairs(utils) do n = n + 1 end print(n > 0, (...))', '=run');
    rows.push(pass('host.run-has-no-H', e.ok, e.out.trim() || firstLine(e.error), 'vm_run passes no argument, so a script chunk cannot reach H'));
    inst.close(full); inst.close(plain);
  }

  return rows;
}
