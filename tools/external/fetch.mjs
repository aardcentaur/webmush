#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Fetches the source code of other projects that the build reads into one
// folder that git ignores, each at a pinned version, and checks what is
// already there. This is the only place in the repository that downloads.
//
//   node tools/external/fetch.mjs [--check] [--no-sources-check] [<list> [<folder>]]
//
//   <list>      the list of sources (default ./external.json)
//   <folder>    where they go, one folder per entry (default ./external)
//   --check     fetch nothing and change nothing: say for each entry whether it
//               is present, absent or wrong, and exit 1 if any is absent or wrong
//   --no-sources-check
//               skip the check of vm/sources.sha256 described below
//
// The list is JSON: an object with one key, "sources", an array of entries.
// Every entry has a "name" (a plain folder name: no path separator, not "."
// or "..", not starting with "."), and is one of three kinds:
//
//   {"name": "...", "git": "https://...", "commit": "<40 or 64 hex digits>"}
//       a git checkout of that one commit, detached, in <folder>/<name>
//   {"name": "...", "files": [{"url": "https://...", "to": "<file name>",
//                              "sha256": "<64 hex digits>"}, ...]}
//       single files, each downloaded from its url to <folder>/<name>/<to>
//   {"name": "...", "archive": "https://....tar.gz", "sha256": "<64 hex digits>"}
//       a gzipped tar file with one folder at its top, unpacked with `tar` into
//       <folder>/<name> (that top folder's contents); the archive's SHA-256 is
//       recorded in <folder>/<name>/.archive-sha256
//
// No other keys are allowed anywhere; the list is checked in full before
// anything else happens and every error names its entry.
//
// For each entry, one line is printed:
//
//   present   a git entry is present when <folder>/<name> is the top of a git
//             checkout whose HEAD is exactly the listed commit and which has no
//             uncommitted changes and no untracked files; a files entry is
//             present when each file exists with the listed SHA-256; an archive
//             entry is present when its recorded SHA-256 is the listed one.
//             Nothing is done.
//   absent    <folder>/<name> does not exist. It is fetched into a temporary
//             folder inside <folder> (named .fetch-<name>-<random>, holding a
//             marker file), verified there, then renamed into place. A git
//             entry fetches that one commit (git fetch --depth 1 origin
//             <commit>), or everything if the server refuses a fetch by commit,
//             checks it out detached and confirms HEAD; a files or archive
//             entry checks every download's SHA-256 before anything is moved.
//   wrong     anything else: another commit, local changes, a file missing or
//             with another hash, or something at the path that is not what the
//             entry describes. Every entry is examined before anything is
//             fetched, and if any is wrong the script stops with exit status 1
//             having changed nothing. Nothing already there is ever deleted,
//             overwritten or reset.
//
// A failed fetch removes its temporary folder; an interrupted one may leave
// it behind, and the next run that fetches removes it, but only a folder with
// that name pattern and this script's marker file in it.
//
// When every entry is present and the list is the repository's own
// external.json, every line of vm/sources.sha256 whose path is under external/
// is checked against the file in <folder> (the build's own pinned checksums of
// what it reads), and the script reports how many match and names any that do
// not. --no-sources-check skips this; another list skips it anyway.
//
// Exit status: 0 when everything is present (and matches), 1 otherwise, 2 for
// a usage error.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const OWN_LIST = path.join(REPO_ROOT, "external.json");
export const SOURCES_SHA256 = path.join(REPO_ROOT, "vm/sources.sha256");

const TEMP_PREFIX = ".fetch-";
const MARKER = ".made-by-tools-external-fetch";
const MARKER_TEXT = "a temporary folder of tools/external/fetch.mjs\n";

const HEX40_OR_64 = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** @param {unknown} v */
function isObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** @param {unknown} v */
function plainName(v) {
  return (
    typeof v === "string" && v !== "" && !/[/\\]/.test(v) && !v.startsWith(".") && !v.includes("\0")
  );
}

