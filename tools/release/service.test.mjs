// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// service.mjs run on an invented tree whose tools are stand-ins (see
// test-tree.mjs), so the test checks the script's own work (where it stops,
// which programs it builds, the configuration check, the folder and its
// checksums) in a few seconds; and its pure parts on their own.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  checkCopy,
  chooseDistro,
  embeddedCount,
  expectedClient,
  fileProblems,
  ISOLATION,
  platformProblem,
  preflight,
} from "./service.mjs";
import {
  holding,
  inventTree,
  NATIVE,
  PROXY,
  readLog,
  runMain,
  walk,
  writeRules,
} from "./test-tree.mjs";

const SCRIPT = fileURLToPath(new URL("./service.mjs", import.meta.url));
const HOST = "webmush.example.org";
const TARGET = "x86_64-unknown-linux-musl";
const DEBIAN = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n';
const UBUNTU = 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n';
const ROCKY = 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\n';
const RHEL = 'NAME="Red Hat Enterprise Linux"\nID="rhel"\nID_LIKE="fedora"\n';
const ALMA = 'ID="almalinux"\nID_LIKE="rhel centos fedora"\n';
const ARCH = 'NAME="Arch Linux"\nID=arch\n';

function setUp() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-service-")));
  const root = path.join(dir, "tree");
  inventTree(root);
  writeRules(path.join(dir, "rules.json"));
  return { dir, root, log: path.join(dir, "log.jsonl") };
}

function service(t, args, ctx) {
  return runMain(SCRIPT, args, { root: t.root, ...ctx }, t.dir, {
    ...process.env,
    STANDIN_LOG: t.log,
    CARGO_TARGET_DIR: path.join(t.dir, "target"),
  });
}

const ARGS = [
  "--rules",
  "rules.json",
  "--as",
  "mineservice",
  "--local-as",
  "minelocal",
  "--host",
  HOST,
  "--out",
  "dist/service/mine",
  "--stage",
  "dist/stage",
];

const FOLDER = (program) =>
  [
    "INSTALL.txt",
    "LICENSE.txt",
    "README.txt",
    "SHA256SUMS",
    `nginx-${HOST}.conf`,
    program,
    "webmush-testmud.service",
    "webmush-testmud.toml",
  ].sort();

