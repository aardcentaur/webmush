// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `utils.shellexecute (filename, params, defdir, operation, show_command)`
// (lua_utils.cpp `shell_execute`): Windows' ShellExecute, which returns true
// when the program started and nil with a message when it did not.
//
// A page cannot run programs. Plugins use the function for a few folder
// operations through `cmd /C`, so exactly these command lines are carried
// out on the store, with Windows' path rules and the behaviour Microsoft
// documents for each command:
//
//   if not exist "<dir>" mkdir "<dir>"   mkdir <dir>   (also md)
//   xcopy /E /I "<from>" "<to>"
//   rename "<path>" "<new name>"                       (also ren)
//   rmdir /s /q "<dir>"                                (also rd)
//
// each optionally followed by redirections to nul (`> nul`, `2>nul`,
// `2>&1`). Quotes group a path that holds spaces; cmd's rule for a command
// line after /C that starts with a quote (that quote and the last one are
// removed) is applied. Relative paths start at `defdir` when it is given,
// else at the current folder, as for the `cmd` that ShellExecute starts.
//
// On Windows, ShellExecute returns as soon as `cmd` has started, and the
// command runs afterwards; a plugin that needs the result polls for it (one
// waits up to a second for a folder to appear). Here the command is done
// before the function returns, which such a plugin cannot tell apart from a
// fast `cmd`. As on Windows, the function returns true even when the
// command itself fails (the folder exists, the source is missing): that
// failure is only seen in cmd's window, so here it goes to the page's log.
//
// Anything else (another program, another command line, a document, a web
// address, another operation) gets what MUSHclient returns when Windows
// cannot find the program, nil and "The specified file was not found.",
// and a line in the page's log naming what was asked, so a player can see
// what a plugin tried.
//
// Where WebMUSH differs, and why:
// - `xcopy` without /Y asks before replacing a file; nobody can answer, so
//   a file already at the destination is left as it is (and logged).
// - Copied files get the time of the copy, not their original time.
// - The store can only make a limited number of new files during one
//   script run; a copy that needs more is not started (and logged), so
//   that no half-made copy is left behind.
// - `rmdir /s /q` never removes WebMUSH's own read-only files (the files
//   that came with WebMUSH's bundle): each is left in place, as Windows
//   leaves a file it may not delete, with the folders that hold it.

import type { ByteString } from "../../api/model.ts";
import type { Storage } from "../../api/storage.ts";
import type { WorldReturn } from "../../api/world.ts";
import { EACCES, isError } from "../../storage/errors.ts";
import { workingFolder } from "../../storage/registry.ts";
import { ctx, done, type Registry, str } from "./common.ts";

/** ShellExecute's ERROR_FILE_NOT_FOUND, as MUSHclient words it. */
export const FILE_NOT_FOUND = "The specified file was not found.";
/** ShellExecute's ERROR_PATH_NOT_FOUND, as MUSHclient words it. */
export const PATH_NOT_FOUND = "The specified path was not found.";

/** Where the lines for the page's log go. */
export type ShellLog = (text: string) => void;

let log: ShellLog = (text) => console.warn(text);

/** Sends the log lines elsewhere (the worker's log to the page; a test's list). Returns the previous sink. */
export function setShellLog(sink: ShellLog): ShellLog {
  const previous = log;
  log = sink;
  return previous;
}

/** A string argument as C sees it: up to its first zero byte. */
function cText(s: ByteString): ByteString {
  const z = s.indexOf("\0");
  return z < 0 ? s : s.slice(0, z);
}

const lower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

// ------------------------------------------------------------------ parsing

type Command =
  | { readonly kind: "mkdir"; readonly path: string; readonly unless: string | null }
  | { readonly kind: "xcopy"; readonly from: string; readonly to: string }
  | { readonly kind: "rename"; readonly from: string; readonly name: string }
  | { readonly kind: "rmdir"; readonly path: string };

/** Is `file` the command interpreter? */
function isCmd(file: string): boolean {
  const f = lower(file.trim());
  return f === "cmd" || f === "cmd.exe" || /^[a-z]:[\\/]windows[\\/]system32[\\/]cmd\.exe$/.test(f);
}

/**
 * The words of a command line, quotes removed, with redirections to nul
 * dropped; a string when the line holds anything else cmd would treat
 * specially (variables, pipes, command separators, other redirections).
 */
