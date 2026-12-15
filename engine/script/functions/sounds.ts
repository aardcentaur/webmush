// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Sound (methods_sounds.cpp): `PlaySound` in ten buffers, `StopSound`,
// `GetSoundStatus`, and `Sound`, which plays one file outside the buffers
// (as MUSHclient's `PlaySoundFile` does through Windows' own sound player;
// a trigger's sound plays the same way).
//
// The engine reads the file from the store and checks it as MUSHclient
// does, chooses the buffer, keeps each buffer's state, and sends the file's
// bytes to the page, which plays it. The page says when a sound stops by
// itself (`soundEnded`), so `GetSoundStatus` follows it.
//
// Browsers play nothing until the player has clicked or pressed a key on
// the page. A sound asked for before that is accepted here as MUSHclient
// accepts it; the page does not play it late (a looping one starts at the
// first click or key press) and says it ended.

import type { ByteString } from "../../api/model.ts";
import type { Storage } from "../../api/storage.ts";
import type { WorldArg } from "../../api/world.ts";
import type { SoundCommand } from "../../../protocol/session.ts";
import { bytes } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import { bool, ctx, done, E, num, type Registry, str, toShort } from "./common.ts";
import { playSoundMemory } from "./sound-memory.ts";

/** `MAX_SOUND_BUFFERS`. */
export const SOUND_BUFFERS = 10;

/** Longest file name `PlaySound` takes (it copies the name into 128 bytes). */
const MAX_NAME = 127;

/** One buffer: free, or holding a sound that is playing or has stopped by itself. */
type Buffer = { readonly state: "free" } | { state: "playing" | "stopped"; loop: boolean };

/** The ten buffers' states, as MUSHclient's `m_pDirectSoundSecondaryBuffer`. */
export class SoundBuffers {
  readonly #buffers: Buffer[] = Array.from({ length: SOUND_BUFFERS }, () => ({ state: "free" }));

  /** The page said the sound in `buffer` (1 to 10) stopped by itself. */
  ended(buffer: number): void {
    const b = this.#buffers[buffer - 1];
    if (b !== undefined && b.state === "playing") b.state = "stopped";
  }

  state(buffer: number): Buffer | undefined {
    return this.#buffers[buffer - 1];
  }

  set(buffer: number, value: Buffer): void {
    if (buffer >= 1 && buffer <= SOUND_BUFFERS) this.#buffers[buffer - 1] = value;
  }