test("macOS with a target: the server's program and a native one, the check, the folder", () => {
  const t = setUp();
  try {
    const r = service(t, [...ARGS, "--target", TARGET], { platform: "darwin" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = readLog(t.log);
    assert.deepEqual(
      log.map((e) => e.step),
      [
        "builder",
        "make build",
        "builder",
        "defaults",
        "build-program",
        "finish",
        "build-program",
        "watchdog",
      ],
    );
    // The server's program, then the native one with the same folder and settings.
    assert.deepEqual(log[4].args, ["--target", TARGET, "webmush-single"]);
    assert.deepEqual(log[6].args, ["webmush-single"]);
    assert.equal(log[6].web, log[4].web);
    assert.equal(log[6].defaults, log[4].defaults);
    // finish wrote into the stage, for the server's target.
    assert.deepEqual(log[5].args.slice(-4), [
      "--out",
      `dist/stage/release/${TARGET}`,
      "--target",
      TARGET,
    ]);
    // The native program was started under the watchdog with a time limit.
    assert.deepEqual(log[7].args.slice(0, 3), [
      "--limit",
      "15",
      path.join(t.dir, "target/release/webmush-single"),
    ]);
    assert.match(r.stdout, /program: client files: 5 embedded, [0-9]+ bytes/);
    assert.match(r.stdout, /program: listening on http:\/\/127\.0\.0\.1:[0-9]+\//);
    assert.match(
      r.stdout,
      /served: bundle\/webmush\.bundle: [0-9]+ bytes whole, [0-9]+ with gzip \(gzip\)/,
    );
    assert.match(r.stdout, /served the client as built \(5 files/);

    const out = path.join(t.dir, "dist/service/mine");
    const program = `webmush-testmud-${TARGET}`;
    assert.deepEqual(walk(out), FOLDER(program));
    // The server's program, not the native one.
    assert.equal(readFileSync(path.join(out, program), "utf8"), `a static program for ${TARGET}\n`);
    const config = readFileSync(path.join(out, "webmush-testmud.toml"), "utf8");
    assert.match(config, /^listen = "127\.0\.0\.1:8799"$/m);
    assert.match(config, new RegExp(`^allowed_origins = \\["https://${HOST}"\\]$`, "m"));
    assert.match(config, /^max_connections = 33$/m);
    assert.match(config, /^max_connections_per_client = 3$/m);
    assert.match(config, /^\[targets\.testmud\]\naddress = "127\.0\.0\.1:4999"$/m);
    assert.match(
      readFileSync(path.join(out, `nginx-${HOST}.conf`), "utf8"),
      /proxy_read_timeout 200s;/,
    );
    assert.match(readFileSync(path.join(out, `nginx-${HOST}.conf`), "utf8"), /sites-available/);
    const unit = readFileSync(path.join(out, "webmush-testmud.service"), "utf8");
    assert.match(
      unit,
      new RegExp(
        `^ExecStart=/opt/webmush-testmud/${program} --config /opt/webmush-testmud/webmush-testmud\\.toml$`,
        "m",
      ),
    );
    assert.match(unit, /^IPAddressDeny=any$/m);
    const install = readFileSync(path.join(out, "INSTALL.txt"), "utf8");
    assert.match(install, /^No version \(a development build\); client page built /m);
    assert.match(
      install,
      /rsync -av --delete dist\/service\/mine\/ USER@SERVER:\/opt\/webmush-testmud\//,
    );
    assert.match(install, new RegExp(`^ {3}make mineservice HOST=${HOST} TARGET=${TARGET}$`, "m"));
    // Every file is in SHA256SUMS, and sha256sum -c (shasum here) agrees.
    const sums = readFileSync(path.join(out, "SHA256SUMS"), "utf8");
    assert.deepEqual(
      sums
        .trim()
        .split("\n")
        .map((l) => l.slice(66)),
      FOLDER(program).filter((n) => n !== "SHA256SUMS"),
    );
    const check = spawnSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], {
      cwd: out,
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stdout + check.stderr);
    // The host name is in the output folder only.
    assert.deepEqual(holding(path.join(t.dir, "dist/stage"), HOST), []);
    assert.deepEqual(holding(path.join(t.dir, "target"), HOST), []);
    assert.ok(!existsSync(`${out}.partial`));
    // A second run replaces the folder.
    const again = service(t, [...ARGS, "--target", TARGET], { platform: "darwin" });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(walk(out), FOLDER(program));
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("macOS without a target stops before anything is built, naming the make variable", () => {
  const t = setUp();
  try {
    const r = service(t, ARGS, { platform: "darwin" });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    // Lines about the system's certificate store, which Node may print in a
    // sandbox, are not the script's.
    const lines = r.stderr
      .trim()
      .split("\n")
      .filter((l) => !/^ERROR: failed to copy trust settings/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^mineservice: this folder is for a Linux server/);
    assert.match(
      lines[0],
      new RegExp(`make mineservice HOST=${HOST} TARGET=x86_64-unknown-linux-musl`),
    );
    assert.deepEqual(readLog(t.log), []);
    assert.ok(!existsSync(path.join(t.dir, "dist")));
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("Linux without a target: the native program is the server's, built once; RHEL from os-release", () => {
  const t = setUp();
  try {
    const r = service(t, ARGS, { platform: "linux", osRelease: ROCKY });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = readLog(t.log);
    assert.deepEqual(
      log.map((e) => e.step),
      ["builder", "make build", "builder", "defaults", "build-program", "finish", "watchdog"],
    );
    assert.deepEqual(log[4].args, ["webmush-single"]);
    const out = path.join(t.dir, "dist/service/mine");
    const program = `webmush-testmud-${NATIVE}`;
    assert.deepEqual(walk(out), FOLDER(program));
    const install = readFileSync(path.join(out, "INSTALL.txt"), "utf8");
    assert.match(install, /setsebool -P httpd_can_network_connect 1/);
    assert.match(install, new RegExp(`/etc/nginx/conf\\.d/${HOST}\\.conf`));
    // A family read from this machine is not repeated in the rebuild's command.
    assert.match(install, new RegExp(`^ {3}make mineservice HOST=${HOST}$`, "m"));
    assert.match(
      readFileSync(path.join(out, `nginx-${HOST}.conf`), "utf8"),
      new RegExp(`^# Install as /etc/nginx/conf\\.d/${HOST}\\.conf\\.$`, "m"),
    );
    assert.match(r.stdout, /for RHEL 9 and its rebuilds/);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a MUD elsewhere (--mud): its address in the configuration, no loopback-only lines in the unit", () => {
  const t = setUp();
  try {
    const r = service(t, [...ARGS, "--mud", "mud.example.net:4000", "--distro", "debian"], {
      platform: "linux",
      osRelease: ROCKY,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = path.join(t.dir, "dist/service/mine");
    const config = readFileSync(path.join(out, "webmush-testmud.toml"), "utf8");
    assert.match(config, /^address = "mud\.example\.net:4000"$/m);
    assert.ok(!config.includes("send_mud_address"));
    const unit = readFileSync(path.join(out, "webmush-testmud.service"), "utf8");
    assert.ok(!unit.includes("IPAddress"));
    const install = readFileSync(path.join(out, "INSTALL.txt"), "utf8");
    assert.ok(!install.includes("on the same server"));
    // The family given wins over this machine's, and is in the rebuild's command.
    assert.ok(!install.includes("setsebool"));
    assert.match(install, new RegExp(`^ {3}make mineservice HOST=${HOST} DISTRO=debian$`, "m"));
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("the rules' web access: listed in the configuration, checked in the answer, nothing else changed", () => {
  const plain = setUp();
  const listed = setUp();
  try {
    const sites = ["https://raw.example.org/owner/repo/", "https://api.example.org/status"];
    writeRules(path.join(listed.dir, "rules.json"), { proxy: { ...PROXY, webAccess: sites } });
    const ctx = { platform: "linux", osRelease: DEBIAN };
    const a = service(plain, ARGS, ctx);
    assert.equal(a.status, 0, a.stdout + a.stderr);
    const b = service(listed, ARGS, ctx);
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.match(
      b.stdout,
      /"webAccess":\["https:\/\/raw\.example\.org\/owner\/repo\/","https:\/\/api\.example\.org\/status"\]/,
    );
    assert.match(a.stdout, /"webAccess":\[\]/);
    const out = (t) => path.join(t.dir, "dist/service/mine");
    const program = `webmush-testmud-${NATIVE}`;
    assert.deepEqual(walk(out(listed)), FOLDER(program));
    const config = (t) => readFileSync(path.join(out(t), "webmush-testmud.toml"), "utf8");
    const line = `web_access = ["${sites[0]}", "${sites[1]}"]`;
    assert.ok(config(listed).includes(`\n${line}\n`), config(listed));
    assert.ok(config(listed).indexOf(line) < config(listed).indexOf("[targets."));
    assert.doesNotMatch(config(plain), /web_access/);
    assert.equal(
      config(listed)
        .split("\n")
        .filter((l) => l !== line && !l.startsWith("# Sites that scripts may request"))
        .join("\n"),
      config(plain),
    );
    // The stand-in program is built in each test's own folder, so it is left out.
    const same = FOLDER(program).filter(
      (f) => ![program, "webmush-testmud.toml", "SHA256SUMS"].includes(f),
    );
    for (const f of same) {
      assert.ok(
        readFileSync(path.join(out(listed), f)).equals(readFileSync(path.join(out(plain), f))),
        f,
      );
    }
  } finally {
    rmSync(plain.dir, { recursive: true, force: true });
    rmSync(listed.dir, { recursive: true, force: true });
  }
});

test("what stops it before anything is built: no family known, no MUD address, a folder not its own", () => {
  const t = setUp();
  try {
    const arch = service(t, ARGS, { platform: "linux", osRelease: ARCH });
    assert.equal(arch.status, 2);
    assert.match(arch.stderr, /give the server's: --distro debian .* or --distro rhel/);
    const none = service(t, ARGS, { platform: "linux", osRelease: null });
    assert.equal(none.status, 2);
    assert.match(none.stderr, /--distro/);
    writeRules(path.join(t.dir, "rules.json"), { proxy: { listen: PROXY.listen } });
    const noMud = service(t, ARGS, { platform: "linux", osRelease: DEBIAN });
    assert.equal(noMud.status, 2);
    assert.match(
      noMud.stderr,
      /gives no MUD address \(proxy\.address\); give it: --mud <host:port>/,
    );
    const badMud = service(t, [...ARGS, "--mud", "mud.example.net"], {
      platform: "linux",
      osRelease: DEBIAN,
    });
    assert.equal(badMud.status, 2);
    assert.match(badMud.stderr, /is not host:port/);
    writeRules(path.join(t.dir, "rules.json"));
    mkdirSync(path.join(t.dir, "dist/service/mine"), { recursive: true });
    writeFileSync(path.join(t.dir, "dist/service/mine/notes.txt"), "mine\n");
    const taken = service(t, ARGS, { platform: "linux", osRelease: DEBIAN });
    assert.equal(taken.status, 2);
    assert.match(taken.stderr, /dist\/service\/mine is not empty and is not a service folder/);
    assert.deepEqual(readLog(t.log), []);
    for (const [args, re] of [
      [
        ARGS.filter((a, i) => a !== "--host" && ARGS[i - 1] !== "--host"),
        /no host name given: make mineservice HOST=/,
      ],
      [[...ARGS, "--user", "root"], /must not run as root/],
      [[...ARGS, "--dir", "/home/x/mud"], /hides from the program/],
      [[...ARGS, "--distro", "arch"], /--distro is debian or rhel/],
    ]) {
      const r = service(t, /** @type {string[]} */ (args), {
        platform: "linux",
        osRelease: DEBIAN,
      });
      assert.equal(r.status, 2, String(re));
      assert.match(r.stderr, /** @type {RegExp} */ (re));
    }
    assert.deepEqual(readLog(t.log), []);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("the platform: macOS needs a target, Linux does not, nothing else is taken", () => {
  assert.equal(platformProblem({ platform: "linux", as: "s" }), null);
  assert.equal(platformProblem({ platform: "linux", target: TARGET, as: "s" }), null);
  assert.equal(platformProblem({ platform: "darwin", target: TARGET, as: "s" }), null);
  assert.match(
    /** @type {string} */ (
      platformProblem({ platform: "darwin", as: "midgaardservice", host: HOST })
    ),
    /make midgaardservice HOST=webmush\.example\.org TARGET=x86_64-unknown-linux-musl/,
  );
  assert.match(
    /** @type {string} */ (platformProblem({ platform: "darwin", as: "s" })),
    /HOST=<host>/,
  );
  assert.match(
    /** @type {string} */ (platformProblem({ platform: "win32", as: "s" })),
    /macOS or Linux only/,
  );
});

test("the server's family: given, else this Linux machine's, else (macOS) debian", () => {
  /** @param {string | null} osRelease @param {string} [platform] @param {string} [given] */
  const d = (osRelease, platform = "linux", given = undefined) =>
    chooseDistro({ given, platform, osRelease });
  for (const text of [DEBIAN, UBUNTU]) assert.deepEqual(d(text), { distro: "debian" });
  for (const text of [ROCKY, RHEL, ALMA, 'ID="centos"\n', "ID=fedora\n"]) {
    assert.deepEqual(d(text), { distro: "rhel" }, text);
  }
  for (const text of [ARCH, "", null, "ID=debian\nID_LIKE=fedora\n"]) {
    assert.ok("problem" in d(text), String(text));
  }
  assert.deepEqual(d(null, "darwin"), { distro: "debian" });
  assert.deepEqual(d(ARCH, "darwin"), { distro: "debian" });
  assert.deepEqual(d(DEBIAN, "linux", "rhel"), { distro: "rhel" });
  assert.deepEqual(d(null, "darwin", "rhel"), { distro: "rhel" });
  assert.ok("problem" in d(DEBIAN, "linux", "ubuntu"));
  // preflight puts them together, before anything else.
  const argv = [...ARGS];
  assert.equal(preflight(argv, { platform: "linux", osRelease: UBUNTU }).distro, "debian");
  assert.equal(preflight([...argv, "--target", TARGET], { platform: "darwin" }).distro, "debian");
  assert.throws(() => preflight(argv, { platform: "darwin" }), /for a Linux server/);
});

test("the configuration check moves only the port and the origin", () => {
  const text =
    'listen = "127.0.0.1:8742"\nallowed_origins = ["https://webmush.example.org"]\nknown = 1\n';
  assert.equal(
    checkCopy(text, 50123),
    'listen = "127.0.0.1:50123"\nallowed_origins = ["http://127.0.0.1:50123"]\nknown = 1\n',
  );
  const client = {
    target: "testmud",
    title: "Test MUD",
    world: "worlds\\Test MUD.mcl",
    skip_plugins: ["Skipped.xml"],
    mask_typing_default: false,
  };
  assert.deepEqual(expectedClient(client, HOST), {
    mode: "single",
    target: "testmud",
    world: "worlds\\Test MUD.mcl",
    title: "Test MUD",
    knownSites: [HOST],
    skipPlugins: ["Skipped.xml"],
    maskTypingDefault: false,
    webAccess: [],
  });
  assert.equal(
    expectedClient({ ...client, mask_typing_default: true }, HOST).maskTypingDefault,
    true,
  );
  // The sites scripts may request, as the program normalizes them.
  assert.deepEqual(
    expectedClient(client, HOST, [
      "HTTPS://Raw.GitHubUserContent.com/owner/repo/",
      "https://api.example.org/status",
    ]).webAccess,
    ["https://raw.githubusercontent.com/owner/repo/", "https://api.example.org/status"],
  );
});

test("the start-up check finds each way a file can be served wrong", () => {
  const body = Buffer.from("x".repeat(3000));
  const want = createHash("sha256").update(body).digest("hex");
  const h = (extra = {}) => ({ ...ISOLATION, ...extra });
  const plain = { status: 200, headers: h({ etag: '"e"' }), body };
  const gz = {
    status: 200,
    headers: h({ etag: '"e-gzip"', "content-encoding": "gzip" }),
    body: gzipSync(body),
  };
  const n304 = { status: 304, headers: h(), body: Buffer.alloc(0) };
  assert.deepEqual(fileProblems("f", want, true, plain, gz, n304, n304), []);
  const not = { ...gz, headers: h({ etag: '"e"' }), body };
  assert.match(
    fileProblems("f", want, true, plain, not, n304, n304).join("\n"),
    /not gzip-encoded/,
  );
  assert.deepEqual(fileProblems("f", want, false, plain, not, n304, n304), []);
  const other = { ...plain, body: Buffer.from("y") };
  assert.match(
    fileProblems("f", want, true, other, gz, n304, n304).join("\n"),
    /not the folder's bytes/,
  );
  const bare = { ...gz, headers: { etag: '"e-gzip"', "content-encoding": "gzip" } };
  assert.equal(
    fileProblems("f", want, true, plain, bare, n304, n304).filter((p) => /cross-origin/.test(p))
      .length,
    3,
  );
  const ok200 = { ...n304, status: 200 };
  assert.match(fileProblems("f", want, true, plain, gz, ok200, n304).join("\n"), /not 304/);
  const weak = { ...gz, headers: h({ etag: 'W/"e"', "content-encoding": "gzip" }) };
  assert.match(fileProblems("f", want, true, plain, weak, n304, n304).join("\n"), /no strong ETag/);
  assert.deepEqual(embeddedCount("x\nclient files: 7 embedded, 1234 bytes\ny"), {
    files: 7,
    bytes: 1234,
  });
  assert.equal(embeddedCount("client files: from /x (--static)"), null);
});