/**
 * Checks keys: every one of `required` present, nothing else.
 * @param {Record<string, unknown>} obj
 * @param {string[]} required
 * @param {string} where
 * @param {string[]} errors
 */
function keys(obj, required, where, errors) {
  for (const k of Object.keys(obj)) {
    if (!required.includes(k)) errors.push(`${where}: unknown key "${k}"`);
  }
  for (const k of required) {
    if (!(k in obj)) errors.push(`${where}: missing key "${k}"`);
  }
}

/**
 * @typedef {{ name: string, git: string, commit: string }} GitEntry
 * @typedef {{ url: string, to: string, sha256: string }} FileItem
 * @typedef {{ name: string, files: FileItem[] }} FilesEntry
 * @typedef {{ name: string, archive: string, sha256: string }} ArchiveEntry
 * @typedef {GitEntry | FilesEntry | ArchiveEntry} Entry
 */

/** The file in an unpacked archive's folder that records the archive's SHA-256. */
export const ARCHIVE_RECORD = ".archive-sha256";

/** The kind of an entry. @param {Entry} e */
const kindOf = (e) => ("git" in e ? "git" : "files" in e ? "files" : "archive");

/**
 * Validates a parsed list. Returns the entries, or throws an Error whose
 * message lists every problem found.
 * @param {unknown} list
 * @param {{ allowLocalGit?: boolean }} [opts] allowLocalGit lets a git source
 *   be a local path instead of an https:// URL (for the tests only)
 * @returns {Entry[]}
 */
export function validateList(list, opts = {}) {
  /** @type {string[]} */
  const errors = [];
  if (!isObject(list)) throw new Error("the list is not a JSON object");
  const top = /** @type {Record<string, unknown>} */ (list);
  keys(top, ["sources"], "the list", errors);
  const sources = top["sources"];
  if (!Array.isArray(sources)) {
    if ("sources" in top) errors.push(`the list: "sources" is not an array`);
    throw new Error(errors.join("\n"));
  }
  const names = new Set();
  sources.forEach((e, i) => {
    if (!isObject(e)) {
      errors.push(`entry ${i + 1}: not an object`);
      return;
    }
    const entry = /** @type {Record<string, unknown>} */ (e);
    const where =
      typeof entry["name"] === "string" && entry["name"] !== ""
        ? `entry ${i + 1} ("${entry["name"]}")`
        : `entry ${i + 1}`;
    const isGit = "git" in entry || "commit" in entry;
    const isFiles = "files" in entry;
    const isArchive = "archive" in entry;
    if ([isGit, isFiles, isArchive].filter(Boolean).length > 1) {
      errors.push(
        `${where}: has more than one of "git", "files" and "archive"; an entry is one kind`,
      );
      return;
    }
    if (!isGit && !isFiles && !isArchive) {
      errors.push(`${where}: has none of "git", "files" and "archive"`);
    }
    keys(
      entry,
      isFiles
        ? ["name", "files"]
        : isArchive
          ? ["name", "archive", "sha256"]
          : ["name", "git", "commit"],
      where,
      errors,
    );
    if ("name" in entry) {
      if (!plainName(entry["name"])) {
        errors.push(
          `${where}: "name" must be a plain folder name (no path separator, not starting with ".")`,
        );
      } else if (names.has(entry["name"])) {
        errors.push(`${where}: the name is used twice`);
      } else names.add(entry["name"]);
    }
    if (isGit) {
      const url = entry["git"];
      if ("git" in entry) {
        const local =
          opts.allowLocalGit === true && typeof url === "string" && path.isAbsolute(url);
        if (typeof url !== "string" || (!url.startsWith("https://") && !local)) {
          errors.push(`${where}: "git" is not an https:// URL`);
        }
      }
      if ("commit" in entry) {
        const c = entry["commit"];
        if (typeof c !== "string" || !HEX40_OR_64.test(c)) {
          errors.push(`${where}: "commit" is not 40 or 64 lower-case hex digits`);
        }
      }
    }
    if (isArchive) {
      const u = entry["archive"];
      if (typeof u !== "string" || !u.startsWith("https://") || !u.endsWith(".tar.gz")) {
        errors.push(`${where}: "archive" is not an https:// URL of a .tar.gz file`);
      }
      if ("sha256" in entry) {
        const h = entry["sha256"];
        if (typeof h !== "string" || !HEX64.test(h)) {
          errors.push(`${where}: "sha256" is not 64 lower-case hex digits`);
        }
      }
    }
    if (isFiles) {
      const files = entry["files"];
      if (!Array.isArray(files) || files.length === 0) {
        errors.push(`${where}: "files" is not a non-empty array`);
        return;
      }
      const tos = new Set();
      files.forEach((f, j) => {
        const fw = `${where}, file ${j + 1}`;
        if (!isObject(f)) {
          errors.push(`${fw}: not an object`);
          return;
        }
        const file = /** @type {Record<string, unknown>} */ (f);
        keys(file, ["url", "to", "sha256"], fw, errors);
        if ("url" in file) {
          const u = file["url"];
          if (typeof u !== "string" || !u.startsWith("https://")) {
            errors.push(`${fw}: "url" is not an https:// URL`);
          }
        }
        if ("to" in file) {
          if (!plainName(file["to"])) {
            errors.push(
              `${fw}: "to" must be a plain file name (no path separator, not starting with ".")`,
            );
          } else if (tos.has(file["to"])) {
            errors.push(`${fw}: "to" is used twice`);
          } else tos.add(file["to"]);
        }
        if ("sha256" in file) {
          const h = file["sha256"];
          if (typeof h !== "string" || !HEX64.test(h)) {
            errors.push(`${fw}: "sha256" is not 64 lower-case hex digits`);
          }
        }
      });
    }
  });
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return /** @type {Entry[]} */ (sources);
}

