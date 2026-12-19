// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The texts of a service folder, made by tools/release/service.mjs: the
// single-MUD program's configuration, an nginx site, a systemd unit, the
// installation steps and the checksum list, for one public host name on a
// Linux server of one family (Debian and Ubuntu, or RHEL 9 and its
// rebuilds). Pure functions; nothing here reads or writes files except
// `relayDefaults`, which reads the relay's own defaults from its source.
//
// The host name is given on the command line and goes only into the files
// made from it; nothing here holds a real one.

import fs from "node:fs";
import path from "node:path";

/** What a host name must look like: DNS labels of letters, digits and hyphens. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The server families a service folder is written for. */
export const DISTROS = ["debian", "rhel"];

/**
 * What is wrong with a public host name, or null. A DNS host name only: no
 * scheme, no path, no port, at least two labels, none starting or ending
 * with a hyphen, 253 characters at most, not all digits (an IP address is
 * not a name certbot can certify here). `as`, the make target that runs the
 * tool, is named in the message for a missing name.
 * @param {unknown} host
 * @param {string} [as]
 */
export function hostProblem(host, as) {
  if (typeof host !== "string" || host === "") {
    return as === undefined
      ? "no host name given: --host <the public host name>, such as webmush.example.org"
      : `no host name given: make ${as} HOST=<the public host name>, such as HOST=webmush.example.org`;
  }
  const shown = JSON.stringify(host);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(host)) {
    return `${shown} has a scheme; give the host name alone, such as webmush.example.org`;
  }
  if (host.includes("/")) return `${shown} has a path; give the host name alone`;
  if (host.includes(":")) return `${shown} has a port; give the host name alone`;
  if (host.length > 253) return `${shown} is longer than 253 characters`;
  if (host !== host.toLowerCase()) {
    return `${shown} has capital letters; write the host name in lower case`;
  }
  const labels = host.split(".");
  if (labels.length < 2) return `${shown} is not a full host name, such as webmush.example.org`;
  for (const l of labels) {
    if (!LABEL.test(l)) {
      return (
        `${shown} is not a host name: each part between dots is 1 to 63 letters, ` +
        "digits or hyphens, and does not start or end with a hyphen"
      );
    }
  }
  if (labels.every((l) => /^[0-9]+$/.test(l))) {
    return `${shown} is an IP address; give the host name the certificate is for`;
  }
  return null;
}

/** What is wrong with the service's user name, or null. */
export function userProblem(user) {
  if (typeof user !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) {
    return (
      `the service user ${JSON.stringify(user)} is not a plain Linux user name ` +
      "(lower-case letters, digits, _ and -, starting with a letter or _)"
    );
  }
  if (user === "root") return "the service must not run as root";
  return null;
}

/**
 * What is wrong with the install folder, or null: an absolute path of plain
 * characters, not under /home, /root, /tmp or /run (the unit hides those
 * from the program).
 */
export function folderProblem(dir) {
  if (typeof dir !== "string" || !/^\/[A-Za-z0-9._/-]+$/.test(dir) || dir.endsWith("/")) {
    return (
      `the install folder ${JSON.stringify(dir)} is not an absolute path of letters, ` +
      "digits, '.', '_', '-' and '/' without a trailing '/'"
    );
  }
  if (dir.split("/").some((p) => p === "." || p === "..")) {
    return `the install folder ${JSON.stringify(dir)} has a '.' or '..' part`;
  }
  if (dir.split("/").filter(Boolean).length < 2) {
    return (
      `the install folder ${JSON.stringify(dir)} is a top-level folder; ` +
      "use a folder of its own, such as /opt/webmush-mud"
    );
  }
  const hidden = ["/home", "/root", "/tmp", "/run", "/var/tmp"];
  if (hidden.some((h) => dir === h || dir.startsWith(h + "/"))) {
    return (
      `the install folder ${JSON.stringify(dir)} is under a folder the service ` +
      "unit hides from the program; use a folder such as /opt/webmush-mud"
    );
  }
  return null;
}

/**
 * The relay's own defaults, read from its configuration source
 * (proxy/crates/webmush-wire/src/config.rs under `root`), so the service
 * writes exactly what the program would use with the key absent.
 * @param {string} root
 */
