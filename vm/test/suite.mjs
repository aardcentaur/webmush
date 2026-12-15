// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/suite.mjs -- the Lua 5.1 test suite (external/lua5.1-tests)
// on the production module, with all.lua's own drivers, prelude and epilogue.
//
// Expected: every file passes as it is except
//   strings.lua and literals.lua, which fail on the missing locale (the
//   browser's C library accepts any locale name in setlocale() and changes
//   nothing, so they take their pt_BR branch) and pass when os.setlocale is
//   made to refuse names it cannot honour (a Lua-level wrapper that the host,
//   engine/vm-host, installs in every state; it is not part of the module);
//   main.lua is excluded (it runs the stand-alone interpreter as a process).
// An unexpected pass is a failure too: the expectations must then be updated.
// The ltests (internal testC) build of the Lua core is not built here.
import { Instance, readSuiteFile, row } from './lib.mjs';

// The Lua 5.1 test suite, in all.lua's order, with the exact driver all.lua
// uses for each file. main.lua is excluded (see EXCLUDED).
const SUITE_FILES = [
  'all.lua', 'api.lua', 'attrib.lua', 'big.lua', 'calls.lua', 'checktable.lua',
  'closure.lua', 'code.lua', 'constructs.lua', 'db.lua', 'errors.lua',
  'events.lua', 'files.lua', 'gc.lua', 'literals.lua', 'locals.lua',
  'main.lua', 'math.lua', 'nextvar.lua', 'pm.lua', 'sort.lua', 'strings.lua',
  'vararg.lua', 'verybig.lua',
];

const SUITE_DRIVERS = [
  ['gc.lua', "local f = assert(loadfile('gc.lua')); f()"],
  ['db.lua', "dofile('db.lua')"],
  ['calls.lua', "assert(dofile('calls.lua') == deep and deep)"],
  ['strings.lua', "dofile('strings.lua')"],
  ['literals.lua', "dofile('literals.lua')"],
  ['attrib.lua', "assert(dofile('attrib.lua') == 27)"],
  ['locals.lua', "assert(dofile('locals.lua') == 5)"],
  ['constructs.lua', "dofile('constructs.lua')"],
  ['code.lua', "dofile('code.lua')"],
  ['big.lua', "do local f = coroutine.wrap(assert(loadfile('big.lua'))); assert(f() == 'b'); assert(f() == 'a') end"],
  ['nextvar.lua', "dofile('nextvar.lua')"],
  ['pm.lua', "dofile('pm.lua')"],
  ['api.lua', "dofile('api.lua')"],
  ['events.lua', "assert(dofile('events.lua') == 12)"],
  ['vararg.lua', "dofile('vararg.lua')"],
  ['closure.lua', "dofile('closure.lua')"],
  ['errors.lua', "dofile('errors.lua')"],
  ['math.lua', "dofile('math.lua')"],
  ['sort.lua', "dofile('sort.lua')"],
  ['verybig.lua', "assert(dofile('verybig.lua') == 10); collectgarbage()"],
  ['files.lua', "dofile('files.lua')"],
];

// Emscripten's libc (musl) accepts ANY locale name in setlocale() and reports
// success, but has no locale data: collation stays byte order and the decimal
// point stays ".". These two files then take their pt_BR/ptb branch and fail.
// On a system that lacks the locale, setlocale() returns NULL and the files
// skip those sections themselves. The second run makes os.setlocale honest
// (nil for anything but "C"/"POSIX"/""/query) so the rest of each file runs.
const LOCALE_SENSITIVE = {
  'strings.lua': 'locale collation test (strings.lua:152-159, "alo" < "\\225lo" < "amo" under pt_BR/ptb/ISO-8859-1)',
  'literals.lua': 'decimal-comma test (literals.lua:160-172, tonumber("3,4") under pt_BR/ptb)',
};
const HONEST_SETLOCALE = `
do
  local real = os.setlocale
  os.setlocale = function (l, c)
    if l == nil or l == "" or l == "C" or l == "POSIX" then return real(l, c) end
    return nil
  end
end
`;

const EXCLUDED = {
  'main.lua': 'tests the stand-alone `lua` interpreter program (lua.c): it runs the interpreter as a child process via os.execute with command-line options and stdin/stdout redirection. There is no lua.c and no process spawning in a browser worker. Not counted as passed.',
};

// The prelude all.lua runs before the tests (README: LUA_PATH "?;./?.lua").
const SUITE_PRELUDE = `
math.randomseed(0)
collectgarbage("setstepmul", 180)
collectgarbage("setpause", 190)
package.path = "?;./?.lua;" .. package.path
_MSGS = {}
function Message (m)
  print(m)
  _MSGS[#_MSGS+1] = string.sub(m, 3, -3)
end
-- all.lua: run every file through dump/undump
dofile = function (n)
  local f = assert(loadfile(n))
  local b = string.dump(f)
  f = assert(loadstring(b))
  return f()
end
`;

