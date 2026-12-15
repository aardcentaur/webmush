// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The `GetInfo` selectors answered from what the engine itself knows
// (methods_info.cpp): the session's counts and flags the core keeps, when
// this copy was built, and the version and build of the SQLite library in
// the VM module, asked of the library itself. Facts a browser does not
// have (the PC's name and network address, Windows' service pack and code
// pages) are answered as a plain Windows machine with nothing to report
// answers, so that plugins carry on.

import type { OwnerId } from "../../api/model.ts";
import type { SqliteCalls } from "../../api/vm.ts";
import type { WorldContext, WorldReturn } from "../../api/world.ts";
import { bytes, text } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import { lstr, raise } from "./common.ts";

/** The selectors `engineInfo` answers. */
export const ENGINE_SELECTORS: readonly number[] = [
  55, 61, 62, 63, 73, 75, 77, 83, 102, 104, 105, 108, 110, 111, 112, 118, 122, 202, 204, 205, 209,
  210, 211, 223, 225, 228, 229, 231, 233, 234, 289, 297, 298, 299, 300,
];

/**
 * The MUD's address as MUSHclient gives it before it has looked one up
 * (`inet_ntoa` of a zeroed address): what a script is given while the proxy
 * has told no address. Scripts expect an address here, never a name.
 */
export const MUD_ADDRESS = "0.0.0.0";

/** `GetInfo (61)`: the address the proxy told for the latest connection, else 0.0.0.0. */
export function mudAddressText(told: string | null): string {
  return told ?? MUD_ADDRESS;
}

/**
 * `GetInfo (228)`: the address as a number, as MUSHclient gives `ntohl` of
 * its IPv4 address in a signed 32-bit long (so an address from 128.0.0.0 up
 * is negative); 0 while none is told, and for an IPv6 address, which has no
 * 32-bit form.
 */
export function mudAddressNumber(told: string | null): number {
  const parts = told?.split(".");
  if (parts?.length !== 4) return 0;
  return parts.reduce((n, p) => (n << 8) | (Number(p) & 255), 0) | 0;
}

/** `GetInfo (n)` for a selector of `ENGINE_SELECTORS`; undefined for any other, and for 73 while the build time is not known (the caller then raises). */
export function engineInfo(
  c: WorldContext,
  s: ScriptSession,
  owner: OwnerId,
  n: number,
): WorldReturn | undefined {
  const model = s.core.model;
  const mine = model.owner(owner) ?? model;
  const f = s.core.facts;
  switch (n) {
    // `GetTitle`: the document's own title. MUSHclient's `SetTitle` (the
    // world function) replaces the document's, so nothing ever sets it and
    // it is always empty; the window's title is `GetInfo (88)`.
    case 55:
      return lstr("");
    // The MUD's address (61 as text, 228 as a number): the one WebMUSH's
    // proxy told for the latest connection, kept after it closes as
    // MUSHclient keeps the address it looked up, and zero, as MUSHclient
    // answers before it has looked one up, while none is told. The SOCKS
    // proxy's (62, 229): WebMUSH has none, so always zero.
    case 61:
      return lstr(mudAddressText(f.mudAddress));
    case 228:
      return mudAddressNumber(f.mudAddress);
    case 62:
      return lstr(MUD_ADDRESS);
    case 229:
      return 0;
    // `gethostname`: a page cannot know the PC's name; every machine
    // answers to this one.
    case 63:
      return lstr("localhost");
    // A copy that does not say when it was built (no build.json beside the
    // page) has nothing true to answer: the selector raises as one not built.
    case 73: {
      const built = compilationDate();
      return built === null ? undefined : lstr(built);
    }
    case 75:
      return lstr(f.lastSubnegotiation);
    // Windows' service pack (`szCSDVersion`): Windows 10 and later have none.
    case 77:
      return lstr("");
    case 83:
    case 298:
    case 122: {
      const sqlite = sqliteFacts(c.host.sqlite);
      if (sqlite === null) return raise(`selector ${n} of GetInfo: SQLite could not be asked`);
      return n === 83 ? lstr(sqlite.version) : n === 298 ? sqlite.versionNumber : sqlite.threadSafe;
    }
    case 102:
      return f.debugPackets;
    // MXP and Pueblo are not built, so never active, with no errors, tags,
    // entities or custom elements.
    case 104:
    case 105:
      return false;
    case 209:
    case 210:
    case 211:
    case 225:
      return 0;
    case 108:
      return f.disconnectOk;
    // The "script file changed: reload?" question is never asked.
    case 110:
      return false;
    case 111:
      return model.modified;
    // The built-in mapper: whether it is on, and how many items it holds.
    case 112:
      return s.core.mapper.enabled;
    case 223:
      return s.core.mapper.items.length;
    case 118:
      return model.variablesChanged;
    case 202:
      return f.unseenLines;
    case 204:
      return f.packetsReceived;
    case 205:
      return f.packetsSent;
    case 231: {
      const at = f.logPosition;
      return at === null ? raise("selector 231 of GetInfo: the log file's size is not known") : at;
    }
    // Seconds spent matching the current owner's triggers (233) and aliases
    // (234), by the high-resolution clock.
    case 233:
      return mine.triggers.ordered().reduce((t, i) => t + i.matchTime, 0) / 1000;
    case 234:
      return mine.aliases.ordered().reduce((t, i) => t + i.matchTime, 0) / 1000;
    case 289:
      return f.lastGoAheadLine;
    // The high-resolution counter's ticks per second: the clock WebMUSH reads
    // (`GetInfo (232)`) counts milliseconds.
    case 297:
      return 1000;
    // Windows' code pages: WebMUSH shows bytes that are not UTF-8 as
    // Windows-1252, the ANSI code page of English Windows, whose OEM code
    // page is 437 (WebMUSH has no console to use it).
    case 299:
      return 1252;
    case 300:
      return 437;
  }
  return undefined;
}

