// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { layBundle, noticeEntries } from "./layers.mjs";
import {
  ANY_HTTPS_SITE,
  inputProblems,
  loadRules,
  mergeRules,
  normalizeWebAccess,
  PLACEHOLDER_ADDRESS,
  readSources,
  rulesProblems,
  webAccessEntryProblem,
} from "./rules.mjs";
import { git, inventedLayers, pinInputs, put } from "./test-layers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const read = (f) => JSON.parse(readFileSync(path.join(HERE, f), "utf8"));

/** A well-formed client file with every key, for the checker's tests. */
function full() {
  return {
    base: "stock-install",
    excludeExtensions: [".exe"],
    neverReplaced: { extensions: [".db"], folders: ["state"] },
    layers: [
      {
        name: "A package",
        work: "a package",
        copyright: "Copyright Nobody",
        input: "pkg",
        folder: "MUSHclient",
        exclude: ["private\\"],
        keep: ["private\\kept.txt"],
        add: [{ from: "docs/COPYING.txt", to: "COPYING.txt" }],
      },
    ],
    notices: [{ name: "A package", texts: ["COPYING.txt"] }],
    edition: {
      name: "An Edition",
      license: "an invented license",
      licenseFile: "licenses\\own.txt",
      licenseSha256: "0".repeat(64),
      source: "https://example.org/webmush-source",
    },
    client: {
      target: "game",
      title: "The Game",
      world: "worlds\\Game.mcl",
      newWorld: { name: "Game", id: "0123456789abcdef01234567", encoding: "utf-8" },
      skipPlugins: ["Plug.xml"],
      maskTypingDefault: false,
      icon: "site/favicon.ico",
    },
    proxy: { listen: "127.0.0.1:8799", address: "mud.example.net:23", maxConnections: 10 },
  };
}

test("the repository's rules files pass the check: the base as a base, the clients merged over it", () => {
  assert.deepEqual(
    rulesProblems(read("stock-install.json"), "stock-install.json", { base: true }),
    [],
  );
  for (const f of ["midgaard.json"]) {
    assert.deepEqual(rulesProblems(read(f), f), [], f);
    const merged = loadRules(path.join(HERE, f));
    assert.deepEqual(rulesProblems(merged, f), [], f);
  }
  const testdata = path.join(ROOT, "proxy/crates/webmush-single/testdata/rules.json");
  assert.deepEqual(rulesProblems(JSON.parse(readFileSync(testdata, "utf8")), "rules.json"), []);
  assert.deepEqual(rulesProblems(full(), "r.json"), []);
});

test("a layer of added files alone passes the check", () => {
  /** @type {any} */
  const r = full();
  delete r.layers[0].folder;
  assert.deepEqual(rulesProblems(r, "r.json"), []);
});

test("the check refuses a key it does not know, at every level", () => {
  /** @type {[(r: any) => unknown, string][]} */
  const cases = [
    [(r) => (r.about = ["words"]), 'r.json has an unknown key "about"'],
    [
      (r) => (r.layers[0].origin = "x"),
      'r.json: layers[0] ("A package") has an unknown key "origin"',
    ],
    [
      (r) => (r.layers[0].noticeName = "x"),
      'layers[0] ("A package") has an unknown key "noticeName"',
    ],
    [
      (r) => (r.layers[0].add[0].mode = 1),
      'layers[0] ("A package"): add[0] has an unknown key "mode"',
    ],
    [(r) => (r.notices[0].path = "x"), 'r.json: notices[0] has an unknown key "path"'],
    [(r) => (r.edition.product = "x"), 'r.json: "edition" has an unknown key "product"'],
    [
      (r) => (r.client.placeholderAddress = "x"),
      'r.json: "client" has an unknown key "placeholderAddress"',
    ],
    [(r) => (r.client.listen = "x"), 'r.json: "client" has an unknown key "listen"'],
    [(r) => (r.client.newWorld.date = "x"), '"client": "newWorld" has an unknown key "date"'],
    [(r) => (r.proxy.title = "x"), 'r.json: "proxy" has an unknown key "title"'],
    [(r) => (r.neverReplaced.ext = []), '"neverReplaced" in r.json has keys it does not know: ext'],
  ];
  for (const [change, want] of cases) {
    const r = full();
    change(r);
    const problems = rulesProblems(r, "r.json");
    assert.ok(
      problems.some((p) => p.includes(want)),
      `${want}\n${problems.join("\n")}`,
    );
  }
});