// all.lua's own ending, after the tests.
const SUITE_EPILOGUE = `
print("final OK !!!")
local assert, type = assert, type   -- all.lua holds these as locals from its top
debug.sethook(function (a) assert(type(a) == 'string') end, "cr")
local _G, collectgarbage, print = _G, collectgarbage, print
local a={}
for n in pairs(_G) do a[n] = 1 end
a.tostring = nil
a.___Glob = nil
for n in pairs(a) do _G[n] = nil end
a = nil
collectgarbage(); collectgarbage(); collectgarbage()
print("cleaned")
`;


function parseMsgs(out) {
  const m = out.match(/__MSGS__(.*)/);
  if (!m || !m[1]) return [];
  return m[1].split('|').filter(Boolean).map((s) => s.replace(/^\s*>>>\s*|\s*<<<\s*$/g, ''));
}

function tail(s, n = 1500) { return s.length > n ? '...' + s.slice(-n) : s; }

const EXPECTED_AS_IS_FAIL = new Set(Object.keys(LOCALE_SENSITIVE));

export async function run() {
  const rows = [];
  const files = [];
  for (const name of SUITE_FILES) files.push([name, await readSuiteFile(name)]);

  async function runSuiteFile(name, driver) {
    const inst = await Instance.create();
    const FS = inst.M.FS;
    FS.mkdir('/lua-tests'); FS.mkdir('/lua-tests/libs'); FS.mkdir('/lua-tests/libs/P1');
    for (const [n, bytes] of files) FS.writeFile('/lua-tests/' + n, bytes);
    FS.chdir('/lua-tests');
    const L = inst.newState();
    const p = inst.run(L, SUITE_PRELUDE, '=prelude');
    if (!p.ok) return { ok: false, error: 'prelude: ' + p.error, out: '', ms: 0, msgs: [] };
    const r = inst.run(L, driver, '=' + name);
    const m = inst.dead ? { out: '' } : inst.run(L, 'print("__MSGS__" .. table.concat(_MSGS, "|"))', '=msgs');
    if (!inst.dead) inst.close(L);
    return { ...r, msgs: parseMsgs(m.out) };
  }

  for (const [name, driver] of SUITE_DRIVERS) {
    const r = await runSuiteFile(name, driver);
    const skipped = r.msgs.length ? `sections the file itself skipped: ${r.msgs.join('; ')}` : '';
    const firstErr = (r.error || '').split('\n')[0];
    if (EXPECTED_AS_IS_FAIL.has(name)) {
      rows.push(row('suite.' + name, r.ok ? 'FAIL' : (r.died ? 'FAIL' : 'EXPECTED-FAIL'),
        r.ok ? 'passed as is, but a locale failure is expected: update the expectation' : `as is: ${firstErr}`,
        (r.ok ? '' : `expected: ${LOCALE_SENSITIVE[name]}`)));
      const r2 = await runSuiteFile(name, HONEST_SETLOCALE + driver);
      rows.push(row('suite.' + name + '+honest-setlocale', r2.ok ? 'PASS' : 'FAIL',
        r2.ok ? 'passes with os.setlocale refusing pt_BR/ptb' : (r2.error || '').split('\n')[0],
        r2.ok ? (r2.msgs.length ? `sections the file itself skipped: ${r2.msgs.join('; ')}` : '') : tail(r2.error + '\n' + r2.out)));
      continue;
    }
    rows.push(row('suite.' + name, r.ok ? 'PASS' : 'FAIL', r.ok ? `${Math.round(r.ms)} ms` : firstErr,
      r.ok ? skipped : tail(r.error + '\n--- output tail ---\n' + r.out)));
  }
  for (const [name, why] of Object.entries(EXCLUDED)) rows.push(row('suite.' + name, 'EXCLUDED', 'not run', why));

  // all.lua's sequence (minus main.lua) in ONE state, as all.lua runs it.
  {
    const seq = HONEST_SETLOCALE + SUITE_DRIVERS.map(([, d]) => d).join('\n') + SUITE_EPILOGUE;
    const r = await runSuiteFile('all-sequence', seq);
    const ok = r.ok && r.out.includes('final OK !!!') && r.out.includes('cleaned');
    rows.push(row('suite.all-sequence', ok ? 'PASS' : 'FAIL',
      ok ? 'every file above in one state, all.lua order and epilogue, honest os.setlocale' : (r.error || '').split('\n')[0],
      ok ? '' : tail(r.error + '\n' + r.out)));
  }
  return rows;
}
