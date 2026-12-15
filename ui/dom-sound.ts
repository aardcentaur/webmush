// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Sound through the Web Audio API: MUSHclient's ten buffers for `PlaySound`
// and one more (buffer 0) for `Sound` and a trigger's sound, which a new one
// replaces. Volume is in decibels, 0 (full) down to -100; pan -100 (left)
// to 100 (right) is the decibels the other side is lowered by, as
// DirectSound's volume and pan are.
//
// Browsers play nothing until the player has clicked or pressed a key on the
// page. A sound asked for before then is not played late: a sound that does
// not loop is reported ended at once, and a looping one starts at the first
// click or key press. Either is said once in the log.

import type { SoundSink } from "./core.ts";

const BUFFERS = 10;

interface Playing {
  readonly source: AudioBufferSourceNode;
  readonly left: GainNode;
  readonly right: GainNode;
}

/** A volume in decibels as a gain. */
const gain = (db: number): number => Math.pow(10, db / 20);

/** The left and right gains of a DirectSound volume and pan, both in decibels. */
export function channelGains(volume: number, pan: number): { left: number; right: number } {
  return {
    left: gain(volume - Math.max(0, pan)),
    right: gain(volume - Math.max(0, -pan)),
  };
}

export class DomSound implements SoundSink {
  #context: AudioContext | null = null;
  readonly #playing = new Map<number, Playing>();
  /** Plays started since each buffer was last given a sound, so a stale decode is dropped. */
  readonly #generation = new Map<number, number>();
  readonly #log: (text: string) => void;
  readonly #ended: (buffer: number) => void;
  #toldBlocked = false;

  /** `ended` hears of a buffer (1 to 10) whose sound stopped by itself. */
  constructor(log: (text: string) => void, ended: (buffer: number) => void) {
    this.#log = log;
    this.#ended = ended;
  }

  #ctx(): AudioContext {
    if (this.#context === null) {
      const ctx = new AudioContext();
      this.#context = ctx;
      const resume = (): void => {
        if (ctx.state === "suspended") void ctx.resume();
      };
      addEventListener("pointerdown", resume, { capture: true });
      addEventListener("keydown", resume, { capture: true });
    }
    return this.#context;
  }

  play(buffer: number, data: Uint8Array, loop: boolean, volume: number, pan: number): void {
    this.#stopOne(buffer);
    const ctx = this.#ctx();
    const generation = (this.#generation.get(buffer) ?? 0) + 1;
    this.#generation.set(buffer, generation);
    const copy = data.slice().buffer;
    ctx.decodeAudioData(copy).then(
      (audio) => {
        if (this.#generation.get(buffer) !== generation) return;
        if (ctx.state !== "running" && !loop) {
          this.#blocked();
          this.#finished(buffer);
          return;
        }
        if (ctx.state !== "running") this.#blocked();
        const source = ctx.createBufferSource();
        source.buffer = audio;
        source.loop = loop;
        // Mono made stereo, then each side its own gain.
        const both = ctx.createGain();
        both.channelCount = 2;
        both.channelCountMode = "explicit";
        both.channelInterpretation = "speakers";
        const split = ctx.createChannelSplitter(2);
        const left = ctx.createGain();
        const right = ctx.createGain();
        const merge = ctx.createChannelMerger(2);
        source.connect(both).connect(split);
        split.connect(left, 0).connect(merge, 0, 0);
        split.connect(right, 1).connect(merge, 0, 1);
        merge.connect(ctx.destination);
        const playing = { source, left, right };
        this.#set(playing, volume, pan);
        source.addEventListener("ended", () => {
          if (this.#playing.get(buffer) !== playing) return;
          this.#playing.delete(buffer);
          this.#finished(buffer);
        });
        this.#playing.set(buffer, playing);
        source.start();
      },
      (e: unknown) => {
        if (this.#generation.get(buffer) !== generation) return;
        this.#log(`the sound in buffer ${buffer} could not be decoded: ${String(e)}`);
        this.#finished(buffer);
      },
    );
  }

  #finished(buffer: number): void {
    if (buffer >= 1 && buffer <= BUFFERS) this.#ended(buffer);
  }

  #blocked(): void {
    if (this.#toldBlocked) return;
    this.#toldBlocked = true;
    this.#log(
      "the browser plays no sound until you click or press a key on the page: " +
        "sounds asked for before then are not played, looping ones start then",
    );
  }

  adjust(buffer: number, volume: number, pan: number, loop: boolean): void {
    const p = this.#playing.get(buffer);
    if (p === undefined) return;
    this.#set(p, volume, pan);
    p.source.loop = loop;
  }

  stop(buffer: number): void {
    const which = buffer === 0 ? [...this.#playing.keys()].filter((b) => b !== 0) : [buffer];
    for (const b of which) this.#stopOne(b);
  }

  cancel(): void {
    for (const b of [...this.#playing.keys()]) this.#stopOne(b);
    for (const b of [...this.#generation.keys()]) {
      this.#generation.set(b, (this.#generation.get(b) ?? 0) + 1);
    }
  }

  #stopOne(buffer: number): void {
    this.#generation.set(buffer, (this.#generation.get(buffer) ?? 0) + 1);
    const p = this.#playing.get(buffer);
    if (p === undefined) return;
    this.#playing.delete(buffer);
    try {
      p.source.stop();
    } catch {
      // Already stopped.
    }
  }

  #set(p: Playing, volume: number, pan: number): void {
    const g = channelGains(volume, pan);
    p.left.gain.value = g.left;
    p.right.gain.value = g.right;
  }
}
