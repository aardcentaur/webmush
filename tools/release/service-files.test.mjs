// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadRules } from "../bundle/rules.mjs";
import { ISOLATION } from "./service.mjs";
import {
  configText,
  fileLimit,
  folderProblem,
  hostProblem,
  installText,
  maxConnectionsProblem,
  nginxText,
  onThisMachine,
  proxyTimeout,
  relayDefaults,
  SANDBOX_MARKERS,
  serviceNames,
  siteFile,
  sumsText,
  unitText,
  userProblem,
} from "./service-files.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HOST = "webmush.example.org";
const RULES = loadRules(path.join(ROOT, "tools/bundle/midgaard.json"));
const CONFIG_RS = readFileSync(path.join(ROOT, "proxy/crates/webmush-wire/src/config.rs"), "utf8");
const PAGE_RS = readFileSync(path.join(ROOT, "proxy/crates/webmush-wire/src/page.rs"), "utf8");
const PROGRAM = "webmush-midgaard-x86_64-unknown-linux-musl";
const FACTS = { version: "0123456", built: "2026-01-01T00:00:00.000Z" };
/** How the folder was made, as `make midgaardservice` makes it. */
const MADE = {
  as: "midgaardservice",
  again: [],
  out: "dist/service/midgaard",
  checkAs: "midgaardcheck",
};

/** A service for the example host, from the real rules file and relay source. */
function service(over = {}) {
  const c = RULES.client;
  const p = RULES.proxy;
  return {
    host: HOST,
    user: "webmush",
    dir: "/opt/webmush-midgaard",
    distro: /** @type {"debian" | "rhel"} */ ("debian"),
    client: {
      target: c.target,
      title: c.title,
      listen: p.listen,
      address: p.address,
      maxConnections: p.maxConnections,
    },
    program: {
      file: PROGRAM,
      platform: "x86_64-unknown-linux-musl",
      license: "LICENSE.txt",
    },
    limits: relayDefaults(ROOT),
    ...over,
  };
}

/** A service whose MUD is at `address`. */
const elsewhere = (address = "mud.example.net:4000") =>
  service({ client: { ...service().client, address } });

/** The fields of a Rust struct, read from its source. */
function rustFields(src, name) {
  const body = new RegExp(`struct ${name} \\{([^}]*)\\}`).exec(src);
  assert.ok(body, `no struct ${name}`);
  return [...body[1].matchAll(/^\s*(?:pub(?:\([a-z]+\))? )?([a-z_]+):/gm)].map((m) => m[1]);
}

/** A TOML text's keys, as `section.key` (top-level keys bare), and their raw values. */
function tomlKeys(text) {
  const out = new Map();
  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const s = /^\[([^\]]+)\]$/.exec(line);
    if (s) {
      section = s[1];
      continue;
    }
    const kv = /^([a-z_]+) = (.+)$/.exec(line);
    assert.ok(kv, `not a key = value line: ${line}`);
    out.set(section === "" ? kv[1] : `${section}.${kv[1]}`, kv[2]);
  }
  return out;
}

test("the limits are the relay's own defaults, read from config.rs", () => {
  const n = (name) => {
    const m = new RegExp(`${name}: (?:usize|f64) = ([0-9.]+);`).exec(CONFIG_RS);
    return Number(/** @type {RegExpExecArray} */ (m)[1]);
  };
  assert.deepEqual(relayDefaults(ROOT), {
    maxConnections: n("DEFAULT_MAX_CONNECTIONS"),
    maxConnectionsPerClient: n("DEFAULT_MAX_CONNECTIONS_PER_CLIENT"),
    pingInterval: n("DEFAULT_PING_INTERVAL"),
    pingTimeout: n("DEFAULT_PING_TIMEOUT"),
  });
});