export function relayDefaults(root) {
  const file = path.join(root, "proxy/crates/webmush-wire/src/config.rs");
  const src = fs.readFileSync(file, "utf8");
  const num = (name) => {
    const m = new RegExp(`pub const ${name}: (?:usize|f64) = ([0-9.]+);`).exec(src);
    if (!m) throw new Error(`${file} has no ${name}`);
    return Number(m[1]);
  };
  return {
    maxConnections: num("DEFAULT_MAX_CONNECTIONS"),
    maxConnectionsPerClient: num("DEFAULT_MAX_CONNECTIONS_PER_CLIENT"),
    pingInterval: num("DEFAULT_PING_INTERVAL"),
    pingTimeout: num("DEFAULT_PING_TIMEOUT"),
  };
}

/** The port of a `host:port` address. */
export function portOf(address) {
  const m = /:([0-9]+)$/.exec(address);
  if (!m) throw new Error(`${JSON.stringify(address)} has no port`);
  return Number(m[1]);
}

/**
 * Everything a service folder's texts are made from.
 * @typedef {{
 *   host: string,
 *   user: string,
 *   dir: string,
 *   distro: "debian" | "rhel",
 *   client: { target: string, title: string, listen: string, address: string,
 *     maxConnections?: number, webAccess?: string[] },
 *   program: { file: string, platform: string, license: string },
 *   limits: ReturnType<typeof relayDefaults>,
 * }} Service
 */

/**
 * How the installation steps are reached again: the make target that made
 * the folder and the options it was given that a rebuild needs, the folder
 * as shown from where that make runs, and the make target that checks the
 * deployed service, if there is one.
 * @typedef {{ as: string, again: string[], out: string, checkAs?: string }} Made
 */

const str = (s) => JSON.stringify(s);

/**
 * The names of the service folder's files, in the folder's root: the
 * program and its license and README as the release has them, and the
 * service's own files, named after the client's target.
 * @param {Service} r
 */
export function serviceNames(r) {
  const t = r.client.target;
  return {
    program: r.program.file,
    license: r.program.license,
    readme: "README.txt",
    config: `webmush-${t}.toml`,
    nginx: `nginx-${r.host}.conf`,
    unit: `webmush-${t}.service`,
    install: "INSTALL.txt",
    sums: "SHA256SUMS",
  };
}

/**
 * What is wrong with the rules' `proxy.maxConnections` (how many players
 * the MUD accepts at once), or null: absent, or a whole number from 1 to
 * 1000000, the range the relay takes.
 */
export function maxConnectionsProblem(n) {
  if (n === undefined) return null;
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) {
    return `proxy.maxConnections is ${JSON.stringify(n)}, not a whole number from 1 to 1000000`;
  }
  return null;
}

/** The program's total connections: the rules' figure, else the relay's own default. */
export function totalConnections(r) {
  return r.client.maxConnections ?? r.limits.maxConnections;
}

/**
 * The unit's open-file limit: each player holds two sockets (nginx's
 * connection and the MUD's), so four per player leaves twice that again
 * for the program's own (listener, runtime, standard streams), and never
 * less than 4096.
 */
export function fileLimit(r) {
  return Math.max(4096, 4 * totalConnections(r) + 1024);
}

/** The port the program listens on: the rules file's, on loopback. */
function relayPort(r) {
  return portOf(r.client.listen);
}

/**
 * Whether the MUD's address is this machine's own (loopback): an address
 * that names nothing a browser could reach or recognise.
 * @param {string} address host:port
 */
export function onThisMachine(address) {
  const host = address
    .replace(/:[0-9]+$/, "")
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  return host === "localhost" || host === "::1" || /^127(\.[0-9]{1,3}){3}$/.test(host);
}

/** The systemd service's name: the unit file's name without `.service`. */
const serviceOf = (names) => names.unit.replace(/\.service$/, "");

/**
 * The single-MUD program's configuration for the server. The program has
 * the client's target, world, title and plugin list built in; this file
 * gives where it listens, the public origin, the proxy in front, the
 * limits, and the MUD's address, written out even when the program has the
 * same one built in, so the file says where the MUD is. The sites scripts
 * may request (the rules' `proxy.webAccess`) are written out the same way,
 * as a top-level `web_access`, when the rules list any.
 * @param {Service} r
 */
