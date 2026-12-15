// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/bc.mjs -- the `bc` library: MUSHclient's bc library on bc 7.1.0's
// number code (src/lbc_bcl.c over bcl).
//
//   bc.library       bc's arithmetic as MUSHclient has it
//   bc.functions     the bc table holds every function and metamethod
//                    MUSHclient's has, and nothing else, and it is the
//                    metatable of every bc number
//   bc.cases         the cases in bc-cases.json (below): every result and
//                    error exactly as recorded
//   bc.zero-negative-power   a zero base raised to a negative power raises
//                    "(bc) divide by zero in raise"
//   bc.negative-digits       a negative digit count counts as zero, for
//                    bc.digits and bc.trunc; bc.digits reports back what it
//                    was given
//   bc.version       bc.version
//   bc.shared-digits several states in one instance share one digits
//                    setting, as MUSHclient's states do; numbers made by a
//                    state that is then closed do not disturb the others
//   bc.math-random   starting bc and using it does not change the sequence
//                    math.random gives: two instances started at the same
//                    second give the same first ten numbers, one with bc
//                    used between them and a second state made in the
//                    middle, the other without bc; and after
//                    math.randomseed(7) the same, against a third instance
//   bc.no-memory     calculations that need more memory than the module can
//                    have end in the Lua error "(bc) not enough memory",
//                    several in a row, and the state and bc work normally
//                    afterwards; the bcl numbers a failed calculation had
//                    made are freed when its scratch area is collected
//   bc.no-code       the module's linker map (vm/build/webmush-vm.map) takes
//                    code from lbc_bcl.o and the bcl objects, and from no
//                    object called lbc.o or number.o. Only counts are printed.
//
// bc-cases.json: each case is { name, d, code, want[, settled] }: the
// library function the case is about, the digits setting it runs at, a Lua
// function body, and the result, written as the harness below prints it
// ("#n" and the values, B: a bc number, N: a Lua number with 17 significant
// digits, S: a string, T/F, nil; or "E:" and the error). Each case runs as
// its own chunk named "=c", so an error's position is "c:1:". The results
// were recorded from MUSHclient's own bc library; the cases marked `settled`
// are those where MUSHclient's result is undefined (a zero base raised to a
// negative power) and hold this library's defined result.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Instance, MODULE_JS, pass, VM_DIR } from './lib.mjs';

const path = (rel) => fileURLToPath(new URL(rel, VM_DIR));

const LIST = (t) => `local k = {}
for n in pairs(${t}) do k[#k + 1] = tostring(n) end
table.sort(k)
print(table.concat(k, " "))`;

// The names in MUSHclient's bc table (lbc.c's registration table, the
// version string and __index).
const BC_NAMES = ['__add', '__div', '__eq', '__gc', '__index', '__lt', '__mod', '__mul', '__pow', '__sub',
  '__tostring', '__unm', 'add', 'compare', 'digits', 'div', 'divmod', 'isneg', 'iszero', 'mod', 'mul', 'neg',
  'number', 'pow', 'powmod', 'sqrt', 'sub', 'tonumber', 'tostring', 'trunc', 'version'];

const VERSION = 'bc library for Lua 5.1 / Apr 2010 / based on bc 7.1.0';

const HARNESS = `local fmt = string.format
local mt = getmetatable(bc.number(0))
function show(v)
  local t = type(v)
  if t == "userdata" and getmetatable(v) == mt then return "B:" .. bc.tostring(v)
  elseif t == "number" then return "N:" .. fmt("%.17g", v)
  elseif t == "boolean" then return v and "T" or "F"
  elseif t == "string" then return "S:" .. v
  elseif t == "nil" then return "nil"
  else return t end
end
function pack(ok, ...)
  local out = {}
  if not ok then return "E:" .. tostring((...)) end
  local n = select("#", ...)
  for i = 1, n do out[i] = show((select(i, ...))) end
  return "#" .. n .. " " .. table.concat(out, " ")
end
function B(v, d) local old = bc.digits(d); local x = bc.number(v); bc.digits(old); return x end`;

const LIBRARY = `
local two = bc.number(2)
local big = two ^ 100
assert(tostring(big) == "1267650600228229401496703205376", tostring(big))
assert(tostring(bc.number("2")^100) == "1267650600228229401496703205376")
local f = bc.number(1)
for i = 2, 30 do f = f * i end
assert(tostring(f) == "265252859812191058636308480000000", tostring(f))
assert(tostring(big - bc.number("1267650600228229401496703205375")) == "1")
assert(tostring((big + 1) % 97) == tostring(bc.number("1267650600228229401496703205377") % 97))
assert(bc.number("18446744073709551616") == two ^ 64)
assert(bc.number(-5):isneg() and bc.iszero(bc.number(0)))
bc.digits(20)
assert(tostring(bc.sqrt(2)):sub(1, 12) == "1.4142135623", tostring(bc.sqrt(2)))
assert(package.loaded.bc == bc)
print("2^100=" .. tostring(big))
`;

