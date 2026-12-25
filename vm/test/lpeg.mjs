// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/lpeg.mjs -- the lpeg changes (patches 11, 12, 13 in vm/patches/).
//
//   patch11.regress-*    the nested-capture regression, reduced range
//                        (the full 1..2,000 sweep: `make -C vm lpeg-full`)
//   patch11.regress-packed the same in packed mode on the API-check build
//                        (vm/build/apicheck, linked by `vm/build.sh --apicheck`,
//                        which `make -C vm check` runs): without patch 11 it
//                        fails deterministically from n = 14..17
//   patch12.dyncap       match-time captures returning many values, many times
//   patch13.boundary     200 levels of nested captures work, 201 give the error
//                        (the limit never set); patch13.boundary-40 the same
//                        at a limit of 40 set at start-up
//   patch13.startup-limit vm_set_lpeg_limit: refusals, the default, and the
//                        test build's higher ceiling
//   patch13.ordinary     66 ordinary grammars print what they printed before
//                        the patches (vm/test/lpeg/ordinary.expected.txt)
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Instance, MODULE_JS, PROBE_JS, VM_DIR, pass, row } from './lib.mjs';
import { EXTRA_SHAPES, LIMIT, levels, makeCases, runCases, SHAPES, WHERES } from './lpeg-regress.mjs';

const APICHECK_JS = new URL('build/apicheck/webmush-vm.js', VM_DIR);
const ROOT = new URL('../', VM_DIR);
const here = (f) => new URL(`lpeg/${f}`, import.meta.url);

// The gate's depths: every n up to 40 (the unpatched fault starts at 14..26),
// the limit's neighbourhood, and a few far beyond it.
export const GATE_NS = [...Array.from({ length: 40 }, (_, i) => i + 1), 60, 100, 150, 199, 200, 201, 202, 300, 1000, 2000];

function summarise(id, results, what) {
  const failed = results.filter((r) => !r.pass);
  const beyond = results.filter((r) => levels(r.shape, r.n) > (r.limit ?? LIMIT)).length;
  const first = failed.slice(0, 5).map((r) => `${r.shape}/${r.where} n=${r.n}: ${r.status} ${r.out}`).join('\n');
  return pass(id, failed.length === 0, `${results.length - failed.length}/${results.length} cases pass (${beyond} beyond the limit expect the nesting error)`,
    what + (first ? '\nfirst failures:\n' + first : ''));
}

// dyncap.lua per/reps -> its two output lines, identical on the module
// before patch 12 (the out-of-bounds read does not show on a release build)
const DYNCAP = [
  [1, 1, 'per\t1\treps\t1\ttrue\t1\nCt\ttrue\t1\n'],
  [29, 1, 'per\t29\treps\t1\ttrue\t29\nCt\ttrue\t29\n'],
  [30, 1, 'per\t30\treps\t1\ttrue\t30\nCt\ttrue\t30\n'],
  [50, 100, 'per\t50\treps\t100\tfalse\tdyncap:6: stack overflow (too many captures)\nCt\ttrue\t5000\n'],
  [5, 100, 'per\t5\treps\t100\ttrue\t500\nCt\ttrue\t500\n'],
  [1000, 9, 'per\t1000\treps\t9\tfalse\tdyncap:6: stack overflow (too many runtime captures)\nCt\tfalse\tdyncap:9: stack overflow (too many runtime captures)\n'],
  [5000, 3, 'per\t5000\treps\t3\tfalse\tdyncap:6: stack overflow (too many runtime captures)\nCt\tfalse\tdyncap:9: stack overflow (too many runtime captures)\n'],
  [7000, 1, 'per\t7000\treps\t1\tfalse\tdyncap:6: stack overflow (too many captures)\nCt\tfalse\tdyncap:9: stack overflow (too many captures)\n'],
  [100, 1000, 'per\t100\treps\t1000\tfalse\tdyncap:6: stack overflow (too many runtime captures)\nCt\tfalse\tdyncap:9: stack overflow (too many runtime captures)\n'],
];

const luaLong = (s) => {
  let eq = '';
  while (s.includes(']' + eq + ']')) eq += '=';
  return `[${eq}[\n${s}]${eq}]`;
};