/**
 * Reads and validates a list file.
 * @param {string} file
 * @param {{ allowLocalGit?: boolean }} [opts]
 */
export function readList(file, opts = {}) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`cannot read ${file}: ${/** @type {Error} */ (e).message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${/** @type {Error} */ (e).message}`);
  }
  try {
    return validateList(parsed, opts);
  } catch (e) {
    throw new Error(`${file}:\n${/** @type {Error} */ (e).message}`);
  }
}

/** @param {Uint8Array | Buffer} bytes */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** @param {string} file */
function sha256File(file) {
  return sha256(readFileSync(file));
}

/**
 * Runs git. Never prompts.
 * @param {string[]} args
 * @param {string} cwd
 * @param {Record<string, string>} [env]
 */
function git(args, cwd, env = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
  });
  if (r.error) throw new Error(`cannot run git: ${r.error.message}`);
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

/**
 * What is at an entry's path: `{ state: "present" | "absent" | "wrong", why }`.
 * @param {Entry} entry
 * @param {string} dir
 * @param {Record<string, string>} [gitEnv]
 * @returns {{ state: "present" | "absent" | "wrong", why: string }}
 */
export function examine(entry, dir, gitEnv = {}) {
  /** @type {import("node:fs").Stats} */
  let st;
  try {
    st = statSync(dir);
  } catch {
    try {
      lstatSync(dir);
      return { state: "wrong", why: `${dir} is a link that leads nowhere` };
    } catch {
      return { state: "absent", why: "" };
    }
  }
  if (!st.isDirectory()) return { state: "wrong", why: `${dir} exists and is not a folder` };
  if ("git" in entry) {
    const top = git(["rev-parse", "--show-toplevel"], dir, gitEnv);
    if (!top.ok || realpathSync(top.out) !== realpathSync(dir)) {
      return { state: "wrong", why: `${dir} is not a git checkout of its own` };
    }
    const head = git(["rev-parse", "--verify", "-q", "HEAD"], dir, gitEnv);
    if (!head.ok) return { state: "wrong", why: `${dir} has no commit checked out` };
    if (head.out !== entry.commit) {
      return { state: "wrong", why: `HEAD is ${head.out}, the list says ${entry.commit}` };
    }
    const status = git(["status", "--porcelain", "--untracked-files=all"], dir, gitEnv);
    if (!status.ok) return { state: "wrong", why: `git status failed: ${status.err}` };
    if (status.out !== "") {
      const n = status.out.split("\n").length;
      return {
        state: "wrong",
        why: `${n} file${n === 1 ? " has" : "s have"} local changes or ${
          n === 1 ? "is" : "are"
        } untracked`,
      };
    }
    return { state: "present", why: `commit ${entry.commit}` };
  }
  if ("archive" in entry) {
    let recorded;
    try {
      recorded = readFileSync(path.join(dir, ARCHIVE_RECORD), "utf8").trim();
    } catch {
      return {
        state: "wrong",
        why: `${dir} has no ${ARCHIVE_RECORD}: not unpacked by this script`,
      };
    }
    if (recorded !== entry.sha256) {
      return {
        state: "wrong",
        why: `unpacked from SHA-256 ${recorded}, the list says ${entry.sha256}`,
      };
    }
    return { state: "present", why: "SHA-256 as listed" };
  }
  for (const f of entry.files) {
    const p = path.join(dir, f.to);
    let fst;
    try {
      fst = statSync(p);
    } catch {
      return { state: "wrong", why: `${f.to} is missing` };
    }
    if (!fst.isFile()) return { state: "wrong", why: `${f.to} is not a file` };
    const h = sha256File(p);
    if (h !== f.sha256) {
      return { state: "wrong", why: `${f.to} has SHA-256 ${h}, the list says ${f.sha256}` };
    }
  }
  const n = entry.files.length;
  return { state: "present", why: `${n} file${n === 1 ? "" : "s"}, SHA-256 as listed` };
}