test("the check refuses a missing key and a value of the wrong type", () => {
  /** @type {[(r: any) => unknown, string][]} */
  const cases = [
    [(r) => delete r.layers[0].input, 'layers[0] ("A package") is missing the key "input"'],
    [
      (r) => delete r.layers[0].folder && delete r.layers[0].add,
      'must have one of "installer" and "folder", or "add" alone',
    ],
    [
      (r) => (r.layers[0].installer = "a.nsi"),
      'must have one of "installer" and "folder", or "add" alone',
    ],
    [(r) => delete r.layers[0].add[0].to, 'add[0] is missing the key "to"'],
    [(r) => delete r.notices[0].texts, 'notices[0] is missing the key "texts"'],
    [(r) => (r.notices[0].texts = []), 'notices[0]: "texts" names no file'],
    [(r) => delete r.edition.licenseFile, '"edition" is missing the key "licenseFile"'],
    [(r) => delete r.edition.source, '"edition" is missing the key "source"'],
    [(r) => delete r.client.maskTypingDefault, '"client" is missing the key "maskTypingDefault"'],
    [(r) => delete r.proxy.listen, '"proxy" is missing the key "listen"'],
    [(r) => delete r.proxy, 'r.json has "client" and no "proxy"'],
    [(r) => delete r.client, 'r.json has "proxy" and no "client"'],
    [(r) => (r.layers = {}), '"layers" must be a list'],
    [(r) => (r.excludeExtensions = ["dll"]), '"excludeExtensions" must be a list of extensions'],
    [(r) => (r.layers[0].input = "a/b"), '"input" must be the name of an outside source'],
    [(r) => (r.base = "../x"), '"base" must be the name of a base file'],
    [
      (r) => (r.client.maskTypingDefault = 1),
      "client.maskTypingDefault is 1, not true or false in r.json",
    ],
    [
      (r) => (r.client.skipPlugins = "Plug.xml"),
      '"skipPlugins" must be a list of plugin file names',
    ],
    [(r) => (r.proxy.maxConnections = 0), "proxy.maxConnections is 0, not a whole number"],
    [(r) => (r.proxy.listen = "8799"), '"listen" must be a host and port'],
    [(r) => (r.edition.licenseSha256 = "ABC"), '"licenseSha256" must be 64 hex digits'],
    [(r) => (r.edition.source = "http://x"), "is not an https:// address with a host"],
    [
      (r) => (r.layers[0].copyright = "FILL IN"),
      "the A package's copyright line has not been filled in: r.json",
    ],
    [(r) => (r.client.icon = "a.gif"), 'whose extension ".gif" is not one of .ico, .png, .svg'],
    [
      (r) => (r.layers[0].folder = "../outside"),
      '"folder" must be a path inside the input\'s folder',
    ],
    [
      (r) => (r.layers[0].add[0].from = "/etc/x"),
      '"from" must be a path inside the input\'s folder',
    ],
  ];
  for (const [change, want] of cases) {
    const r = full();
    change(r);
    const problems = rulesProblems(r, "r.json");
    assert.ok(
      problems.some((p) => p.includes(want)),
      `${want}\n${problems.join("\n")}`,
    );
  }
  assert.deepEqual(rulesProblems([], "r.json"), ["r.json is not a JSON object"]);
});