function words(line: string): string[] | string {
  if (line.includes("%")) return "it uses a variable";
  const out: string[] = [];
  let word = "";
  let started = false;
  let quoted = false;
  const end = (): void => {
    if (started) out.push(word);
    word = "";
    started = false;
  };
  let i = 0;
  while (i < line.length) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"') quoted = false;
      else word += c;
      i++;
      continue;
    }
    if (c === '"') {
      quoted = true;
      started = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t") {
      end();
      i++;
      continue;
    }
    if (c === ">") {
      // a redirection: an optional handle (1 or 2) just before it, then nul or &1, &2
      if (started && (word === "1" || word === "2")) {
        word = "";
        started = false;
      } else end();
      i++;
      if (line[i] === ">") i++;
      while (line[i] === " " || line[i] === "\t") i++;
      const rest = line.slice(i);
      const m = /^(&[12]|nul)(?=$|[ \t])/i.exec(rest);
      if (m === null) return "it redirects output to a file";
      i += m[0].length;
      continue;
    }
    if ("&|<()^,;=".includes(c)) return `it uses '${c}'`;
    word += c;
    started = true;
    i++;
  }
  if (quoted) return "a quote is not closed";
  end();
  return out;
}

/** The switches (letters, upper case) and the other words of a command's arguments. */
function switchesAndArgs(args: readonly string[]): { switches: Set<string>; rest: string[] } {
  const switches = new Set<string>();
  const rest: string[] = [];
  for (const a of args) {
    if (a.startsWith("/")) {
      for (const s of a.split("/").slice(1)) switches.add(s.toUpperCase());
    } else rest.push(a);
  }
  return { switches, rest };
}

const sameSet = (a: Set<string>, b: readonly string[]): boolean =>
  a.size === b.length && b.every((x) => a.has(x));

/** A path argument: not empty, no wildcards. */
const pathOk = (p: string): boolean => p !== "" && !/[*?]/.test(p);

/** The command `params` holds, or why it is not one WebMUSH carries out. */
export function parseCommandLine(params: string): Command | string {
  const m = /^[ \t]*\/[cC][ \t]*([\s\S]*)$/.exec(params);
  if (m === null) return "only cmd /C with a command is understood";
  let line = m[1]!;
  if (line.startsWith('"')) {
    // cmd's rule for /C: a leading quote and the last quote on the line are removed
    const last = line.lastIndexOf('"');
    line = last > 0 ? line.slice(1, last) + line.slice(last + 1) : line.slice(1);
  }
  const w = words(line);
  if (typeof w === "string") return w;
  if (w.length === 0) return "there is no command";
  const verb = lower(w[0]!);
  const isMkdir = (v: string): boolean => v === "mkdir" || v === "md";
  if (
    verb === "if" &&
    w.length === 6 &&
    lower(w[1]!) === "not" &&
    lower(w[2]!) === "exist" &&
    isMkdir(lower(w[4]!))
  ) {
    if (!pathOk(w[3]!) || !pathOk(w[5]!)) return "a path is empty or has wildcards";
    return { kind: "mkdir", path: w[5]!, unless: w[3]! };
  }
  if (isMkdir(verb) && w.length === 2) {
    if (!pathOk(w[1]!)) return "the path is empty or has wildcards";
    return { kind: "mkdir", path: w[1]!, unless: null };
  }
  if (verb === "xcopy" || verb === "xcopy.exe") {
    const { switches, rest } = switchesAndArgs(w.slice(1));
    if (!sameSet(switches, ["E", "I"]) || rest.length !== 2) {
      return "only xcopy /E /I <from> <to> is understood";
    }
    if (!pathOk(rest[0]!) || !pathOk(rest[1]!)) return "a path is empty or has wildcards";
    return { kind: "xcopy", from: rest[0]!, to: rest[1]! };
  }
  if ((verb === "rename" || verb === "ren") && w.length === 3) {
    if (!pathOk(w[1]!) || !pathOk(w[2]!)) return "a name is empty or has wildcards";
    return { kind: "rename", from: w[1]!, name: w[2]! };
  }
  if (verb === "rmdir" || verb === "rd") {
    const { switches, rest } = switchesAndArgs(w.slice(1));
    if (!sameSet(switches, ["S", "Q"]) || rest.length !== 1) {
      return "only rmdir /s /q <folder> is understood";
    }
    if (!pathOk(rest[0]!)) return "the path is empty or has wildcards";
    return { kind: "rmdir", path: rest[0]! };
  }
  return "the command is not one WebMUSH carries out";
}

// ------------------------------------------------------------------ paths

/** `p` from the folder `cwd` (which ends in `\`), as cmd resolves it; null for a network path. */
function resolve(cwd: string, p: string): string | null {
  if (/^[\\/][\\/]/.test(p)) return null;
  if (/^[A-Za-z]:[\\/]/.test(p)) return p;
  if (/^[\\/]/.test(p)) return cwd.slice(0, 2) + p;
  if (/^[A-Za-z]:/.test(p)) {
    // drive-relative: from the current folder when it is that drive
    if (lower(p[0]!) === lower(cwd[0]!)) return cwd + p.slice(2);
    return p.slice(0, 2) + "\\" + p.slice(2);
  }
  return cwd + p;
}