export async function run(ctx) {
  const rows = [];

  // ---- patch 11: the regression, exact mode, production module
  {
    const results = [];
    const cases = makeCases({ ns: GATE_NS });
    await runCases(Instance, MODULE_JS, cases, (r) => results.push(r));
    rows.push(summarise('patch11.regress-exact', results,
      `n = 1..40, 60, 100, 150, 199..202, 300, 1000, 2000; shapes ${SHAPES.join(', ')}; top, coroutine, 40 frames deep; each in a new state, results through pcall(lpeg.match, ...)`));
    ctx.progress(`regress exact: ${results.length} cases`);
  }
  // ---- patch 11: packed mode on the API-check build
  if (existsSync(fileURLToPath(APICHECK_JS))) {
    const results = [];
    const cases = makeCases({ ns: GATE_NS, mode: 'packed' });
    await runCases(Instance, APICHECK_JS, cases, (r) => results.push(r));
    rows.push(summarise('patch11.regress-packed', results,
      'the same depths on the API-check build (Lua\'s API checks as assertions), results packed inside the pcall\'d function; an assertion kills the module and fails the case'));
  } else {
    rows.push(row('patch11.regress-packed', 'FAIL', 'vm/build/apicheck missing', 'make -C vm check builds it with vm/build.sh --apicheck'));
  }

  // ---- patch 12: doublecap
  {
    const src = readFileSync(here('dyncap.lua'), 'latin1');
    const bad = [];
    for (const [per, reps, want] of DYNCAP) {
      const inst = await Instance.create();
      const L = inst.newState();
      const r = inst.run(L, `assert(loadstring(${luaLong(src)}, "=dyncap"))("${per}", "${reps}")`);
      const after = inst.run(L, 'print(lpeg.match(lpeg.Cmt(lpeg.P"a", function (s, i) return i, 1, 2 end)^0, "aaa"))');
      if (!r.ok || r.out !== want || !after.ok || after.out !== '1\t2\t1\t2\t1\t2\n') bad.push(`${per}/${reps}: ${r.died ? r.error : JSON.stringify(r.out)}`);
    }
    rows.push(pass('patch12.dyncap', bad.length === 0, `${DYNCAP.length - bad.length}/${DYNCAP.length} runs as expected`,
      'match-time captures returning 1 to 7,000 values, 1 to 1,000 times, plain and in Ct (the capture array grows while new values are added): results and errors as expected, state usable after. ' +
      'The read past the old array that patch 12 removes does not show on a release build (it reads memory that is overwritten at once), so this is a check that nothing changed, not a detector; the read was found with AddressSanitizer on a native build' +
      (bad.length ? '\n' + bad.join('\n') : '')));
  }

  // ---- patch 13: the boundary, every shape, every place, at the default
  // (never set) and at a limit set at start-up
  for (const [id, limit] of [['patch13.boundary', undefined], ['patch13.boundary-40', 40]]) {
    const lim = limit ?? LIMIT;
    const results = [];
    const notes = [];
    for (const shape of [...SHAPES, ...EXTRA_SHAPES]) {
      let nb = null;
      for (let n = 1; n <= 2 * lim; n++) if (levels(shape, n) === lim) nb = n;
      const ns = nb === null ? [lim, lim + 1, 2000] : [nb, nb + 1];
      notes.push(nb === null ? `${shape}: no capture nesting (n = ${ns.join(', ')} all succeed)` : `${shape}: n = ${nb} works, ${nb + 1} errs`);
      await runCases(Instance, MODULE_JS, makeCases({ ns, shapes: [shape], wheres: WHERES }), (r) => results.push(r), { limit });
    }
    rows.push(summarise(id, results.map((r) => ({ ...r, limit: lim })),
      (limit === undefined ? 'limit never set (default 200)' : `limit set to ${limit} with vm_set_lpeg_limit before the first state`) +
      '; levels counted as patch 13 counts them (lpeg-regress.mjs, levels()): ' + notes.join('; ')));
  }

  // ---- patch 13: the limit is a start-up setting
  {
    const facts = [];
    const inst = await Instance.create(MODULE_JS);
    const M = inst.M;
    const def = M._webmush_get_lpeg_maxreclevel();
    const above = M._vm_set_lpeg_limit(201), afterAbove = M._webmush_get_lpeg_maxreclevel();
    const zero = M._vm_set_lpeg_limit(0), afterZero = M._webmush_get_lpeg_maxreclevel();
    const set = M._vm_set_lpeg_limit(40), afterSet = M._webmush_get_lpeg_maxreclevel();
    const L = inst.newState();
    const late = M._vm_set_lpeg_limit(200), afterLate = M._webmush_get_lpeg_maxreclevel();
    const r = inst.run(L, 'local p = lpeg.P"x"; for _ = 1, 41 do p = lpeg.C(p) end; print(pcall(lpeg.match, p, "x"))');
    inst.close(L);
    facts.push(`default ${def}; set 201: ${above} (still ${afterAbove}); set 0: ${zero} (still ${afterZero}); ` +
      `set 40: ${set} (now ${afterSet}); after the first state, set 200: ${late} (still ${afterLate}); 41 captures: ${(r.out || r.error).trim()}`);
    const okProd = def === 200 && above === -2 && afterAbove === 200 && zero === -2 && afterZero === 200 &&
      set === 0 && afterSet === 40 && late === -1 && afterLate === 40 && r.ok && /subcapture nesting too deep/.test(r.out);

    // the test build accepts a limit above 200, and its _webmush.lpeg_limit
    // changes the limit while scripts run (tests that let nested captures run
    // until the stack runs out)
    const t = await Instance.create(PROBE_JS);
    const raised = t.M._vm_set_lpeg_limit(1000), tGet = t.M._webmush_get_lpeg_maxreclevel();
    const tL = t.newState();
    const nest = (k) => `local p = lpeg.P"x"; for _ = 1, ${k} do p = lpeg.C(p) end; local ok, v = pcall(lpeg.match, p, "x"); print(ok, ok and v or v)`;
    const at = t.run(tL, nest(1000)), over = t.run(tL, nest(1001));
    const rt = t.run(tL, 'print(_webmush.lpeg_limit(10)); print(_webmush.lpeg_limit()); ' + nest(11));
    t.close(tL);
    facts.push(`test build: set 1000: ${raised} (now ${tGet}); 1000 captures: ${at.out.trim()}; 1001: ${over.out.trim()}; ` +
      `_webmush.lpeg_limit(10) then 11 captures: ${JSON.stringify(rt.out)}`);
    const okProbe = raised === 0 && tGet === 1000 && at.out === 'true\tx\n' && /^false\t.*subcapture nesting too deep\n$/.test(over.out) &&
      /^1000\n10\nfalse\t.*subcapture nesting too deep\n$/.test(rt.out);
    rows.push(pass('patch13.startup-limit', okProd && okProbe, facts[0], 'vm_set_lpeg_limit: refused above 200 and below 1 (-2), refused once a state exists (-1), ' +
      'nothing changed by a refusal, default 200; webmush_get_lpeg_maxreclevel reads it back.\n' + facts[1]));
  }

  // ---- patch 13 (and 11, 12): ordinary grammars unchanged
  {
    const re = readFileSync(new URL('external/mushclient-fiendish/lua/re.lua', ROOT), 'latin1');
    const ord = readFileSync(here('ordinary.lua'), 'latin1');
    const want = readFileSync(here('ordinary.expected.txt'), 'latin1');
    const inst = await Instance.create();
    const L = inst.newState();
    const code = `package.preload.re = assert(loadstring(${luaLong(re)}, "=re.lua"))\nassert(loadstring(${luaLong(ord)}, "=ordinary.lua"))()`;
    const r = inst.run(L, code, '=t');
    const got = r.out;
    let diff = '';
    if (got !== want) {
      const a = got.split('\n'), b = want.split('\n');
      for (let i = 0; i < Math.max(a.length, b.length) && diff.length < 1500; i++) if (a[i] !== b[i]) diff += `line ${i + 1}: got ${a[i]}\n      want ${b[i]}\n`;
    }
    rows.push(pass('patch13.ordinary', r.ok && got === want, `${(got.match(/\n/g) || []).length} lines, ${got === want ? 'identical to' : 'DIFFERENT from'} the output before patches 11 to 13`,
      'vm/test/lpeg/ordinary.lua (66 cases: every capture kind, grammars, CSV, UTF-8, back references, errors, MUSHclient\'s re.lua) against its output on the module without the lpeg patches' + (diff ? '\n' + diff : r.ok ? '' : '\n' + r.error)));
  }
  return rows;
}