test("the check refuses a path of the wrong kind: \\ on disk, / in the bundle", () => {
  /** @type {[(r: any) => unknown, string][]} */
  const disk = [
    [(r) => (r.layers[0].folder = "a\\MUSHclient"), '"folder" is a path on disk'],
    [
      (r) => {
        delete r.layers[0].folder;
        r.layers[0].installer = "install\\mushclient.nsi";
      },
      '"installer" is a path on disk',
    ],
    [(r) => (r.layers[0].add[0].from = "docs\\COPYING.txt"), '"from" is a path on disk'],
    [(r) => (r.client.icon = "site\\favicon.ico"), "client.icon in r.json is a path on disk"],
  ];
  /** @type {[(r: any) => unknown, string][]} */
  const bundle = [
    [(r) => (r.layers[0].exclude = ["private/"]), '"exclude"[0] is a path in the bundle'],
    [(r) => (r.layers[0].keep = ["private/kept.txt"]), '"keep"[0] is a path in the bundle'],
    [(r) => (r.layers[0].add[0].to = "docs/COPYING.txt"), '"to" is a path in the bundle'],
    [(r) => (r.notices[0].texts = ["licenses/a.txt"]), '"texts"[0] is a path in the bundle'],
    [(r) => (r.client.world = "worlds/Game.mcl"), '"world" is a path in the bundle'],
    [(r) => (r.edition.licenseFile = "licenses/own.txt"), '"licenseFile" is a path in the bundle'],
  ];
  for (const [change, want] of [...disk, ...bundle]) {
    const r = full();
    change(r);
    const problems = rulesProblems(r, "r.json");
    assert.ok(
      problems.some((p) => p.includes(want)),
      `${want}\n${problems.join("\n")}`,
    );
  }
});

test("a client file has exactly one of edition and aboutLead", () => {
  const both = { ...full(), aboutLead: "A lead." };
  assert.ok(
    rulesProblems(both, "r.json").includes(
      'r.json has both "edition" and "aboutLead"; a named build leads with its own lines, so ' +
        "remove one",
    ),
  );
  const { edition: _e, ...neither } = full();
  assert.ok(
    rulesProblems(neither, "r.json").includes(
      'r.json has "client" and neither "edition" nor "aboutLead"; it needs one',
    ),
  );
  assert.deepEqual(rulesProblems({ ...neither, aboutLead: "A lead." }, "r.json"), []);
  assert.ok(
    rulesProblems({ ...neither, aboutLead: " " }, "r.json").includes(
      '"aboutLead" in r.json must be text that is not empty',
    ),
  );
  // Without a client, neither is needed: the layers alone.
  const { client: _c, proxy: _p, ...layersOnly } = neither;
  assert.deepEqual(rulesProblems(layersOnly, "r.json"), []);
});

test("a base file holds no client key", () => {
  const base = read("stock-install.json");
  for (const [k, v] of Object.entries(full())) {
    if (!["base", "edition", "aboutLead", "client", "proxy"].includes(k)) continue;
    const problems = rulesProblems({ ...base, [k]: v }, "b.json", { base: true });
    assert.ok(
      problems.includes(`b.json is a base file and cannot have ${JSON.stringify(k)}`),
      problems.join("\n"),
    );
  }
  const lead = rulesProblems({ ...base, aboutLead: "x" }, "b.json", { base: true });
  assert.ok(lead.includes('b.json is a base file and cannot have "aboutLead"'));
});

