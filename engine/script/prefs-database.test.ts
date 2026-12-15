// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// GetInfo (82): the global preferences database, made in the store when its
// path is first asked for, with MUSHclient's tables and the values
// GetGlobalOption answers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { INSTALL, testWorld, worldXml } from "./world-testing.test.ts";
import { createDatabaseFunctions, createStorageRegistry } from "../storage/registry.ts";
import { GLOBAL_OPTIONS } from "../storage/global-options.ts";
import { preferencesSql } from "./prefs-database.ts";

async function world() {
  return await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    setup: {
      sessionRegistries: (parts) => [
        createStorageRegistry({ storage: parts.session.storage! }),
        createDatabaseFunctions().registry,
      ],
    },
  });
}

test("GetInfo (82) is the database beside the program, made with MUSHclient's tables", async () => {
  const w = await world();
  const path = `${INSTALL}mushclient_prefs.sqlite`;
  assert.equal((w.storage.stat(path) as { kind: string }).kind, "error", "not made before");
  assert.deepEqual(w.lua(null, `return GetInfo (82)`), [path]);
  assert.equal((w.storage.stat(path) as { kind: string }).kind, "file");
  const got = w.lua(
    null,
    `assert (DatabaseOpen ("p", GetInfo (82), 1) == 0)
     local version = DatabaseGetField ("p", "SELECT value FROM control WHERE name = 'database_version'")
     local locale = DatabaseGetField ("p", "SELECT value FROM prefs WHERE name = 'Locale'")
     local dlls = DatabaseGetField ("p", "SELECT value FROM prefs WHERE name = 'AllowLoadingDlls'")
     local quote = DatabaseGetField ("p", "SELECT value FROM prefs WHERE name = 'WordDelimiters'")
     local count = DatabaseGetField ("p", "SELECT COUNT(*) FROM prefs")
     local worlds = DatabaseGetField ("p", "SELECT COUNT(*) FROM worlds")
     local same = true
     for _, name in ipairs (GetGlobalOptionList ()) do
       local v = DatabaseGetField ("p", "SELECT value FROM prefs WHERE name = '" .. name .. "'")
       if v ~= tostring (GetGlobalOption (name)) then same = name end
     end
     DatabaseClose ("p")
     return version, locale, dlls, quote, count, worlds, same`,
  );
  assert.deepEqual(got, [1, "EN", "0", ".,()[]\"'", GLOBAL_OPTIONS.length, 0, true]);
});

test("a database already there is left as it is", async () => {
  const w = await world();
  w.lua(
    null,
    `DatabaseOpen ("p", GetInfo (82), 6)
     assert (DatabaseExec ("p", "UPDATE prefs SET value = 'FR' WHERE name = 'Locale'") == 0)
     DatabaseClose ("p")`,
  );
  const got = w.lua(
    null,
    `DatabaseOpen ("q", GetInfo (82), 1)
     local v = DatabaseGetField ("q", "SELECT value FROM prefs WHERE name = 'Locale'")
     DatabaseClose ("q")
     return v`,
  );
  assert.deepEqual(got, ["FR"]);
});

test("text values have their quotes doubled, as MUSHclient writes them", () => {
  assert.match(preferencesSql(), /VALUES \('WordDelimiters', '\.,\(\)\[\]"'''\);/);
  assert.match(preferencesSql(), /VALUES \('AllowLoadingDlls', 0\);/);
});
