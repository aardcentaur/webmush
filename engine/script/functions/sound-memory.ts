// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `PlaySoundMemory (buffer, data, loop, volume, pan)`, Lua only
// (lua_methods.cpp): `PlaySoundHelper` (methods_sounds.cpp) given the bytes
// of a WAVE file instead of a file's name. It plays as `PlaySound` plays a
// file, in the same ten buffers and through the same path to the page; the
// page hears no file name. The string is taken whole, zero bytes included.
//
// What is skipped for a file is skipped here too: with data, a buffer
// number and no name never adjusts a playing sound, and there is no name to
// check. The chosen buffer is let go before the data is looked at (memory
// always opens), so data that is not a WAVE file stops whatever played
// there and gives 30004.

import type { WorldArg } from "../../api/world.ts";
import { argText, bytes } from "../bytes.ts";
import { bool, E, num, toShort } from "./common.ts";
import { isWave, SOUND_BUFFERS, type SoundDeps } from "./sounds.ts";

function dataOf(v: WorldArg): Uint8Array {
  if (v instanceof Uint8Array) return v.slice();
  return bytes(argText(v));
}

/** CMUSHclientDoc::PlaySoundHelper with a memory buffer. */
export function playSoundMemory(deps: SoundDeps, a: readonly WorldArg[]): number {
  const b = deps.buffers;
  let buffer = toShort(num(a[0]));
  const data = dataOf(a[1]);
  const loop = bool(a[2]);
  let volume = num(a[3]);
  let pan = num(a[4]);
  b.releaseStopped();
  if (volume > 0 || volume < -100) volume = 0;
  if (pan > 100 || pan < -100) pan = 0;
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
  if (b.state(buffer)?.state === "playing") deps.post({ op: "stop", buffer });
  b.set(buffer, { state: "free" });
  if (!isWave(data)) return E.CannotPlaySound;
  b.set(buffer, { state: "playing", loop });
  deps.post({ op: "play", buffer, file: new Uint8Array(0), data, loop, volume, pan });
  return E.OK;
}