/** The full path, without a trailing `\`, or null. */
function full(storage: Storage, p: string): string | null {
  const f = storage.fullPath(p);
  if (isError(f)) return null;
  return f.length > 3 && f.endsWith("\\") ? f.slice(0, -1) : f;
}

const exists = (storage: Storage, p: string): boolean => !isError(storage.stat(p));

// ------------------------------------------------------------------ the commands

/** What one command did wrong, as cmd would have shown it. */
type Problems = string[];

function mkdirs(storage: Storage, path: string, problems: Problems): boolean {
  const f = full(storage, path);
  if (f === null) {
    problems.push("The filename, directory name, or volume label syntax is incorrect.");
    return false;
  }
  const parts = f.split("\\");
  let at = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    at += "\\" + parts[i]!;
    const st = storage.stat(at);
    if (!isError(st)) {
      if (st.kind === "file") {
        problems.push("The system cannot find the path specified.");
        return false;
      }
      continue;
    }
    const r = storage.mkdir(at);
    if (r !== undefined) {
      problems.push(`Could not make ${at}: ${r.message}.`);
      return false;
    }
  }
  return true;
}

function mkdir(storage: Storage, path: string, problems: Problems): void {
  if (exists(storage, path)) {
    problems.push(`A subdirectory or file ${path} already exists.`);
    return;
  }
  mkdirs(storage, path, problems);
}

interface Tree {
  readonly folders: string[];
  readonly files: string[];
}

/** Every folder and file below `folder` (ending in `\`), relative to it, hidden and system ones left out as xcopy does without /H. */
function tree(
  storage: Storage,
  folder: string,
  rel = "",
  out: Tree = { folders: [], files: [] },
): Tree {
  const list = storage.readdir(folder + rel + "*");
  if (isError(list)) return out;
  for (const e of list) {
    if (e.name === "." || e.name === ".." || e.hidden || e.system) continue;
    if (e.folder) {
      out.folders.push(rel + e.name);
      tree(storage, folder, rel + e.name + "\\", out);
    } else out.files.push(rel + e.name);
  }
  return out;
}

function xcopy(storage: Storage, from: string, to: string, problems: Problems): void {
  const src = storage.stat(from);
  if (isError(src)) {
    problems.push(`File not found - ${from}`, "0 File(s) copied");
    return;
  }
  if (src.kind === "file") {
    problems.push(
      `xcopy would ask whether ${to} is a file or a folder; WebMUSH copies only folders this way.`,
    );
    return;
  }
  const dst = full(storage, to);
  if (dst === null) {
    problems.push("Invalid path", "0 File(s) copied");
    return;
  }
  const srcPath = src.path; // ends in \
  if (lower(dst + "\\").startsWith(lower(srcPath))) {
    problems.push("Cannot perform a cyclic copy", "0 File(s) copied");
    return;
  }
  const target = storage.stat(dst);
  if (!isError(target) && target.kind === "file") {
    problems.push(`Cannot create a folder where the file ${dst} is.`, "0 File(s) copied");
    return;
  }
  const t = tree(storage, srcPath);
  // what will be new: the missing part of the destination, its folders and files
  let need = 0;
  for (let p = dst; p.length > 2 && !exists(storage, p); p = p.slice(0, p.lastIndexOf("\\"))) {
    need++;
  }
  for (const f of t.folders) if (!exists(storage, `${dst}\\${f}`)) need++;
  for (const f of t.files) if (!exists(storage, `${dst}\\${f}`)) need++;
  if (need > storage.roomForNewFiles()) {
    problems.push(
      `The copy needs ${need} new files and folders and the store can make ` +
        `${storage.roomForNewFiles()} now; nothing was copied.`,
    );
    return;
  }
  if (!mkdirs(storage, dst, problems)) return;
  for (const f of t.folders) {
    if (!mkdirs(storage, `${dst}\\${f}`, problems)) return;
  }
  let copied = 0;
  for (const f of t.files) {
    const out = `${dst}\\${f}`;
    if (exists(storage, out)) {
      problems.push(
        `Overwrite ${out} (Yes/No/All)? was not answered; the file was left as it was.`,
      );
      continue;
    }
    const data = storage.readFile(srcPath + f);
    if (isError(data)) {
      problems.push(`Could not read ${srcPath + f}: ${data.message}.`);
      continue;
    }
    const w = storage.writeFile(out, data);
    if (w !== undefined) {
      problems.push(`Could not write ${out}: ${w.message}.`);
      return;
    }
    copied++;
  }
  if (problems.length > 0) problems.push(`${copied} File(s) copied`);
}