test("merging over a base: extensions joined, neverReplaced the client's, layers and notices the base's first", () => {
  const base = {
    excludeExtensions: [".dll", ".exe"],
    neverReplaced: { extensions: [".db"] },
    layers: [{ name: "Base layer", input: "a", folder: "x" }],
    notices: [{ name: "One", texts: ["a.txt"] }],
  };
  const own = {
    base: "b",
    excludeExtensions: [".EXE", ".chm"],
    layers: [{ name: "Own layer", input: "b", folder: "y" }],
    notices: [
      { name: "One", texts: ["b.txt"] },
      { name: "Two", texts: ["c.txt"] },
    ],
    aboutLead: "A lead.",
    client: full().client,
    proxy: { listen: "127.0.0.1:1" },
  };
  const merged = mergeRules(base, own);
  assert.deepEqual(merged.excludeExtensions, [".dll", ".exe", ".chm"]);
  assert.deepEqual(merged.neverReplaced, { extensions: [".db"] });
  assert.deepEqual(
    merged.layers.map((l) => l.name),
    ["Base layer", "Own layer"],
  );
  assert.deepEqual(
    merged.notices.map((n) => n.texts[0]),
    ["a.txt", "b.txt", "c.txt"],
  );
  assert.equal(merged.aboutLead, "A lead.");
  assert.ok(!("base" in merged));
  const replaced = mergeRules(base, { ...own, neverReplaced: { folders: ["state"] } });
  assert.deepEqual(replaced.neverReplaced, { folders: ["state"] });

  // loadRules finds the base beside the builder, or in the folder it is given.
  const dir = mkdtempSync(path.join(tmpdir(), "bundle-rules-"));
  try {
    writeFileSync(path.join(dir, "b.json"), JSON.stringify(base));
    writeFileSync(path.join(dir, "own.json"), JSON.stringify(own));
    assert.deepEqual(loadRules(path.join(dir, "own.json"), { bases: dir }), merged);
    // A base file with a client key is refused, naming it.
    writeFileSync(path.join(dir, "b.json"), JSON.stringify({ ...base, proxy: own.proxy }));
    assert.throws(
      () => loadRules(path.join(dir, "own.json"), { bases: dir }),
      /b\.json is a base file and cannot have "proxy"/,
    );
    writeFileSync(path.join(dir, "own.json"), JSON.stringify({ ...own, base: "absent" }));
    assert.throws(
      () => loadRules(path.join(dir, "own.json"), { bases: dir }),
      /cannot read the base file absent\.json of /,
    );
    // The merged rules are checked too: a named build's base layers need their credits.
    writeFileSync(path.join(dir, "b.json"), JSON.stringify(base));
    const { aboutLead: _l, ...named } = own;
    writeFileSync(
      path.join(dir, "own.json"),
      JSON.stringify({ ...named, layers: [], edition: full().edition }),
    );
    assert.throws(
      () => loadRules(path.join(dir, "own.json"), { bases: dir, name: "own.json" }),
      /the Base layer's copyright line has not been filled in: own\.json/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("midgaard.json names the base, and the base holds the stock layer and LuaSocket's files", () => {
  const base = read("stock-install.json");
  assert.equal(base.layers.length, 2);
  const [stock, luasocket] = base.layers;
  assert.equal(luasocket.name, "LuaSocket");
  assert.equal(luasocket.input, "luasocket");
  assert.ok(!("installer" in luasocket) && !("folder" in luasocket));
  assert.deepEqual(
    luasocket.add.map((a) => a.to),
    [
      "lua\\socket.lua",
      "lua\\ltn12.lua",
      "lua\\mime.lua",
      "socket\\ftp.lua",
      "socket\\headers.lua",
      "socket\\http.lua",
      "socket\\mbox.lua",
      "socket\\smtp.lua",
      "socket\\tp.lua",
      "socket\\url.lua",
      "licences\\LuaSocket 3.1.0 licence.txt",
    ],
  );
  assert.equal(stock.name, "Stock MUSHclient install");
  assert.equal(stock.input, "mushclient-fiendish");
  assert.equal(stock.installer, "install/mushclient.nsi");
  assert.equal(stock.work, "MUSHclient");
  assert.equal(stock.copyright, "Copyright 1995 onwards Nick Gammon");
  assert.deepEqual(base.neverReplaced, { extensions: [".db"], folders: ["state"] });
  for (const f of ["midgaard.json"]) {
    const own = read(f);
    assert.equal(own.base, "stock-install", f);
    assert.ok(!("excludeExtensions" in own) && !("neverReplaced" in own), f);
    const merged = loadRules(path.join(HERE, f));
    assert.deepEqual(merged.layers[0], stock, f);
    assert.deepEqual(merged.excludeExtensions, base.excludeExtensions, f);
    assert.deepEqual(merged.notices.slice(0, base.notices.length), base.notices, f);
  }
  // The inputs are the repository's own outside sources.
  const own = readSources();
  assert.equal(own.get("mushclient-fiendish")?.commit, "50882fa666ba6f8964d262b74ae4eeb01631e01e");
  assert.equal(own.get("luasocket")?.commit, "af10c2ceb0633082d711104e5dac53998d5fe7c9");
});

test("midgaard.json keeps its client and relay settings; no rules file names a placeholder", () => {
  const rules = loadRules(path.join(HERE, "midgaard.json"));
  assert.equal(rules.layers.length, 2);
  assert.ok(!("edition" in rules));
  const c = rules.client;
  assert.equal(c.target, "midgaard");
  assert.equal(c.title, "Only Midgaard");
  assert.equal(c.world, "worlds\\Only Midgaard.mcl");
  assert.deepEqual(c.skipPlugins, []);
  assert.equal(c.maskTypingDefault, false);
  assert.equal(c.newWorld.name, "Only Midgaard");
  assert.match(c.newWorld.id, /^[0-9a-f]{24}$/);
  assert.deepEqual(rules.proxy, {
    listen: "127.0.0.1:8742",
    address: "127.0.0.1:4000",
    maxConnections: 512,
  });
  assert.notEqual(rules.proxy.address, PLACEHOLDER_ADDRESS);
  assert.equal(PLACEHOLDER_ADDRESS, "mud.example.org:4000");
});

test("notices rows of one name in the base and the client merge, the base's order first", () => {
  const { root, rules } = inventedLayers();
  try {
    put(root, "pkg/MUSHclient/licenses/stock again.txt", "stock licence");
    put(root, "pkg/MUSHclient/licenses/stock other.txt", "other stock terms");
    put(root, "pkg/MUSHclient/licenses/late.txt", "late terms");
    const base = {
      excludeExtensions: rules.excludeExtensions,
      layers: [rules.layers[0]],
      notices: [{ name: "Invented Stock 1.0", texts: ["licences\\Stock licence.txt"] }],
    };
    const own = {
      edition: rules.edition,
      layers: [rules.layers[1]],
      notices: [
        { name: "Late Work", texts: ["licenses\\late.txt"] },
        {
          name: "Invented Stock 1.0",
          texts: ["licenses\\stock again.txt", "licenses\\stock other.txt"],
        },
        { name: "an invented package", texts: ["licenses\\gpl3.txt"] },
      ],
    };
    const merged = mergeRules(base, own);
    const laid = layBundle(merged, root);
    const { entries, identical } = noticeEntries(merged, laid);
    assert.deepEqual(
      entries.map((e) => [e.name, e.texts]),
      [
        ["Invented Stock 1.0", ["stock licence", "other stock terms"]],
        ["Late Work", ["late terms"]],
        ["an invented package", ["gpl text"]],
      ],
    );
    assert.equal(identical, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an input must be a clean git checkout of the commit its list pins", () => {
  const { root, rules } = inventedLayers();
  try {
    const list = pinInputs(root);
    const sources = readSources([list]);
    assert.deepEqual(inputProblems(rules, sources, root), []);
    // Another commit than the list's.
    const pinned = JSON.parse(readFileSync(list, "utf8"));
    const wrong = structuredClone(pinned);
    wrong.sources[1].commit = "0".repeat(40);
    writeFileSync(list, JSON.stringify(wrong));
    const moved = inputProblems(rules, readSources([list]), root);
    assert.equal(moved.length, 1);
    assert.match(
      moved[0],
      new RegExp(
        `^the input "pkg" \\(.*pkg\\) is not a clean checkout of the listed commit 0{40}: HEAD is [0-9a-f]{40}`,
      ),
    );
    writeFileSync(list, JSON.stringify(pinned));
    // A changed file, and a file git does not know.
    put(root, "pkg/MUSHclient/lua/b.lua", "-- changed");
    assert.match(inputProblems(rules, sources, root)[0], /1 file has local changes/);
    git(path.join(root, "pkg"), ["checkout", "-q", "--", "."]);
    assert.deepEqual(inputProblems(rules, sources, root), []);
    put(root, "stock/new.txt", "untracked");
    assert.match(inputProblems(rules, sources, root)[0], /^the input "stock" .*is untracked/);
    rmSync(path.join(root, "stock", "new.txt"));
    // An input no list names, and a folder that is not a checkout of its own.
    assert.deepEqual(inputProblems(rules, new Map([["stock", sources.get("stock")]]), root), [
      'layer "Invented package" reads the input "pkg", which no list of outside sources names',
    ]);
    rmSync(path.join(root, "pkg", ".git"), { recursive: true, force: true });
    assert.match(inputProblems(rules, sources, root)[0], /is not a git checkout of its own/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The relay's own check of `web_access` (proxy/crates/webmush-wire/src/
// web_access.rs) and the rules file's must agree. The cases below are the
// relay's test cases; the last test reads them from the relay's source too,
// so that a case added there and not here fails.
const WEB_ACCESS_RS = path.join(ROOT, "proxy/crates/webmush-wire/src/web_access.rs");

/** Entries the relay refuses, and the reason it gives. */
const REFUSED = [
  ["http://example.org/", "does not start with https://"],
  ["example.org/", "does not start with https://"],
  ["", "does not start with https://"],
  ["https:/", "does not start with https://"],
  ["https://", "has no host"],
  ["https://*", "does not have a host name in it"],
  ["*", "does not start with https://"],
  ["https://127.0.0.1/", "is an IP address, not a host name"],
  ["https://[::1]/", "is an IP address, not a host name"],
  ["https://[::1]:8443/x", "is an IP address, not a host name"],
  ["https://2130706433/", "does not have a host name in it"],
  ["https://0x7f.1/", "does not have a host name in it"],
  ["https://localhost/", "is localhost"],
  ["https://LOCALHOST:8443/", "is localhost"],
  ["https://app.localhost/", "is localhost"],
  ["https://exa_mple.org/", "does not have a host name in it"],
  ["https://*.example.org/", "does not have a host name in it"],
  ["https://example..org/", "does not have a host name in it"],
  ["https://example.org./", "does not have a host name in it"],
  ["https://-a.example.org/", "does not have a host name in it"],
  ["https:///path", "has no host"],
  ["https://user@example.org/", "has credentials"],
  ["https://user:pw@example.org/", "has credentials"],
  ["https://example.org/?a=1", "has a query"],
  ["https://example.org?a=1", "has a query"],
  ["https://example.org/#top", "has a fragment"],
  ["https://example.org:/", "has a port that is not a number"],
  ["https://example.org:0/", "has a port that is not a number"],
  ["https://example.org:99999/", "has a port that is not a number"],
  ["https://example.org:+80/", "has a port that is not a number"],
  ["https://example.org:*/", "has a port that is not a number"],
  ["https://example.org/a b", "has whitespace"],
  [" https://example.org/", "has whitespace"],
  ["https://example.org/a,b", "has a comma or semicolon"],
  ["https://example.org/a;b", "has a comma or semicolon"],
  ['https://example.org/a"b', "has a quote"],
  ["https://example.org/a'b", "has a quote"],
  ["https://example.org/é", "not printable ASCII"],
  ["https://exämple.org/", "not printable ASCII"],
  ["https://example.org/\u007f", "not printable ASCII"],
  ["https://example.org/a\\b", "has a backslash"],
];

/** The relay's shortened reasons, as it expands them. */
const expand = (why) =>
  ({
    "not printable ASCII": "has a character that is not printable ASCII",
    "has a port that is not a number": "has a port that is not a number from 1 to 65535",
  })[why] ?? why;

/** Entries the relay takes, and the list it makes of them. */
const ACCEPTED = [
  "HTTPS://Raw.GitHubUserContent.com/Owner/Repo/",
  "https://example.org",
  "https://Example.org/",
  "https://example.org:8443/x",
  "https://api.example.org/v1/exact",
  "https://example.org:443/",
];
const ACCEPTED_LIST = [
  "https://raw.githubusercontent.com/Owner/Repo/",
  "https://example.org/",
  "https://example.org:8443/x",
  "https://api.example.org/v1/exact",
];

test("web access entries: each one the relay refuses is refused, with the relay's reason", () => {
  for (const [entry, why] of REFUSED) {
    assert.equal(webAccessEntryProblem(entry), expand(why), JSON.stringify(entry));
    assert.throws(
      () => normalizeWebAccess([entry]),
      { message: `web_access: ${JSON.stringify(entry)} ${expand(why)}` },
      JSON.stringify(entry),
    );
  }
  assert.equal(webAccessEntryProblem(1), "is not text");
});

test("web access entries: the relay's accepted entries are taken and normalized as it does", () => {
  for (const entry of ACCEPTED) assert.equal(webAccessEntryProblem(entry), null, entry);
  assert.deepEqual(normalizeWebAccess(ACCEPTED), ACCEPTED_LIST);
  assert.deepEqual(normalizeWebAccess([]), []);
  // "https:" alone allows every site and replaces the rest.
  assert.equal(webAccessEntryProblem("https:"), null);
  assert.equal(webAccessEntryProblem("HTTPS:"), null);
  assert.deepEqual(normalizeWebAccess(["https:"]), [ANY_HTTPS_SITE]);
  assert.deepEqual(normalizeWebAccess(["https://a.org/", "HTTPS:", "https://b.org/"]), ["https:"]);
  assert.throws(
    () => normalizeWebAccess(["https:", "http://b.org/"]),
    /^Error: web_access: "http:\/\/b\.org\/" /,
  );
  // Duplicates are dropped, keeping the first.
  assert.deepEqual(
    normalizeWebAccess(["https://b.org/", "https://a.org/", "HTTPS://B.ORG", "https://a.org/"]),
    ["https://b.org/", "https://a.org/"],
  );
});

test("proxy.webAccess in a rules file: optional, a list, each bad entry named with its reason", () => {
  const ok = full();
  ok.proxy.webAccess = [...ACCEPTED, "https:"];
  assert.deepEqual(rulesProblems(ok, "r.json"), []);
  const empty = full();
  empty.proxy.webAccess = [];
  assert.deepEqual(rulesProblems(empty, "r.json"), []);
  const bad = full();
  bad.proxy.webAccess = ["https://example.org/", "http://example.org/", "https://localhost/", 7];
  assert.deepEqual(rulesProblems(bad, "r.json"), [
    'r.json: "proxy.webAccess": "http://example.org/" does not start with https://',
    'r.json: "proxy.webAccess": "https://localhost/" is localhost',
    'r.json: "proxy.webAccess": 7 is not text',
  ]);
  const notList = full();
  notList.proxy.webAccess = "https://example.org/";
  assert.deepEqual(rulesProblems(notList, "r.json"), [
    'r.json: "proxy.webAccess" must be a list of HTTPS addresses, not "https://example.org/"',
  ]);
  // Read from a file, a bad entry stops loadRules, naming the file.
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-rules-"));
  try {
    const { base: _b, ...own } = bad;
    own.layers = [];
    own.notices = [];
    writeFileSync(path.join(dir, "mine.json"), JSON.stringify(own));
    assert.throws(
      () => loadRules(path.join(dir, "mine.json"), { name: "mine.json" }),
      /mine\.json: "proxy\.webAccess": "http:\/\/example\.org\/" does not start with https:\/\//,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A Rust string literal's value: its escapes `\"`, `\\` and `\u{..}` undone. */
const rustString = (s) =>
  s.replace(/\\(u\{([0-9a-fA-F]+)\}|.)/g, (_, e, hex) =>
    hex !== undefined ? String.fromCodePoint(parseInt(hex, 16)) : e,
  );

test("the cases above are the relay's own test cases, read from its source", () => {
  const src = readFileSync(WEB_ACCESS_RS, "utf8");
  const refusals =
    /fn refusals_name_the_entry_and_the_reason\(\) \{[\s\S]*?let cases = \[([\s\S]*?)\n\s*\];/.exec(
      src,
    );
  assert.ok(refusals, "the relay's refusal cases were not found");
  const pairs = [
    ...refusals[1].matchAll(/\(\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)",?\s*\)/g),
  ].map((m) => [rustString(m[1]), rustString(m[2])]);
  assert.ok(pairs.length > 30, `only ${pairs.length} cases read`);
  assert.deepEqual(pairs, REFUSED);
  const normalized =
    /fn entries_are_normalised\(\) \{[\s\S]*?r#"([\s\S]*?)"#[\s\S]*?vec!\[([\s\S]*?)\]/.exec(src);
  assert.ok(normalized, "the relay's normalization case was not found");
  const strings = (t) => [...t.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => rustString(m[1]));
  assert.deepEqual(strings(normalized[1]), ACCEPTED);
  assert.deepEqual(strings(normalized[2]), ACCEPTED_LIST);
});
