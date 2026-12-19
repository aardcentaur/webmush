// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultsToml, folderFacts, isEdition, programName, readDefaults } from "./defaults.mjs";
import { loadRules, PLACEHOLDER_ADDRESS } from "../bundle/rules.mjs";
import { inventedLayers } from "../bundle/test-layers.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TESTDATA = path.join(ROOT, "proxy/crates/webmush-single/testdata");
const FACTS = {
  pageBuilt: "2026-01-02T03:04:05.000Z",
  bundleBytes: 12,
  bundleSha256: "ab",
  licenseTextBytes: 5,
  licenseTextSha256: "cd",
};

test("the binary's defaults carry a rules file's client settings, unchanged", () => {
  const { root, rules: invented } = inventedLayers();
  rmSync(root, { recursive: true, force: true });
  const file = {
    ...invented,
    edition: { ...invented.edition, source: "" },
    client: {
      target: "inventedmud",
      title: "Invented MUD",
      world: "worlds\\Invented MUD.mcl",
      skipPlugins: ["Skipped.xml", "Other Plugin.xml"],
      maskTypingDefault: true,
    },
    proxy: { listen: "127.0.0.1:8799" },
  };
  // A binary is given to others: without a source address its defaults are refused.
  assert.throws(
    () => defaultsToml(file, FACTS, "rules.json"),
    /has no source address set in rules\.json \("edition\.source"\)/,
  );
  const rules = {
    ...file,
    edition: { ...file.edition, source: "https://example.org/webmush-source" },
  };
  const d = readDefaults(defaultsToml(rules, FACTS, "rules.json"));
  assert.deepEqual(d.client, {
    target: rules.client.target,
    title: rules.client.title,
    world: rules.client.world,
    skip_plugins: rules.client.skipPlugins,
    mask_typing_default: true,
  });
  assert.deepEqual(d.binary, {
    name: "webmush-inventedmud",
    product: "Invented Edition",
    license: rules.edition.license,
    source: rules.edition.source,
    lead: [
      "Invented Edition is licensed under an invented license, version 3.",
      "Based on an invented stock, Copyright Nobody, and an invented package, Copyright 2002 " +
        "Nobody Else.",
      "WebMUSH's own source code is under the MIT license.",
      "This program comes with no warranty. You may redistribute it under the terms of an " +
        "invented license, version 3, reproduced below.",
      "Source code: https://example.org/webmush-source",
    ],
    placeholder_address: PLACEHOLDER_ADDRESS,
    page_built: FACTS.pageBuilt,
    bundle_bytes: FACTS.bundleBytes,
    bundle_sha256: FACTS.bundleSha256,
    license_text_bytes: FACTS.licenseTextBytes,
    license_text_sha256: FACTS.licenseTextSha256,
  });
  assert.equal(programName(rules.client), "webmush-inventedmud");
  // Without an address in the rules, the relay section holds only listen.
  assert.deepEqual(d.relay, { listen: "127.0.0.1:8799" });
});

test("the relay section carries the rules' listen, and their MUD address when given", () => {
  const rules = JSON.parse(readFileSync(path.join(TESTDATA, "rules.json"), "utf8"));
  assert.equal(rules.proxy.address, undefined, "the test build keeps a build without an address");
  const without = defaultsToml(rules, FACTS, "r.json");
  assert.match(without, /\n\[relay\]\nlisten = "127\.0\.0\.1:8799"\n$/);
  assert.deepEqual(readDefaults(without).relay, { listen: "127.0.0.1:8799" });
  const withAddress = {
    ...rules,
    proxy: { listen: "127.0.0.1:8742", address: "127.0.0.1:4000", maxConnections: 512 },
  };
  const text = defaultsToml(withAddress, FACTS, "r.json");
  assert.match(text, /\n\[relay\]\nlisten = "127\.0\.0\.1:8742"\naddress = "127\.0\.0\.1:4000"\n$/);
  assert.deepEqual(readDefaults(text).relay, {
    listen: "127.0.0.1:8742",
    address: "127.0.0.1:4000",
  });
  // Everything before the relay section is the same either way.
  assert.equal(
    text.slice(0, text.indexOf("[relay]")),
    defaultsToml({ ...rules, proxy: { listen: "127.0.0.1:8742" } }, FACTS, "r.json").slice(
      0,
      text.indexOf("[relay]"),
    ),
  );
  // The example configuration's placeholder is not a MUD to build in.
  assert.throws(
    () =>
      defaultsToml(
        { ...rules, proxy: { listen: "127.0.0.1:8742", address: PLACEHOLDER_ADDRESS } },
        FACTS,
        "r.json",
      ),
    /r\.json: "proxy\.address" is the example configuration's placeholder/,
  );
});