export function configText(r) {
  const c = r.client;
  const webAccess =
    c.webAccess === undefined || c.webAccess.length === 0
      ? []
      : [
          "# Sites that scripts may request with socket.http and ssl.https.",
          `web_access = [${c.webAccess.map(str).join(", ")}]`,
        ];
  // The program tells each client the address its connection reached unless
  // told not to, and warns at start of a target at a private address.
  const mudAddress = onThisMachine(c.address)
    ? [
        "# The MUD is on this machine: its address here means nothing to a browser,",
        "# so clients are not told it.",
        "send_mud_address = false",
      ]
    : [];
  return [
    `# The configuration of ${r.program.file}`,
    `# for https://${r.host}/: one MUD, ${c.title}, behind nginx on the same`,
    "# machine, which holds the certificate. The client (page, VM module,",
    "# preloaded files) and the MUD's target, world and title are built into the",
    "# program; nothing here names a folder of it.",
    "",
    "# Loopback only: nginx is the one way in.",
    `listen = ${str(`127.0.0.1:${relayPort(r)}`)}`,
    `allowed_origins = [${str(`https://${r.host}`)}]`,
    "# nginx on this machine; the program believes the browser address it passes",
    "# in X-Forwarded-For, and counts the per-client limit by that address.",
    'trusted_proxies = ["127.0.0.1"]',
    r.client.maxConnections === undefined
      ? "# Connections in all (the relay's own default): one is one open page connected to the MUD."
      : `# The MUD lets ${r.client.maxConnections} players play at once: one connection is one open page.`,
    `max_connections = ${totalConnections(r)}`,
    "# Connections from one browser address as nginx reports it; people behind one router share it.",
    `max_connections_per_client = ${r.limits.maxConnectionsPerClient}`,
    ...mudAddress,
    ...webAccess,
    "",
    "# The MUD's host and telnet port.",
    `[targets.${c.target}]`,
    `address = ${str(c.address)}`,
    "",
    "[client]",
    "# Host names an imported world may name without a warning.",
    `known_sites = [${str(r.host)}]`,
    "",
  ].join("\n");
}

/**
 * The nginx timeouts for the program: ten of the relay's ping intervals,
 * and never less than twice its ping timeout, so that nginx never cuts a
 * quiet session the program still holds (its pings and the browser's
 * answers cross nginx every ping interval) and a dead one is ended by the
 * program's own ping timeout, with its own close code and log line.
 * @param {Service["limits"]} limits
 */
export function proxyTimeout(limits) {
  return Math.ceil(Math.max(10 * limits.pingInterval, 2 * limits.pingTimeout));
}

/** Where the nginx site is installed on the server, by family. */
export function siteFile(r) {
  return r.distro === "rhel"
    ? `/etc/nginx/conf.d/${r.host}.conf`
    : `/etc/nginx/sites-available/${r.host}`;
}

/**
 * One nginx site: port 80 sends every request to https, port 443 holds the
 * certificate certbot made for the host name and passes everything to the
 * program.
 * @param {Service} r
 */