function rename(storage: Storage, from: string, name: string, problems: Problems): void {
  if (/[\\/:]/.test(name)) {
    problems.push("The syntax of the command is incorrect.");
    return;
  }
  const st = storage.stat(from);
  if (isError(st)) {
    problems.push("The system cannot find the file specified.");
    return;
  }
  const path = st.path.endsWith("\\") ? st.path.slice(0, -1) : st.path;
  const target = path.slice(0, path.lastIndexOf("\\") + 1) + name;
  const there = storage.stat(target);
  if (!isError(there) && lower(full(storage, target) ?? "") !== lower(path)) {
    problems.push("A duplicate file name exists, or the file cannot be found.");
    return;
  }
  const r = storage.rename(path, target);
  if (r !== undefined) {
    problems.push(
      r.errno === EACCES
        ? "The process cannot access the file because it is being used by another process."
        : `${r.message}.`,
    );
  }
}

/** Removes everything below `folder` (ending in `\`) that may be removed, then the folder. */
function removeTree(storage: Storage, folder: string, problems: Problems): void {
  const list = storage.readdir(folder + "*");
  if (!isError(list)) {
    for (const e of list) {
      if (e.name === "." || e.name === "..") continue;
      const p = folder + e.name;
      if (e.folder) {
        removeTree(storage, p + "\\", problems);
        continue;
      }
      const st = storage.stat(p);
      if (!isError(st) && st.layer === "bundle") {
        problems.push(`${p} is one of WebMUSH's own files and was left in place.`);
        continue;
      }
      const r = storage.remove(p);
      if (r !== undefined) {
        problems.push(
          r.errno === EACCES
            ? `${p} - The process cannot access the file because it is being used by another process.`
            : `${p} - ${r.message}.`,
        );
      }
    }
  }
  const r = storage.rmdir(folder);
  if (r !== undefined) {
    // a file left inside, or the folder in use as the current one
    problems.push(`${folder} - ${r.message}.`);
  }
}

function rmdir(storage: Storage, path: string, problems: Problems): void {
  const st = storage.stat(path);
  if (isError(st)) {
    problems.push("The system cannot find the file specified.");
    return;
  }
  if (st.kind === "file") {
    problems.push("The directory name is invalid.");
    return;
  }
  removeTree(storage, st.path, problems);
}

function run(storage: Storage, cwd: string, c: Command, problems: Problems): void {
  const at = (p: string): string | null => {
    const r = resolve(cwd, p);
    if (r === null) problems.push("Network paths are not available in WebMUSH.");
    return r;
  };
  switch (c.kind) {
    case "mkdir": {
      if (c.unless !== null) {
        const u = at(c.unless);
        if (u === null || exists(storage, u)) return;
      }
      const p = at(c.path);
      if (p !== null) mkdir(storage, p, problems);
      return;
    }
    case "xcopy": {
      const from = at(c.from);
      const to = at(c.to);
      if (from !== null && to !== null) xcopy(storage, from, to, problems);
      return;
    }
    case "rename": {
      const from = at(c.from);
      if (from !== null) rename(storage, from, c.name, problems);
      return;
    }
    case "rmdir": {
      const p = at(c.path);
      if (p !== null) rmdir(storage, p, problems);
      return;
    }
  }
}

/** `utils.shellexecute` on a store. */
export function shellExecute(
  storage: Storage | null,
  filename: ByteString,
  params: ByteString,
  defdir: ByteString,
  operation: ByteString,
): WorldReturn {
  const asked = `utils.shellexecute ("${filename}", "${params}", "${defdir}", "${operation}")`;
  const notFound = (why: string): WorldReturn => {
    log(`${asked}: not run: ${why}.`);
    return [null, FILE_NOT_FOUND];
  };
  if (!isCmd(filename)) return notFound("WebMUSH cannot run programs or open documents");
  const op = lower(operation);
  if (op !== "open" && op !== "") return notFound(`WebMUSH cannot "${operation}" a program`);
  if (storage === null) return notFound("there is no store");
  const command = parseCommandLine(params);
  if (typeof command === "string") return notFound(command);
  let cwd = workingFolder(storage);
  if (defdir !== "") {
    const d = resolve(cwd, defdir);
    const st = d === null ? null : storage.stat(d);
    if (st === null || isError(st) || st.kind !== "folder") {
      log(`${asked}: not run: the folder ${defdir} does not exist.`);
      return [null, PATH_NOT_FOUND];
    }
    cwd = st.path;
  }
  const problems: Problems = [];
  run(storage, cwd, command, problems);
  for (const p of problems) log(`${asked}: ${p}`);
  return true;
}

export const SHELL_FUNCTIONS: Registry = {
  "utils.shellexecute": done((c, a) =>
    shellExecute(
      ctx(c).s.storage,
      cText(str(a[0])),
      cText(str(a[1])),
      cText(str(a[2])),
      cText(str(a[3])),
    ),
  ),
};