/**
 * Removes temporary folders left behind in `target`: only those named
 * .fetch-* that hold this script's marker file. Returns their names.
 * @param {string} target
 */
export function removeLeftovers(target) {
  /** @type {string[]} */
  const removed = [];
  if (!existsSync(target)) return removed;
  for (const name of readdirSync(target)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const dir = path.join(target, name);
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      if (readFileSync(path.join(dir, MARKER), "utf8") !== MARKER_TEXT) continue;
    } catch {
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * Makes a temporary folder in `target` for one entry; returns it and the
 * folder inside it that the fetch fills.
 * @param {string} target
 * @param {string} name
 */
function makeTemp(target, name) {
  const tmp = path.join(target, `${TEMP_PREFIX}${name}-${randomBytes(6).toString("hex")}`);
  mkdirSync(tmp);
  writeFileSync(path.join(tmp, MARKER), MARKER_TEXT);
  const work = path.join(tmp, "work");
  mkdirSync(work);
  return { tmp, work };
}

/**
 * Fetches one git entry into `work`. Throws on any failure.
 * @param {GitEntry} entry
 * @param {string} work
 * @param {Record<string, string>} gitEnv
 */
function fetchGit(entry, work, gitEnv) {
  /** @param {string[]} args */
  const must = (args) => {
    const r = git(args, work, gitEnv);
    if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
    return r;
  };
  const format = entry.commit.length === 64 ? "sha256" : "sha1";
  must(["init", "-q", `--object-format=${format}`]);
  must(["remote", "add", "origin", entry.git]);
  const byCommit = git(["fetch", "-q", "--depth", "1", "origin", entry.commit], work, gitEnv);
  if (!byCommit.ok) {
    // Some servers refuse a fetch of a commit by name; then fetch everything.
    must(["fetch", "-q", "--tags", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  }
  if (!git(["cat-file", "-e", `${entry.commit}^{commit}`], work, gitEnv).ok) {
    throw new Error(`the commit ${entry.commit} is not in ${entry.git}`);
  }
  must(["-c", "advice.detachedHead=false", "checkout", "-q", "--detach", entry.commit]);
  const head = must(["rev-parse", "HEAD"]).out;
  if (head !== entry.commit) throw new Error(`HEAD is ${head} after checkout, not ${entry.commit}`);
}

/**
 * Downloads with Node's own fetch.
 * @param {string} url
 * @returns {Promise<Uint8Array>}
 */
export async function download(url) {
  const r = await fetch(url, { redirect: "follow" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/**
 * Fetches one files entry into `work`. Throws on any failure, including a
 * file whose SHA-256 is not the listed one.
 * @param {FilesEntry} entry
 * @param {string} work
 * @param {(url: string) => Promise<Uint8Array>} get
 */
async function fetchFiles(entry, work, get) {
  for (const f of entry.files) {
    const bytes = await get(f.url);
    const h = sha256(bytes);
    if (h !== f.sha256) {
      throw new Error(`${f.url} has SHA-256 ${h}, the list says ${f.sha256}`);
    }
    writeFileSync(path.join(work, f.to), bytes);
  }
}

/**
 * Fetches one archive entry into `work`: downloads it, checks its SHA-256,
 * and unpacks its top folder's contents there. Throws on any failure.
 * @param {ArchiveEntry} entry
 * @param {string} work
 * @param {(url: string) => Promise<Uint8Array>} get
 */
async function fetchArchive(entry, work, get) {
  const bytes = await get(entry.archive);
  const h = sha256(bytes);
  if (h !== entry.sha256) {
    throw new Error(`${entry.archive} has SHA-256 ${h}, the list says ${entry.sha256}`);
  }
  const file = path.join(path.dirname(work), "archive.tar.gz");
  writeFileSync(file, bytes);
  const r = spawnSync("tar", ["-xzf", file, "-C", work, "--strip-components=1"], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`tar could not unpack ${entry.archive}: ${r.stderr.trim()}`);
  writeFileSync(path.join(work, ARCHIVE_RECORD), `${entry.sha256}\n`);
}

/**
 * Checks the lines of vm/sources.sha256 whose path is under external/
 * against the files in `target`.
 * @param {string} target
 * @param {string} [sumsFile]
 * @returns {{ total: number, bad: string[] }}
 */
export function checkSourceSums(target, sumsFile = SOURCES_SHA256) {
  let total = 0;
  /** @type {string[]} */
  const bad = [];
  for (const line of readFileSync(sumsFile, "utf8").split("\n")) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m || !m[2].startsWith("external/")) continue;
    total++;
    const file = path.join(target, m[2].slice("external/".length));
    let h;
    try {
      h = sha256File(file);
    } catch {
      bad.push(`${m[2]} (missing)`);
      continue;
    }
    if (h !== m[1]) bad.push(`${m[2]} (SHA-256 ${h})`);
  }
  return { total, bad };
}

/**
 * The whole run. Returns the exit status.
 * @param {{
 *   list?: string, target?: string, check?: boolean, sourcesCheck?: boolean,
 *   download?: (url: string) => Promise<Uint8Array>, log?: (line: string) => void,
 *   allowLocalGit?: boolean, gitEnv?: Record<string, string>, sumsFile?: string,
 * }} [o]
 */
export async function run(o = {}) {
  const log = o.log ?? ((/** @type {string} */ l) => console.log(l));
  const listFile = path.resolve(o.list ?? "external.json");
  const target = path.resolve(o.target ?? "external");
  const gitEnv = o.gitEnv ?? {};
  const get = o.download ?? download;
  const sourcesCheck = o.sourcesCheck ?? listFile === OWN_LIST;

  /** @type {Entry[]} */
  let entries;
  try {
    entries = readList(listFile, { allowLocalGit: o.allowLocalGit });
  } catch (e) {
    log(`external: ${/** @type {Error} */ (e).message}`);
    return 1;
  }
  if (existsSync(target) && !statSync(target).isDirectory()) {
    log(`external: ${target} exists and is not a folder; nothing was changed`);
    return 1;
  }

  const found = entries.map((e) => ({
    entry: e,
    ...examine(e, path.join(target, e.name), gitEnv),
  }));
  const wrong = found.filter((f) => f.state === "wrong");

  if (o.check || wrong.length > 0) {
    for (const f of found) {
      const kind = kindOf(f.entry);
      if (f.state === "present") log(`${f.entry.name}: present (${kind}, ${f.why})`);
      else if (f.state === "absent") log(`${f.entry.name}: absent`);
      else log(`${f.entry.name}: wrong: ${f.why}`);
    }
    if (wrong.length > 0 && !o.check) {
      log(
        `external: ${wrong.length} entr${wrong.length === 1 ? "y is" : "ies are"} wrong; ` +
          "nothing was changed",
      );
      return 1;
    }
    if (found.some((f) => f.state !== "present")) {
      if (sourcesCheck) log("vm/sources.sha256: not checked, since not every entry is present");
      return 1;
    }
    return sumsStep(target, sourcesCheck, log, o.sumsFile);
  }

  mkdirSync(target, { recursive: true });
  for (const name of removeLeftovers(target)) {
    log(`external: removed ${name}, a temporary folder an earlier run left behind`);
  }
  for (const f of found) {
    const e = f.entry;
    const kind = kindOf(e);
    if (f.state === "present") {
      log(`${e.name}: present (${kind}, ${f.why})`);
      continue;
    }
    const dest = path.join(target, e.name);
    const { tmp, work } = makeTemp(target, e.name);
    try {
      if ("git" in e) fetchGit(e, work, gitEnv);
      else if ("files" in e) await fetchFiles(e, work, get);
      else await fetchArchive(e, work, get);
      const again = examine(e, work, gitEnv);
      if (again.state !== "present") throw new Error(`after the fetch: ${again.why}`);
      if (existsSync(dest)) throw new Error(`${dest} appeared during the fetch`);
      renameSync(work, dest);
      rmSync(tmp, { recursive: true, force: true });
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      log(`${e.name}: fetch failed: ${/** @type {Error} */ (err).message}; nothing was moved`);
      return 1;
    }
    log(`${e.name}: fetched (${kind}, ${"git" in e ? `commit ${e.commit}` : "SHA-256 as listed"})`);
  }
  return sumsStep(target, sourcesCheck, log, o.sumsFile);
}

/**
 * @param {string} target
 * @param {boolean} on
 * @param {(line: string) => void} log
 * @param {string} [sumsFile]
 */
function sumsStep(target, on, log, sumsFile) {
  if (!on) return 0;
  const { total, bad } = checkSourceSums(target, sumsFile);
  log(
    `vm/sources.sha256: ${total - bad.length} of ${total} files under external/ match` +
      (bad.length > 0 ? `; these do not: ${bad.join(", ")}` : ""),
  );
  return bad.length > 0 ? 1 : 0;
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ check: boolean, sourcesCheck: boolean | undefined, list?: string, target?: string }} */
  const o = { check: false, sourcesCheck: undefined };
  /** @type {string[]} */
  const rest = [];
  for (const a of argv) {
    if (a === "--check") o.check = true;
    else if (a === "--no-sources-check") o.sourcesCheck = false;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else rest.push(a);
  }
  if (rest.length > 2) throw new Error("at most two arguments: the list and the folder");
  if (rest[0] !== undefined) o.list = rest[0];
  if (rest[1] !== undefined) o.target = rest[1];
  return o;
}

if (import.meta.main) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`external: ${/** @type {Error} */ (e).message}`);
    console.error(
      "usage: node tools/external/fetch.mjs [--check] [--no-sources-check] [<list> [<folder>]]",
    );
    process.exit(2);
  }
  process.exitCode = await run(args);
}