test("the configuration: only keys the program reads, loopback, one origin, the proxy, the limits", () => {
  const text = configText(service());
  const keys = tomlKeys(text);
  const top = rustFields(CONFIG_RS, "RawConfig");
  const target = rustFields(CONFIG_RS, "RawTarget");
  const client = rustFields(PAGE_RS, "RawClient");
  for (const k of keys.keys()) {
    const [a, b, c] = k.split(".");
    const ok =
      c !== undefined
        ? a === "targets" && b === RULES.client.target && target.includes(c)
        : b !== undefined
          ? a === "client" && client.includes(b)
          : top.includes(a);
    assert.ok(ok, `${k} is not a key the program reads`);
  }
  const port = RULES.proxy.listen.split(":").pop();
  const limits = relayDefaults(ROOT);
  assert.deepEqual(Object.fromEntries(keys), {
    listen: `"127.0.0.1:${port}"`,
    allowed_origins: `["https://${HOST}"]`,
    trusted_proxies: '["127.0.0.1"]',
    max_connections: String(RULES.proxy.maxConnections),
    max_connections_per_client: String(limits.maxConnectionsPerClient),
    send_mud_address: "false",
    [`targets.${RULES.client.target}.address`]: `"${RULES.proxy.address}"`,
    "client.known_sites": `["${HOST}"]`,
  });
  // What the program has built in and refuses to be changed is not written:
  // a value equal to the built-in one would be accepted, any other refused.
  for (const fixed of ["client.mode", "client.target", "client.world"]) {
    assert.ok(!keys.has(fixed), fixed);
  }
  // Each limit has its one-line comment above it.
  assert.equal(RULES.proxy.maxConnections, 512);
  assert.match(
    text,
    /\n# The MUD lets 512 players play at once: one connection is one open page\.\nmax_connections = 512\n/,
  );
  // Without a figure in the rules, the relay's own default, said so.
  const plain = configText(service({ client: { ...service().client, maxConnections: undefined } }));
  assert.match(
    plain,
    new RegExp(
      `\\n# Connections in all \\(the relay's own default\\): one is one open page connected to the MUD\\.\\nmax_connections = ${limits.maxConnections}\\n`,
    ),
  );
  for (const l of text.split("\n")) assert.ok(l.length <= 100, l);
  assert.match(
    text,
    /\n# Connections from one browser address as nginx reports it; people behind one router share it\.\nmax_connections_per_client = /,
  );
});

test("the configuration's text, whole, for Midgaard's rules", () => {
  const limits = relayDefaults(ROOT);
  assert.equal(
    configText(service()),
    [
      `# The configuration of ${PROGRAM}`,
      `# for https://${HOST}/: one MUD, Only Midgaard, behind nginx on the same`,
      "# machine, which holds the certificate. The client (page, VM module,",
      "# preloaded files) and the MUD's target, world and title are built into the",
      "# program; nothing here names a folder of it.",
      "",
      "# Loopback only: nginx is the one way in.",
      'listen = "127.0.0.1:8742"',
      `allowed_origins = ["https://${HOST}"]`,
      "# nginx on this machine; the program believes the browser address it passes",
      "# in X-Forwarded-For, and counts the per-client limit by that address.",
      'trusted_proxies = ["127.0.0.1"]',
      "# The MUD lets 512 players play at once: one connection is one open page.",
      "max_connections = 512",
      "# Connections from one browser address as nginx reports it; people behind one router share it.",
      `max_connections_per_client = ${limits.maxConnectionsPerClient}`,
      "# The MUD is on this machine: its address here means nothing to a browser,",
      "# so clients are not told it.",
      "send_mud_address = false",
      "",
      "# The MUD's host and telnet port.",
      "[targets.midgaard]",
      'address = "127.0.0.1:4000"',
      "",
      "[client]",
      "# Host names an imported world may name without a warning.",
      `known_sites = ["${HOST}"]`,
      "",
    ].join("\n"),
  );
});

