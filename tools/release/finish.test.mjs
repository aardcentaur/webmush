// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadRules } from "../bundle/rules.mjs";
import { defaultsToml, readDefaults } from "./defaults.mjs";
import { crateVersion, parseVersionLine, readmeText, versionLineFor, wrap } from "./finish.mjs";

const SCRIPT = fileURLToPath(new URL("./finish.mjs", import.meta.url));
const RULES = {
  edition: {
    name: "WebMUSH Test Edition",
    license: "an invented test license",
    licenseFile: "COPYING.txt",
    source: "https://example.org/webmush-source",
  },
  layers: [],
  client: {
    target: "testmud",
    title: "Test MUD",
    world: "worlds\\Test MUD.mcl",
    skipPlugins: ["A_Plugin.xml", "Another.xml"],
    maskTypingDefault: false,
  },
  proxy: { listen: "127.0.0.1:8799" },
};
const LICENSE_TEXT = "an invented stand-in license text\n";
const FACTS = {
  pageBuilt: "2026-01-01T00:00:00.000Z",
  bundleBytes: 0,
  bundleSha256: "",
  licenseTextBytes: LICENSE_TEXT.length,
  licenseTextSha256: createHash("sha256").update(LICENSE_TEXT).digest("hex"),
};
const VERSION =
  "webmush-testmud 0.1.0 (x86_64-unknown-linux-musl); client page built 2026-01-01T00:00:00.000Z; no preloaded bundle; source code https://example.org/webmush-source";

test("the version line gives the name, version and platform", () => {
  assert.deepEqual(parseVersionLine(VERSION), {
    name: "webmush-testmud",
    version: "0.1.0",
    platform: "x86_64-unknown-linux-musl",
  });
  assert.throws(() => parseVersionLine("webmush-proxy 0.1.0"), /not a version line/);
});

test("README.txt: plain text within 79 columns, the headers to keep, no real host names", () => {
  const text = readmeText({
    file: "webmush-testmud-x86_64-unknown-linux-musl",
    name: "webmush-testmud",
    platform: "x86_64-unknown-linux-musl",
    versionLine: VERSION,
    defaults: {
      binary: {
        product: RULES.edition.name,
        license: RULES.edition.license,
        source: RULES.edition.source,
        lead: ["WebMUSH Test Edition is licensed under an invented test license."],
        page_built: FACTS.pageBuilt,
        bundle_bytes: 19756490,
        bundle_sha256: "f".repeat(64),
      },
      client: {
        target: "testmud",
        title: "Test MUD",
        world: RULES.client.world,
        skip_plugins: RULES.client.skipPlugins,
      },
    },
  });
  const long = text.split("\n").filter((l) => l.length > 79);
  assert.deepEqual(long, []);
  for (const s of [
    "Cross-Origin-Opener-Policy: same-origin",
    "Cross-Origin-Embedder-Policy: require-corp",
    "Cross-Origin-Resource-Policy: same-origin",
    "X-Content-Type-Options: nosniff",
    "proxy_set_header Upgrade",
    "location /mud/ {",
    "proxy_pass http://127.0.0.1:8740/;",
    "/mud/ui/index.html",
    "X-Forwarded-For",
    "--print-example-config",
    "--licenses",
    "[targets.testmud]",
    "A_Plugin.xml, Another.xml",
    "WebMUSH Test Edition is licensed under an invented test license.",
    "sha256sum -c SHA256SUMS",
    "beside this file as COPYING.txt",
  ]) {
    assert.ok(text.replace(/\s+/g, " ").includes(s), s);
  }
  const hosts = [...text.matchAll(/\b([a-z0-9-]+\.)+(net|org|com)\b/g)].map((m) => m[0]);
  assert.deepEqual([...new Set(hosts)].sort(), ["webmush.example.org"]);
  assert.equal(/[^\x20-\x7e\n]/.test(text), false, "ASCII only");
});

