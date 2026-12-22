// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The registry check, run by the gate.
// Fails if a name is implemented twice, if an implementation has no
// signature, or if a function the module provides in C (`WORLD_IN_MODULE`)
// also has a registry entry. Prints what it compared. Also checks that the
// check itself catches each kind of fault.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorldQualifiedName, WorldRegistry, WorldSignature } from "../api/world.ts";
import { assembleRegistries } from "./binding.ts";
import { REGISTRIES, sessionRegistryShapes } from "./registries.ts";
import { HOST_SIGNATURES } from "./host-table.ts";
import { WORLD_AARDWOLF_ONLY, WORLD_IN_MODULE, WORLD_SIGNATURES } from "./world-table.ts";

/** Every disagreement, as lines; empty when all agree. */
export function checkRegistries(
  registries: readonly WorldRegistry[],
  signatures: readonly WorldSignature[],
  inModule: readonly string[],
): string[] {
  const problems: string[] = [];
  let reg;
  try {
    reg = assembleRegistries(registries, signatures);
  } catch (e) {
    return [String((e as Error).message)];
  }
  // A function the module provides in C has no registry entry.
  for (const name of inModule) {
    if (reg.has(name as WorldQualifiedName)) {
      problems.push(`${name}: provided by the module and also by a registry`);
    }
  }
  return problems;
}

function nineBuilt(reg: ReturnType<typeof assembleRegistries>): number {
  return WORLD_AARDWOLF_ONLY.filter((n) => reg.has(n as WorldQualifiedName)).length;
}

test("every function that only Fiendish's MUSHclient has is given a signature", () => {
  assert.equal(WORLD_AARDWOLF_ONLY.length, 9);
  for (const qualified of WORLD_AARDWOLF_ONLY) {
    assert.ok(
      WORLD_SIGNATURES.some((s) => `${s.table}.${s.name}` === qualified),
      qualified,
    );
  }
});

test("the registries and the signatures agree", () => {
  const all = [...REGISTRIES, ...sessionRegistryShapes()];
  // the private host functions (host-table.ts) are bound beside MUSHclient's
  const problems = checkRegistries(all, [...WORLD_SIGNATURES, ...HOST_SIGNATURES], WORLD_IN_MODULE);
  const reg = assembleRegistries(all);
  // MUSHclient's functions only: the private host functions are counted apart
  const world = [...reg.entries()].filter(([name]) => !name.startsWith("host.")).map(([, x]) => x);
  const done = world.filter((x) => x.entry.status === "done").length;
  const stubbed = world.filter((x) => x.entry.status === "stubbed").length;
  console.log(
    `registry check: ${all.length} registries; ${WORLD_SIGNATURES.length} functions: ` +
      `${done} done, ${stubbed} stubbed, ${WORLD_SIGNATURES.length - done - stubbed} missing ` +
      `(${WORLD_AARDWOLF_ONLY.length - nineBuilt(reg)} of them absent from scripts); ` +
      `${WORLD_IN_MODULE.length} utils functions are C in the module`,
  );
  assert.deepEqual(problems, []);
});

test("the check catches a duplicate, a missing signature and a function also in C", () => {
  const sigs: WorldSignature[] = [
    { table: "world", name: "A", args: [], order: [], variadic: null },
    { table: "world", name: "B", args: [], order: [], variadic: null },
  ];
  const impl = { status: "done", implementation: () => 0 } as const;
  const ok = checkRegistries([{ owner: "x", functions: { "world.A": impl } }], sigs, []);
  assert.deepEqual(ok, []);
  const twice = checkRegistries(
    [
      { owner: "x", functions: { "world.A": impl } },
      { owner: "y", functions: { "world.A": impl } },
    ],
    sigs,
    [],
  );
  assert.match(twice.join(), /world\.A is implemented twice \(x, y\)/);
  const nosig = checkRegistries(
    [{ owner: "x", functions: { "world.A": impl, "world.C": impl } }],
    sigs,
    [],
  );
  assert.match(nosig.join(), /world\.C \(x\) has no signature/);
  assert.deepEqual(
    checkRegistries([{ owner: "x", functions: { "world.A": impl } }], sigs, ["world.A"]),
    ["world.A: provided by the module and also by a registry"],
  );
});
