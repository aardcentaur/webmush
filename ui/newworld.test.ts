// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The new-world form: reading the proxy's list of MUDs and checking a name
// and a choice of MUD.

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkNewWorld, parseTargets } from "./newworld.ts";

const targets = [
  { name: "amethyst", title: "Amethyst" },
  { name: "local", title: "local" },
];

test("the proxy's list: names and titles, the title defaulting to the name", () => {
  assert.deepEqual(parseTargets([{ name: "amethyst", title: "Amethyst" }, { name: "x.y-z_1" }]), [
    { name: "amethyst", title: "Amethyst" },
    { name: "x.y-z_1", title: "x.y-z_1" },
  ]);
  assert.deepEqual(parseTargets([]), []);
});

test("a list that is not one, or a name the proxy could not have, is refused with a sentence", () => {
  assert.equal(typeof parseTargets({}), "string");
  assert.equal(typeof parseTargets([null]), "string");
  assert.equal(typeof parseTargets([{ name: "has space" }]), "string");
  assert.equal(typeof parseTargets([{ name: "x".repeat(65) }]), "string");
  assert.equal(typeof parseTargets([{ title: "no name" }]), "string");
});

test("a good form gives the trimmed name and the target", () => {
  assert.deepEqual(checkNewWorld({ name: "  My Acme  ", target: "amethyst" }, targets, []), {
    ok: true,
    name: "My Acme",
    target: "amethyst",
  });
  assert.equal(checkNewWorld({ name: "Café", target: "local" }, targets, []).ok, true);
});

function problems(name: string, target: string, existing: string[] = []): string[] {
  const r = checkNewWorld({ name, target }, targets, existing);
  return r.ok ? [] : r.problems.map((p) => `${p.field}: ${p.text}`);
}

test("each problem is named against its field", () => {
  assert.deepEqual(problems("", ""), ["name: Give the world a name.", "target: Choose the MUD."]);
  assert.deepEqual(problems("   ", "amethyst"), ["name: Give the world a name."]);
  assert.deepEqual(problems("a".repeat(101), "amethyst"), [
    "name: Keep the name to 100 characters or fewer.",
  ]);
  assert.deepEqual(problems("a/b", "amethyst"), [
    'name: A world name cannot hold any of \\ / : * ? " < > |.',
  ]);
  assert.deepEqual(problems("日本", "amethyst"), [
    "name: Use letters, digits and punctuation of Western European languages in the name.",
  ]);
  assert.deepEqual(problems("acme", "amethyst", ["ACME"]), [
    "name: You already have a world with that name.",
  ]);
  assert.deepEqual(problems("ok", "nowhere"), ["target: That MUD is not in the server's list."]);
});
