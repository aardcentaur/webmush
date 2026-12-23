// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unpackBundle } from "../../engine/storage/bundle.ts";
import { loadWorld } from "../../engine/script/xml/loader.ts";
import { newWorldFile } from "../../engine/worker-worlds.ts";
import {
  clientConfig,
  ensureConfig,
  externalLists,
  hostOf,
  iconFor,
  missingWebAccess,
  PLAIN_ICON_LINK,
  withIconLink,
} from "./preloaded-client.mjs";
import { shippedFonts } from "./fonts.mjs";
import {
  git,
  inventedLayers,
  NO_FONTS,
  pinInputs,
  put,
  runWithoutExternal,
  withDina,
} from "./test-layers.mjs";
import { ICON_TYPES, iconProblem, maskTypingDefaultProblem } from "./rules.mjs";

/** The tests here run the builder, which needs the shipped fonts. */
const test = (name, fn) => nodeTest(name, { skip: NO_FONTS }, fn);

const SCRIPT = fileURLToPath(new URL("./preloaded-client.mjs", import.meta.url));

const CLIENT = {
  target: "game",
  title: "The Game",
  world: "worlds\\Game.mcl",
  skipPlugins: ["Plug.xml", "Absent.xml"],
  maskTypingDefault: false,
};
const PROXY = { listen: "127.0.0.1:8799" };
/** The configuration's settings: the client's, with the relay's `listen`. */
const CONFIG = { ...CLIENT, listen: PROXY.listen };

/**
 * Invented layers plus a built client and the rules file, all in one
 * temporary folder, which is also the folder of the inputs: each a git
 * repository with everything committed, pinned in root/inputs.json.
 */
function setup() {
  const { root, rules } = inventedLayers();
  pinInputs(root);
  put(root, "web/ui/index.html", "<!doctype html>");
  put(root, "web/ui/about-text.js", "export const ABOUT_TEXT = null;\n");
  put(root, "web/build.json", JSON.stringify({ version: null, built: "2026-01-02T03:04:05Z" }));
  put(root, "web/LICENSE", "the invented MIT text\n");
  put(root, "web/THIRD_PARTY_NOTICES.txt", "the invented third-party notices\n");
  put(root, "web/bundle/webmush.bundle", "the test bundle");
  writeFileSync(
    path.join(root, "rules.json"),
    JSON.stringify({ ...rules, client: CLIENT, proxy: PROXY }),
  );
  return root;
}

/**
 * The options that point the builder at the invented inputs' list, with
 * their folder (the list's own folder here, not external/ beside it).
 */
const inputs = (root) => ["--external", `${path.join(root, "inputs.json")}=${root}`];

function run(root, extra = []) {
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      SCRIPT,
      path.join(root, "rules.json"),
      path.join(root, "client.toml"),
      "--web",
      path.join(root, "web"),
      "--out",
      path.join(root, "out"),
      "--player-config",
      path.join(root, "player.toml"),
      ...inputs(root),
      ...extra,
      // The first --as given counts, so `extra` may name another.
      "--as",
      "testclient",
    ],
    { encoding: "utf8" },
  );
}

/** The check of the rules file in `root` (the inputs there), with `extra` options. */
function checkIn(root, extra = []) {
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      SCRIPT,
      "--check",
      path.join(root, "rules.json"),
      ...inputs(root),
      ...extra,
    ],
    { encoding: "utf8" },
  );
}

test("the configuration is single mode, for the target, with its host as the known site", () => {
  const text = clientConfig({ ...CONFIG, address: "game.example.net:23" }, "testclient");
  assert.match(text, /^listen = "127\.0\.0\.1:8799"$/m);
  assert.match(text, /^allowed_origins = \["http:\/\/127\.0\.0\.1:8799"\]$/m);
  assert.match(text, /^\[targets\.game\]\naddress = "game\.example\.net:23"\ntitle = "The Game"$/m);
  assert.match(text, /^\[client\]\nmode = "single"\ntarget = "game"\n/m);
  assert.match(text, /^world = "worlds\\\\Game\.mcl"$/m);
  assert.match(text, /^known_sites = \["game\.example\.net"\]$/m);
  assert.match(text, /^skip_plugins = \["Plug\.xml", "Absent\.xml"\]$/m);
  // Masking typing while echo is off: false unless the rules say true.
  assert.match(text, /^mask_typing_default = false$/m);
  const on = clientConfig({ ...CONFIG, address: "a:1", maskTypingDefault: true }, "testclient");
  assert.match(on, /^mask_typing_default = true$/m);
  assert.equal(hostOf("[::1]:4000"), "::1");
  assert.equal(hostOf("host.example"), "host.example");
});