test("README.txt's license: the build's lines word for word and in order, then what --licenses prints", () => {
  const lead = [
    "Invented Edition is licensed under an invented license, version 3.",
    "Based on an invented stock, Copyright Nobody, and an invented package, Copyright 2002 " +
      "Nobody Else.",
    "WebMUSH's own source code is under the MIT license.",
    "This program comes with no warranty. You may redistribute it under the terms of an " +
      "invented license, version 3, reproduced below.",
    "Source code: https://example.org/webmush-source",
  ];
  const text = readmeText({
    file: "webmush-x-p",
    name: "webmush-x",
    platform: "p",
    versionLine: "webmush-x 0.1.0 (p); client page built x; bundle",
    defaults: {
      binary: {
        product: "Invented Edition",
        license: "an invented license, version 3",
        source: "https://example.org/webmush-source",
        lead,
        page_built: FACTS.pageBuilt,
        bundle_bytes: 1,
        bundle_sha256: "f".repeat(64),
      },
      client: { target: "x", title: "X", world: "w.mcl", skip_plugins: [] },
    },
  }).replace(/\s+/g, " ");
  const order = [
    ...lead,
    "the full text of the license of the whole",
    "WebMUSH's own license, and the third-party copyright and license notices",
  ].map((s) => {
    assert.ok(text.includes(s), s);
    return text.indexOf(s);
  });
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
});

test("README.txt: a build with the MUD's address built in runs on your own computer as it is", () => {
  const readme = (relay) =>
    readmeText({
      file: "webmush-testmud-p",
      name: "webmush-testmud",
      platform: "p",
      versionLine: VERSION,
      defaults: {
        binary: {
          lead: ["A lead."],
          page_built: FACTS.pageBuilt,
          bundle_bytes: 0,
          bundle_sha256: "",
        },
        client: { target: "testmud", title: "Test MUD", world: "w.mcl", skip_plugins: [] },
        ...(relay === undefined ? {} : { relay }),
      },
    });
  const before = readme(undefined);
  // Without a built-in address, the README is what it was: a listen alone
  // changes nothing.
  assert.equal(readme({ listen: "127.0.0.1:8742" }), before);
  assert.ok(!before.includes("own computer"));
  assert.ok(
    before
      .replace(/\s+/g, " ")
      .includes("Until the address is changed the program refuses to start."),
  );
  const text = readme({ listen: "127.0.0.1:8742", address: "127.0.0.1:4000" });
  assert.deepEqual(
    text.split("\n").filter((l) => l.length > 79),
    [],
  );
  const flat = text.replace(/\s+/g, " ");
  const own =
    "On your own computer no configuration is needed: run webmush-testmud-p and open the " +
    "address it prints, http://127.0.0.1:8742/, in the browser. Only that computer can " +
    "reach it. Ctrl-C stops it. On a server: 1. Copy webmush-testmud-p to the server";
  assert.ok(flat.includes(`RUNNING IT ${"-".repeat(79)} ${own}`), flat);
  assert.ok(flat.includes("The MUD's address, 127.0.0.1:4000, is built in;"));
  assert.ok(!flat.includes("Until the address is changed"));
  assert.ok(
    flat.includes("[targets.testmud] address: the MUD's host and port (optional; built in"),
  );
  assert.ok(flat.includes("`webmush-testmud --help` says what it needs."));
  // A listening address others could reach is for a server only.
  const pub = readme({ listen: "0.0.0.0:8742", address: "127.0.0.1:4000" });
  assert.ok(!pub.includes("own computer"));
  assert.ok(pub.replace(/\s+/g, " ").includes("is built in;"));
});

test("wrap breaks at spaces within the width", () => {
  assert.equal(wrap("aa bb cc", 5), "aa bb\ncc");
  assert.equal(wrap("aa bb", 79, "  "), "  aa bb");
});

