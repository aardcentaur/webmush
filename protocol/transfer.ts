// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which buffers of a message may be handed over instead of copied:
// large byte arrays are handed over, not copied.
//
// Handing a buffer over (`postMessage(message, transferables(message))`)
// empties it on the sending side. So only fields the sender has made for this
// message alone are listed, and only the large ones:
//
// | Message               | Field                   | Why large                                  |
// |-----------------------|-------------------------|--------------------------------------------|
// | surface `pixels`      | `rgba`                  | a map is about 2 MB, a copy the page owns  |
// | reply `exportZip`     | `result.zip`            | a whole folder                             |
// | reply `exportEverything` | `result.zip`         | every file of the store                    |
// | reply `readFile`      | `result.data`           | downloads                                  |
// | sound `play`          | `sound.data`            | a sound file, read for this message        |
// | reply `exportFile`    | `result.data`           | a download                                 |
// | request `importZip`   | `request.zip`           | a whole folder                             |
// | request `importFiles` | `request.files[].data`  | any number of files                        |
// | `fontFile` `file`     | `answer.data`           | a font file, read for this message         |
// | `notepad` text        | `changes[].text`        | a notepad may hold megabytes; made to send |
// | `notepadAction` edit  | `action.text`           | a paste may be large; encoded to send      |
// | `sendToWorld` start   | `action.text`           | a file or paste for the MUD; read to send  |
// | `threadStart`         | `code`, `args`          | a thread's code and arguments; made to send |
//
// Everything else is copied. An output image's file is copied: the engine
// keeps it, to send again when the page needs it. `planImport` carries the same files as the
// `importFiles` that follows it and is copied on purpose: the page keeps
// its files until the player has chosen what to replace. Line text is not listed: each line
// is small, and the engine keeps its own copy for scripts, so handing it over
// would empty the engine's buffer. Shared memory (`start`) is shared, never
// handed over. The sender must not keep using a listed buffer; a sender that
// built the array as a view of memory it keeps (the VM's memory, say) must
// copy it first.

import type { EngineToPage, PageToEngine } from "./messages.ts";

/**
 * The buffers to hand over with a message: pass the result as
 * `postMessage`'s transfer list. Each buffer appears once. Shared buffers are
 * never listed.
 */
export function transferables(message: EngineToPage | PageToEngine): ArrayBuffer[] {
  const arrays: Uint8Array[] = [];
  switch (message.kind) {
    case "surface":
      if (message.change.op === "pixels") arrays.push(message.change.rgba);
      break;
    case "sound":
      if (message.sound.op === "play") arrays.push(message.sound.data);
      break;
    case "reply":
      if (message.outcome === "ok") {
        if (message.op === "exportZip") arrays.push(message.result.zip);
        if (message.op === "exportEverything") arrays.push(message.result.zip);
        if (message.op === "readFile") arrays.push(message.result.data);
        if (message.op === "exportFile") arrays.push(message.result.data);
      }
      break;
    case "fontFile":
      if (message.answer.kind === "file") arrays.push(message.answer.data);
      break;
    case "notepad":
      for (const c of message.changes) {
        if (c.op === "create" || c.op === "append" || c.op === "replace") arrays.push(c.text);
      }
      break;
    case "notepadAction":
      if (message.action.op === "edit") arrays.push(message.action.text);
      break;
    case "sendToWorld":
      if (message.action.op === "start") arrays.push(message.action.text);
      break;
    case "threadStart":
      arrays.push(message.code, message.args);
      break;
    case "request":
      if (message.request.op === "importZip") arrays.push(message.request.zip);
      if (message.request.op === "importFiles") {
        for (const file of message.request.files) arrays.push(file.data);
      }
      break;
    default:
      break;
  }
  const out: ArrayBuffer[] = [];
  for (const array of arrays) {
    const buffer = array.buffer;
    if (buffer instanceof ArrayBuffer && !out.includes(buffer)) out.push(buffer);
  }
  return out;
}