// ------------------------------------------------------------------ the build

/** When this copy of WebMUSH was built, ms since 1970; null when not known. */
let builtAt: number | null = null;

/**
 * Records when this copy was built, from the text of the `build.json` the
 * build writes beside the page (its `built`, an ISO 8601 time). Text that
 * holds no such time leaves it unknown.
 */
export function setBuildFacts(json: string | null): void {
  builtAt = null;
  if (json === null) return;
  try {
    const facts = JSON.parse(json) as unknown;
    const built =
      typeof facts === "object" && facts !== null
        ? (facts as Record<string, unknown>)["built"]
        : undefined;
    if (typeof built !== "string") return;
    const ms = Date.parse(built);
    if (!Number.isNaN(ms)) builtAt = ms;
  } catch {
    // not JSON: unknown
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * `GetInfo (73)`: the build's date and time as the C compiler's `__DATE__`
 * and `__TIME__` give them ("Nov  9 2026 05:22:06": the day padded with a
 * space), in UTC, as the build records it; null when not known.
 */
export function compilationDate(): string | null {
  if (builtAt === null) return null;
  const d = new Date(builtAt);
  const two = (n: number) => String(n).padStart(2, "0");
  return (
    `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} ` +
    `${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:` +
    `${two(d.getUTCSeconds())}`
  );
}

// ------------------------------------------------------------------ SQLite

/** What `GetInfo` 83, 298 and 122 report of the SQLite library. */
export interface SqliteFacts {
  /** `sqlite3_libversion`. */
  readonly version: string;
  /** `sqlite3_libversion_number`: major × 1000000 + minor × 1000 + patch. */
  readonly versionNumber: number;
  /** `sqlite3_threadsafe() != 0`: the library was built with `THREADSAFE` other than 0. */
  readonly threadSafe: boolean;
}

const SQLITE_OK = 0;
const SQLITE_ROW = 100;
/** `SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_MEMORY`. */
const OPEN_MEMORY = 0x02 | 0x04 | 0x80;

const known = new WeakMap<SqliteCalls, SqliteFacts>();

/** Each row's first column of `sql` on `db`, as text. */
function column(sqlite: SqliteCalls, db: number, sql: string): string[] {
  const p = sqlite.prepare(db, bytes(sql));
  if (p.rc !== SQLITE_OK || p.stmt === 0) return [];
  const out: string[] = [];
  try {
    while (sqlite.step(p.stmt) === SQLITE_ROW) {
      const v = sqlite.columnText(p.stmt, 0);
      if (v !== null) out.push(text(v));
    }
  } finally {
    sqlite.finalize(p.stmt);
  }
  return out;
}

/**
 * The library's version and build, asked of it through an in-memory
 * database: `sqlite_version()` (the same text as `sqlite3_libversion`), the
 * number made from it as SQLite makes `SQLITE_VERSION_NUMBER`, and
 * `THREADSAFE` from its compile options (what `sqlite3_threadsafe` returns).
 * Asked once per VM. Null if the library cannot be asked.
 */
export function sqliteFacts(sqlite: SqliteCalls): SqliteFacts | null {
  const had = known.get(sqlite);
  if (had !== undefined) return had;
  const opened = sqlite.open(bytes(":memory:"), OPEN_MEMORY);
  try {
    if (opened.rc !== SQLITE_OK) return null;
    const version = column(sqlite, opened.db, "SELECT sqlite_version()")[0];
    if (version === undefined) return null;
    const [major = 0, minor = 0, patch = 0] = version.split(".").map((p) => Number(p) || 0);
    const options = column(sqlite, opened.db, "PRAGMA compile_options");
    const safe = options.find((o) => o.startsWith("THREADSAFE="));
    const facts: SqliteFacts = {
      version,
      versionNumber: major * 1000000 + minor * 1000 + patch,
      // Without the option listed the library's default, 1, was built in.
      threadSafe: safe === undefined ? true : safe !== "THREADSAFE=0",
    };
    known.set(sqlite, facts);
    return facts;
  } finally {
    if (opened.db !== 0) sqlite.close(opened.db);
  }
}