test("the relay section lists the rules' web access as written, and only when there is any", () => {
  const rules = JSON.parse(readFileSync(path.join(TESTDATA, "rules.json"), "utf8"));
  const without = defaultsToml(rules, FACTS, "r.json");
  assert.doesNotMatch(without, /web_access/);
  assert.equal(
    defaultsToml({ ...rules, proxy: { ...rules.proxy, webAccess: [] } }, FACTS, "r.json"),
    without,
  );
  const sites = ["HTTPS://Raw.GitHubUserContent.com/owner/repo/", "https://api.example.org/status"];
  const text = defaultsToml(
    { ...rules, proxy: { ...rules.proxy, webAccess: sites } },
    FACTS,
    "r.json",
  );
  assert.match(
    text,
    /\n\[relay\]\nlisten = "127\.0\.0\.1:8799"\nweb_access = \["HTTPS:\/\/Raw\.GitHubUserContent\.com\/owner\/repo\/", "https:\/\/api\.example\.org\/status"\]\n$/,
  );
  assert.deepEqual(readDefaults(text).relay, { listen: "127.0.0.1:8799", web_access: sites });
  assert.equal(text.slice(0, text.indexOf("web_access")), without);
  // An entry the relay would refuse stops it, naming the entry.
  assert.throws(
    () =>
      defaultsToml(
        { ...rules, proxy: { ...rules.proxy, webAccess: ["https://localhost/"] } },
        FACTS,
        "r.json",
      ),
    /r\.json: "proxy\.webAccess": "https:\/\/localhost\/" is localhost/,
  );
});

test("the test build's defaults file is the one the generator makes from its rules", () => {
  const rulesFile = path.join(TESTDATA, "rules.json");
  const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
  const facts = folderFacts(path.join(TESTDATA, "web"), { bundle: false });
  const made = defaultsToml(rules, facts, "proxy/crates/webmush-single/testdata/rules.json");
  assert.equal(
    readFileSync(path.join(TESTDATA, "defaults.toml"), "utf8"),
    made,
    "testdata/defaults.toml is stale: run node tools/release/defaults.mjs " +
      "proxy/crates/webmush-single/testdata/rules.json proxy/crates/webmush-single/testdata/web " +
      "proxy/crates/webmush-single/testdata/defaults.toml --no-bundle",
  );
});

test("the test build with a built-in address is WebMUSH itself, with the defaults file its rules make", () => {
  const rulesFile = path.join(TESTDATA, "rules-address.json");
  const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
  // Its folder is the plain test build's without the license text of a
  // whole, which a build without an edition does not have.
  const web = path.join(TESTDATA, "web-stock");
  const facts = folderFacts(web, { bundle: false, edition: false });
  const made = defaultsToml(
    rules,
    facts,
    "proxy/crates/webmush-single/testdata/rules-address.json",
  );
  assert.equal(
    readFileSync(path.join(TESTDATA, "defaults-address.toml"), "utf8"),
    made,
    "testdata/defaults-address.toml is stale: run node tools/release/defaults.mjs " +
      "proxy/crates/webmush-single/testdata/rules-address.json " +
      "proxy/crates/webmush-single/testdata/web-stock " +
      "proxy/crates/webmush-single/testdata/defaults-address.toml --no-bundle",
  );
  // It is the plain test build's client as WebMUSH itself ("aboutLead" in
  // place of "edition"), with a loopback MUD address built in and its own
  // listening port, so the two builds can run side by side.
  const plain = JSON.parse(readFileSync(path.join(TESTDATA, "rules.json"), "utf8"));
  const { aboutLead, ...rest } = rules;
  const { edition: _e, ...plainRest } = plain;
  assert.deepEqual({ ...rest, proxy: plain.proxy }, plainRest);
  assert.equal(typeof aboutLead, "string");
  assert.equal(rules.edition, undefined);
  assert.equal(rules.proxy.address, "127.0.0.1:4000");
  assert.notEqual(rules.proxy.listen, plain.proxy.listen);
  assert.match(rules.proxy.listen, /^127\.0\.0\.1:\d+$/);
  // The folder is the plain one's but for the license text of a whole and
  // the preloaded files' notices, which lead with no edition's lines.
  const files = (dir) =>
    readdirSync(dir, { recursive: true })
      .map((n) => String(n).split(path.sep).join("/"))
      .filter((n) => statSync(path.join(dir, n)).isFile())
      .sort();
  const plainFiles = files(path.join(TESTDATA, "web"));
  assert.deepEqual(
    files(web),
    plainFiles.filter((f) => f !== "bundle/COPYING.txt"),
  );
  for (const f of files(web).filter((f) => f !== "bundle/NOTICES.txt")) {
    assert.ok(
      readFileSync(path.join(web, f)).equals(readFileSync(path.join(TESTDATA, "web", f))),
      f,
    );
  }
});

