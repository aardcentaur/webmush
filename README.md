# WebMUSH

WebMUSH is [MUSHclient](https://github.com/nickgammon/mushclient) for the web
browser. It opens MUSHclient world files, and most plugins, Lua scripts,
triggers, aliases, timers, and miniwindows run in it unchanged.

![WebMUSH in Firefox, connected to Aardwolf, with plugin miniwindows showing a communication log, maps, character stats, and status bars](docs/screenshot-aardwolf.png)

*WebMUSH connected to Aardwolf, with MUSHclient plugins drawing the
miniwindows around the main output.*

That works because the libraries MUSHclient's plugins depend on (Lua 5.1,
PCRE, SQLite, lpeg, zlib, libpng, and bc) are compiled to WebAssembly. A
player's scripts run in their browser, on their own machine, as they did in
MUSHclient.

A browser can't connect to most MUDs by itself, so WebMUSH has a second part:
a small proxy, run by whoever hosts the client, that relays bytes between the
browser and the MUD and does nothing else.

Once hosted, WebMUSH runs in current versions of the Chrome, Edge, Firefox,
Ladybird, and Safari web browsers, with nothing for players to install.

## Demo

You can see WebMUSH client in action at the [Only Midgaard](https://midgaard.frostblade.org) sample MUD, which consists of a stock CircleMUD install stripped down to only Midgaard.

![WebMUSH in Firefox, connected to the Only Midgaard demo MUD](docs/screenshot-midgaard.png)

## Current State

Working:

- World files, aliases, triggers (including PCRE), timers, variables, and
  plugins
- Miniwindows
- GMCP and end-to-end MCCP
- 439 of MUSHclient's 482 script functions
- Lua scripting

Not yet implemented:

- VBScript, JScript, Perl, or any other language that MUSHclient ran through
  Windows Script Host
- Windows-only features like DLLs and COM objects
- Downloading files from scripts (e.g., autoupdating plugins or downloading soundpacks)
- MUSHclient's chat and UDP functions and spell checking
- MXP and Pueblo

## Requirements

To build WebMUSH and run it yourself:

- macOS or Linux
- Git and make
- [Node.js](https://nodejs.org/) 26 or later
- [Rust via rustup](https://rustup.rs/) (the toolchain is pinned in
  `proxy/rust-toolchain.toml`)
- About 2 GB of disk space, most of it for the Emscripten toolchain

Optionally, [`cargo-deny`](https://github.com/EmbarkStudios/cargo-deny)
checks the proxy's crates for licenses and advisories in `make check`.
Without it, that stage is skipped.

## Getting started

1. Fetch the pinned dependencies and the WebAssembly toolchain. This takes a
   while the first time.

```bash
make deps                     # pinned npm packages into node_modules/
make external                 # pinned MUSHclient, bc and Lua 5.1 sources and fonts into external/
make toolchain                # pinned Emscripten into .toolchain/emsdk
(cd proxy && cargo fetch)     # cargo itself runs with --offline --locked
```

2. Run `make client` once. It creates `webmush-proxy.local.toml` and stops.
   Add your MUD's host and port under `[targets.*]`, then run `make client`
   again. It builds the client, starts the proxy, and prints an address to
   open in your browser.

```bash
make client
```

Press Ctrl-C to stop it. Your world files, settings, plugin data, and logs are
remembered by the browser, so they are still there the next time.

To try the client without a MUD, `make serve` starts it against a built-in
fake MUD instead.

## How it works

- **The client** is written in TypeScript, with the C libraries above
  compiled to WebAssembly. Its engine runs in a Web Worker, and telnet
  negotiation, MCCP decompression, GMCP, triggers, and scripts all happen
  there. World files,
  logs, plugins, and plugin state are stored in the browser's Origin Private
  File System.
- **The proxy** (`webmush-proxy`) is written in Rust. It serves the client's files with the
  cross-origin isolation headers that `SharedArrayBuffer` needs. It relays
  each WebSocket to a TCP connection to a MUD named in its configuration,
  passing bytes through without reading them. The browser never supplies a
  MUD address, so the proxy cannot be used to reach anything else.

## Hosting it on a server

A hosted client must be served over HTTPS. Browsers give WebMUSH the storage
and shared memory it needs only on `https://` pages and on `http://localhost`
or `http://127.0.0.1`. Opened over plain `http://` at any other address, the
client cannot save anything, and scripts can neither open dialogs nor be
stopped when they run away.

`proxy/webmush-proxy.example.toml` is an annotated configuration for one MUD
behind a TLS-terminating reverse proxy such as nginx. It covers allowed
origins, trusted proxies, connection limits, and single-world mode.

For a single MUD, `webmush-single` builds one program with the client, a
preloaded bundle, and the license notices embedded. The Only Midgaard targets
show how this works end to end:

| Target | Purpose |
|---|---|
| `make midgaardlocal` | A client preloaded for Only Midgaard at `127.0.0.1:4000` |
| `make midgaardrelease` | That client as the single-MUD program, with its license, `README.txt` and `SHA256SUMS`, in `dist/release` |
| `make midgaardservice HOST=<host>` | That program as a folder to install on a Debian or Ubuntu server behind nginx (`DISTRO=rhel` for RHEL 9 and its rebuilds; on a Mac, add `TARGET=x86_64-unknown-linux-musl`) |
| `make midgaardcheck HOST=<host>` | HTTPS checks against the deployed service |

## Development

`make check` is the gate, and a change is done when it passes. It runs these
steps in order:

- format and lint
- dependency-direction and license checks
- strict `tsc` for each folder
- the VM tests
- Node tests for `protocol/`, `engine/` and `ui/`
- the build
- `cargo fmt`, `clippy`, `test` and `deny`, plus a wire conformance suite
  against the built proxy

`STRICT=1` treats a skipped stage as a failure, and `VERBOSE=1` shows output
from passing stages.

TypeScript runs unbundled as native browser modules; the build only strips
types. `tools/lint/deps.mjs` enforces the dependency direction between
`protocol/`, `engine/`, `ui/`, and the other top-level folders. `bench/` holds
developers' measurements; it is built only into `dist/dev` and never shipped.

Other targets:

| Target | Purpose |
|---|---|
| `make build` | VM, browser modules and bundle into `dist/web`, plus a release proxy |
| `make build-dev` | The same client with the measurements in `bench/` beside it, into `dist/dev` |
| `make skeleton-run` / `skeleton-measure` / `skeleton-storage` | Runs and measurements in real browsers (`BROWSERS="firefox safari chrome ladybird"`) |
| `make -C vm lpeg-full` | Full lpeg regression sweep (several minutes) |
| `make clean` | Remove build outputs |

WebMUSH builds can store the player's files in one of two ways, either with a
dedicated file worker (default) or the engine's worker (`STORAGE=fast`).

- `make build` (default, `STORAGE=file-worker`): With the dedicated file
  worker, files are opened when they are first needed, and up to 128 files are
  allowed to be open at a time. This approach is recommended for the broadest
  compatibility with modern web browsers.
- `make build STORAGE=fast`: the engine's worker opens every file at start and
  keeps them all open. Reads and writes are a little quicker, but a browser
  that limits open files (e.g., Safari's 253 file handle limit) will limit how
  many files a player can load or import. Used for desktop application or
  mobile application builds.

## Content Security Policy

Unlike the original MUSHclient, web browsers have strict rules on how client
code can reach other URLs. The `Content-Security-Policy` header restricts which
URLs WebMUSH and any loaded scripts and plugins can access. By default, for the
highest security, WebMUSH is only allowed to communicate to its proxy. However,
some admins may prefer to configure WebMUSH to allow plugins to download files,
check for updates, use APIs, etc.

To let plugins reach other sites with `socket.http` and `ssl.https`, list them
in `web_access` at the top of the configuration file (`webmush-proxy.local.toml`,
or the one `webmush-single` reads). Each entry is added to `connect-src`:

```toml
web_access = [
  "https://raw.githubusercontent.com/owner/repo/",  # every address under this path
  "https://api.example.org/status",                 # this address alone
]
```

Even with allowing this access in WebMUSH, the URL server (which is not controlled
by WebMUSH) must also be configured through CORS to allow cross-origin access.

## License

WebMUSH is licensed under the MIT license; see `LICENSE`. WebMUSH includes
code from MUSHclient, Lua, PCRE, SQLite, zlib, libpng, lpeg, bc and others.
Their licenses are in `THIRD_PARTY_NOTICES.txt`.
