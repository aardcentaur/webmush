// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/random.mjs -- math.random. The module seeds the C random generator
// behind it once, when an instance starts, with the clock in whole seconds,
// as MUSHclient seeds it once at program start. Lua's math.random uses that
// one generator, so every state of an instance shares one sequence.
//
//   random.clock-seed    two instances whose clocks read different seconds
//                        give different first ten math.random(1000000)
//                        values; two whose clocks read the same second (at
//                        different milliseconds) give the same ten
//   random.randomseed    after math.randomseed(1) the ten values are the same
//                        on every instance, whatever its clock read
//   random.later-state   a second state made in the same instance continues
//                        the sequence; it does not restart it
//
// The clock is fixed while each instance starts (Instance.create's `now`).
import { Instance, MODULE_JS, pass } from './lib.mjs';

const TEN = 'local t = {} for i = 1, 10 do t[i] = math.random(1000000) end print(table.concat(t, " "))';
const SEC = Date.UTC(2026, 5, 7, 8, 9, 10);

/** The first ten numbers of a fresh instance's first state, its clock at `now`, after `before`. */
async function ten(now, before = '') {
  const inst = await Instance.create(MODULE_JS, { now });
  const L = inst.newState();
  const r = inst.run(L, before + '\n' + TEN, '=ten');
  inst.close(L);
  if (!r.ok) throw new Error(r.error);
  return r.out.trim();
}

export async function run() {
  const rows = [];
  {
    const a = await ten(SEC + 100), same = await ten(SEC + 900), other = await ten(SEC + 1100), later = await ten(SEC + 3600e3);
    const ok = a === same && a !== other && a !== later && other !== later && a.split(' ').length === 10;
    rows.push(pass('random.clock-seed', ok,
      ok ? `the same second (two instances, 800 ms apart): the same ten (${a.split(' ').slice(0, 3).join(' ')} ...); one second and one hour later: different (${other.split(' ').slice(0, 3).join(' ')} ...; ${later.split(' ').slice(0, 3).join(' ')} ...)` : '',
      `same second: ${a} | ${same}\none second later: ${other}\none hour later: ${later}`));
  }
  {
    const got = [];
    for (const now of [SEC, SEC + 1000, SEC + 86400e3]) got.push(await ten(now, 'math.random(10) math.randomseed(1)'));
    const fresh = await ten(SEC + 5000, 'math.randomseed(1)');
    const ok = got.every((g) => g === got[0]) && fresh === got[0] && got[0] !== (await ten(SEC + 1000));
    rows.push(pass('random.randomseed', ok,
      ok ? `after math.randomseed(1), three instances with different clocks and a fourth with no number drawn before it: ${got[0].split(' ').slice(0, 3).join(' ')} ...` : '',
      [...got, fresh].join('\n')));
  }
  {
    // One instance: five numbers in the first state, five in a state made
    // afterwards; against the first ten of an instance started at the same second.
    const inst = await Instance.create(MODULE_JS, { now: SEC + 2000 });
    const A = inst.newState();
    const r1 = inst.run(A, 'local t = {} for i = 1, 5 do t[i] = math.random(1000000) end print(table.concat(t, " "))', '=a');
    const B = inst.newState();
    const r2 = inst.run(B, 'local t = {} for i = 1, 5 do t[i] = math.random(1000000) end print(table.concat(t, " "))', '=b');
    inst.close(A); inst.close(B);
    const whole = await ten(SEC + 2000);
    const joined = r1.ok && r2.ok ? r1.out.trim() + ' ' + r2.out.trim() : '';
    const restarted = r1.ok && r2.ok && r1.out.trim() === r2.out.trim();
    const ok = joined === whole && !restarted;
    rows.push(pass('random.later-state', ok,
      ok ? `five numbers in the first state and five in a state made afterwards are one instance's first ten: ${whole.split(' ').slice(4, 7).join(' ')} ...` : '',
      `first state: ${r1.out || r1.error}\nsecond state: ${r2.out || r2.error}\none state, same second: ${whole}`));
  }
  return rows;
}
