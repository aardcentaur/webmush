// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Double Metaphone against the examples that come with the published
// algorithm, and the two script functions' return forms.

import assert from "node:assert/strict";
import { test } from "node:test";
import { testWorld } from "./world-testing.test.ts";
import { doubleMetaphone } from "./functions/metaphone.ts";

// word, primary key, alternative key (null: none)
const EXAMPLES: readonly (readonly [string, string, string | null])[] = [
  ["Smith", "SM0", "XMT"],
  ["Schmidt", "XMT", "SMT"],
  ["Snider", "SNTR", "XNTR"],
  ["Schneider", "XNTR", "SNTR"],
  ["Thomas", "TMS", null],
  ["Jose", "HS", null],
  ["Xavier", "SF", "SFR"],
  ["Caesar", "SSR", null],
  ["Knight", "NT", null],
  ["Wright", "RT", null],
  ["Czerny", "SRN", "XRN"],
  ["Jacqueline", "JKLN", "AKLN"],
  ["Schwarzenegger", "XRSN", "XFRT"],
  ["Michael", "MKL", "MXL"],
  ["Thumb", "0M", "TM"],
  ["Dumb", "TM", null],
  ["Wachtler", "AKTL", "FKTL"],
  ["Arnow", "ARN", "ARNF"],
  ["Edge", "AJ", null],
  ["Ghislane", "JLN", null],
  ["Ghiradelli", "JRTL", null],
  ["Hugh", "H", null],
  ["Laugh", "LF", null],
  ["Gough", "KF", null],
  ["McHugh", "MK", null],
  ["Campbell", "KMPL", null],
  ["Accede", "AKST", null],
  ["Bacher", "PKR", null],
  ["Bellocchio", "PLX", null],
  ["Hochmeier", "HKMR", null],
  ["Chianti", "KNT", null],
  ["Focaccia", "FKX", null],
  ["Tagliaro", "TKLR", "TLR"],
  ["Cabrillo", "KPRL", "KPR"],
  ["Gallegos", "KLKS", "KKS"],
  ["Bajador", "PJTR", "PHTR"],
  ["Breaux", "PR", null],
  ["Zhao", "J", null],
  ["Filipowicz", "FLPT", "FLPF"],
  ["Mac Caffrey", "MKFR", null],
];

test("Double Metaphone gives the published keys", () => {
  const wrong: string[] = [];
  for (const [word, primary, secondary] of EXAMPLES) {
    const got = doubleMetaphone(word);
    if (got.primary !== primary || got.secondary !== secondary) {
      wrong.push(`${word}: ${got.primary},${got.secondary} (expected ${primary},${secondary})`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("the key length limits both keys; lower case is the same word", () => {
  assert.deepEqual(doubleMetaphone("Schwarzenegger", 6), {
    primary: "XRSNKR",
    secondary: "XFRTSN",
  });
  assert.deepEqual(doubleMetaphone("Smith", 2), { primary: "SM", secondary: "XM" });
  assert.deepEqual(doubleMetaphone("smith"), doubleMetaphone("SMITH"));
  assert.deepEqual(doubleMetaphone(""), { primary: "", secondary: null });
  assert.deepEqual(doubleMetaphone("Smith", 0), { primary: "", secondary: null });
  assert.deepEqual(doubleMetaphone("12-34"), { primary: "", secondary: null });
});

test("Metaphone: one string, the alternative after a comma", async () => {
  const w = await testWorld({});
  assert.deepEqual(
    w.lua(
      null,
      `return Metaphone ("Smith"), Metaphone ("Thomas"), Metaphone ("Smith", 2), Metaphone (""),
              Metaphone ("Smi\\0th")`,
    ),
    ["SM0,XMT", "TMS", "SM,XM", "", "SM,XM"],
  );
});

test("utils.metaphone: the primary key, and the alternative or nil", async () => {
  const w = await testWorld({});
  assert.deepEqual(w.lua(null, `return utils.metaphone ("Smith")`), ["SM0", "XMT"]);
  assert.deepEqual(w.lua(null, `return utils.metaphone ("Thomas")`), ["TMS", null]);
  assert.deepEqual(w.lua(null, `return utils.metaphone ("Jacqueline", 3)`), ["JKL", "AKL"]);
  assert.deepEqual(w.lua(null, `return utils.metaphone ("")`), ["", null]);
  assert.match(
    String(w.lua(null, `local ok, e = pcall (utils.metaphone) return e`)[0]),
    /bad argument #1 to '\?' \(string expected, got no value\)/,
  );
});
