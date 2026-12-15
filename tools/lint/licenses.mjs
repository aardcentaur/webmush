#!/usr/bin/env node
// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// License gate for everything cargo deny does not see. The allowed licenses
// are the `allow` list of proxy/deny.toml, the one list for the whole
// repository (cargo deny checks the crates against it). Here:
//   - every npm package in a tracked package-lock.json must declare an
//     allowed license;
//   - every entry of tools/licenses/allow-list.json (third-party source code
//     no package manager tracks) must have an allowed license or carry an
//     `approved` note;
//   - every file in a vendor/, third_party/ or third-party/ folder must be
//     covered by an entry's `paths`.

import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import { listRepoFiles, REPO_ROOT } from "../lib/repo-files.mjs";
import { FROZEN_ROOTS } from "./deps.mjs";

const VENDORED = /(^|\/)(vendor|third_party|third-party)\//;

/**
 * Is an SPDX expression satisfied by the permitted list? `OR` needs one side,
 * `AND` both; `X WITH Y` must be permitted as written.
 * @param {string} expr
 * @param {Set<string>} permitted
 */
export function spdxPermitted(expr, permitted) {
  const tokens = expr.replace(/\(/g, " ( ").replace(/\)/g, " ) ").trim().split(/\s+/);
  let k = 0;
  const atom = () => {
    const t = tokens[k++];
    if (t === "(") {
      const v = orExpr();
      if (tokens[k++] !== ")") throw new Error(`unbalanced SPDX expression: ${expr}`);
      return v;
    }
    if (t === undefined || t === ")" || t === "AND" || t === "OR" || t === "WITH") {
      throw new Error(`bad SPDX expression: ${expr}`);
    }
    if (tokens[k] === "WITH") {
      const exception = tokens[k + 1];
      k += 2;
      return permitted.has(`${t} WITH ${exception}`);
    }
    return permitted.has(t);
  };
  const andExpr = () => {
    let v = atom();
    while (tokens[k] === "AND") {
      k++;
      v = atom() && v;
    }
    return v;
  };
  const orExpr = () => {
    let v = andExpr();
    while (tokens[k] === "OR") {
      k++;
      v = andExpr() || v;
    }
    return v;
  };
  const result = orExpr();
  if (k !== tokens.length) throw new Error(`bad SPDX expression: ${expr}`);
  return result;
}

/** Third-party packages named by a package-lock.json (version 2 or 3). */
export function npmPackages(lock) {
  const out = [];
  for (const [key, info] of Object.entries(lock.packages ?? {})) {
    if (key === "" || info.link) continue;
    const name = info.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    out.push({ name, version: info.version, license: info.license ?? null });
  }
  return out;
}

/** The SPDX ids of the `allow` list in the `[licenses]` table of a deny.toml. */
export function denyAllowList(text) {
  const deny = /** @type {{ licenses?: { allow?: unknown } }} */ (parse(text));
  const allow = deny.licenses?.allow;
  if (!Array.isArray(allow)) throw new Error("deny.toml has no [licenses] allow list");
  return /** @type {string[]} */ (allow);
}

/** Whether `license` is allowed; a malformed expression is a problem, not a crash. */
function allowed(license, permitted) {
  try {
    return { ok: spdxPermitted(license, permitted) };
  } catch (err) {
    return { error: err.message };
  }
}

/**
 * @param {Set<string>} permitted the allowed SPDX ids
 * @param {{name: string, license: string, approved?: string, paths?: string[]}[]} entries
 * @param {{ npmLocks: {path: string, lock: any}[], files: string[] }} repo
 * @returns {string[]} problems; empty when the gate passes
 */
export function checkLicenses(permitted, entries, repo) {
  const problems = [];
  for (const e of entries) {
    const r = allowed(e.license, permitted);
    if (r.error) problems.push(`allow-list entry ${e.name}: ${r.error}`);
    else if (!r.ok && !e.approved) {
      problems.push(
        `allow-list entry ${e.name}: license ${e.license} is not allowed and has no approval`,
      );
    }
  }
  for (const { path: p, lock } of repo.npmLocks) {
    for (const pkg of npmPackages(lock)) {
      const what = `${p}: npm package ${pkg.name}@${pkg.version}`;
      if (pkg.license === null) {
        problems.push(`${what} declares no license`);
        continue;
      }
      const r = allowed(pkg.license, permitted);
      if (r.error) problems.push(`${what}: ${r.error}`);
      else if (!r.ok) problems.push(`${what} declares ${pkg.license}, which is not allowed`);
    }
  }
  const vendorPaths = entries.flatMap((e) => e.paths ?? []);
  for (const f of repo.files) {
    if (
      VENDORED.test(f) &&
      !vendorPaths.some((v) => f === v || f.startsWith(v.replace(/\/?$/, "/")))
    ) {
      problems.push(`${f}: vendored file is not covered by an allow-list entry's paths`);
    }
  }
  return problems;
}

function run() {
  const read = (f) => readFileSync(path.join(REPO_ROOT, f), "utf8");
  const permitted = new Set(denyAllowList(read("proxy/deny.toml")));
  const { entries } = JSON.parse(read("tools/licenses/allow-list.json"));
  const files = listRepoFiles(REPO_ROOT).filter(
    (f) => !FROZEN_ROOTS.some((r) => f.startsWith(r + "/")),
  );
  const npmLocks = files
    .filter((f) => path.posix.basename(f) === "package-lock.json")
    .map((f) => ({ path: f, lock: JSON.parse(read(f)) }));
  const problems = checkLicenses(permitted, entries, { npmLocks, files });
  for (const p of problems) console.log(p);
  const deps = npmLocks.reduce((n, l) => n + npmPackages(l.lock).length, 0);
  console.log(
    `licenses: ${permitted.size} allowed in proxy/deny.toml; ${entries.length} allow-list ` +
      `entries; ${deps} npm packages; ${problems.length} problems`,
  );
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exitCode = run();