test('Midgaard\'s rules ("aboutLead") make the defaults of WebMUSH itself', () => {
  const name = "tools/bundle/midgaard.json";
  const rules = loadRules(path.join(ROOT, name), { name, distributed: true });
  assert.equal(rules.edition, undefined);
  const facts = { pageBuilt: FACTS.pageBuilt, bundleBytes: 12, bundleSha256: "ab" };
  const text = defaultsToml(rules, facts, name);
  const d = readDefaults(text);
  assert.equal(isEdition(d), false);
  // The lead is the rules' text and nothing else; no license of a whole, no
  // source address, no license text.
  assert.deepEqual(d.binary, {
    name: "webmush-midgaard",
    product: "WebMUSH",
    lead: [rules.aboutLead],
    placeholder_address: PLACEHOLDER_ADDRESS,
    page_built: FACTS.pageBuilt,
    bundle_bytes: 12,
    bundle_sha256: "ab",
  });
  assert.doesNotMatch(text, /^(license|source|license_text_bytes|license_text_sha256) = /m);
  assert.deepEqual(d.client, {
    target: rules.client.target,
    title: rules.client.title,
    world: rules.client.world,
    skip_plugins: rules.client.skipPlugins,
    mask_typing_default: rules.client.maskTypingDefault === true,
  });
  assert.deepEqual(d.relay, { listen: rules.proxy.listen, address: rules.proxy.address });
  // Facts with a license text change nothing: there is none to name.
  assert.equal(
    defaultsToml(rules, { ...facts, licenseTextBytes: 5, licenseTextSha256: "cd" }, name),
    text,
  );

  // The command line reads the folder as WebMUSH's own: no license text
  // needed, and one that is there is refused as another build's.
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-defaults-stock-"));
  try {
    cpSync(path.join(TESTDATA, "web-stock"), path.join(dir, "web"), { recursive: true });
    const run = () =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("./defaults.mjs", import.meta.url)),
          path.join(ROOT, name),
          "web",
          "out/defaults.toml",
          "--no-bundle",
        ],
        { cwd: dir, encoding: "utf8" },
      );
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const made = readDefaults(readFileSync(path.join(dir, "out", "defaults.toml"), "utf8"));
    assert.deepEqual(made.binary.lead, [rules.aboutLead]);
    assert.equal(made.binary.license_text_bytes, undefined);
    writeFileSync(path.join(dir, "web", "bundle", "COPYING.txt"), "terms");
    const refused = run();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /COPYING\.txt is there, but these rules have no "edition"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("folder facts: the page's build time, and the bundle's size and SHA-256", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-release-facts-"));
  try {
    assert.throws(() => folderFacts(dir, { bundle: false }), /build\.json is missing/);
    writeFileSync(path.join(dir, "build.json"), JSON.stringify({ built: FACTS.pageBuilt }));
    assert.throws(() => folderFacts(dir, { bundle: false }), /COPYING\.txt is missing/);
    mkdirSync(path.join(dir, "bundle"));
    writeFileSync(path.join(dir, "bundle", "COPYING.txt"), "");
    assert.throws(() => folderFacts(dir, { bundle: false }), /COPYING\.txt is empty/);
    writeFileSync(path.join(dir, "bundle", "COPYING.txt"), "terms");
    assert.throws(() => folderFacts(dir, { bundle: true }), /webmush\.bundle is missing/);
    writeFileSync(path.join(dir, "bundle", "webmush.bundle"), "twelve bytes");
    const f = folderFacts(dir, { bundle: true });
    assert.deepEqual(f, {
      pageBuilt: FACTS.pageBuilt,
      bundleBytes: 12,
      bundleSha256: createHash("sha256").update("twelve bytes").digest("hex"),
      licenseTextBytes: 5,
      licenseTextSha256: createHash("sha256").update("terms").digest("hex"),
    });
    assert.deepEqual(folderFacts(dir, { bundle: false }).bundleBytes, 0);
    // A folder for WebMUSH itself has no license text of a whole to measure,
    // and one that is there is another build's.
    assert.throws(
      () => folderFacts(dir, { bundle: true, edition: false }),
      /COPYING\.txt is there, but these rules have no "edition"/,
    );
    rmSync(path.join(dir, "bundle", "COPYING.txt"));
    assert.deepEqual(folderFacts(dir, { bundle: true, edition: false }), {
      pageBuilt: FACTS.pageBuilt,
      bundleBytes: 12,
      bundleSha256: createHash("sha256").update("twelve bytes").digest("hex"),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("values that need escaping survive the round trip; missing settings are refused", () => {
  const rules = {
    edition: {
      name: "An Edition",
      license: 'a "quoted" license',
      licenseFile: "COPYING.txt",
      source: "https://example.org/webmush-source",
    },
    layers: [],
    client: {
      target: "t",
      title: "A \\ title",
      world: 'worlds\\Wörld "x".mcl',
      skipPlugins: [],
      maskTypingDefault: false,
    },
    proxy: { listen: "127.0.0.1:8799" },
  };
  const d = readDefaults(defaultsToml(rules, FACTS, "r.json"));
  assert.equal(d.client.world, rules.client.world);
  assert.equal(d.client.title, rules.client.title);
  assert.equal(d.binary.license, rules.edition.license);
  assert.deepEqual(d.client.skip_plugins, []);
  assert.equal(d.binary.placeholder_address, PLACEHOLDER_ADDRESS);
  // The masking default is true or false, and the rules must say which.
  assert.equal(d.client.mask_typing_default, false);
  assert.throws(
    () =>
      defaultsToml({ ...rules, client: { ...rules.client, maskTypingDefault: "yes" } }, FACTS, "r"),
    /client\.maskTypingDefault is "yes", not true or false/,
  );
  const { maskTypingDefault: _m, ...noMask } = rules.client;
  assert.throws(
    () => defaultsToml({ ...rules, client: noMask }, FACTS, "r"),
    /"client" is missing the key "maskTypingDefault"/,
  );
  const { world: _w, ...noWorld } = rules.client;
  assert.throws(
    () => defaultsToml({ ...rules, client: noWorld }, FACTS, "r"),
    /"client" is missing the key "world"/,
  );
  const { license: _l, ...noLicense } = rules.edition;
  assert.throws(
    () => defaultsToml({ ...rules, edition: noLicense }, FACTS, "r"),
    /"edition" is missing the key "license"/,
  );
  const { edition: _e, ...noEdition } = rules;
  assert.throws(() => defaultsToml(noEdition, FACTS, "r"), /neither "edition" nor "aboutLead"/);
  // With "aboutLead" in place of "edition" it is WebMUSH itself: no license
  // of a whole, no source address, the lead word for word.
  const stock = readDefaults(defaultsToml({ ...noEdition, aboutLead: "A lead." }, FACTS, "r"));
  assert.equal(isEdition(stock), false);
  assert.deepEqual(stock.binary.lead, ["A lead."]);
  assert.equal(stock.binary.product, "WebMUSH");
  const unfilled = {
    ...rules,
    layers: [
      {
        name: "Invented package",
        work: "w",
        copyright: "FILL IN: later",
        input: "pkg",
        folder: "MUSHclient",
      },
    ],
  };
  assert.throws(
    () => defaultsToml(unfilled, FACTS, "r.json"),
    /the Invented package's copyright line has not been filled in: r\.json/,
  );
  assert.equal(d.binary.lead.at(-1), "Source code: https://example.org/webmush-source");
  assert.throws(
    () =>
      defaultsToml(
        { ...rules, edition: { ...rules.edition, source: "http://example.org/x" } },
        FACTS,
        "r.json",
      ),
    /not an https:\/\/ address/,
  );
});

test("a rules file outside the repository: paths from the current folder, named as given", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-defaults-outside-"));
  try {
    cpSync(path.join(TESTDATA, "rules.json"), path.join(dir, "edition", "rules.json"));
    cpSync(path.join(TESTDATA, "web"), path.join(dir, "web"), { recursive: true });
    const r = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("./defaults.mjs", import.meta.url)),
        "edition/rules.json",
        "web",
        "out/defaults.toml",
        "--no-bundle",
      ],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const text = readFileSync(path.join(dir, "out", "defaults.toml"), "utf8");
    assert.match(text, /^# Made by tools\/release\/defaults\.mjs from edition\/rules\.json; /m);
    // The same settings as made from the repository's copy, but for the name.
    const ours = readFileSync(path.join(TESTDATA, "defaults.toml"), "utf8");
    assert.equal(
      text,
      ours.replace("proxy/crates/webmush-single/testdata/rules.json", "edition/rules.json"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
