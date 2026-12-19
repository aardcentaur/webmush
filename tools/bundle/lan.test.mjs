// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every address here is invented (192.0.2.0/24 and 198.51.100.0/24 are set
// aside for documentation); none is read from the machine.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { clientConfig } from "./preloaded-client.mjs";
import { lanConfig, lanNotice, lanOrigins, machineNames, portOf } from "./lan.mjs";

const NAMES = { addresses: ["192.0.2.10", "198.51.100.7"], hostname: "Invented-Host.local" };
const PLAYER = clientConfig(
  {
    listen: "127.0.0.1:8799",
    target: "game",
    title: "The Game",
    address: "mud.example.org:4000",
    world: "worlds\\Game.mcl",
    skipPlugins: ["Plug.xml"],
  },
  "testclient",
);

test("the derived configuration differs only in listen, allow_public_listen and origins", () => {
  const derived = lanConfig(PLAYER, NAMES, "player.toml", "testclient");
  assert.match(derived, /^listen = "0\.0\.0\.0:8799"\nallow_public_listen = true$/m);
  assert.match(
    derived,
    /^allowed_origins = \["http:\/\/127\.0\.0\.1:8799", "http:\/\/localhost:8799", "http:\/\/192\.0\.2\.10:8799", "http:\/\/198\.51\.100\.7:8799", "http:\/\/invented-host\.local:8799"\]$/m,
  );
  const strip = (t) =>
    t.split("\n").filter((l) => !/^(listen|allow_public_listen|allowed_origins) =|^#|^$/.test(l));
  assert.deepEqual(strip(derived), strip(PLAYER));
  assert.equal((derived.match(/^listen =/gm) ?? []).length, 1);
  assert.equal((derived.match(/^allowed_origins =/gm) ?? []).length, 1);
});

test("origins the player added are kept; a missing origins line or an old switch is handled", () => {
  const mine = PLAYER.replace(
    /^allowed_origins = .*$/m,
    'allowed_origins = [\n  "http://127.0.0.1:8799",\n  "https://mine.example.net",\n]',
  ).replace(/^listen = .*$/m, 'listen = "127.0.0.1:8799"\nallow_public_listen = false');
  const derived = lanConfig(mine, NAMES, "p", "testclient");
  assert.match(derived, /"https:\/\/mine\.example\.net"/);
  assert.doesNotMatch(derived, /allow_public_listen = false/);
  assert.equal((derived.match(/^allow_public_listen = true$/gm) ?? []).length, 1);
  const none = lanConfig(PLAYER.replace(/^allowed_origins = .*\n/m, ""), NAMES, "p", "testclient");
  assert.match(none, /^allow_public_listen = true$/m);
  assert.match(none, /^allowed_origins = \["http:\/\/127\.0\.0\.1:8799"/m);
  // Top-level keys stay above the first table, as TOML requires.
  assert.ok(none.indexOf("allowed_origins") < none.indexOf("[targets."));
  assert.throws(() => lanConfig("[targets.x]\n", NAMES, "p", "testclient"), /no listen line/);
  // The make target named in the header is the caller's; there is no default.
  assert.match(
    lanConfig(PLAYER, NAMES, "p", "otherclient"),
    /^# Made from p by `make otherclient LAN=1`/,
  );
  const lanConfigAny = /** @type {(...args: unknown[]) => string} */ (lanConfig);
  assert.throws(() => lanConfigAny(PLAYER, NAMES, "p"), /needs the make target's name/);
});

test("origins: loopback first, each address, the host name in lower case, no duplicates", () => {
  assert.deepEqual(lanOrigins(80, { addresses: ["192.0.2.1", "192.0.2.1"], hostname: "" }), [
    "http://127.0.0.1:80",
    "http://localhost:80",
    "http://192.0.2.1:80",
  ]);
  assert.equal(portOf("127.0.0.1:8741"), 8741);
  assert.equal(portOf("[::1]:9"), 9);
  const real = machineNames();
  assert.ok(Array.isArray(real.addresses) && typeof real.hostname === "string");
  assert.ok(real.addresses.every((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && a !== "127.0.0.1"));
});

test("the notice: where it listens, the warning, and the ways that work, in order", () => {
  const text = lanNotice({ port: 8799, names: NAMES, file: "derived.toml", binary: "acmebinary" });
  for (const s of [
    "0.0.0.0:8799",
    "Ctrl-C",
    "Any machine on this network can reach it",
    "http://192.0.2.10:8799/",
    "http://invented-host.local:8799/",
    "not what browsers call a",
    "secure context",
    "Nothing will be saved",
    "ssh -L 8799:127.0.0.1:8799 Invented-Host.local",
    "needs no LAN=1",
    "chrome://flags/#unsafely-treat-insecure-origin-as-secure",
    "--unsafely-treat-insecure-origin-as-secure=http://192.0.2.10:8799",
    "dom.securecontext.allowlist",
    "Safari",
    "make acmebinary TARGET=x86_64-unknown-linux-musl",
  ]) {
    assert.ok(text.replace(/\s+/g, " ").includes(s.replace(/\s+/g, " ")), s);
  }
  assert.ok(text.indexOf("ssh -L") < text.indexOf("TARGET="), "the tunnel comes first");
  assert.ok(text.indexOf("TARGET=") < text.indexOf("chrome://flags"), "then the HTTPS route");
});

test("--lan writes the derived file and leaves the player's own file untouched", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-lan-"));
  try {
    // The derivation as main() runs it; the full build is tested in
    // preloaded-client.test.mjs, and the proxy's acceptance of such a file in the
    // proxy's conformance suite.
    const player = path.join(dir, "player.toml");
    const real = PLAYER.replace("mud.example.org", "real-mud.example.net");
    writeFileSync(player, real);
    const derived = path.join(dir, "derived.toml");
    writeFileSync(
      derived,
      lanConfig(readFileSync(player, "utf8"), NAMES, "player.toml", "testclient"),
    );
    assert.equal(readFileSync(player, "utf8"), real);
    assert.match(readFileSync(derived, "utf8"), /^# Made from player\.toml/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a binary target the notice leaves out the way that needs one and letters the rest", () => {
  const both = lanNotice({ port: 8799, names: NAMES, file: "derived.toml", binary: "acmebinary" });
  // The binary's make target is the caller's; there is no default.
  const other = lanNotice({
    port: 8799,
    names: NAMES,
    file: "derived.toml",
    binary: "otherbinary",
  });
  assert.equal(other, both.replace("make acmebinary TARGET=", "make otherbinary TARGET="));
  const lanNoticeAny = /** @type {(o: unknown) => string} */ (lanNotice);
  assert.throws(() => lanNoticeAny({ port: 8799, names: NAMES, file: "derived.toml" }), /binary/);
  assert.throws(
    () => lanNoticeAny({ port: 8799, names: NAMES, file: "derived.toml", binary: true }),
    /binary/,
  );
  assert.match(both, /\(b\) Phones, tablets and Safari[\s\S]*\(c\) Chrome[\s\S]*\(d\) Firefox/);
  const text = lanNotice({ port: 8799, names: NAMES, file: "derived.toml", binary: false });
  assert.doesNotMatch(text, /acmebinary|Phones, tablets and Safari: real HTTPS|use \(b\)|\(d\)/);
  assert.match(text, /\(a\) A computer[\s\S]*\(b\) Chrome[\s\S]*\(c\) Firefox/);
  assert.match(text, /have no such setting that is known\.$/);
});

test("a top-level web_access list is carried into the derived configuration unchanged", () => {
  const sites = ["HTTPS://Raw.GitHubUserContent.com/owner/repo/", "https://api.example.org/status"];
  const player = clientConfig(
    {
      listen: "127.0.0.1:8799",
      target: "game",
      title: "The Game",
      address: "mud.example.org:4000",
      world: "worlds\\Game.mcl",
      skipPlugins: ["Plug.xml"],
      webAccess: sites,
    },
    "testclient",
  );
  const line = player.split("\n").find((l) => l.startsWith("web_access = "));
  assert.ok(line);
  const derived = lanConfig(player, NAMES, "player.toml", "testclient");
  assert.equal(derived.split("\n").filter((l) => l === line).length, 1);
  // Still a top-level key: above the first table.
  assert.ok(derived.indexOf(line) < derived.indexOf("[targets."));
  const strip = (t) =>
    t.split("\n").filter((l) => !/^(listen|allow_public_listen|allowed_origins) =|^#|^$/.test(l));
  assert.deepEqual(strip(derived), strip(player));
  // Written over several lines by the player, it is carried as well.
  const wide = player.replace(line, `web_access = [\n  "${sites[0]}",\n  "${sites[1]}",\n]`);
  const wideDerived = lanConfig(wide, NAMES, "player.toml", "testclient");
  assert.ok(wideDerived.includes(`web_access = [\n  "${sites[0]}",\n  "${sites[1]}",\n]`));
  assert.ok(wideDerived.indexOf("web_access") < wideDerived.indexOf("[targets."));
});
