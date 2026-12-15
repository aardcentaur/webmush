// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Timings the page keeps about its own work, for the debug view and for
// measuring the output view: how long applying each batch of lines took and
// how long each drawn frame's work took, with how many lines each handled.
// Only the most recent samples are kept, so the cost stays fixed.

export interface Sample {
  readonly ms: number;
  readonly items: number;
}

export interface Summary {
  readonly count: number;
  readonly items: number;
  readonly median: number;
  readonly p90: number;
  readonly max: number;
}

export class Stats {
  readonly limit: number;
  readonly #samples = new Map<string, Sample[]>();

  constructor(limit = 5000) {
    this.limit = Math.max(1, limit);
  }

  note(name: string, ms: number, items: number): void {
    let list = this.#samples.get(name);
    if (list === undefined) {
      list = [];
      this.#samples.set(name, list);
    }
    list.push({ ms, items });
    if (list.length > this.limit) list.splice(0, list.length - this.limit);
  }

  clear(): void {
    this.#samples.clear();
  }

  samples(name: string): readonly Sample[] {
    return this.#samples.get(name) ?? [];
  }

  /** Median, 90th percentile and maximum of the kept samples' times. */
  summary(name: string): Summary {
    const list = this.samples(name);
    const times = list.map((s) => s.ms).sort((a, b) => a - b);
    const at = (q: number): number =>
      times.length === 0
        ? 0
        : (times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0);
    return {
      count: list.length,
      items: list.reduce((n, s) => n + s.items, 0),
      median: at(0.5),
      p90: at(0.9),
      max: times[times.length - 1] ?? 0,
    };
  }
}
