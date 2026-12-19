// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The storage measurement's worker entry (measure.ts in a worker, where the
// private file system's synchronous handles exist). The storage measurement
// page starts it as a module worker and sends one message, `{ kind:
// "start" }`; it answers with `progress` messages and then one `done` with
// the figures, or `failed` with what was thrown. Nothing else starts it.
//
// The same file is also the second worker the page starts, when the
// measurement asks, to learn whether another worker's handles count
// against the same limit: sent
// `{ kind: "hold", folder, count }`, it opens up to `count` new files in that
// folder and answers `{ kind: "held", held }`; sent `{ kind: "release" }`, it
// closes them and answers `{ kind: "released" }`.
//
// And the workers of the facts that need a worker ended and a new one
// started (limit-workers.ts), each in a worker of its own, with a limit
// imposed where `imposed` is a number: `{ kind: "refuse-and-end", folder,
// imposed }` answers `{ kind: "ended-facts", facts }` and keeps its handles
// open until the page ends it; `{ kind: "try-in-new", folder, imposed,
// atMs }` answers `{ kind: "new-facts", facts }`; `{ kind: "remove-folder",
// folder }` removes the scratch folder and answers `{ kind: "removed",
// error }`.

import {
  browserEnvironment,
  type DirectoryLike,
  type OpfsEnvironment,
  type SyncHandleLike,
} from "../../engine/storage/opfs-backend.ts";
import { measureStorage, removeFolder, type ScratchDirectory } from "./measure.ts";
import { limitHandles, SAFARI_MEASURED } from "../../engine/storage/handle-limit.ts";
import { refuseAndEnd, tryInNewWorker } from "./limit-workers.ts";
import type { HandleHelper } from "../../engine/storage/limit-facts.ts";
import { thrownDetail } from "../../engine/storage/errors.ts";

interface Scope {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (e: MessageEvent) => void): void;
}

const scope = globalThis as unknown as Scope;
let started = false;
const holding: SyncHandleLike[] = [];

/**
 * A second worker of the page, holding handles. A worker cannot be relied
 * on to start a worker of its own, so the page starts it: this worker asks
 * with `{ kind: "helper-hold", folder, count }` and `{ kind:
 * "helper-release" }`, and the page answers `{ kind: "helper-held", held,
 * error? }` and `{ kind: "helper-released" }`.
 */
const helper: HandleHelper = async (folder, count) => {
  const next = (kind: string) =>
    new Promise<{ held?: number; error?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the page did not answer ${kind}`)), 20000);
      const listener = (e: MessageEvent) => {
        const m = e.data as { kind?: string; held?: number; error?: string };
        if (m.kind !== kind) return;
        clearTimeout(timer);
        scope.removeEventListener("message", listener);
        resolve(m);
      };
      scope.addEventListener("message", listener);
    });
  const held = next("helper-held");
  scope.postMessage({ kind: "helper-hold", folder: [...folder], count });
  const answer = await held;
  if (answer.error !== undefined) throw new Error(answer.error);
  return {
    held: answer.held ?? 0,
    release: async () => {
      const done = next("helper-released");
      scope.postMessage({ kind: "helper-release" });
      await done;
    },
  };
};

async function hold(folder: readonly string[], count: number): Promise<number> {
  const env = browserEnvironment();
  if (env === null) return 0;
  let dir: DirectoryLike = await env.root();
  for (const name of folder) dir = await dir.getDirectoryHandle(name, { create: true });
  for (let i = 0; i < count; i++) {
    try {
      const fh = await dir.getFileHandle(`w${i}`, { create: true });
      holding.push(await fh.createSyncAccessHandle());
    } catch {
      break;
    }
  }
  return holding.length;
}

/** The folder `path` from the root, made where missing; null where there is no private file system. */
async function folderAt(path: readonly string[], imposed: unknown): Promise<DirectoryLike | null> {
  const real = browserEnvironment();
  if (real === null) return null;
  const env: OpfsEnvironment =
    typeof imposed === "number" ? limitHandles(real, imposed, SAFARI_MEASURED) : real;
  let dir: DirectoryLike = await env.root();
  for (const name of path) dir = await dir.getDirectoryHandle(name, { create: true });
  return dir;
}

const began = performance.now();
const keptOpen: SyncHandleLike[] = [];

/** The facts that need a worker ended and a new one started (see the file's head). */
function crossWorker(m: Record<string, unknown>): boolean {
  const folder = Array.isArray(m["folder"]) ? (m["folder"] as string[]) : null;
  if (folder === null) return false;
  if (m["kind"] === "refuse-and-end") {
    void folderAt(folder, m["imposed"])
      .then(async (dir) => {
        if (dir === null) throw new Error("no private file system with synchronous handles");
        const r = await refuseAndEnd(dir, { victims: 4, maxHandles: 5000 });
        keptOpen.push(...r.held);
        scope.postMessage({ kind: "ended-facts", facts: r.facts });
      })
      .catch((err: unknown) => scope.postMessage({ kind: "failed", message: thrownDetail(err) }));
    return true;
  }
  if (m["kind"] === "try-in-new") {
    const atMs = Array.isArray(m["atMs"]) ? (m["atMs"] as number[]) : [0, 1000, 5000, 20000];
    void folderAt(folder, m["imposed"])
      .then(async (dir) => {
        if (dir === null) throw new Error("no private file system with synchronous handles");
        const facts = await tryInNewWorker(dir, { atMs, now: () => performance.now() - began });
        scope.postMessage({ kind: "new-facts", facts });
      })
      .catch((err: unknown) => scope.postMessage({ kind: "failed", message: thrownDetail(err) }));
    return true;
  }
  if (m["kind"] === "remove-folder") {
    void (async () => {
      const env = browserEnvironment();
      if (env === null) return null;
      let parent = (await env.root()) as ScratchDirectory;
      for (const name of folder.slice(0, -1)) {
        parent = (await parent.getDirectoryHandle(name, { create: false })) as ScratchDirectory;
      }
      await removeFolder(parent, folder.at(-1)!);
      return null;
    })().then(
      () => scope.postMessage({ kind: "removed", error: null }),
      (err: unknown) => scope.postMessage({ kind: "removed", error: thrownDetail(err) }),
    );
    return true;
  }
  return false;
}

scope.addEventListener("message", (e: MessageEvent) => {
  const m = e.data as { kind?: unknown; folder?: unknown; count?: unknown };
  if (typeof m === "object" && m !== null && crossWorker(m as Record<string, unknown>)) return;
  if (m?.kind === "hold" && Array.isArray(m.folder) && typeof m.count === "number") {
    void hold(m.folder as string[], m.count).then(
      (held) => scope.postMessage({ kind: "held", held }),
      () => scope.postMessage({ kind: "held", held: holding.length }),
    );
    return;
  }
  if (m?.kind === "release") {
    for (const h of holding.splice(0)) h.close();
    scope.postMessage({ kind: "released" });
    return;
  }
  if (m?.kind !== "start" || started) return;
  started = true;
  const env = browserEnvironment();
  if (env === null) {
    scope.postMessage({
      kind: "failed",
      message: "this browser offers no private file system with synchronous handles to a worker",
    });
    return;
  }
  const origin = (globalThis as { location?: { origin?: unknown } }).location?.origin;
  measureStorage(env, {
    progress: (text) => scope.postMessage({ kind: "progress", text }),
    helper,
    ...(typeof origin === "string" ? { origin } : {}),
  }).then(
    (figures) => scope.postMessage({ kind: "done", figures }),
    (err: unknown) => scope.postMessage({ kind: "failed", message: thrownDetail(err) }),
  );
});