export function nginxText(r, names = serviceNames(r)) {
  const h = r.host;
  const t = proxyTimeout(r.limits);
  // The map's variable is named after the target so that it cannot clash
  // with another site's; nginx variable names are letters, digits and _.
  const connection = `$webmush_${r.client.target.replace(/[^A-Za-z0-9_]/g, "_")}_connection`;
  return [
    `# nginx site for https://${h}/: TLS here, everything passed to the WebMUSH`,
    `# program on 127.0.0.1:${relayPort(r)} (the ${serviceOf(names)} service).`,
    r.distro === "rhel"
      ? `# Install as ${siteFile(r)}.`
      : `# Install as ${siteFile(r)}, linked into sites-enabled/.`,
    "",
    "# Connection: upgrade only when the browser asks for a WebSocket. A map",
    "# belongs at http level, where this file is included; its variable's",
    "# name is this site's own so that it cannot clash with another site's.",
    `map $http_upgrade ${connection} {`,
    "    default upgrade;",
    "    ''      close;",
    "}",
    "",
    "server {",
    "    listen 80;",
    "    listen [::]:80;",
    `    server_name ${h};`,
    "",
    "    # Inside a location, not at server level, so that the location certbot",
    "    # adds for its challenge while renewing is answered before this one.",
    "    location / {",
    `        return 301 https://${h}$request_uri;`,
    "    }",
    "}",
    "",
    "server {",
    "    listen 443 ssl;",
    "    listen [::]:443 ssl;",
    `    server_name ${h};`,
    "",
    "    # The certificate certbot made for this name (certbot certonly).",
    `    ssl_certificate     /etc/letsencrypt/live/${h}/fullchain.pem;`,
    `    ssl_certificate_key /etc/letsencrypt/live/${h}/privkey.pem;`,
    "    ssl_protocols TLSv1.2 TLSv1.3;",
    "",
    "    location / {",
    `        proxy_pass http://127.0.0.1:${relayPort(r)};`,
    "        proxy_http_version 1.1;",
    "",
    "        # The WebSocket upgrade.",
    "        proxy_set_header Upgrade $http_upgrade;",
    `        proxy_set_header Connection ${connection};`,
    "",
    "        proxy_set_header Host $host;",
    "        # Set, not appended: the program counts connections per browser",
    "        # address, and an X-Forwarded-For the browser sent could name any.",
    "        proxy_set_header X-Forwarded-For $remote_addr;",
    "        proxy_set_header X-Forwarded-Proto $scheme;",
    "",
    `        # The program pings each open page every ${r.limits.pingInterval} seconds and ends one`,
    `        # that has not answered in ${r.limits.pingTimeout}; nginx waits longer than both, so a`,
    "        # quiet MUD session is never cut here (nginx's own default is 60).",
    `        proxy_read_timeout ${t}s;`,
    `        proxy_send_timeout ${t}s;`,
    "",
    "        # The program sends its own Cache-Control and the cross-origin isolation",
    "        # headers (Cross-Origin-Opener-Policy, Cross-Origin-Embedder-Policy,",
    "        # Cross-Origin-Resource-Policy) on every answer. Add or change none of",
    "        # them here (no add_header, proxy_hide_header or caching): a second or",
    "        # different copy of an isolation header makes the page lose the",
    "        # isolation it needs.",
    "    }",
    "}",
    "",
  ].join("\n");
}

/**
 * The comment lines around the unit's sandboxing settings: deleting what is
 * between them leaves a unit that runs without any of them.
 */
export const SANDBOX_MARKERS = [
  "# ---- sandboxing: begin (if the service fails on one of these, delete down to the end marker)",
  "# ---- sandboxing: end",
];

/**
 * The systemd unit: the program from the install folder, as an unprivileged
 * user that cannot write there, restarted on failure. A MUD on the server
 * itself keeps the service to loopback addresses; a MUD elsewhere is
 * reached over the network, so those two lines are left out.
 * @param {Service} r
 */
