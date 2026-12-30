// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The store's state as the page shows it: how full it is, and whether the
// browser agreed to keep it.

import type { MessageBase } from "./envelope.ts";

/**
 * How full the store is, against the browser's quota for the site:
 *
 * - `ok`: below `STORAGE_LOW_FRACTION` of the quota, or the browser gives no
 *   quota and no write has failed for want of room;
 * - `low`: at or above `STORAGE_LOW_FRACTION` of the quota;
 * - `full`: at or above `STORAGE_FULL_FRACTION` of the quota, or a write has
 *   failed because the quota was reached (scripts then see "No space left on
 *   device" and SQLite "database or disk is full");
 * - `stopped`: the file worker that holds the store's files no longer
 *   answers, so nothing can be read or written until the page is loaded
 *   again. `used` is then 0 and `quota` null.
 */
export type StorageLevel = "ok" | "low" | "full" | "stopped";

/** The share of the quota in use at which the level becomes `low`. */
export const STORAGE_LOW_FRACTION = 0.8;
/** The share of the quota in use at which the level becomes `full`. */
export const STORAGE_FULL_FRACTION = 0.95;

/**
 * Engine to page: the store's level changed. Sent only when the level
 * changes (never for the first `ok`); `used` and `quota` are the browser's
 * figures for the whole site in bytes when it gives them (`quota` null when
 * it does not, `used` then the store's own count).
 */
export interface StorageSpaceMessage extends MessageBase<"storageSpace"> {
  readonly used: number;
  readonly quota: number | null;
  readonly level: StorageLevel;
}

/**
 * Engine to page, once, after `ready`: the store is on the browser's private
 * file system and the browser has not agreed to keep it, so it may be
 * cleared when space runs short. Only a page can ask the browser
 * (`navigator.storage.persist()`, which some browsers grant only from a
 * click), so the engine asks the page; the page answers `persistenceResult`.
 */
export type RequestPersistenceMessage = MessageBase<"requestPersistence">;

/**
 * Page to engine: what the browser answered when the page asked it to keep
 * the site's data. The engine records it and reports it in `storageUsage`.
 */
export interface PersistenceResultMessage extends MessageBase<"persistenceResult"> {
  readonly granted: boolean;
}