test("the MUD's address comes from the player's own configuration when it names the target", () => {
  const root = setup();
  try {
    const player = path.join(root, "player.toml");
    const file = path.join(root, "client.toml");
    writeFileSync(player, '[targets.game]\naddress = "real.example:4000"\n');
    const made = ensureConfig(file, player, CLIENT, PROXY, "testclient");
    assert.deepEqual([made.made, made.placeholder], [true, false]);
    assert.match(readFileSync(file, "utf8"), /address = "real\.example:4000"/);
    writeFileSync(file, "# the player's edits\n");
    const again = ensureConfig(file, player, CLIENT, PROXY, "testclient");
    assert.equal(again.made, false);
    assert.equal(readFileSync(file, "utf8"), "# the player's edits\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("web access: written as a top-level list only when the rules give one, before any table", () => {
  const plain = clientConfig({ ...CONFIG, address: "game.example.net:23" }, "testclient");
  assert.doesNotMatch(plain, /web_access/);
  assert.equal(
    clientConfig({ ...CONFIG, address: "game.example.net:23", webAccess: [] }, "testclient"),
    plain,
  );
  const sites = ["HTTPS://Raw.GitHubUserContent.com/owner/repo/", "https://api.example.org/status"];
  const text = clientConfig(
    { ...CONFIG, address: "game.example.net:23", webAccess: sites },
    "testclient",
  );
  assert.match(
    text,
    /^web_access = \["HTTPS:\/\/Raw\.GitHubUserContent\.com\/owner\/repo\/", "https:\/\/api\.example\.org\/status"\]$/m,
  );
  assert.ok(text.indexOf("web_access") < text.indexOf("[targets."));
  // Apart from the list and its comment, the text is the one without it.
  const without = text
    .split("\n")
    .filter((l) => !/^web_access =|^# Sites that scripts may request/.test(l))
    .join("\n");
  assert.equal(without, plain);
});

test("web access: an existing configuration is left alone, and the entries it lacks are named", () => {
  const root = setup();
  try {
    const player = path.join(root, "player.toml");
    const file = path.join(root, "client.toml");
    const sites = ["https://a.example.org/", "https://b.example.org/x"];
    const proxy = { ...PROXY, address: "game.example.net:23", webAccess: sites };
    const made = ensureConfig(file, player, CLIENT, proxy, "testclient");
    assert.equal(made.made, true);
    assert.deepEqual(made.lacking, []);
    assert.match(readFileSync(file, "utf8"), /^web_access = \["https:\/\/a\.example\.org\/", /m);
    // Made from the rules, it lacks nothing.
    assert.deepEqual(ensureConfig(file, player, CLIENT, proxy, "testclient").lacking, []);
    const older = made.text.replace(
      /^web_access = .*\n/m,
      'web_access = ["https://b.example.org/x"]\n',
    );
    writeFileSync(file, older);
    const again = ensureConfig(file, player, CLIENT, proxy, "testclient");
    assert.equal(again.made, false);
    assert.deepEqual(again.lacking, ["https://a.example.org/"]);
    assert.equal(readFileSync(file, "utf8"), older, "never rewritten");
    // Exact strings: an entry written another way counts as missing.
    assert.deepEqual(missingWebAccess('web_access = ["HTTPS://A.example.org/"]\n', sites), sites);
    assert.deepEqual(missingWebAccess('listen = "127.0.0.1:1"\n', sites), sites);
    assert.deepEqual(missingWebAccess('web_access = ["HTTPS:"]\n', sites), []);
    assert.deepEqual(missingWebAccess("", undefined), []);
    assert.deepEqual(missingWebAccess("", []), []);
    assert.deepEqual(missingWebAccess("listen =\n", sites), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the build writes the client, the bundle and its notices, then stops at a placeholder", () => {
  const root = setup();
  try {
    const first = run(root);
    assert.equal(first.status, 2, first.stderr + first.stdout);
    assert.match(first.stdout, /placeholder \(mud\.example\.org:4000\)/);
    assert.match(first.stdout, /skipPlugins names Absent\.xml, which no layer has/);
    const web = path.join(root, "out", "web");
    assert.equal(readFileSync(path.join(web, "ui", "index.html"), "utf8"), "<!doctype html>");
    const entries = unpackBundle(
      new Uint8Array(readFileSync(path.join(web, "bundle", "webmush.bundle"))),
    );
    assert.ok(Array.isArray(entries));
    assert.ok(entries.some((e) => e.path === "worlds\\Game.mcl"));
    const notices = readFileSync(path.join(web, "bundle", "NOTICES.txt"), "utf8");
    assert.match(notices, /\nan invented package\n-{79}\n\ngpl text\n/);
    // The About box's texts are rewritten for this build, fixed into the page.
    const about = JSON.parse(
      readFileSync(path.join(web, "ui", "about-text.js"), "utf8")
        .replace(/^\/\/.*\n/, "")
        .replace(/^export const ABOUT_TEXT = /, "")
        .replace(/;\s*$/, ""),
    );
    assert.equal(about.heading, "Invented Edition");
    assert.deepEqual(about.lead, [
      "Invented Edition is licensed under an invented license, version 3.",
      "Based on an invented stock, Copyright Nobody, and an invented package, Copyright 2002 " +
        "Nobody Else.",
      "WebMUSH's own source code is under the MIT license.",
      "This program comes with no warranty. You may redistribute it under the terms of an " +
        "invented license, version 3, reproduced below.",
    ]);
    assert.equal(about.source, "https://example.org/webmush-source");
    assert.deepEqual(
      about.boxes.map((b) => b.heading),
      [
        "an invented license, version 3",
        "WebMUSH's license",
        "Third-party copyright and license notices",
      ],
    );
    assert.equal(about.boxes[0].text, "copying");
    assert.equal(about.boxes[1].text, "the invented MIT text");
    assert.equal(about.boxes[2].text, `${notices.trimEnd()}\n\nthe invented third-party notices`);
    assert.equal(about.build, "Development build (no version number), built 2026-01-02 03:04 UTC.");
    assert.ok(existsSync(path.join(root, "out", "bundle-report.txt")));
    assert.ok(!existsSync(path.join(root, "out", "web.partial")));
    assert.equal(
      readFileSync(path.join(root, "web", "bundle", "webmush.bundle"), "utf8"),
      "the test bundle",
    );

    const again = run(root);
    assert.equal(again.status, 2, "a placeholder still stops the next run");
    writeFileSync(
      path.join(root, "client.toml"),
      readFileSync(path.join(root, "client.toml"), "utf8").replace("mud.example.org", "x.example"),
    );
    const ready = run(root);
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /open {2}http:\/\/127\.0\.0\.1:8799\/ui\/\n/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an absent layer stops the build, names it, and leaves the previous output alone", () => {
  const root = setup();
  try {
    mkdirSync(path.join(root, "out", "web"), { recursive: true });
    writeFileSync(path.join(root, "out", "web", "old.txt"), "previous");
    rmSync(path.join(root, "pkg", "MUSHclient"), { recursive: true });
    const checked = checkIn(root);
    assert.equal(checked.status, 1);
    assert.match(
      checked.stderr,
      /missing: layer "Invented package": no folder at .*pkg\/MUSHclient/,
    );
    const built = run(root);
    assert.equal(built.status, 1);
    assert.match(built.stderr, /nothing was built/);
    assert.equal(readFileSync(path.join(root, "out", "web", "old.txt"), "utf8"), "previous");
    assert.ok(!existsSync(path.join(root, "client.toml")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the bundle holds the shipped fonts, and a layer's file at a font's path wins", () => {
  const root = setup();
  try {
    assert.equal(run(root, ["--no-config"]).status, 0);
    const fontsOf = () => bundleOf(root).filter((e) => /^C:\\Windows\\Fonts\\./i.test(e.path));
    const shipped = shippedFonts();
    assert.equal(shipped.length, 8);
    assert.deepEqual(
      bundleOf(root)
        .filter((e) => e.kind === "folder" && /^C:/i.test(e.path))
        .map((e) => e.path),
      ["C:\\Windows", "C:\\Windows\\Fonts"],
    );
    assert.deepEqual(
      fontsOf().map((e) => [e.path, Buffer.from(e.data ?? [])]),
      shipped.map((f) => [f.path, f.data]),
    );
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    const own = "c:\\windows\\fonts\\LIBERATIONMONO-REGULAR.TTF";
    rules.layers[1].add.push({ from: "own.ttf", to: own });
    writeFileSync(file, JSON.stringify(rules));
    put(root, "pkg/own.ttf", "the layer's font");
    pinInputs(root);
    const r = run(root, ["--no-config"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const fonts = fontsOf();
    assert.equal(fonts.length, 8);
    const kept = fonts.filter((e) => e.path.toLowerCase() === own.toLowerCase());
    assert.deepEqual(
      kept.map((e) => Buffer.from(e.data ?? []).toString()),
      ["the layer's font"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "an absent font file stops the check and the build, which say to run make external",
  () => {
    const root = setup();
    try {
      const rules = path.join(root, "rules.json");
      const out = path.join(root, "out");
      const build = [rules, "--no-config", "--out", out, "--web", path.join(root, "web")];
      [["--check", rules], build].forEach((args, i) => {
        const r = runWithoutExternal(path.join(root, `repo${i}`), "preloaded-client.mjs", [
          ...args,
          ...inputs(root),
        ]);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stderr, /no font file at .*LiberationMono-Bold\.ttf.*\. Run make external/);
      });
      assert.ok(!existsSync(out));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("an absent Dina.fon in this repository stops the check and the build, naming the file", () => {
  const root = setup();
  try {
    withDina(root);
    pinInputs(root);
    const rules = path.join(root, "rules.json");
    const out = path.join(root, "out");
    const build = [rules, "--no-config", "--out", out, "--web", path.join(root, "web")];
    [["--check", rules], build].forEach((args, i) => {
      const r = runWithoutExternal(path.join(root, `repo${i}`), "preloaded-client.mjs", [
        ...args,
        ...inputs(root),
      ]);
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /no file at .*third_party\/dina\/Dina\.fon, which the stock install/);
    });
    assert.ok(!existsSync(out));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a copyright line not filled in stops the check and the build with a plain message", () => {
  const root = setup();
  try {
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.layers[1].copyright = "FILL IN: the package's copyright line";
    writeFileSync(file, JSON.stringify(rules));
    const checked = checkIn(root);
    assert.equal(checked.status, 1);
    const message = "the Invented package's copyright line has not been filled in: " + file;
    assert.ok(checked.stderr.includes(message), checked.stderr);
    rules.layers[1].copyright = "";
    writeFileSync(file, JSON.stringify(rules));
    const built = run(root);
    assert.equal(built.status, 1);
    assert.ok(built.stderr.includes(message), built.stderr);
    assert.ok(!existsSync(path.join(root, "out")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no source address: a local build warns and leaves the line out; a distributed one stops", () => {
  const root = setup();
  try {
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.edition.source = "";
    writeFileSync(file, JSON.stringify(rules));
    const local = run(root, ["--no-config"]);
    assert.equal(local.status, 0, local.stderr);
    assert.match(
      local.stdout,
      /warning: the Invented Edition has no source address set in .*rules\.json \("edition\.source"\)/,
    );
    const about = readFileSync(path.join(root, "out", "web", "ui", "about-text.js"), "utf8");
    assert.match(about, /"source": null/);
    assert.ok(
      !readFileSync(path.join(root, "out", "web", "bundle", "NOTICES.txt"), "utf8").includes(
        "Source code",
      ),
    );
    const r = checkIn(root, ["--distributed"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /has no source address set in .*rules\.json \("edition\.source"\)/);
    const distributed = run(root, ["--no-config", "--distributed"]);
    assert.equal(distributed.status, 1);
    assert.match(distributed.stderr, /a build given to others must say where its source code is/);
    rules.edition.source = "http://example.org/webmush-source";
    writeFileSync(file, JSON.stringify(rules));
    const bad = run(root, ["--no-config"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /is not an https:\/\/ address with a host/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("neverReplaced: the check and the build accept a well-formed one, mark its files, and refuse a malformed one", () => {
  const root = setup();
  const check = () => checkIn(root);
  try {
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    put(root, "pkg/MUSHclient/worlds/plugins/state/kept.xml", "<x/>");
    pinInputs(root);
    rules.neverReplaced = { extensions: [".db"], folders: ["state"] };
    writeFileSync(file, JSON.stringify(rules));
    const good = check();
    assert.equal(good.status, 0, good.stderr);
    const built = run(root, ["--no-config"]);
    assert.equal(built.status, 0, built.stderr);
    const entries = unpackBundle(
      new Uint8Array(readFileSync(path.join(root, "out", "web", "bundle", "webmush.bundle"))),
    );
    assert.ok(Array.isArray(entries));
    assert.deepEqual(
      entries.filter((e) => e.keep === true).map((e) => e.path),
      ["worlds\\plugins\\state\\kept.xml"],
    );
    rules.neverReplaced = { extensions: ["db"] };
    writeFileSync(file, JSON.stringify(rules));
    const message = `"neverReplaced" in ${file}: "extensions" must be a list of extensions`;
    const bad = check();
    assert.equal(bad.status, 1);
    assert.ok(bad.stderr.includes(message), bad.stderr);
    assert.match(bad.stderr, /Nothing was built\.\n$/);
    rmSync(path.join(root, "out"), { recursive: true, force: true });
    const refused = run(root, ["--no-config"]);
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(message), refused.stderr);
    assert.ok(!existsSync(path.join(root, "out")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a license file with no row in the notices table stops the build, naming it", () => {
  const root = setup();
  try {
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.notices = rules.notices.filter((r) => r.name !== "an invented package");
    writeFileSync(file, JSON.stringify(rules));
    const built = run(root, ["--no-config"]);
    assert.equal(built.status, 1);
    assert.match(built.stderr, /licenses\\gpl3\.txt is a license file in the bundle with no row/);
    assert.match(built.stderr, /Nothing was built\./);
    assert.ok(!existsSync(path.join(root, "out", "web")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a world file absent from every layer stops the build", () => {
  const root = setup();
  try {
    const rules = JSON.parse(readFileSync(path.join(root, "rules.json"), "utf8"));
    rules.client.world = "worlds\\Other.mcl";
    writeFileSync(path.join(root, "rules.json"), JSON.stringify(rules));
    const built = run(root);
    assert.equal(built.status, 1);
    assert.match(built.stderr, /no world file worlds\\Other\.mcl/);
    assert.ok(!existsSync(path.join(root, "out", "web")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--no-config builds the client and bundle alone: no configuration is read or made", () => {
  const root = setup();
  try {
    const built = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        SCRIPT,
        path.join(root, "rules.json"),
        "--no-config",
        "--web",
        path.join(root, "web"),
        "--out",
        path.join(root, "out"),
        ...inputs(root),
      ],
      { encoding: "utf8" },
    );
    assert.equal(built.status, 0, built.stderr + built.stdout);
    assert.ok(existsSync(path.join(root, "out", "web", "bundle", "webmush.bundle")));
    assert.ok(existsSync(path.join(root, "out", "web", "bundle", "NOTICES.txt")));
    assert.ok(!existsSync(path.join(root, "client.toml")));
    assert.doesNotMatch(built.stdout, /placeholder|open {2}http/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function buildOnly(root) {
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      SCRIPT,
      path.join(root, "rules.json"),
      "--no-config",
      "--web",
      path.join(root, "web"),
      "--out",
      path.join(root, "out"),
      ...inputs(root),
    ],
    { encoding: "utf8" },
  );
}

test("the build's license file is copied by path beside the notices; only its size and hash are printed", () => {
  const root = setup();
  try {
    const rulesFile = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
    rules.edition.licenseSha256 = createHash("sha256").update("copying").digest("hex");
    writeFileSync(rulesFile, JSON.stringify(rules));
    const built = buildOnly(root);
    assert.equal(built.status, 0, built.stderr + built.stdout);
    const copy = readFileSync(path.join(root, "out", "web", "bundle", "COPYING.txt"));
    assert.deepEqual(copy, readFileSync(path.join(root, "pkg", "COPYING.txt")));
    assert.match(
      built.stdout,
      /the build's license text: bundle\/COPYING\.txt, 7 bytes, sha256 [0-9a-f]{64}/,
    );
    assert.doesNotMatch(built.stdout + built.stderr, /copying/, "the text itself is never printed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing, absent, empty or wrong license file stops the build with a plain message", () => {
  for (const [change, want] of /** @type {[((r: any) => unknown) | null, RegExp][]} */ ([
    [(r) => delete r.edition.licenseFile, /"edition" is missing the key "licenseFile"/],
    [
      (r) => (r.edition.licenseFile = "NOT-THERE.txt"),
      /no layer puts NOT-THERE\.txt in the bundle/,
    ],
    [null, /COPYING\.txt \(from .*\) is empty/],
    [
      (r) => (r.edition.licenseSha256 = "0".repeat(64)),
      /COPYING\.txt has sha256 [0-9a-f]{64}, not the 0{64} the rules file expects/,
    ],
  ])) {
    const root = setup();
    try {
      const rulesFile = path.join(root, "rules.json");
      const rules = JSON.parse(readFileSync(rulesFile, "utf8"));
      if (change) change(rules);
      else {
        writeFileSync(path.join(root, "pkg", "COPYING.txt"), "");
        pinInputs(root);
      }
      writeFileSync(rulesFile, JSON.stringify(rules));
      const built = buildOnly(root);
      assert.equal(built.status, 1, built.stdout);
      assert.match(built.stderr, want);
      assert.match(built.stderr, /nothing was built/i);
      assert.ok(!existsSync(path.join(root, "out", "web")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

/** The derived configuration's text. */
const derived = (file) => readFileSync(file, "utf8");

test("--lan writes the derived configuration beside, prints the notice, and leaves the player's file alone", () => {
  const root = setup();
  try {
    assert.equal(run(root).status, 2, "the first run makes the configuration");
    const file = path.join(root, "client.toml");
    const mine = readFileSync(file, "utf8").replace("mud.example.org", "x.example");
    writeFileSync(file, mine);
    const lan = path.join(root, "lan.toml");
    const r = run(root, ["--lan", lan, "--binary-as", "testbinary"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^testclient: {7}make testbinary TARGET=x86_64-unknown-linux-musl,/m);
    assert.match(derived(lan), /^# Made from .*client\.toml by `make testclient LAN=1`/);
    // Without the binary's target, or --no-binary, nothing is built.
    rmSync(lan);
    const neither = run(root, ["--lan", lan]);
    assert.equal(neither.status, 1);
    assert.match(neither.stderr, /with --lan, give --binary-as <target> .* or --no-binary/);
    assert.ok(!existsSync(lan));
    const none = run(root, ["--lan", lan, "--no-binary"]);
    assert.equal(none.status, 0, none.stderr);
    assert.doesNotMatch(none.stdout, /TARGET=/);
    assert.equal(readFileSync(file, "utf8"), mine, "the player's own file is unchanged");
    assert.match(derived(lan), /^listen = "0\.0\.0\.0:8799"$/m);
    assert.match(derived(lan), /^allow_public_listen = true$/m);
    assert.match(r.stdout, /LAN=1: the relay listens on every network interface/);
    assert.match(r.stdout, /ssh -L 8799:127\.0\.0\.1:8799 /);
    assert.match(r.stdout, /on this machine: open {2}http:\/\/127\.0\.0\.1:8799\//);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An invented THIRD_PARTY_NOTICES.txt in its layout, with one entry. */
const THIRD_PARTY =
  `INVENTED\n========\n\n\n${"-".repeat(79)}\nShown Work\n${"-".repeat(79)}\n\n` + "shown text\n";

/**
 * The invented layers as a build without a name: no edition, no license
 * text of its own, an About lead, the MUD's address in the rules and a new
 * world asked for.
 */
function setupPlain(client = {}, proxy = {}) {
  const root = setup();
  put(root, "web/THIRD_PARTY_NOTICES.txt", THIRD_PARTY);
  const file = path.join(root, "rules.json");
  const rules = JSON.parse(readFileSync(file, "utf8"));
  delete rules.edition;
  rules.aboutLead = "An invented lead.";
  // Without a license text of its own, the package's COPYING.txt is one more notice.
  rules.notices.push({ name: "an invented package", texts: ["COPYING.txt"] });
  rules.client = {
    target: "fresh",
    title: "Fresh",
    world: "worlds\\Fresh.mcl",
    newWorld: { name: "Fresh", id: "0123456789abcdef01234567" },
    skipPlugins: [],
    maskTypingDefault: false,
    ...client,
  };
  rules.proxy = { listen: "127.0.0.1:8798", address: "127.0.0.1:4000", ...proxy };
  writeFileSync(file, JSON.stringify(rules));
  return root;
}

const bundleOf = (root) => {
  const entries = unpackBundle(
    new Uint8Array(readFileSync(path.join(root, "out", "web", "bundle", "webmush.bundle"))),
  );
  assert.ok(Array.isArray(entries));
  return entries;
};

test("an address in the rules makes the configuration with it, and the build exits 0", () => {
  const root = setupPlain();
  try {
    writeFileSync(path.join(root, "player.toml"), '[targets.fresh]\naddress = "other:23"\n');
    const r = run(root);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const made = readFileSync(path.join(root, "client.toml"), "utf8");
    assert.match(made, /^\[targets\.fresh\]\naddress = "127\.0\.0\.1:4000"$/m);
    assert.match(made, /^known_sites = \["127\.0\.0\.1"\]$/m);
    assert.doesNotMatch(r.stdout, /placeholder/);
    assert.match(r.stdout, /open {2}http:\/\/127\.0\.0\.1:8798\/ui\/\n/);
    // An existing configuration is the player's: never rewritten.
    writeFileSync(path.join(root, "client.toml"), made.replace("127.0.0.1:4000", "x.example:9"));
    assert.equal(run(root).status, 0);
    assert.match(readFileSync(path.join(root, "client.toml"), "utf8"), /address = "x\.example:9"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without an address in the rules the placeholder still stops the build with exit 2", () => {
  const root = setupPlain({}, { address: undefined });
  try {
    const r = run(root);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.match(r.stdout, /placeholder \(mud\.example\.org:4000\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new world is made when no layer has the world file, the same bytes every build", () => {
  const root = setupPlain();
  try {
    const first = run(root, ["--no-config"]);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const world = bundleOf(root).find((e) => e.path === "worlds\\Fresh.mcl");
    assert.ok(world !== undefined && world.kind === "file");
    const loaded = loadWorld("C:\\MUSHclient\\worlds\\Fresh.mcl", {
      readFile: (p) =>
        p === "C:\\MUSHclient\\worlds\\Fresh.mcl" ? /** @type {Uint8Array} */ (world.data) : null,
      newWorldId: () => "f".repeat(24),
    });
    assert.ok(loaded.world !== null, loaded.failure?.message);
    assert.equal(loaded.world.alphaOptions["name"], "Fresh");
    assert.equal(loaded.world.alphaOptions["site"], "fresh");
    assert.equal(loaded.world.alphaOptions["id"], "0123456789abcdef01234567");
    // Exactly what WebMUSH's own New world writes for that name, target and id.
    const made = newWorldFile("Fresh", "fresh", "windows-1252", () => "0123456789abcdef01234567");
    assert.ok("data" in made);
    assert.deepEqual(
      new Uint8Array(/** @type {Uint8Array} */ (world.data)),
      new Uint8Array(made.data),
    );
    assert.doesNotMatch(new TextDecoder().decode(made.data), /date_saved|Saved on/);
    const report = readFileSync(path.join(root, "out", "bundle-report.txt"), "utf8");
    assert.match(
      report,
      /^bundle: added by the build, in no layer: worlds\\Fresh\.mcl, \d+ bytes \(a new world/m,
    );
    const bundle1 = readFileSync(path.join(root, "out", "web", "bundle", "webmush.bundle"));
    assert.equal(run(root, ["--no-config"]).status, 0);
    const bundle2 = readFileSync(path.join(root, "out", "web", "bundle", "webmush.bundle"));
    assert.deepEqual(bundle1, bundle2, "two builds give identical bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a layer's world file wins: no world is made", () => {
  const root = setupPlain({
    world: "worlds\\Game.mcl",
    newWorld: { name: "Game", id: "0123456789abcdef01234567" },
  });
  try {
    const r = run(root, ["--no-config"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const world = bundleOf(root).find((e) => e.path === "worlds\\Game.mcl");
    assert.ok(world);
    assert.equal(new TextDecoder().decode(world.data), "<muclient/>");
    assert.doesNotMatch(r.stdout, /a new world, as/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bad world name stops the build with the page's own message", () => {
  for (const [nw, world, want] of /** @type {[{ name: string, id: string }, string, RegExp][]} */ ([
    [{ name: "a:b", id: "0123456789abcdef01234567" }, "worlds\\a.mcl", /cannot hold any of/],
    [{ name: "", id: "0123456789abcdef01234567" }, "worlds\\.mcl", /A world needs a name\./],
    [{ name: "Fresh", id: "XYZ" }, "worlds\\Fresh.mcl", /"id" must be 24 hex digits/],
    [{ name: "Fresh", id: "0123456789abcdef01234567" }, "worlds\\Other.mcl", /worlds\\Fresh\.mcl/],
  ])) {
    const root = setupPlain({ newWorld: nw, world });
    try {
      const r = run(root, ["--no-config"]);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, want);
      assert.match(r.stderr, /nothing was built/);
      assert.ok(!existsSync(path.join(root, "out", "web")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a build with no edition needs no license file of its own and writes no COPYING.txt", () => {
  const root = setupPlain();
  try {
    const r = run(root, ["--no-config"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.ok(!existsSync(path.join(root, "out", "web", "bundle", "COPYING.txt")));
    assert.doesNotMatch(r.stdout, /license text/);
    assert.doesNotMatch(
      readFileSync(path.join(root, "out", "web", "ui", "about-text.js"), "utf8"),
      /license, version 3/,
      "the About module has no license of the build's own",
    );
    // An edition still stops without its license file.
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    delete rules.aboutLead;
    rules.edition = { name: "Invented Edition", license: "an invented license", source: "" };
    writeFileSync(file, JSON.stringify(rules));
    rmSync(path.join(root, "out"), { recursive: true, force: true });
    const named = run(root, ["--no-config"]);
    assert.equal(named.status, 1, named.stdout);
    assert.match(named.stderr, /"edition" is missing the key "licenseFile"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--as names the make target in the messages and the made configuration", () => {
  const root = setupPlain({}, { address: undefined });
  try {
    const r = run(root, ["--as", "freshclient"]);
    assert.equal(r.status, 2, r.stderr + r.stdout);
    assert.match(r.stdout, /^freshclient: made /m);
    assert.match(r.stdout, /run `make freshclient` again\.$/m);
    assert.doesNotMatch(r.stdout + r.stderr, /midgaardlocal/);
    const made = readFileSync(path.join(root, "client.toml"), "utf8");
    assert.match(made, /^# The proxy configuration for `make freshclient`: /);
    assert.match(made, /^# start\. Made the first time `make freshclient` runs; yours to edit\.$/m);
    writeFileSync(path.join(root, "client.toml"), made.replace("mud.example.org", "x.example"));
    const lan = path.join(root, "lan.toml");
    const r2 = run(root, ["--as", "freshclient", "--lan", lan, "--no-binary"]);
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    assert.match(
      readFileSync(lan, "utf8"),
      /^# Made from .* by `make freshclient LAN=1` on every run/,
    );
    // There is no default target: a configuration is made only for one named.
    const clientConfigAny = /** @type {(...args: unknown[]) => string} */ (clientConfig);
    assert.throws(() => clientConfigAny({ ...CONFIG, address: "a:1" }), /--as\) is required/);
    assert.throws(
      () => ensureConfig(path.join(root, "x.toml"), path.join(root, "p.toml"), CLIENT, PROXY),
      /--as\) is required/,
    );
    assert.ok(!existsSync(path.join(root, "x.toml")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a build with preloaded files and a lead: the About box leads with it, the notices then its own", async () => {
  const root = setupPlain();
  try {
    const rule = "-".repeat(79);
    const third = `INVENTED\n========\n\n\n${rule}\nShown Work\n${rule}\n\ngpl text\n`;
    writeFileSync(path.join(root, "web", "THIRD_PARTY_NOTICES.txt"), third);
    const r = run(root, ["--no-config"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const web = path.join(root, "out", "web");
    const notices = readFileSync(path.join(web, "bundle", "NOTICES.txt"), "utf8");
    assert.match(notices, /\nan invented package\n-{79}\n\ngpl text\n/, "NOTICES.txt stays whole");
    const about = (await import(pathToFileURL(path.join(web, "ui", "about-text.js")).href))
      .ABOUT_TEXT;
    assert.equal(about.heading, "WebMUSH");
    assert.deepEqual(about.lead, ["An invented lead."]);
    assert.equal(about.source, null);
    assert.deepEqual(
      about.boxes.map((b) => b.heading),
      ["WebMUSH's license", "Third-party copyright and license notices"],
    );
    assert.equal(about.boxes[0].text, "the invented MIT text");
    const [first, second] = about.boxes[1].text.split("\n\nFILES PRELOADED IN THIS BUILD\n");
    assert.equal(first, third.trimEnd());
    assert.ok(second.startsWith("=============================\n"));
    assert.match(second, /\nInvented Stock 1\.0\n-{79}\n\nstock licence\n/);
    assert.match(second, /\nan invented package\n-{79}\n\ncopying$/, "gpl text is not shown twice");
    assert.ok(!second.includes("gpl text"));
    assert.equal(about.build, "Development build (no version number), built 2026-01-02 03:04 UTC.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rules file with both an edition and an About lead stops the check and the build", () => {
  const root = setup();
  try {
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.aboutLead = "An invented lead.";
    writeFileSync(file, JSON.stringify(rules));
    const checked = checkIn(root);
    assert.equal(checked.status, 1);
    assert.match(checked.stderr, /has both "edition" and "aboutLead"/);
    const built = run(root, ["--no-config"]);
    assert.equal(built.status, 1);
    assert.match(built.stderr, /has both "edition" and "aboutLead".*Nothing was built\./);
    assert.ok(!existsSync(path.join(root, "out")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("midgaard.json holds the About box's lead exactly", () => {
  const rules = JSON.parse(readFileSync(new URL("./midgaard.json", import.meta.url), "utf8"));
  assert.equal(
    rules.aboutLead,
    "WebMUSH is a web-based MUD client, based on Nick Gammon's MUSHclient. WebMUSH is " +
      "distributed under the MIT license.",
  );
});

/** setup() with a VM module in the built client, and `extra` added to the rules. */
function setupVm(extra = {}) {
  const root = setup();
  put(root, "web/vm/dist/webmush-vm.js", "the module's js");
  put(root, "web/vm/dist/webmush-vm.wasm", "the module's wasm");
  const file = path.join(root, "rules.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  return root;
}

const sha = (s) => createHash("sha256").update(s).digest("hex");

test("the build holds the built client's VM module as it is, and the report gives its size and hash", () => {
  for (const extra of [{}]) {
    const root = setupVm(extra);
    try {
      const r = run(root, ["--no-config"]);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const web = path.join(root, "out", "web", "vm", "dist");
      assert.equal(readFileSync(path.join(web, "webmush-vm.js"), "utf8"), "the module's js");
      assert.equal(readFileSync(path.join(web, "webmush-vm.wasm"), "utf8"), "the module's wasm");
      assert.deepEqual(readdirSync(web).sort(), ["webmush-vm.js", "webmush-vm.wasm"]);
      const report = readFileSync(path.join(root, "out", "bundle-report.txt"), "utf8");
      const wasm = "the module's wasm";
      const line = new RegExp(
        `^VM module: webmush-vm\\.wasm ${wasm.length} bytes, sha256 ${sha(wasm)}$`,
        "m",
      );
      assert.match(report, line);
      assert.match(r.stdout, line);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a key the rules format does not know stops the check and the build, naming it", () => {
  const root = setupVm({ notAKey: "bc" });
  try {
    const message = new RegExp(`${path.join(root, "rules.json")} has an unknown key "notAKey"`);
    const checked = checkIn(root);
    assert.equal(checked.status, 1);
    assert.match(checked.stderr, message);
    const built = run(root, ["--no-config"]);
    assert.equal(built.status, 1);
    assert.match(built.stderr, message);
    assert.ok(!existsSync(path.join(root, "out")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an input that is not its pinned commit, or has local changes, stops the check and the build", () => {
  const root = setup();
  try {
    assert.equal(checkIn(root).status, 0, checkIn(root).stderr);
    // A commit after the pinned one.
    put(root, "pkg/MUSHclient/lua/c.lua", "-- later");
    git(path.join(root, "pkg"), ["add", "-A"]);
    git(path.join(root, "pkg"), ["commit", "-q", "--no-gpg-sign", "-m", "later"]);
    const moved =
      /the input "pkg" \(.*\) is not a clean checkout of the listed commit [0-9a-f]{40}: HEAD is [0-9a-f]{40}, the list says [0-9a-f]{40}\. Nothing was built\./;
    for (const r of [checkIn(root), run(root, ["--no-config"])]) {
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, moved);
    }
    assert.ok(!existsSync(path.join(root, "out")));
    // Pinned again, then a local change.
    pinInputs(root);
    assert.equal(run(root, ["--no-config"]).status, 0);
    writeFileSync(path.join(root, "out", "web", "old.txt"), "previous");
    put(root, "stock/lua/a.lua", "-- changed here");
    for (const r of [checkIn(root), run(root, ["--no-config"])]) {
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /the input "stock" .* 1 file has local changes or is untracked/);
    }
    assert.equal(readFileSync(path.join(root, "out", "web", "old.txt"), "utf8"), "previous");
    // The origin in the report is made from the list.
    git(path.join(root, "stock"), ["checkout", "-q", "--", "."]);
    assert.equal(run(root, ["--no-config"]).status, 0);
    const report = readFileSync(path.join(root, "out", "bundle-report.txt"), "utf8");
    assert.match(
      report.replace(/\n {4}/g, " "),
      /origin: pkg, https:\/\/example\.org\/pkg\.git, commit [0-9a-f]{40}: its folder MUSHclient, and COPYING\.txt as COPYING\.txt/,
    );
    // Without the list naming its inputs, nothing is built.
    const bare = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", SCRIPT, "--check", path.join(root, "rules.json")],
      { encoding: "utf8" },
    );
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /reads the input "stock", which no list of outside sources names/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("midgaard.json does not mask typing while echo is off by default; the setting is checked", () => {
  const mid = JSON.parse(readFileSync(new URL("./midgaard.json", import.meta.url), "utf8"));
  assert.equal(mid.client.maskTypingDefault, false);
  assert.equal(maskTypingDefaultProblem(false), null);
  assert.equal(maskTypingDefaultProblem(true), null);
  assert.equal(maskTypingDefaultProblem(undefined), null);
  assert.match(
    maskTypingDefaultProblem(1) ?? "",
    /client\.maskTypingDefault is 1, not true or false/,
  );
});

// The tab's icon an edition's rules may name (`client.icon`).

const PAGE_BEFORE = [
  "<!DOCTYPE html>",
  "<head>",
  "  <title>WebMUSH</title>",
  '  <link rel="icon" href="./icon.svg" type="image/svg+xml">',
  '  <link rel="stylesheet" href="./page.css">',
  "</head>",
  "",
].join("\n");

/** A made-up 16x16 icon's bytes: not a real picture, only bytes to copy. */
const ICON_BYTES = Buffer.from("an invented icon file, copied byte for byte\u0000\u0001ÿ");

/** setup() with a page that links WebMUSH's icon and rules naming `icon` (when given). */
function setupIcon(icon) {
  const root = setup();
  put(root, "web/ui/index.html", PAGE_BEFORE);
  const file = path.join(root, "rules.json");
  const rules = JSON.parse(readFileSync(file, "utf8"));
  rules.proxy = { ...rules.proxy, address: "127.0.0.1:4000" };
  if (icon !== undefined) rules.client.icon = icon;
  writeFileSync(file, JSON.stringify(rules));
  return { root, file };
}

function check(file, extra = []) {
  return checkIn(path.dirname(file), extra);
}

test("the icon link is pointed at the edition's icon: exact before and after", () => {
  assert.equal(PLAIN_ICON_LINK, '<link rel="icon" href="./icon.svg" type="image/svg+xml">');
  assert.equal(
    withIconLink(PAGE_BEFORE, "./favicon.ico", "image/x-icon"),
    [
      "<!DOCTYPE html>",
      "<head>",
      "  <title>WebMUSH</title>",
      '  <link rel="icon" href="./favicon.ico" type="image/x-icon">',
      '  <link rel="stylesheet" href="./page.css">',
      "</head>",
      "",
    ].join("\n"),
  );
  assert.throws(() => withIconLink("<!doctype html>", "./favicon.ico", "image/x-icon"), /0 copies/);
  assert.throws(
    () => withIconLink(PAGE_BEFORE + PLAIN_ICON_LINK, "./favicon.ico", "image/x-icon"),
    /2 copies/,
  );
  // The client's own page has the link exactly once, so the build can replace it.
  const page = readFileSync(new URL("../../ui/index.html", import.meta.url), "utf8");
  assert.match(withIconLink(page, "./favicon.ico", "image/x-icon"), /href="\.\/favicon\.ico"/);
});

test("client.icon: absent, a known extension, a wrong type or an unknown extension", () => {
  const rules = (icon) => ({ client: icon === undefined ? {} : { icon } });
  assert.equal(iconProblem(rules(undefined), "r.json"), null);
  assert.equal(iconFor(rules(undefined), "/"), null);
  for (const ok of ["a/favicon.ico", "a/b.PNG", "c.svg"]) {
    assert.equal(iconProblem(rules(ok), "r.json"), null);
  }
  assert.deepEqual(Object.keys(ICON_TYPES), [".ico", ".png", ".svg"]);
  for (const bad of [3, "", " ", null, ["a.ico"]]) {
    assert.match(iconProblem(rules(bad), "r.json") ?? "", /client\.icon in r\.json must be a path/);
  }
  for (const bad of ["a/favicon.gif", "a/favicon", "a/icon.ico.bak"]) {
    assert.match(
      iconProblem(rules(bad), "r.json") ?? "",
      /client\.icon in r\.json names .*, whose extension .* is not one of \.ico, \.png, \.svg/,
    );
  }
  const icon = iconFor(rules("x/Fav.ICO"), "/nowhere");
  assert.deepEqual(icon, {
    file: path.resolve("/nowhere", "x/Fav.ICO"),
    present: false,
    served: "favicon.ico",
    type: "image/x-icon",
  });
});

test("a named icon is served beside the page in the client's copy, and the stock client is left alone", () => {
  const { root } = setupIcon();
  try {
    const iconFile = path.join(root, "site", "favicon.ico");
    put(root, "site/favicon.ico", ICON_BYTES);
    const file = path.join(root, "rules.json");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.client.icon = iconFile;
    writeFileSync(file, JSON.stringify(rules));
    assert.equal(check(file).status, 0);
    assert.equal(check(file, ["--distributed"]).status, 0);
    for (const extra of [[], ["--no-config"]]) {
      const r = run(root, extra);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      const ui = path.join(root, "out", "web", "ui");
      assert.deepEqual(readFileSync(path.join(ui, "favicon.ico")), ICON_BYTES);
      assert.equal(
        readFileSync(path.join(ui, "index.html"), "utf8"),
        withIconLink(PAGE_BEFORE, "./favicon.ico", "image/x-icon"),
      );
      const hash = createHash("sha256").update(ICON_BYTES).digest("hex");
      assert.ok(
        r.stdout.includes(
          `the tab's icon: ui/favicon.ico, ${ICON_BYTES.length} bytes, sha256 ${hash}, from ${iconFile}`,
        ),
        r.stdout,
      );
      assert.equal(readFileSync(path.join(root, "web", "ui", "index.html"), "utf8"), PAGE_BEFORE);
      assert.ok(!existsSync(path.join(root, "web", "ui", "favicon.ico")));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing icon file: a local build warns once and keeps WebMUSH's icon; a distributed one stops", () => {
  const { root, file } = setupIcon("/no/such/folder/favicon.ico");
  try {
    const checked = check(file);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(checked.stdout + checked.stderr, "");
    const local = run(root, ["--no-config"]);
    assert.equal(local.status, 0, local.stderr);
    const warnings = local.stdout.split("\n").filter((l) => l.includes("client.icon"));
    assert.deepEqual(warnings, [
      `testclient: warning: no file at /no/such/folder/favicon.ico (client.icon in ${file}); ` +
        "built with WebMUSH's own icon",
    ]);
    const ui = path.join(root, "out", "web", "ui");
    assert.equal(readFileSync(path.join(ui, "index.html"), "utf8"), PAGE_BEFORE);
    assert.ok(!existsSync(path.join(ui, "favicon.ico")));

    writeFileSync(path.join(root, "out", "web", "old.txt"), "previous");
    const message = new RegExp(
      "no file at /no/such/folder/favicon\\.ico \\(client\\.icon in .*rules\\.json\\); a build " +
        "given to others must have the icon its rules name\\. Nothing was built\\.",
    );
    const checkedGiven = check(file, ["--distributed"]);
    assert.equal(checkedGiven.status, 1);
    assert.match(checkedGiven.stderr, message);
    const given = run(root, ["--no-config", "--distributed"]);
    assert.equal(given.status, 1);
    assert.match(given.stderr, message);
    assert.equal(readFileSync(path.join(root, "out", "web", "old.txt"), "utf8"), "previous");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an icon of the wrong type or an unknown extension stops the check and the build", () => {
  for (const [icon, message] of /** @type {[string | number, RegExp][]} */ ([
    [
      7,
      /client\.icon in .*rules\.json must be a path to the icon file, not 7\. Nothing was built\./,
    ],
    [
      "site/favicon.gif",
      /extension "\.gif" is not one of \.ico, \.png, \.svg\. Nothing was built\./,
    ],
  ])) {
    const { root, file } = setupIcon(icon);
    try {
      put(root, "site/favicon.gif", ICON_BYTES);
      const checked = check(file);
      assert.equal(checked.status, 1);
      assert.match(checked.stderr, message);
      const built = run(root, ["--no-config"]);
      assert.equal(built.status, 1);
      assert.match(built.stderr, message);
      assert.ok(!existsSync(path.join(root, "out", "web")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a page without WebMUSH's icon link stops a build that names an icon, leaving the old output", () => {
  const { root, file } = setupIcon();
  try {
    put(root, "site/favicon.png", ICON_BYTES);
    put(root, "web/ui/index.html", "<!doctype html>");
    const rules = JSON.parse(readFileSync(file, "utf8"));
    rules.client.icon = path.join(root, "site", "favicon.png");
    writeFileSync(file, JSON.stringify(rules));
    mkdirSync(path.join(root, "out", "web"), { recursive: true });
    writeFileSync(path.join(root, "out", "web", "old.txt"), "previous");
    const built = run(root, ["--no-config"]);
    assert.equal(built.status, 1);
    assert.match(built.stderr, /the page has 0 copies of its icon link/);
    assert.equal(readFileSync(path.join(root, "out", "web", "old.txt"), "utf8"), "previous");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("midgaard.json names no icon; the format, the icon with it, is described beside its check", () => {
  const mid = JSON.parse(readFileSync(new URL("./midgaard.json", import.meta.url), "utf8"));
  assert.equal(iconProblem(mid, "midgaard.json"), null);
  assert.equal(
    iconFor(mid, path.dirname(fileURLToPath(new URL("./midgaard.json", import.meta.url)))),
    null,
  );
  assert.ok(!("icon" in mid.client));
  assert.ok(!("about" in mid));
  const format = readFileSync(new URL("./rules.mjs", import.meta.url), "utf8");
  assert.match(format, /"client\.icon"/);
});

test("a build needs --out, and a build with a configuration --as; nothing is written without them", () => {
  const root = setup();
  try {
    const args = (extra) => [
      "--disable-warning=ExperimentalWarning",
      SCRIPT,
      path.join(root, "rules.json"),
      ...extra,
      "--web",
      path.join(root, "web"),
      "--player-config",
      path.join(root, "player.toml"),
      ...inputs(root),
    ];
    const out = ["--out", path.join(root, "out")];
    for (const extra of [
      [path.join(root, "client.toml"), ...out],
      [path.join(root, "client.toml"), "--as", "testclient"],
      ["--no-config"],
    ]) {
      const r = spawnSync(process.execPath, args(extra), { encoding: "utf8" });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /usage: node tools\/bundle\/preloaded-client\.mjs/);
      assert.ok(!existsSync(path.join(root, "out")));
      assert.ok(!existsSync(path.join(root, "client.toml")));
    }
    // The build alone names no make target: its messages name the tool.
    const alone = spawnSync(process.execPath, args(["--no-config", ...out]), { encoding: "utf8" });
    assert.equal(alone.status, 0, alone.stdout + alone.stderr);
    assert.match(alone.stdout, /^preloaded-client: client with this bundle in /m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("from another folder: paths from the current folder, the icon from the rules' folder, inputs from external/ beside their list", () => {
  const root = setup();
  try {
    // An edition kept apart from the builder's repository: its rules, its
    // icon and its list of outside sources, with external/ beside the list.
    const edition = path.join(root, "edition");
    const rules = JSON.parse(readFileSync(path.join(root, "rules.json"), "utf8"));
    rules.client.icon = "art/favicon.png";
    put(root, "edition/art/favicon.png", ICON_BYTES);
    put(root, "edition/rules/client.json", JSON.stringify(rules));
    put(root, "web/ui/index.html", PAGE_BEFORE);
    put(root, "edition/lists/inputs.json", readFileSync(path.join(root, "inputs.json")));
    mkdirSync(path.join(edition, "lists", "external"));
    for (const name of ["stock", "pkg"]) {
      renameSync(path.join(root, name), path.join(edition, "lists", "external", name));
    }
    // The icon is the rules file's folder's, not the current folder's.
    put(root, "edition/rules/art/favicon.png", "another icon");
    const common = [
      "--web",
      "../web",
      "--player-config",
      "../player.toml",
      "--external",
      "lists/inputs.json",
    ];
    /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */
    const opts = { cwd: edition, encoding: "utf8" };
    const checked = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "rules/client.json", ...common],
      opts,
    );
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    rules.client.icon = "../art/favicon.png";
    writeFileSync(path.join(edition, "rules/client.json"), JSON.stringify(rules));
    const r = spawnSync(
      process.execPath,
      [
        SCRIPT,
        "rules/client.json",
        "client.toml",
        "--as",
        "editionclient",
        "--out",
        "out",
        ...common,
      ],
      opts,
    );
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^editionclient: client with this bundle in out\/web$/m);
    assert.match(r.stdout, /^editionclient: what is in the bundle: out\/bundle-report\.txt$/m);
    assert.match(r.stdout, /^editionclient: made client\.toml$/m);
    assert.match(r.stdout, /, from art\/favicon\.png$/m);
    assert.match(r.stdout, /run `make editionclient` again\.$/m);
    assert.deepEqual(readFileSync(path.join(edition, "out/web/ui/favicon.png")), ICON_BYTES);
    assert.ok(existsSync(path.join(edition, "out/web/bundle/webmush.bundle")));
    assert.ok(existsSync(path.join(edition, "client.toml")));
    assert.ok(!existsSync(path.join(root, "out")) && !existsSync(path.join(root, "client.toml")));
    // A list's folder of sources given after "=", from the current folder.
    renameSync(path.join(edition, "lists", "external"), path.join(edition, "sources"));
    const moved = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "rules/client.json", ...common.slice(0, -1), "lists/inputs.json=sources"],
      opts,
    );
    assert.equal(moved.status, 0, moved.stdout + moved.stderr);
    const lost = spawnSync(
      process.execPath,
      [SCRIPT, "--check", "rules/client.json", ...common],
      opts,
    );
    assert.equal(lost.status, 1);
    assert.match(lost.stderr, /missing: layer .* \(in lists\/external\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("each list of outside sources has its own folder of sources", () => {
  const cwd = process.cwd();
  assert.deepEqual(externalLists(["--external", "a/list.json", "--external", "b.json=c/src"]), [
    { list: path.resolve(cwd, "a/list.json"), folder: path.resolve(cwd, "a/external") },
    { list: path.resolve(cwd, "b.json"), folder: path.resolve(cwd, "c/src") },
  ]);
  const own = externalLists([]);
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  assert.deepEqual(own, [
    { list: path.join(repo, "external.json"), folder: path.join(repo, "external") },
  ]);
});

test("web access: the build says so when an existing configuration lacks the rules' entries", () => {
  const root = setupPlain({}, { webAccess: ["https://api.example.org/status"] });
  try {
    const first = run(root);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const file = path.join(root, "client.toml");
    assert.match(
      readFileSync(file, "utf8"),
      /^web_access = \["https:\/\/api\.example\.org\/status"\]$/m,
    );
    assert.doesNotMatch(first.stdout, /web_access does not list/);
    const mine = readFileSync(file, "utf8").replace(/^web_access = .*\n/m, "");
    writeFileSync(file, mine);
    const r = run(root);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const lines = r.stdout.split("\n").filter((l) => l.includes("web_access does not list"));
    assert.equal(lines.length, 1, r.stdout);
    assert.match(
      lines[0],
      /^testclient: .*client\.toml was left as it is and its web_access does not list "https:\/\/api\.example\.org\/status", which the rules list;/,
    );
    assert.equal(readFileSync(file, "utf8"), mine);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