export function unitText(r, names = serviceNames(r)) {
  const d = r.dir;
  const [begin, end] = SANDBOX_MARKERS;
  const local = onThisMachine(r.client.address);
  return [
    "[Unit]",
    `Description=WebMUSH for ${r.client.title} (https://${r.host}/)`,
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `User=${r.user}`,
    `Group=${r.user}`,
    `WorkingDirectory=${d}`,
    `ExecStart=${d}/${names.program} --config ${d}/${names.config}`,
    "Restart=on-failure",
    "RestartSec=2",
    "# Exit status 2 is a configuration the program refused: restarting will not help.",
    "RestartPreventExitStatus=2",
    "# Two sockets per player (nginx's and the MUD's), with room to spare.",
    `LimitNOFILE=${fileLimit(r)}`,
    "UMask=0077",
    "",
    ...(local
      ? [
          "# The program listens on loopback, connects to the MUD on loopback, and",
          "# reads its own folder; it needs nothing else. IPAddressDeny and",
          "# IPAddressAllow keep it to loopback: if the MUD ever moves to another",
          "# machine, remove those two lines.",
        ]
      : [
          "# The program listens on loopback, reaches the MUD over the network, and",
          "# reads its own folder; it needs nothing else.",
        ]),
    begin,
    "NoNewPrivileges=yes",
    "CapabilityBoundingSet=",
    "AmbientCapabilities=",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "PrivateTmp=yes",
    "PrivateDevices=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectKernelLogs=yes",
    "ProtectControlGroups=yes",
    "ProtectClock=yes",
    "ProtectHostname=yes",
    "ProtectProc=invisible",
    "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
    ...(local ? ["IPAddressDeny=any", "IPAddressAllow=localhost"] : []),
    "RestrictNamespaces=yes",
    "RestrictRealtime=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
    "MemoryDenyWriteExecute=yes",
    "SystemCallArchitectures=native",
    "SystemCallFilter=@system-service",
    "SystemCallErrorNumber=EPERM",
    end,
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

/** Lines of at most `width` characters, broken at spaces, each starting with `indent`. */
function wrap(text, width, indent) {
  const out = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line !== "" && indent.length + line.length + 1 + word.length > width) {
      out.push(indent + line);
      line = "";
    }
    line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") out.push(indent + line);
  return out;
}

/**
 * The installation steps, each a command typed on the computer that built
 * the folder, in the folder its make ran in; `USER@SERVER` is the one
 * thing to replace. Numbered in order; the RHEL family has three more
 * (SELinux's label for the program, the firewall, and SELinux's permission for
 * nginx to connect to the program).
 * @param {Service} r
 * @param {{ version: string | null, built: string }} facts the client's build.json
 * @param {Made} made
 */
export function installText(r, facts, made, names = serviceNames(r)) {
  const h = r.host;
  const d = r.dir;
  const u = r.user;
  const rhel = r.distro === "rhel";
  const port = relayPort(r);
  const svc = serviceOf(names);
  const prog = `${d}/${names.program}`;
  const rebuild = ["make", made.as, `HOST=${h}`, ...made.again].join(" ");
  const out = made.out.replace(/\/*$/, "/");
  const version =
    facts.version === null
      ? `No version (a development build); client page built ${facts.built}.`
      : `Version ${facts.version}; client page built ${facts.built}.`;

  /** @type {Array<{ key: string, title: string[], body: string[] }>} */
  const steps = [];
  const step = (key, title, body) =>
    steps.push({ key, title: Array.isArray(title) ? title : [title], body });

  step("user", "Make the service user and the install folder (once).", [
    `   ssh -t USER@SERVER 'id ${u} >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin ${u}; sudo install -d -o "$USER" -m 755 ${d}'`,
    "",
    `   You see nothing, or sudo's password prompt. The folder belongs to your`,
    `   login, so ${u} can read the program's files and cannot change them.`,
  ]);
  step("copy", "Copy this folder to the server.", [
    `   rsync -av --delete ${out} USER@SERVER:${d}/`,
    `   ssh USER@SERVER 'cd ${d} && sha256sum -c --quiet ${names.sums} && echo every file matches'`,
    "",
    "   rsync lists the files it sent; then you see: every file matches",
  ]);
  if (rhel) {
    step("label", "Label the program as an executable for SELinux (once).", [
      `   ssh -t USER@SERVER 'sudo semanage fcontext -a -t bin_t "${prog}" && sudo restorecon -v ${prog}'`,
      "",
      "   semanage comes from the package policycoreutils-python-utils.",
    ]);
  }
  step(
    "dns",
    [
      `DNS: at your DNS provider, add an A record for ${h} with the`,
      "   server's IPv4 address (and an AAAA record with its IPv6 address, if it has",
      "   one). The server's addresses:",
    ],
    [
      "   ssh USER@SERVER 'hostname -I'",
      "",
      "   When the record is in place (minutes to an hour), this shows the same",
      "   address:",
      "",
      `   dig +short ${h}`,
    ],
  );
  if (rhel) {
    step("firewall", "Open the firewall for http and https (once).", [
      "   ssh -t USER@SERVER 'sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload'",
      "",
      "   You see success twice.",
    ]);
  }
  step(
    "cert",
    [
      "The certificate. certonly gets it without changing any nginx file;",
      "   certbot renews it by itself later and then reloads nginx (the hook).",
    ],
    [
      `   ssh -t USER@SERVER 'sudo certbot certonly --nginx -d ${h} --deploy-hook "systemctl reload nginx"'`,
      "",
      '   You see "Successfully received certificate" and the paths',
      `   /etc/letsencrypt/live/${h}/fullchain.pem and privkey.pem.`,
      "   If certbot says it has no nginx plugin, that plugin is a package of its",
      rhel
        ? "   own to install first."
        : "   own (python3-certbot-nginx on Debian and Ubuntu) to install first.",
    ],
  );
  if (rhel) {
    step("selinux", "Let nginx connect to the program under SELinux (once).", [
      "   ssh -t USER@SERVER 'sudo setsebool -P httpd_can_network_connect 1'",
      "",
      "   No output is fine.",
    ]);
  }
  step("site", "Enable the site and reload nginx.", [
    rhel
      ? `   ssh -t USER@SERVER 'sudo cp ${d}/${names.nginx} ${siteFile(r)} && sudo nginx -t && sudo systemctl reload nginx'`
      : `   ssh -t USER@SERVER 'sudo cp ${d}/${names.nginx} ${siteFile(r)} && sudo ln -sf ${siteFile(r)} /etc/nginx/sites-enabled/${h} && sudo nginx -t && sudo systemctl reload nginx'`,
    "",
    '   You see "syntax is ok" and "test is successful". If nginx -t fails,',
    "   nothing was reloaded and your other sites are as they were.",
    "",
    `   The program takes ${totalConnections(r)} players at once, and nginx holds two connections`,
    "   for each (the browser's and the program's). nginx's own limit is",
    "   worker_connections times worker_processes in /etc/nginx/nginx.conf",
    "   (Debian's default is 768 per worker, one worker per processor):",
    "",
    "   ssh USER@SERVER 'grep -E \"worker_(processes|connections)\" /etc/nginx/nginx.conf; nproc'",
    "",
    `   If the product is below ${2 * totalConnections(r)} plus what your other sites need, raise`,
    `   worker_connections there (and worker_rlimit_nofile to at least twice it).`,
  ]);
  step("service", "Install the service, check the unit, then start it.", [
    `   ssh -t USER@SERVER 'sudo cp ${d}/${names.unit} /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemd-analyze verify /etc/systemd/system/${names.unit}'`,
    "",
    "   No output is fine. So are lines that name other units of the server, and",
    `   "Unknown key name" for a setting of ${names.unit}: an older systemd`,
    "   ignores a setting it does not know. Any other line naming",
    `   ${names.unit} needs looking at before you go on.`,
    "",
    `   ssh -t USER@SERVER 'sudo systemctl enable --now ${svc}; sleep 3; systemctl --no-pager status ${svc}; sudo journalctl -u ${svc} --no-pager -n 20'`,
    "",
    '   You see "active (running)" and, in the log, the program\'s start-up lines',
    `   ending with "listening on http://127.0.0.1:${port}/".`,
    "",
    "   If the service does not stay running and its log names a sandboxing",
    `   setting or "Operation not permitted", delete the lines between the two`,
    `   "sandboxing" marker comments in /etc/systemd/system/${names.unit}, run`,
    "   daemon-reload and start it again (the command below does all three).",
    "   Then tell us which setting it was, so the unit can be fixed.",
    "",
    `   ssh -t USER@SERVER 'sudo sed -i "/^${SANDBOX_MARKERS[0].slice(0, 24)}/,/^${
      SANDBOX_MARKERS[1]
    }/{//!d}" /etc/systemd/system/${names.unit} && sudo systemctl daemon-reload && sudo systemctl restart ${svc}; sleep 3; systemctl --no-pager status ${svc}'`,
  ]);
  step(
    "check",
    "Check it from this computer.",
    made.checkAs === undefined
      ? [
          `   curl -sS https://${h}/client`,
          "",
          '   You see one line that starts with {"mode":"single" and names',
          `   ${h} among its knownSites. Then open https://${h}/ in a browser.`,
        ]
      : [
          `   make ${made.checkAs} HOST=${h}`,
          "",
          "   One line per check, each PASS, and the path of the file the results",
          `   were saved in. Then open https://${h}/ in a browser.`,
        ],
  );
  const number = (key) => steps.findIndex((s) => s.key === key) + 1;

  const holds = [
    [
      names.program,
      `the program (${r.program.platform}), with the client built in: page, VM module and preloaded files`,
    ],
    [names.license, "the license text that travels with the program"],
    [names.readme, "what the program is and how it runs, as released"],
    [names.config, "the program's configuration"],
    [names.nginx, "the nginx site"],
    [names.unit, "the systemd service"],
    [names.install, "these steps"],
    [names.sums, "the SHA-256 of every file above"],
  ];
  return [
    `WebMUSH for ${r.client.title} at https://${h}/`,
    "=".repeat(Math.min(79, 24 + r.client.title.length + h.length)),
    "",
    version,
    "",
    "This folder holds:",
    ...holds.flatMap(([n, what]) => [`  ${n}`, ...wrap(what, 79, "      ")]),
    "",
    `The program runs as the user ${u} from ${d}, listening on`,
    `127.0.0.1:${port}; nginx holds the certificate and passes everything to it.`,
    onThisMachine(r.client.address)
      ? `The MUD is ${r.client.address} on the same server.`
      : `The program reaches the MUD at ${r.client.address} over the network.`,
    "",
    ...wrap(
      `Type each command on this computer, in the folder you ran make ${made.as} in, as ` +
        "shown; replace USER@SERVER with your login on the server. Commands that need " +
        "root ask for your password on the server (sudo). " +
        (rhel
          ? "The server is assumed to run RHEL 9 or one of its rebuilds, to read nginx " +
            "sites from /etc/nginx/conf.d (files ending in .conf), and to have nginx and " +
            "certbot with its nginx plugin installed."
          : "The server is assumed to keep nginx sites in /etc/nginx/sites-available and " +
            "sites-enabled (Debian, Ubuntu), and to have nginx and certbot with its nginx " +
            "plugin installed."),
      79,
      "",
    ),
    "",
    ...steps.flatMap((s, i) => [`${i + 1}. ${s.title[0]}`, ...s.title.slice(1), "", ...s.body, ""]),
    "Updating later",
    "--------------",
    "",
    ...wrap(
      "Every update, even a change to one file of the page, is a new program: the " +
        `client is built into ${names.program}, and the server holds no folder of it ` +
        "to change. So build again, copy again, and restart the service (restarting " +
        "ends the open sessions; players reconnect):",
      79,
      "",
    ),
    "",
    `   ${rebuild}`,
    `   rsync -av --delete ${out} USER@SERVER:${d}/`,
    rhel
      ? `   ssh -t USER@SERVER 'cd ${d} && sha256sum -c --quiet ${names.sums} && sudo restorecon -v ${prog} && sudo systemctl restart ${svc}'`
      : `   ssh -t USER@SERVER 'cd ${d} && sha256sum -c --quiet ${names.sums} && sudo systemctl restart ${svc}'`,
    "",
    ...(rhel
      ? [
          `The copied program gets its SELinux label again from the rule of step ${number("label")}`,
          "(restorecon).",
        ]
      : []),
    `If ${names.nginx} changed, repeat step ${number("site")} as well; if`,
    `${names.unit} changed, step ${number("service")}.`,
    "If you had deleted the sandboxing lines, a new copy of the unit brings",
    `them back: delete them again after step ${number("service")}.`,
    "",
    "Players' files",
    "--------------",
    "",
    "Each player's worlds, plugins and settings live in their own browser,",
    "stored under this exact address:",
    "",
    `   https://${h}`,
    "",
    "Nothing of theirs is on the server. A different host name, scheme or port",
    "is a different store in the browser, and clearing the browser's data for",
    "the site deletes them.",
    "",
  ].join("\n");
}

/**
 * SHA256SUMS: one line per file, `<hash>  <path>`, in byte order of path,
 * as `sha256sum -c` reads it.
 * @param {Array<{ path: string, sha256: string }>} files
 */
export function sumsText(files) {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.sha256}  ${f.path}\n`)
    .join("");
}