  /** Each buffer whose sound is no longer playing is let go (the start of `PlaySoundHelper`). */
  releaseStopped(): void {
    for (let i = 0; i < SOUND_BUFFERS; i++) {
      if (this.#buffers[i]?.state === "stopped") this.#buffers[i] = { state: "free" };
    }
  }

  /** Every buffer let go (`StopSound (0)`). */
  releaseAll(): void {
    for (let i = 0; i < SOUND_BUFFERS; i++) this.#buffers[i] = { state: "free" };
  }
}

/** What the sound functions need from the worker. */
export interface SoundDeps {
  readonly buffers: SoundBuffers;
  /** Sends a sound command to the page. */
  post(sound: SoundCommand): void;
}

/**
 * Whether a file is a WAVE file as the multimedia reader MUSHclient uses
 * finds one: a RIFF chunk of form WAVE holding a `fmt ` chunk and then a
 * `data` chunk.
 */
export function isWave(data: Uint8Array): boolean {
  const tag = (at: number): string => String.fromCharCode(...data.subarray(at, at + 4));
  if (data.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 12;
  let format = false;
  while (at + 8 <= data.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") format = true;
    else if (id === "data") return format;
    at += 8 + size + (size & 1);
  }
  return false;
}

/**
 * The file `PlaySound` opens: forward slashes made backslashes, and a name
 * that is not a full path (a drive letter and colon, or a leading
 * backslash) taken from the `sounds` folder beside the program.
 */
export function soundPath(name: ByteString, program: ByteString): ByteString {
  const n = name.replaceAll("/", "\\");
  const full = /^[A-Za-z]:/.test(n) || n.startsWith("\\");
  return full ? n : `${program}sounds\\${n}`;
}

function read(storage: Storage | null, path: ByteString): Uint8Array | null {
  if (storage === null) return null;
  const r = storage.readFile(path);
  return r instanceof Uint8Array ? r : null;
}

/**
 * `PlaySoundFile` as `Sound` and a trigger's sound use it: Windows' player
 * given the name as it is (relative names from the current folder), any
 * format the page can decode. False when there is no such file.
 */
export function playSoundFile(deps: SoundDeps, storage: Storage | null, name: ByteString): boolean {
  const data = read(storage, name);
  if (data === null) return false;
  deps.post({
    op: "play",
    buffer: 0,
    file: bytes(name),
    data: data.slice(),
    loop: false,
    volume: 0,
    pan: 0,
  });
  return true;
}

/** CMUSHclientDoc::PlaySoundHelper for a file. */
function playSound(deps: SoundDeps, s: ScriptSession, a: readonly WorldArg[]): number {
  const b = deps.buffers;
  let buffer = toShort(num(a[0]));
  const name = str(a[1]);
  const loop = bool(a[2]);
  let volume = num(a[3]);
  let pan = num(a[4]);
  b.releaseStopped();
  if (volume > 0 || volume < -100) volume = 0;
  if (pan > 100 || pan < -100) pan = 0;
  if (buffer >= 1 && buffer <= SOUND_BUFFERS && name.length === 0) {
    const held = b.state(buffer);
    if (held === undefined || held.state === "free") return E.BadParameter;
    if (held.state !== "playing") return E.CannotPlaySound;
    held.loop = loop;
    deps.post({ op: "adjust", buffer, volume, pan, loop });
    return E.OK;
  }
  if (name.length < 2) return E.BadParameter;
  // Buffer 0: a free one among the first half, else buffer 1.
  if (buffer === 0) {
    for (let i = 1; i <= SOUND_BUFFERS / 2; i++) {
      if (b.state(i)?.state === "free") {
        buffer = i;
        break;
      }
    }
  }
  if (buffer === 0) buffer = 1;
  if (buffer < 1 || buffer > SOUND_BUFFERS) return E.BadParameter;
  const path = soundPath(name, s.dirs.program);
  if (path.length > MAX_NAME) return E.BadParameter;
  const data = read(s.storage, path);
  if (data === null) return E.FileNotFound;
  // The buffer is let go once the file is known to be there.
  if (b.state(buffer)?.state === "playing") deps.post({ op: "stop", buffer });
  b.set(buffer, { state: "free" });
  if (!isWave(data)) return E.CannotPlaySound;
  b.set(buffer, { state: "playing", loop });
  deps.post({ op: "play", buffer, file: bytes(name), data: data.slice(), loop, volume, pan });
  return E.OK;
}

/** The functions of `createSoundRegistry`, by the name a script sees. */
export const SOUND_FUNCTIONS: readonly string[] = [
  "PlaySound",
  "Sound",
  "StopSound",
  "GetSoundStatus",
  "PlaySoundMemory",
];

/** The sound functions, made for one session. */
export function createSoundRegistry(deps: SoundDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const b = deps.buffers;
  return {
    owner: "ui",
    functions: {
      "world.PlaySound": done((c, a) => playSound(deps, ctx(c).s, a)),
      "world.PlaySoundMemory": done((_c, a) => playSoundMemory(deps, a)),
      // CMUSHclientDoc::Sound: eNoNameSpecified for no name, eCannotPlaySound
      // when the file cannot be played. A plugin with OnPluginPlaySound plays
      // it instead (PlaySoundFile), and then it counts as played.
      "world.Sound": done((c, a) => {
        const name = str(a[0]);
        if (name === "") return E.NoNameSpecified;
        const { s } = ctx(c);
        if (s.core.playSoundByPlugin(name)) return E.OK;
        return playSoundFile(deps, s.storage, name) ? E.OK : E.CannotPlaySound;
      }),
      // CMUSHclientDoc::StopSound: 0 stops and lets go of every buffer.
      "world.StopSound": done((_c, a) => {
        const buffer = toShort(num(a[0]));
        if (buffer === 0) {
          b.releaseAll();
          deps.post({ op: "stop", buffer: 0 });
          return E.OK;
        }
        if (buffer < 1 || buffer > SOUND_BUFFERS) return E.BadParameter;
        if (b.state(buffer)?.state !== "free") deps.post({ op: "stop", buffer });
        b.set(buffer, { state: "free" });
        return E.OK;
      }),
      // CMUSHclientDoc::GetSoundStatus: -1 out of range, -2 free, 1 playing
      // (looping or not: DirectSound reports a looping buffer as playing
      // first), 0 stopped.
      "world.GetSoundStatus": done((_c, a) => {
        const buffer = toShort(num(a[0]));
        if (buffer < 1 || buffer > SOUND_BUFFERS) return -1;
        const held = b.state(buffer);
        if (held === undefined || held.state === "free") return -2;
        return held.state === "playing" ? 1 : 0;
      }),
    },
  };
}