// One state of a fresh instance, with the case harness loaded.
async function harnessState(js) {
  const inst = await Instance.create(js);
  const L = inst.newState();
  const r = inst.run(L, HARNESS, '=harness');
  if (!r.ok) throw new Error(r.error);
  return { inst, L, one: (d, code) => {
    const x = inst.run(L, `bc.digits(${d}) print(pack(pcall(function() ${code} end)))`, '=c');
    return x.ok ? x.out.replace(/\n$/, '') : 'RUN FAILED: ' + x.error;
  } };
}

// From a wasm-ld map: the objects it took code or data from, and every symbol
// name it lists (a symbol line holds the name alone, after the columns).
function readMap(file) {
  const objects = new Set(), symbols = new Set();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s+\S+\s+[0-9a-f]+\s+[0-9a-f]+\s+(.*)$/.exec(line);
    if (!m) continue;
    const what = m[1].trim();
    const obj = /([^/\s]+\.o):\(/.exec(what);
    if (obj) objects.add(obj[1]);
    else if (what && !what.includes(' ')) symbols.add(what);
  }
  return { objects, symbols };
}

export async function run() {
  const rows = [];
  {
    const inst = await Instance.create(MODULE_JS);
    const L = inst.newState();
    const r = inst.run(L, LIBRARY, '=bc');
    inst.close(L);
    rows.push(pass('bc.library', r.ok, r.ok ? r.out.trim() : '', r.error));
  }
  {
    const inst = await Instance.create(MODULE_JS);
    const L = inst.newState();
    const r = inst.run(L, `${LIST('bc')}
for k, v in pairs(bc) do
  if k ~= "version" then assert(type(v) == "function" or (k == "__index" and v == bc), k) end
end
assert(type(bc.version) == "string")
assert(getmetatable(bc.number(1)) == bc and getmetatable(bc.number(1) + 1) == bc)`, '=functions');
    inst.close(L);
    const got = r.ok ? r.out.trim() : 'FAILED: ' + r.error;
    const want = [...BC_NAMES].sort().join(' ');
    const ok = got === want;
    rows.push(pass('bc.functions', ok, ok ? `${BC_NAMES.length} names, every one a function but version (and __index, the table itself)` : '',
      `want: ${want}\ngot:  ${got}`));
  }
  {
    const { cases } = JSON.parse(readFileSync(new URL('bc-cases.json', import.meta.url), 'utf8'));
    const fns = new Set(cases.map((c) => c.name));
    const h = await harnessState(MODULE_JS);
    const bad = [];
    let n = 0, settled = 0;
    for (const c of cases) {
      n++; if (c.settled) settled++;
      const got = h.one(c.d, c.code);
      if (got !== c.want) bad.push(`${c.name} d=${c.d}: ${c.code}\n  want ${c.want}\n  got  ${got}`);
    }
    h.inst.close(h.L);
    rows.push(pass('bc.cases', bad.length === 0 && n > 10000,
      `${n - bad.length} of ${n} cases as recorded (${fns.size} functions and metamethods; ${settled} settled)`,
      bad.slice(0, 20).join('\n') + (bad.length > 20 ? `\n... and ${bad.length - 20} more` : '')));
  }
  {
    const h = await harnessState(MODULE_JS);
    const E = 'E:c:1: (bc) divide by zero in raise';
    const tries = [[0, 'return bc.pow(0, -1)'], [10, 'return bc.pow("-0.000", -3)'], [5, 'return bc.number(0) ^ -2'],
      [0, 'return bc.pow(B("0.0000001", 3), -1)'], [20, 'return bc.number("0e5") ^ -1']];
    const got = tries.map(([d, c]) => h.one(d, c));
    const after = h.one(3, 'return bc.pow(2, -2), bc.pow("0", 3)');
    h.inst.close(h.L);
    const ok = got.every((g) => g === E) && after === '#2 B:0.250 B:0';
    rows.push(pass('bc.zero-negative-power', ok, ok ? `${tries.length} zero bases raised to negative powers: ${E.slice(7)}` : '',
      tries.map(([d, c], i) => `${c} d=${d}: ${got[i]}`).join('\n') + `\nafter: ${after}`));
  }
  {
    const h = await harnessState(MODULE_JS);
    const exprs = ['return bc.number("12.345")', 'return bc.div(10, 3)', 'return bc.sqrt(2)', 'return bc.add("1.5", "2.25")',
      'return bc.mul("1.5", "2.5")', 'return bc.pow(2, -3)', 'return bc.neg("7.5")', 'return bc.number(1) / 7',
      'return bc.tonumber("3.75")', 'return bc.divmod("10.5", 3)', 'return bc.mod("10.5", 3)'];
    const diffs = [];
    for (const d of [-1, -2, -1000]) {
      for (const e of exprs) {
        const a = h.one(0, e), b = h.one(d, e);
        if (a !== b) diffs.push(`${e} at ${d}: ${b}, at 0: ${a}`);
      }
    }
    const back = h.one(0, 'bc.digits(-3) return bc.digits()');
    const t = [h.one(5, 'return bc.trunc("12.345", -1)'), h.one(5, 'return bc.trunc("12.345", 0)'), h.one(5, 'return bc.trunc("-12.345", -7)')];
    h.inst.close(h.L);
    const ok = diffs.length === 0 && back === '#1 N:-3' && t[0] === '#1 B:12' && t[1] === '#1 B:12' && t[2] === '#1 B:-12';
    rows.push(pass('bc.negative-digits', ok, ok ? `digits -1, -2 and -1000 give the results of 0 for ${exprs.length} calls; bc.digits() then reports -3 as set; trunc(x, -1) = trunc(x, 0)` : '',
      diffs.join('\n') + `\nreported: ${back}\ntrunc: ${t.join(' | ')}`));
  }
  {
    const inst = await Instance.create(MODULE_JS);
    const L = inst.newState();
    const r = inst.run(L, 'print(bc.version)', '=v');
    inst.close(L);
    const got = r.out.replace(/\n$/, '');
    const ok = got === VERSION;
    rows.push(pass('bc.version', ok, ok ? `"${got}"` : '', JSON.stringify(got)));
  }
  {
    const inst = await Instance.create(MODULE_JS);
    const S = [0, 1, 2, 3, 4].map(() => inst.newState());
    const run = (i, code) => { const r = inst.run(S[i], code, '=s' + i); return r.ok ? r.out.trim() : 'FAILED: ' + r.error; };
    const steps = [
      run(0, 'print(bc.digits(7))'),
      run(3, 'print(bc.digits(), tostring(bc.div(1, 3)))'),
      run(1, 'keep = {} for i = 1, 200 do keep[i] = bc.number(i) / 7 end print(tostring(keep[200]))'),
      run(4, 'print(bc.digits(2))'),
      run(0, 'print(bc.digits(), tostring(bc.div(2, 3)))'),
    ];
    inst.close(S[1]);
    steps.push(run(2, 'collectgarbage() collectgarbage() local t = {} for i = 1, 200 do t[i] = bc.number(i) / 3 end print(tostring(t[200]), tostring(bc.sqrt(2)))'));
    steps.push(run(3, 'print(bc.digits(), tostring(bc.number(10) / 4))'));
    for (const i of [0, 2, 3, 4]) inst.close(S[i]);
    const want = ['0', '7\t0.3333333', '28.5714285', '7', '2\t0.66', '66.66\t1.41', '2\t2.50'];
    const ok = steps.every((s, i) => s === want[i]);
    rows.push(pass('bc.shared-digits', ok, ok ? 'five states: a digits setting made in one state is the setting in every other; closing a state that held 200 bc numbers left the others working' : '',
      steps.map((s, i) => `step ${i}: ${JSON.stringify(s)} (want ${JSON.stringify(want[i])})`).join('\n')));
  }
  {
    // The module seeds the C generator from the clock when an instance
    // starts, so instances started at the same second (the clock fixed here)
    // begin the same sequence. With bc: five numbers, bc used, a second state
    // made and bc used in it, five more; then math.randomseed(7) and the same
    // again. Without bc: ten numbers in one state, then math.randomseed(7)
    // and ten more.
    const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);
    const WITH = [`t = {} for i = 1, 5 do t[i] = math.random(1000000) end
local x = bc.pow(3, 200) + bc.sqrt(2) print(#tostring(x))`,
    'print(tostring(bc.number(2) ^ 64))',
    `for i = 6, 10 do t[i] = math.random(1000000) end print(table.concat(t, " "))
math.randomseed(7) u = {} for i = 1, 5 do u[i] = math.random(1000000) end
local x = bc.div(1, 7) + bc.number("123456789012345678901234567890") print(#tostring(x))`,
    'print(tostring(bc.sqrt(3)))',
    'for i = 6, 10 do u[i] = math.random(1000000) end print(table.concat(u, " "))'];
    const PLAIN = `local t, u = {}, {} for i = 1, 10 do t[i] = math.random(1000000) end
math.randomseed(7) for i = 1, 10 do u[i] = math.random(1000000) end
print(table.concat(t, " ")) print(table.concat(u, " "))`;
    const a = await Instance.create(MODULE_JS, { now: NOW });
    const A = a.newState();
    const outs = [];
    let err = '';
    for (const [i, code] of WITH.entries()) {
      const L = i === 1 || i === 3 ? a.newState() : A;
      const r = a.run(L, code, '=a' + i);
      if (!r.ok) err ||= r.error;
      outs.push(r.out.trim());
      if (L !== A) a.close(L);
    }
    a.close(A);
    const b = await Instance.create(MODULE_JS, { now: NOW });
    const B1 = b.newState();
    const rb = b.run(B1, PLAIN, '=b');
    b.close(B1);
    const [plainFirst, plainSeeded] = rb.ok ? rb.out.trim().split('\n') : ['', ''];
    const withFirst = outs[2] ? outs[2].split('\n')[0] : '', withSeeded = outs[4] || '';
    const ok = !err && rb.ok && withFirst === plainFirst && withSeeded === plainSeeded && withFirst !== withSeeded &&
      withFirst.split(' ').length === 10;
    rows.push(pass('bc.math-random', ok,
      ok ? `the first ten numbers with bc used between them (and a second state made) are those of an instance started at the same second without bc: ${withFirst.split(' ').slice(0, 3).join(' ')} ...; after math.randomseed(7) likewise: ${withSeeded.split(' ').slice(0, 3).join(' ')} ...` : '',
      JSON.stringify({ err, plain: rb.error || [plainFirst, plainSeeded], withFirst, withSeeded })));
  }
  {
    // Requests beyond the module's memory: divisions and a square root at
    // 2,147,483,647 digits (the module's memory grows to about 1 GB before
    // bcl's allocation fails). Each fails inside bcl, which unwinds through
    // its own cleanup to the call; three in a row also check that every later
    // error unwinds to the right place (patch 17).
    const inst = await Instance.create(MODULE_JS);
    const L = inst.newState();
    const r = inst.run(L, `
local out = {}
local function try(f, ...) local ok, e = pcall(f, ...) out[#out + 1] = ok and "ok" or e end
bc.digits(2147483647)
try(bc.div, 1, 7)
try(bc.sqrt, 2)
try(bc.div, 2, 3)
bc.digits(20)
print(table.concat(out, "|"))
print(tostring(bc.div(1, 7)), tostring(bc.number(2) ^ 100), bc.div(1, 0) == nil, bc.sqrt(-1) == nil)
local s = string.rep("x", 1000)
collectgarbage() collectgarbage()
print(#s)`, '=mem');
    const bytes = inst.M.HEAPU8.buffer.byteLength;
    inst.close(L);
    const want = '(bc) not enough memory|(bc) not enough memory|(bc) not enough memory\n' +
      '0.14285714285714285714\t1267650600228229401496703205376\ttrue\ttrue\n1000';
    const ok = r.ok && r.out.trim() === want;
    rows.push(pass('bc.no-memory', ok, ok ? `three calculations past the module's memory gave "(bc) not enough memory"; bc worked afterwards (module memory ${Math.round(bytes / 1048576)} MB at the end)` : '',
      r.error || r.out));
  }
  {
    const absent = ['lbc.o', 'number.o'];
    const mine = ['lbc_bcl.o', 'bcl_data.o', 'bcl_library.o', 'bcl_num.o', 'bcl_rand.o', 'bcl_vector.o', 'bcl_vm.o'];
    const file = path('build/webmush-vm.map');
    if (!existsSync(file)) {
      rows.push(pass('bc.no-code', false, 'missing: vm/build/webmush-vm.map'));
    } else {
      const map = readMap(file);
      const objs = (list) => list.filter((o) => map.objects.has(o)).length;
      const r = { absent: objs(absent), mine: objs(mine), symbols: map.symbols.size };
      const ok = r.absent === 0 && r.mine >= 5 && map.objects.has('lua_compress.o') && r.symbols > 1000;
      rows.push(pass('bc.no-code', ok,
        `the module's map: ${r.mine} of the ${mine.length} objects of lbc_bcl.o and bcl, ${r.absent} of lbc.o and number.o (${r.symbols} map symbols)`,
        JSON.stringify(r)));
    }
  }
  return rows;
}
