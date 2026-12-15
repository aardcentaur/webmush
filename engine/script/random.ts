// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.
//
// The Mersenne Twister below is ported from mt19937ar.c as MUSHclient ships it
// (scripting/mt19937ar.c), which carries this notice:
//
//   A C-program for MT19937, with initialization improved 2002/1/26.
//   Coded by Takuji Nishimura and Makoto Matsumoto.
//
//   Copyright (C) 1997 - 2002, Makoto Matsumoto and Takuji Nishimura,
//   All rights reserved.
//
//   Redistribution and use in source and binary forms, with or without
//   modification, are permitted provided that the following conditions
//   are met:
//
//     1. Redistributions of source code must retain the above copyright
//        notice, this list of conditions and the following disclaimer.
//
//     2. Redistributions in binary form must reproduce the above copyright
//        notice, this list of conditions and the following disclaimer in the
//        documentation and/or other materials provided with the distribution.
//
//     3. The names of its contributors may not be used to endorse or promote
//        products derived from this software without specific prior written
//        permission.
//
//   THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
//   "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
//   LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
//   A PARTICULAR PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL THE COPYRIGHT OWNER OR
//   CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
//   EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
//   PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
//   PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
//   LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
//   NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
//   SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

// MUSHclient's random numbers for scripts (`MtSrand`, `MtRand`): the
// Mersenne Twister with both of its seeding routines and MUSHclient's own
// 53-bit `genrand`.

const N = 624;
const M = 397;

/** 32-bit unsigned product, without losing precision in a double. */
function mul32(a: number, b: number): number {
  return (((((a & 0xffff0000) >>> 16) * b) << 16) + (a & 0x0000ffff) * b) >>> 0;
}

export class MersenneTwister {
  readonly #mt = new Uint32Array(N);
  #mti = N + 1;

  /** A generator seeded with `init_genrand(seconds)`, as MUSHclient seeds its
   * one generator at program start with the clock in whole seconds
   * (MUSHclient.cpp: init_genrand (timer)). `nowMs` is ms since 1970. */
  static fromClock(nowMs: number): MersenneTwister {
    const mt = new MersenneTwister();
    mt.seed(Math.floor(nowMs / 1000));
    return mt;
  }

  /** init_genrand. */
  seed(s: number): void {
    const mt = this.#mt;
    mt[0] = s >>> 0;
    for (let i = 1; i < N; i++) {
      const p = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = mul32(p, 1812433253) + i;
    }
    this.#mti = N;
  }

  /** init_by_array. `key` holds unsigned 32-bit values. */
  seedArray(key: readonly number[]): void {
    const mt = this.#mt;
    this.seed(19650218);
    let i = 1;
    let j = 0;
    for (let k = N > key.length ? N : key.length; k > 0; k--) {
      const p = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = ((mt[i]! ^ mul32(p, 1664525)) >>> 0) + (key[j]! >>> 0) + j;
      i++;
      j++;
      if (i >= N) {
        mt[0] = mt[N - 1]!;
        i = 1;
      }
      if (j >= key.length) j = 0;
    }
    for (let k = N - 1; k > 0; k--) {
      const p = mt[i - 1]! ^ (mt[i - 1]! >>> 30);
      mt[i] = ((mt[i]! ^ mul32(p, 1566083941)) >>> 0) - i;
      i++;
      if (i >= N) {
        mt[0] = mt[N - 1]!;
        i = 1;
      }
    }
    mt[0] = 0x80000000;
  }

  /** genrand_int32. */
  int32(): number {
    const mt = this.#mt;
    let y: number;
    if (this.#mti >= N) {
      if (this.#mti === N + 1) this.seed(5489);
      let kk = 0;
      for (; kk < N - M; kk++) {
        y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + M]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      for (; kk < N - 1; kk++) {
        y = (mt[kk]! & 0x80000000) | (mt[kk + 1]! & 0x7fffffff);
        mt[kk] = mt[kk + (M - N)]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      }
      y = (mt[N - 1]! & 0x80000000) | (mt[0]! & 0x7fffffff);
      mt[N - 1] = mt[M - 1]! ^ (y >>> 1) ^ (y & 1 ? 0x9908b0df : 0);
      this.#mti = 0;
    }
    y = mt[this.#mti++]!;
    y ^= y >>> 11;
    y ^= (y << 7) & 0x9d2c5680;
    y ^= (y << 15) & 0xefc60000;
    y ^= y >>> 18;
    return y >>> 0;
  }

  /** MUSHclient's genrand: (a | b << 27) / 2^53 with a = int32 >> 5, b = int32 >> 6. */
  real(): number {
    const a = this.int32() >>> 5;
    const b = this.int32() >>> 6;
    return (a + b * 134217728) * (1.0 / 9007199254740992.0);
  }
}

/**
 * A double converted to a C `long` as the Windows compiler does it:
 * truncated toward zero, and the "indefinite integer" 0x80000000 for a value
 * outside the range (or NaN).
 */
export function toCLong(x: number): number {
  const t = Math.trunc(x);
  return t >= -2147483648 && t <= 2147483647 ? t : -2147483648;
}

/** A double converted to a 32-bit `unsigned long` (a table seed): modulo 2^32
 * inside the 64-bit range the compiler converts through, else 0. */
export function toCULong(x: number): number {
  const t = Math.trunc(x);
  if (!Number.isFinite(t) || Math.abs(t) >= 2 ** 63) return 0;
  return Number(BigInt.asUintN(32, BigInt(t)));
}
