// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Starting the store. The engine's start-up file calls
// `startStorage`; nothing else in the engine creates a store.
//
//   backend "browser"  the private file system. Where the browser lacks it,
//                      memory, with `persistent: false` and the reason, so the
//                      page can say all session that nothing will be saved.
//                      Open in another tab (or a file of it kept by another
//                      holder for the whole wait): refused, never memory.
//                      Where the browser would not give a handle on every
//                      file now, for want of places or for any other
//                      reason, the store is opened for export only
//                      (export-only.ts); so too where every file was held
//                      but the store could not finish opening (a header it
//                      could not read, a repair or a new spare file it
//                      could not write). Written by a
//                      newer WebMUSH: failed, nothing touched. Failed
//                      otherwise only where the files cannot be read (the
//                      folder cannot be listed, or the copy-out cannot open
//                      either), with the browser's words.
//   backend "memory"   memory only (tests, and a session the player chose).

import type { StartStorage, StorageStartOptions, StorageStartResult } from "../api/storage.ts";
import { HandleShortage, NEWER_STORE_SENTENCE, NewerStore, thrownDetail } from "./errors.ts";
import { ExportOnlyStore } from "./export-only.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  browserEnvironment,
  openOpfsBackend,
  type OpfsEnvironment,
  type OpfsOptions,
  StoreInUseError,
} from "./opfs-backend.ts";
import { type RemoteOptions, remoteFiles } from "./remote-files.ts";
import { Store, type StoreOptions } from "./store.ts";

/** What tests (and the engine, if it must) can change. */
export interface StartDependencies {
  /** The browser; `browserEnvironment()` when absent; null for "not available". */
  readonly opfs?: OpfsEnvironment | null;
  readonly opfsOptions?: OpfsOptions;
  readonly store?: StoreOptions;
  /** The memory backend to use (a test's, to look at it afterwards). */
  readonly memory?: MemoryBackend;
}

/** How many free backend files to keep between sessions when no spare files are made ahead. */
export const FREE_KEPT = 16;

/**
 * The options that make `startStorage` use a file worker. Files are reached
 * through `block`, with no limit on open files and no spare files made ahead.
 * `local` is the engine worker's own browser, for the lock and the estimate.
 */
export function throughFileWorker(
  block: SharedArrayBuffer,
  local: Pick<OpfsEnvironment, "locks" | "estimate" | "persisted" | "browser">,
  options: RemoteOptions,
): StartDependencies {
  return {
    opfs: remoteFiles(block, local, options).env,
    opfsOptions: { unlimited: true },
    store: { poolTarget: 0, maxSpare: FREE_KEPT },
  };
}

/** The browser's exception, its name and what the backend was doing. */
function message(err: unknown): string {
  return thrownDetail(err);
}

/** The same, without the full stop at its end, to go inside a sentence. */
function plain(err: unknown): string {
  return message(err).replace(/[.\s]+$/, "");
}

export async function startStorage(
  options: StorageStartOptions,
  deps: StartDependencies = {},
): Promise<StorageStartResult> {
  const storeOptions: StoreOptions = {
    ...deps.store,
    ...(options.onNoSpace === undefined ? {} : { onNoSpace: options.onNoSpace }),
    ...(options.onWrite === undefined ? {} : { onWrite: options.onWrite }),
    ...(options.onLimit === undefined ? {} : { onLimit: options.onLimit }),
  };
  const onMemory = async (reason: string | null): Promise<StorageStartResult> => {
    const store = await Store.open(
      deps.memory ?? new MemoryBackend(),
      options.bundle,
      storeOptions,
    );
    return {
      kind: "started",
      storage: store,
      persistent: false,
      notPersistentReason: reason,
      evictionProtected: null,
      repairs: store.repairs,
    };
  };
  if (options.backend === "memory") return await onMemory(null);

  const env = deps.opfs !== undefined ? deps.opfs : browserEnvironment();
  if (env === null) {
    return await onMemory("this browser does not offer the private file system to this page");
  }
  let backend;
  try {
    backend = await openOpfsBackend(env, deps.opfsOptions);
  } catch (err) {
    if (err instanceof StoreInUseError) return { kind: "refused", message: err.message };
    return await onMemory(`the private file system could not be opened: ${message(err)}`);
  }
  let store: Store;
  try {
    store = await Store.open(backend, options.bundle, storeOptions);
  } catch (err) {
    if (err instanceof HandleShortage) {
      try {
        return { kind: "exportOnly", storage: await ExportOnlyStore.open(err.reader) };
      } catch (e) {
        await err.reader.close();
        if (e instanceof NewerStore) return { kind: "failed", message: NEWER_STORE_SENTENCE };
        return {
          kind: "failed",
          message: `The browser's storage would not open: ${message(e).replace(/[.\s]+$/, "")}.`,
        };
      }
    }
    if (err instanceof NewerStore) {
      // the browser backend has let go of everything and writes nothing more
      await backend.close();
      return { kind: "failed", message: NEWER_STORE_SENTENCE };
    }
    // another holder kept one of the store's files: the backend has let go
    // of everything, as for a store open in another tab
    if (err instanceof StoreInUseError) return { kind: "refused", message: err.message };
    // Every file was held but the store could not finish opening (a repair
    // it could not write, a new spare file it could not make): the files
    // can still be read, so the backend lets go of every handle and the
    // store is opened only to be copied out, nothing more written. A repair
    // written before the error is one header or one cut, which the next
    // start makes again.
    const reader = backend.readerAfterFailure();
    if (reader !== null) {
      try {
        return { kind: "exportOnly", storage: await ExportOnlyStore.open(reader) };
      } catch (e) {
        await reader.close();
        if (e instanceof NewerStore) return { kind: "failed", message: NEWER_STORE_SENTENCE };
        return {
          kind: "failed",
          message:
            `The browser's storage would not open: ${plain(err)}; opening it only to ` +
            `copy out failed too: ${plain(e)}.`,
        };
      }
    }
    await backend.close();
    return { kind: "failed", message: `The browser's storage would not open: ${plain(err)}.` };
  }
  let evictionProtected: boolean | null = null;
  try {
    evictionProtected = await env.persisted();
  } catch {
    evictionProtected = null;
  }
  return {
    kind: "started",
    storage: store,
    persistent: true,
    notPersistentReason: null,
    evictionProtected,
    repairs: store.repairs,
  };
}

// The start function type of engine/api/storage.ts, checked here.
const _check: StartStorage = startStorage;
void _check;