test("the sites scripts may request: a top-level web_access when the rules list any, else nothing", () => {
  const plain = configText(service());
  assert.doesNotMatch(plain, /web_access/);
  assert.equal(configText(service({ client: { ...service().client, webAccess: [] } })), plain);
  const sites = ["HTTPS://Raw.GitHubUserContent.com/owner/repo/", "https://api.example.org/status"];
  const text = configText(service({ client: { ...service().client, webAccess: sites } }));
  // As the rules write them; the program normalizes them.
  assert.match(
    text,
    /\nsend_mud_address = false\n# Sites that scripts may request with socket\.http and ssl\.https\.\nweb_access = \["HTTPS:\/\/Raw\.GitHubUserContent\.com\/owner\/repo\/", "https:\/\/api\.example\.org\/status"\]\n\n# The MUD's host and telnet port\.\n/,
  );
  assert.equal(tomlKeys(text).get("web_access"), JSON.stringify(sites).replace(",", ", "));
  assert.deepEqual(
    text.split("\n").filter((l) => !/^web_access = |^# Sites that scripts may request/.test(l)),
    plain.split("\n"),
  );
  // A key the program reads.
  assert.ok(rustFields(CONFIG_RS, "RawConfig").includes("web_access"));
});

test("clients are not told the address of a MUD on the server itself; of one elsewhere they are", () => {
  assert.equal(RULES.proxy.address, "127.0.0.1:4000");
  assert.match(
    configText(service()),
    /\n# so clients are not told it\.\nsend_mud_address = false\n\n# The MUD's host and telnet port\.\n/,
  );
  for (const address of ["localhost:4000", "127.8.9.10:23", "[::1]:4000", "LOCALHOST:1"]) {
    assert.equal(onThisMachine(address), true, address);
  }
  const away = ["mud.example.org:4000", "192.168.1.5:4000", "10.0.0.1:23", "[2001:db8::1]:23"];
  for (const address of away) {
    assert.equal(onThisMachine(address), false, address);
    const text = configText(elsewhere(address));
    assert.ok(!text.includes("send_mud_address"), address);
    assert.match(
      text,
      new RegExp(`\\naddress = ${JSON.stringify(address).replace(/[[\]]/g, "\\$&")}\\n`),
    );
  }
});

test("the nginx site: the forwarded address set, the upgrade, both servers, the host in its places", () => {
  const text = nginxText(service());
  const lines = text.split("\n").map((l) => l.trim());
  assert.ok(lines.includes("proxy_set_header X-Forwarded-For $remote_addr;"));
  assert.ok(!text.includes("$proxy_add_x_forwarded_for"), "the forwarded address is appended");
  assert.ok(lines.includes("proxy_set_header Upgrade $http_upgrade;"));
  assert.ok(lines.includes("proxy_set_header Connection $webmush_midgaard_connection;"));
  assert.ok(lines.includes("proxy_http_version 1.1;"));
  assert.match(
    text,
    /map \$http_upgrade \$webmush_midgaard_connection \{\n {4}default upgrade;\n {4}'' {6}close;\n\}/,
  );
  const servers = text.split(/^server \{$/m).slice(1);
  assert.equal(servers.length, 2);
  assert.match(servers[0], /^ {4}listen 80;$/m);
  assert.match(servers[0], /^ {4}listen \[::\]:80;$/m);
  assert.match(servers[0], new RegExp(`^ {8}return 301 https://${HOST}\\$request_uri;$`, "m"));
  assert.doesNotMatch(servers[0], /proxy_pass/);
  assert.match(servers[1], /^ {4}listen 443 ssl;$/m);
  assert.match(servers[1], /^ {4}listen \[::\]:443 ssl;$/m);
  const port = RULES.proxy.listen.split(":").pop();
  assert.match(servers[1], new RegExp(`^ {8}proxy_pass http://127\\.0\\.0\\.1:${port};$`, "m"));
  // The redirect is inside a location, so certbot's challenge location wins.
  assert.match(servers[0], /location \/ \{\n\s+return 301/);
  // The host name appears in these places only, besides comments.
  const allowed = [
    `server_name ${HOST};`,
    `return 301 https://${HOST}$request_uri;`,
    `ssl_certificate     /etc/letsencrypt/live/${HOST}/fullchain.pem;`,
    `ssl_certificate_key /etc/letsencrypt/live/${HOST}/privkey.pem;`,
  ];
  const uses = lines.filter((l) => l.includes(HOST) && !l.startsWith("#"));
  assert.deepEqual(
    uses.filter((l) => !allowed.includes(l)),
    [],
  );
  assert.equal(uses.filter((l) => l === `server_name ${HOST};`).length, 2);
  for (const a of allowed.slice(1)) assert.ok(uses.includes(a), a);
  // Nothing that adds or hides a header or caches.
  for (const bad of [
    "add_header",
    "proxy_hide_header",
    "more_set_headers",
    "proxy_cache",
    "expires",
  ]) {
    assert.ok(!lines.some((l) => !l.startsWith("#") && l.includes(bad)), bad);
  }
  // The timeouts outlast the relay's ping timeout, so the program ends dead sessions.
  const limits = relayDefaults(ROOT);
  const t = proxyTimeout(limits);
  assert.ok(t >= 2 * limits.pingTimeout && t >= 10 * limits.pingInterval);
  assert.ok(lines.includes(`proxy_read_timeout ${t}s;`));
  assert.ok(lines.includes(`proxy_send_timeout ${t}s;`));
  assert.ok(text.endsWith("}\n"));
  // The map's variable is the target's, in the characters nginx allows.
  const other = service({ client: { ...service().client, target: "my-mud" } });
  assert.match(nginxText(other), /^map \$http_upgrade \$webmush_my_mud_connection \{$/m);
});

test("the nginx site says where it is installed: sites-available and a link, or conf.d", () => {
  const debian = nginxText(service());
  assert.match(
    debian,
    new RegExp(
      `^# Install as /etc/nginx/sites-available/${HOST}, linked into sites-enabled/\\.$`,
      "m",
    ),
  );
  const rhel = nginxText(service({ distro: "rhel" }));
  assert.match(rhel, new RegExp(`^# Install as /etc/nginx/conf\\.d/${HOST}\\.conf\\.$`, "m"));
  assert.ok(!rhel.includes("sites-"));
  // Only that line differs.
  const diff = rhel.split("\n").filter((l, i) => l !== debian.split("\n")[i]);
  assert.equal(diff.length, 1);
  assert.equal(siteFile(service({ distro: "rhel" })), `/etc/nginx/conf.d/${HOST}.conf`);
  assert.equal(siteFile(service()), `/etc/nginx/sites-available/${HOST}`);
});

test("the unit runs the program from the install folder as the user, restarts it, after the network", () => {
  const r = service({ user: "mudrelay", dir: "/srv/midgaard" });
  const text = unitText(r);
  const lines = text.split("\n");
  for (const want of [
    "[Unit]",
    "After=network.target",
    "[Service]",
    "User=mudrelay",
    "Group=mudrelay",
    "WorkingDirectory=/srv/midgaard",
    `ExecStart=/srv/midgaard/${PROGRAM} --config /srv/midgaard/webmush-midgaard.toml`,
    "Restart=on-failure",
    "NoNewPrivileges=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "PrivateTmp=yes",
    "CapabilityBoundingSet=",
    "IPAddressDeny=any",
    "IPAddressAllow=localhost",
    "LimitNOFILE=4096",
    "[Install]",
    "WantedBy=multi-user.target",
  ])
    assert.ok(lines.includes(want), want);
  assert.ok(!lines.some((l) => /^(ReadWritePaths|DynamicUser|User=root)/.test(l)));
  assert.ok(!text.includes("--static"), "the client is built in, not served from a folder");
  // Every line is a section, a comment, blank, or Key=value.
  for (const l of lines) assert.match(l, /^(\[[A-Za-z]+\]|#.*|[A-Za-z]+=.*|)$/);
});

test("the unit keeps the service to loopback only for a MUD on the server itself", () => {
  const local = unitText(service());
  assert.match(local, /^IPAddressDeny=any\nIPAddressAllow=localhost$/m);
  assert.match(local, /IPAddressAllow keep it to loopback: if the MUD ever moves to another/);
  for (const address of ["mud.example.net:4000", "192.168.1.5:4000", "[2001:db8::1]:23"]) {
    const away = unitText(elsewhere(address));
    assert.ok(!/^IPAddress/m.test(away), address);
    assert.ok(!away.includes("IPAddressDeny"), address);
    assert.match(
      away,
      /^# The program listens on loopback, reaches the MUD over the network, and$/m,
    );
    // The rest of the unit is the same.
    const rest = (t) =>
      t.split("\n").filter((l) => !l.startsWith("#") && !l.startsWith("IPAddress"));
    assert.deepEqual(rest(away), rest(local));
  }
});

test("the open-file limit is well above two sockets per player and the program's own", () => {
  assert.equal(fileLimit(service()), 4096);
  assert.ok(fileLimit(service()) >= 2 * 512 + 1024);
  const big = service({ client: { ...service().client, maxConnections: 5000 } });
  assert.equal(fileLimit(big), 21024);
  assert.match(unitText(big), /^LimitNOFILE=21024$/m);
  assert.equal(maxConnectionsProblem(undefined), null);
  assert.equal(maxConnectionsProblem(512), null);
  for (const bad of [0, -1, 1.5, "512", 1_000_001]) {
    assert.notEqual(maxConnectionsProblem(bad), null);
  }
  // INSTALL.txt says what nginx must hold for that many players.
  const text = installText(service(), FACTS, MADE);
  assert.match(text, /The program takes 512 players at once/);
  assert.match(text, /If the product is below 1024 plus/);
});

test("the sandboxing settings sit between the two markers, and nothing else does", () => {
  for (const r of [service(), elsewhere()]) {
    const lines = unitText(r).split("\n");
    const [begin, end] = SANDBOX_MARKERS;
    assert.equal(lines.filter((l) => l === begin).length, 1);
    assert.equal(lines.filter((l) => l === end).length, 1);
    const inside = lines.slice(lines.indexOf(begin) + 1, lines.indexOf(end));
    const keys = inside.map((l) => /^([A-Za-z]+)=/.exec(l)?.[1]);
    // Only settings, no comment or blank line, and only these sandboxing ones.
    const sandboxing = new Set([
      "NoNewPrivileges",
      "CapabilityBoundingSet",
      "AmbientCapabilities",
      "ProtectSystem",
      "ProtectHome",
      "PrivateTmp",
      "PrivateDevices",
      "ProtectKernelTunables",
      "ProtectKernelModules",
      "ProtectKernelLogs",
      "ProtectControlGroups",
      "ProtectClock",
      "ProtectHostname",
      "ProtectProc",
      "RestrictAddressFamilies",
      "IPAddressDeny",
      "IPAddressAllow",
      "RestrictNamespaces",
      "RestrictRealtime",
      "RestrictSUIDSGID",
      "LockPersonality",
      "MemoryDenyWriteExecute",
      "SystemCallArchitectures",
      "SystemCallFilter",
      "SystemCallErrorNumber",
    ]);
    assert.ok(inside.length >= 20);
    for (const [i, k] of keys.entries()) assert.ok(k !== undefined && sandboxing.has(k), inside[i]);
    // Outside the markers, none of them; the service still runs, restarts and has its user.
    const outside = lines.filter((l) => !inside.includes(l));
    for (const l of outside) assert.ok(!sandboxing.has(/^([A-Za-z]+)=/.exec(l)?.[1] ?? ""), l);
    for (const want of ["User=webmush", "Restart=on-failure", "After=network.target"]) {
      assert.ok(outside.includes(want), want);
    }
    // The deletion INSTALL.txt gives matches the markers.
    const install = installText(r, FACTS, MADE);
    assert.ok(begin.startsWith("# ---- sandboxing: begin"));
    assert.ok(install.includes(`"/^# ---- sandboxing: begin/,/^${end}/{//!d}"`), "sed range");
  }
});

/** What a text may name that has dots in it, for a Debian or RHEL folder. */
function knownDotted(names) {
  return new Set([
    HOST,
    ...Object.values(names),
    "fullchain.pem",
    "privkey.pem",
    "127.0.0.1",
    RULES.proxy.address.split(":")[0],
    "python3-certbot-nginx",
    "nginx.conf",
    "conf.d",
    `${HOST}.conf`,
  ]);
}

test("INSTALL.txt names every file of the folder, the steps, and nothing private", () => {
  const r = service();
  const names = serviceNames(r);
  const text = installText(r, FACTS, MADE);
  for (const n of Object.values(names)) assert.ok(text.includes(n), n);
  assert.match(text, /^Version 0123456; client page built 2026-01-01T00:00:00\.000Z\.$/m);
  assert.match(text, /^1\. /m);
  assert.match(text, /^7\. /m);
  assert.ok(!/^8\. /m.test(text));
  assert.match(
    text,
    /rsync -av --delete dist\/service\/midgaard\/ USER@SERVER:\/opt\/webmush-midgaard\//,
  );
  assert.match(text, /certbot certonly --nginx -d webmush\.example\.org/);
  assert.match(text, /sha256sum -c --quiet SHA256SUMS/);
  assert.match(text, /make midgaardcheck HOST=webmush\.example\.org/);
  assert.match(text, /systemctl restart webmush-midgaard/);
  assert.match(text, /systemd-analyze verify \/etc\/systemd\/system\/webmush-midgaard\.service/);
  assert.ok(text.indexOf("systemd-analyze verify") < text.indexOf("enable --now"));
  assert.match(text, /No output is fine\./);
  assert.match(
    text,
    /names a sandboxing\n {3}setting or "Operation not permitted", delete the lines between the two/,
  );
  assert.match(text, /Then tell us which setting it was/);
  assert.match(
    text.replace(/\n/g, " "),
    /Every update, even a change to one file of the page, is a new program: the client is built into webmush-midgaard-x86_64-unknown-linux-musl,/,
  );
  assert.match(text, /^ {3}make midgaardservice HOST=webmush\.example\.org$/m);
  assert.ok(!/\bweb\//.test(text), "no client folder is copied");
  assert.match(text, /this exact address:\n\n {3}https:\/\/webmush\.example\.org\n/);
  assert.match(text, /The program runs as the user webmush from \/opt\/webmush-midgaard/);
  assert.match(text, /^The MUD is 127\.0\.0\.1:4000 on the same server\.$/m);
  assert.match(
    installText(r, { version: null, built: FACTS.built }, MADE),
    /^No version \(a development build\); client page built /m,
  );
  // Typed on the computer that built it, whatever its system.
  assert.match(
    text.replace(/\n/g, " "),
    / Type each command on this computer, in the folder you ran make midgaardservice in, as shown;/,
  );
  assert.ok(!/\bMac\b/.test(text));
  // The only thing to replace is USER@SERVER; nothing of this machine.
  assert.ok(!text.includes(os.homedir()));
  assert.ok(!new RegExp(`\\b${os.userInfo().username}\\b`).test(text));
  assert.ok(!/\/Users\//.test(text));
  for (const t of [text, installText(service({ distro: "rhel" }), FACTS, MADE)]) {
    const dotted = new Set(t.replace(FACTS.built, "").match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi));
    const known = knownDotted(names);
    assert.deepEqual(
      [...dotted].filter((d) => !known.has(d) && !/^[0-9.]+$/.test(d)),
      [],
    );
    // Lines fit 79 columns, but for commands and lines that hold the host name.
    for (const l of t.split("\n")) {
      assert.ok(l.length <= 79 || l.startsWith("   ") || l.includes(HOST), l);
    }
  }
});

test("INSTALL.txt for a MUD elsewhere, a rebuild with options, and no check target", () => {
  const text = installText(elsewhere(), FACTS, {
    as: "editionservice",
    again: ["TARGET=x86_64-unknown-linux-musl"],
    out: "dist/service/x",
  });
  assert.ok(!text.includes("on the same server"));
  assert.match(text, /^The program reaches the MUD at mud\.example\.net:4000 over the network\.$/m);
  assert.match(
    text,
    /^ {3}make editionservice HOST=webmush\.example\.org TARGET=x86_64-unknown-linux-musl$/m,
  );
  assert.match(text, /rsync -av --delete dist\/service\/x\/ USER@SERVER:/);
  assert.match(text, /^ {3}curl -sS https:\/\/webmush\.example\.org\/client$/m);
  assert.ok(!text.includes("make midgaardcheck"));
});

test("INSTALL.txt for RHEL: conf.d, SELinux's label and permission, the firewall, the same rest", () => {
  const r = service({ distro: "rhel" });
  const names = serviceNames(r);
  const text = installText(r, FACTS, MADE);
  const debian = installText(service(), FACTS, MADE);
  const prog = `/opt/webmush-midgaard/${PROGRAM}`;
  // The site goes into conf.d, with no link step.
  assert.ok(
    text.includes(
      `sudo cp /opt/webmush-midgaard/${names.nginx} /etc/nginx/conf.d/${HOST}.conf && sudo nginx -t && sudo systemctl reload nginx`,
    ),
  );
  assert.ok(!text.includes("sites-available") && !text.includes("sites-enabled"));
  assert.ok(
    debian.includes(
      `sudo ln -sf /etc/nginx/sites-available/${HOST} /etc/nginx/sites-enabled/${HOST}`,
    ),
  );
  // SELinux: nginx may connect to the program.
  assert.ok(text.includes("ssh -t USER@SERVER 'sudo setsebool -P httpd_can_network_connect 1'"));
  // SELinux: the program is labelled as an executable, with where semanage comes from.
  assert.ok(
    text.includes(
      `ssh -t USER@SERVER 'sudo semanage fcontext -a -t bin_t "${prog}" && sudo restorecon -v ${prog}'`,
    ),
  );
  assert.match(text, /semanage comes from the package policycoreutils-python-utils/);
  // The firewall lets http and https in.
  assert.ok(
    text.includes(
      "sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload",
    ),
  );
  // Ten steps, in an order where each is in place before it is needed.
  assert.match(text, /^10\. /m);
  const at = (s) => text.indexOf(s);
  assert.ok(at("rsync -av") < at("semanage fcontext"));
  assert.ok(at("firewall-cmd") < at("certbot certonly"));
  assert.ok(at("setsebool") < at("sudo nginx -t"));
  assert.ok(at("semanage fcontext") < at("enable --now"));
  // The update relabels the new copy and names the right steps.
  assert.ok(
    text.includes(
      `sha256sum -c --quiet SHA256SUMS && sudo restorecon -v ${prog} && sudo systemctl restart webmush-midgaard`,
    ),
  );
  assert.match(text, /repeat step 8 as well; if\nwebmush-midgaard\.service changed, step 9\./);
  assert.match(debian, /repeat step 5 as well; if\nwebmush-midgaard\.service changed, step 6\./);
  // Where RHEL keeps sites, and what is assumed installed, for each family.
  assert.match(
    text.replace(/\n/g, " "),
    /assumed to run RHEL 9 or one of its rebuilds, to read nginx sites from \/etc\/nginx\/conf\.d/,
  );
  for (const t of [text, debian]) {
    assert.match(
      t.replace(/\n/g, " "),
      /to have nginx and certbot with its nginx plugin installed\./,
    );
    assert.ok(!/(apt|dnf|yum) install/.test(t), "no package is installed by the steps");
  }
  assert.match(
    debian.replace(/\n/g, " "),
    /keep nginx sites in \/etc\/nginx\/sites-available and sites-enabled \(Debian, Ubuntu\)/,
  );
  // Nothing of those in the Debian steps.
  for (const rh of ["setsebool", "semanage", "restorecon", "firewall-cmd", "conf.d"]) {
    assert.ok(!debian.includes(rh), rh);
  }
  // Every other line is the same in both: the RHEL text holds every line of
  // the Debian one but the few about sites, the certbot package, the
  // assumptions and the step numbers.
  const differ =
    /sites-|python3-certbot-nginx|assumed|^\d+\. |step \d|^Type each|Commands that need|root ask|^USER@SERVER|^sites|nginx plugin installed|own \(|own to|-c --quiet SHA256SUMS && sudo/;
  const missing = debian
    .split("\n")
    .filter((l) => !text.split("\n").includes(l) && !differ.test(l));
  assert.deepEqual(missing, []);
});

test("a bad or missing host name is refused, a good one is taken", () => {
  for (const bad of [
    undefined,
    "",
    "https://webmush.example.org",
    "webmush.example.org/",
    "webmush.example.org/path",
    "webmush.example.org:443",
    "WebMUSH.Example.org",
    "localhost",
    "192.0.2.1",
    "-webmush.example.org",
    "webmush-.example.org",
    "web_mush.example.org",
    "webmush..example.org",
    ".example.org",
    "example.org.",
    "webmush example.org",
    `${"a".repeat(64)}.example.org`,
    `${"a.".repeat(127)}org`,
  ])
    assert.notEqual(hostProblem(bad), null, String(bad));
  for (const good of ["webmush.example.org", "a.b", "mud-1.example.org", "x2.example.co.uk"]) {
    assert.equal(hostProblem(good), null, good);
  }
  assert.match(
    /** @type {string} */ (hostProblem(undefined, "midgaardservice")),
    /make midgaardservice HOST=/,
  );
  assert.match(/** @type {string} */ (hostProblem(undefined)), /--host /);
});

test("the service user and folder are checked", () => {
  assert.equal(userProblem("webmush"), null);
  for (const bad of ["root", "WebMUSH", "1user", "a b", "", "x".repeat(33)]) {
    assert.notEqual(userProblem(bad), null, bad);
  }
  assert.equal(folderProblem("/opt/webmush-midgaard"), null);
  assert.equal(folderProblem("/srv/midgaard"), null);
  for (const bad of [
    "opt/x",
    "/opt",
    "/opt/x/",
    "/home/me/webmush",
    "/root/m",
    "/tmp/m",
    "/opt/../etc",
    "/opt/a b",
  ])
    assert.notEqual(folderProblem(bad), null, bad);
});

test("SHA256SUMS: one line per file, sorted by path, as sha256sum -c reads it", () => {
  const h = (c) => c.repeat(64);
  assert.equal(
    sumsText([
      { path: "web/b", sha256: h("b") },
      { path: "INSTALL.txt", sha256: h("a") },
    ]),
    `${h("a")}  INSTALL.txt\n${h("b")}  web/b\n`,
  );
});

test("check.sh refuses a missing or bad host name before any request", () => {
  const script = fileURLToPath(new URL("./check.sh", import.meta.url));
  for (const bad of [
    "",
    "https://webmush.example.org",
    "a/b",
    "webmush.example.org:443",
    "localhost",
    "-x.org",
  ]) {
    const r = spawnSync("sh", [script, bad, os.tmpdir()], { encoding: "utf8" });
    assert.equal(r.status, 2, `${bad}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /midgaardcheck: /);
    assert.equal(r.stdout, "");
  }
});

/** Runs check.sh against a local server; resolves with its exit code, output and results file. */
function runCheck(port, results) {
  const script = fileURLToPath(new URL("./check.sh", import.meta.url));
  return new Promise((resolve) => {
    const child = spawn("sh", [script, HOST, results], {
      env: { ...process.env, WEBMUSH_CHECK_BASE: `http://127.0.0.1:${port}` },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("exit", (code) => resolve({ code, out }));
  });
}

/**
 * A stand-in for the program: `good` answers as the program with the client
 * built in does (gzip when offered, strong ETags, 304, isolation headers);
 * otherwise it gets each of those wrong.
 */
async function standIn(good) {
  const files = {
    "/bundle/webmush.bundle": Buffer.alloc(5000, "bundle "),
    "/vm/dist/webmush-vm.wasm": Buffer.alloc(8000, "wasm "),
  };
  const server = http.createServer((req, res) => {
    if (good) {
      for (const [k, v] of Object.entries(ISOLATION)) res.setHeader(k, v);
    }
    const body = files[req.url];
    if (body !== undefined) {
      const gz = good && /gzip/.test(req.headers["accept-encoding"] ?? "");
      const etag = gz ? '"abc-gzip"' : '"abc"';
      res.setHeader("etag", etag);
      if (good && req.headers["if-none-match"] === etag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      if (gz) res.setHeader("content-encoding", "gzip");
      res.end(gz ? gzipSync(body) : body);
    } else if (req.url === "/client") {
      res.end(
        JSON.stringify({
          mode: good ? "single" : "many",
          target: "midgaard",
          world: "worlds\\Only Midgaard.mcl",
          title: "Only Midgaard",
          knownSites: [HOST],
          skipPlugins: [],
        }),
      );
    } else if (req.url === "/ws") {
      res.statusCode = good ? 403 : 400;
      res.end("origin not allowed\n");
    } else if (req.url === "/build.json") {
      res.end('{"product":"WebMUSH","version":"0a1b2c3"}');
    } else {
      res.end("page");
    }
  });
  await /** @type {Promise<void>} */ (new Promise((r) => server.listen(0, "127.0.0.1", r)));
  return server;
}

test("check.sh: one line per check, PASS against a program that answers right, FAIL otherwise", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "webmush-check-"));
  try {
    for (const good of [true, false]) {
      const server = await standIn(good);
      const r = await runCheck(
        /** @type {import("node:net").AddressInfo} */ (server.address()).port,
        path.join(dir, String(good)),
      );
      server.close();
      const lines = r.out.split("\n").filter((l) => /^(PASS|FAIL|SKIP|INFO) /.test(l));
      const v = good ? "PASS" : "FAIL";
      assert.deepEqual(
        lines.map((l) => l.split(":")[0]),
        [
          "PASS page",
          `${v} isolation headers on the page`,
          `${v} isolation headers on the VM module (/vm/dist/webmush-vm.wasm)`,
          `${v} gzip for /bundle/webmush.bundle`,
          `${v} isolation headers on /bundle/webmush.bundle with gzip`,
          `${v} 304 for /bundle/webmush.bundle`,
          `${v} isolation headers on /bundle/webmush.bundle's 304`,
          `${v} gzip for /vm/dist/webmush-vm.wasm`,
          `${v} isolation headers on /vm/dist/webmush-vm.wasm with gzip`,
          `${v} 304 for /vm/dist/webmush-vm.wasm`,
          `${v} isolation headers on /vm/dist/webmush-vm.wasm's 304`,
          `${v} client settings`,
          `${good ? "PASS" : "FAIL"} WebSocket from another origin`,
          "SKIP http to https",
          "INFO build.json version",
        ],
      );
      assert.equal(r.code, good ? 0 : 1);
      assert.ok(r.out.includes('"world":"worlds\\\\Only Midgaard.mcl"') || !good, r.out);
      const saved = /** @type {RegExpExecArray} */ (/results saved in (.+)\n/.exec(r.out))[1];
      assert.ok(path.isAbsolute(saved));
      const text = readFileSync(saved, "utf8");
      for (const l of lines) assert.ok(text.includes(l), l);
      assert.match(text, /INFO build\.json version: "0a1b2c3"/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