test("the release folder holds the binary under its platform name, COPYING.txt, README.txt and SHA256SUMS", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-release-finish-"));
  try {
    // A stand-in binary that answers --version as the real one does.
    const bin = path.join(dir, "built");
    writeFileSync(bin, `#!/bin/sh\n[ "$1" = --version ] && echo '${VERSION}'\n`);
    chmodSync(bin, 0o755);
    const defaults = path.join(dir, "defaults.toml");
    writeFileSync(defaults, defaultsToml(RULES, FACTS, "rules.json"));
    const web = path.join(dir, "web");
    mkdirSync(path.join(web, "bundle"), { recursive: true });
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), LICENSE_TEXT);
    const out = path.join(dir, "release");
    mkdirSync(out);
    writeFileSync(path.join(out, "webmush-testmud-old-platform"), "from an earlier build");
    writeFileSync(path.join(out, "NOTES.txt"), "the owner's own notes");
    mkdirSync(path.join(out, "x86_64-unknown-linux-musl"));
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "--as",
        "testbinary",
        "--bin",
        bin,
        "--defaults",
        defaults,
        "--web",
        web,
        "--out",
        out,
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /stand-in/, "the license text is never printed");
    // Every line begins with the make target the caller names.
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 4);
    assert.ok(
      lines.every((l) => l.startsWith("testbinary: ")),
      r.stdout,
    );
    const made = path.join(out, "webmush-testmud-x86_64-unknown-linux-musl");
    assert.equal(lines[0], `testbinary: ${made} (${statSync(made).size} bytes)`);
    const file = "webmush-testmud-x86_64-unknown-linux-musl";
    assert.deepEqual(readdirSync(out).sort(), [
      "COPYING.txt",
      "NOTES.txt",
      "README.txt",
      "SHA256SUMS",
      file,
      "x86_64-unknown-linux-musl",
    ]);
    assert.equal(readFileSync(path.join(out, "COPYING.txt"), "utf8"), LICENSE_TEXT);
    const sums = readFileSync(path.join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    for (const [i, f] of [file, "COPYING.txt", "README.txt"].entries()) {
      const hex = createHash("sha256")
        .update(readFileSync(path.join(out, f)))
        .digest("hex");
      assert.equal(sums[i], `${hex}  ${f}`);
    }
    assert.ok(existsSync(path.join(out, file)));

    // A license text other than the one built in, or none, is refused.
    const run = () =>
      spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--as",
          "testbinary",
          "--bin",
          bin,
          "--defaults",
          defaults,
          "--web",
          web,
          "--out",
          out,
        ],
        { encoding: "utf8" },
      );
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), "another text\n");
    assert.match(run().stderr, /not the license text the binary was built with/);
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), "");
    assert.match(run().stderr, /missing or empty/);
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), LICENSE_TEXT);

    // A binary for another MUD than the defaults is refused.
    writeFileSync(
      defaults,
      defaultsToml({ ...RULES, client: { ...RULES.client, target: "other" } }, FACTS, "r"),
    );
    const wrong = run();
    assert.equal(wrong.status, 1);
    assert.match(
      wrong.stderr,
      /^testbinary: the binary is webmush-testmud, the defaults are for webmush-other/,
    );
    // Without the make target to name, nothing is done.
    const unnamed = spawnSync(
      process.execPath,
      [SCRIPT, "--bin", bin, "--defaults", defaults, "--web", web, "--out", out],
      { encoding: "utf8" },
    );
    assert.equal(unnamed.status, 2);
    assert.match(unnamed.stderr, /usage: node tools\/release\/finish\.mjs --as TARGET/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cross-built binary is not run: its version line is made from the defaults", () => {
  const d = {
    binary: {
      name: "webmush-testmud",
      page_built: FACTS.pageBuilt,
      bundle_bytes: 0,
      bundle_sha256: "",
      source: "https://example.org/webmush-source",
    },
  };
  assert.equal(versionLineFor(d, "0.1.0", "x86_64-unknown-linux-musl"), VERSION);
  const withBundle = { binary: { ...d.binary, bundle_bytes: 9, bundle_sha256: "ab" } };
  assert.match(
    versionLineFor(withBundle, "1.2.3", "p"),
    /; bundle 9 bytes, sha256 ab; source code https:\/\/example\.org\/webmush-source$/,
  );
  assert.match(crateVersion(), /^\d+\.\d+\.\d+/);

  const dir = mkdtempSync(path.join(tmpdir(), "webmush-release-cross-"));
  try {
    // A file that is no program at all: with --target it is never run.
    const bin = path.join(dir, "built");
    writeFileSync(bin, "not a program for this machine");
    const defaults = path.join(dir, "defaults.toml");
    writeFileSync(defaults, defaultsToml(RULES, FACTS, "rules.json"));
    const web = path.join(dir, "web");
    mkdirSync(path.join(web, "bundle"), { recursive: true });
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), LICENSE_TEXT);
    const out = path.join(dir, "out");
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "--as",
        "testbinary",
        "--bin",
        bin,
        "--defaults",
        defaults,
        "--web",
        web,
        "--out",
        out,
        "--target",
        "x86_64-unknown-linux-musl",
      ],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const file = "webmush-testmud-x86_64-unknown-linux-musl";
    assert.ok(readdirSync(out).includes(file));
    assert.match(
      r.stdout,
      /not run here\. On the server: \.\/webmush-testmud-x86_64-unknown-linux-musl --version/,
    );
    assert.match(
      readFileSync(path.join(out, "README.txt"), "utf8"),
      /x86_64-unknown-linux-musl only/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// WebMUSH itself: Midgaard's rules, with "aboutLead" in place of "edition".
const STOCK_RULES = loadRules(fileURLToPath(new URL("../bundle/midgaard.json", import.meta.url)), {
  name: "tools/bundle/midgaard.json",
  distributed: true,
});
const STOCK_FACTS = { pageBuilt: FACTS.pageBuilt, bundleBytes: 0, bundleSha256: "" };
const STOCK_VERSION =
  "webmush-midgaard 0.1.0 (x86_64-unknown-linux-musl); client page built 2026-01-01T00:00:00.000Z; no preloaded bundle";

test("WebMUSH's own build: the version line names no source address", () => {
  const d = readDefaults(defaultsToml(STOCK_RULES, STOCK_FACTS, "midgaard.json"));
  assert.equal(versionLineFor(d, "0.1.0", "x86_64-unknown-linux-musl"), STOCK_VERSION);
  assert.equal(parseVersionLine(STOCK_VERSION).name, "webmush-midgaard");
});

test("WebMUSH's own README.txt: the rules' lead word for word, then WebMUSH's license as LICENSE.txt", () => {
  const defaults = readDefaults(defaultsToml(STOCK_RULES, STOCK_FACTS, "midgaard.json"));
  const text = readmeText({
    file: "webmush-midgaard-x86_64-unknown-linux-musl",
    name: "webmush-midgaard",
    platform: "x86_64-unknown-linux-musl",
    versionLine: STOCK_VERSION,
    defaults,
  });
  assert.deepEqual(
    text.split("\n").filter((l) => l.length > 79),
    [],
  );
  assert.equal(/[^\x20-\x7e\n]/.test(text), false, "ASCII only");
  // The lead, as its own paragraph right after the facts, then what
  // --licenses prints.
  const lead = wrap(STOCK_RULES.aboutLead);
  const facts = text.indexOf("  Bundle:   none (a test build)\n");
  assert.ok(facts > 0);
  assert.ok(
    text.startsWith(`\n\n${lead}\n\n`, facts + "  Bundle:   none (a test build)".length),
    text,
  );
  const flat = text.replace(/\s+/g, " ");
  assert.ok(
    flat.includes(
      "`webmush-midgaard --licenses` prints that text, then WebMUSH's license, which is also " +
        "beside this file as LICENSE.txt, and the third-party copyright and license notices",
    ),
    flat,
  );
  assert.ok(
    flat.includes("SHA256SUMS holds the SHA-256 of the binary, of LICENSE.txt and of this file:"),
  );
  for (const s of [
    "COPYING.txt",
    "license of the whole",
    "licensed under",
    "Source code",
    "warranty",
  ]) {
    assert.ok(!flat.includes(s), s);
  }
  // Everything else is the README any build has: the built-in address, the
  // way to run it on this computer.
  assert.ok(flat.includes("The MUD's address, 127.0.0.1:4000, is built in;"));
  assert.ok(flat.includes("On your own computer no configuration is needed"));
});

test("WebMUSH's own release folder: the binary, LICENSE.txt, README.txt and SHA256SUMS, no COPYING.txt", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-release-stock-"));
  try {
    const bin = path.join(dir, "built");
    writeFileSync(bin, "not a program for this machine");
    const defaults = path.join(dir, "defaults.toml");
    writeFileSync(defaults, defaultsToml(STOCK_RULES, STOCK_FACTS, "midgaard.json"));
    const web = path.join(dir, "web");
    mkdirSync(path.join(web, "bundle"), { recursive: true });
    const own = "an invented stand-in for WebMUSH's LICENSE\n";
    writeFileSync(path.join(web, "LICENSE"), own);
    const out = path.join(dir, "out");
    mkdirSync(out);
    // An edition's license text left from an earlier build would be untrue here.
    writeFileSync(path.join(out, "COPYING.txt"), "an earlier build's license text");
    writeFileSync(path.join(out, "NOTES.txt"), "notes of one's own");
    const run = () =>
      spawnSync(
        process.execPath,
        [
          SCRIPT,
          "--as",
          "stock",
          "--bin",
          bin,
          "--defaults",
          defaults,
          "--web",
          web,
          "--out",
          out,
          "--target",
          "x86_64-unknown-linux-musl",
        ],
        { encoding: "utf8" },
      );
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const file = "webmush-midgaard-x86_64-unknown-linux-musl";
    assert.deepEqual(readdirSync(out).sort(), [
      "LICENSE.txt",
      "NOTES.txt",
      "README.txt",
      "SHA256SUMS",
      file,
    ]);
    assert.equal(readFileSync(path.join(out, "LICENSE.txt"), "utf8"), own);
    const sums = readFileSync(path.join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    assert.equal(sums.length, 3);
    for (const [i, f] of [file, "LICENSE.txt", "README.txt"].entries()) {
      const hex = createHash("sha256")
        .update(readFileSync(path.join(out, f)))
        .digest("hex");
      assert.equal(sums[i], `${hex}  ${f}`);
    }
    const lines = r.stdout.trim().split("\n");
    assert.ok(
      lines.every((l) => l.startsWith("stock: ")),
      r.stdout,
    );
    assert.ok(
      lines.includes(
        `stock: ${path.join(out, "LICENSE.txt")}, WebMUSH's license: ${own.length} bytes, sha256 ` +
          createHash("sha256").update(own).digest("hex"),
      ),
      r.stdout,
    );
    assert.ok(lines.includes(`stock: ${STOCK_VERSION}`), r.stdout);

    // A folder holding an edition's license text is another build's.
    writeFileSync(path.join(web, "bundle", "COPYING.txt"), "terms");
    const other = run();
    assert.equal(other.status, 1);
    assert.match(other.stderr, /COPYING\.txt is there, but the binary has no license of its own/);
    rmSync(path.join(web, "bundle", "COPYING.txt"));
    // WebMUSH's license must travel with it.
    rmSync(path.join(web, "LICENSE"));
    assert.match(run().stderr, /LICENSE is missing or empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
