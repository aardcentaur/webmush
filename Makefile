# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# WebMUSH: the gate and the build. A change is done when `make check` passes.
#
#   make check [STRICT=1] [VERBOSE=1]
#                       every stage in order, stopping at the first failure.
#                       STRICT=1 counts SKIP as failure; VERBOSE=1 shows the
#                       output of passing stages
#   make build [STORAGE=file-worker|fast]
#                       VM module, browser modules and bundle into dist/web,
#                       release proxy. STORAGE is how the client's engine
#                       reaches its files: through a second worker that holds
#                       them (file-worker, the default), or by opening them
#                       itself (fast)
#   make build-dev      build, then the same client with bench/ beside it into
#                       dist/dev, which serve and the skeleton runs use
#   make serve [SECONDS=n] [WEB_ACCESS="https://a.example/ https://b.example/"]
#                       build, then the fake MUD and the proxy on 127.0.0.1;
#                       WEB_ACCESS lists the sites scripts may request
#   make client         build, then the proxy for the MUDs named in
#                       webmush-proxy.local.toml (made on the first run)
#   make midgaardlocal [LAN=1]
#                       a client preloaded for Only Midgaard at 127.0.0.1:4000
#   make midgaardrelease [TARGET=<triple>] [SOURCE=<tree>]
#                       that client as the single-MUD program with its
#                       license, README.txt and SHA256SUMS in dist/release
#                       (dist/release/<triple> with TARGET; from git HEAD
#                       unless SOURCE)
#   make midgaardservice HOST=<host> [TARGET=<triple>] [DISTRO=debian|rhel]
#                       [SERVICE_USER=..] [INSTALL_DIR=..] [SOURCE=<tree>]
#                       that program as a folder to install on a Linux server
#                       behind nginx, in dist/service/midgaard (on macOS
#                       TARGET is required; from git HEAD unless SOURCE)
#   make midgaardcheck HOST=<host>
#                       HTTPS checks against the deployed service
#   make external [CHECK=1]
#                       fetch the pinned sources in external.json into external/
#   make toolchain      install the pinned Emscripten into .toolchain/emsdk
#                       (after make external); with make external, the only
#                       targets that download
#   make deps           install the pinned npm packages
#   make clean          remove build outputs
#
# Not part of `make check`:
#   make skeleton-run | skeleton-measure | skeleton-storage
#                       [BROWSERS="firefox safari chrome ladybird"]
#                       runs and measurements in real browsers

SHELL := /bin/sh
.DEFAULT_GOAL := check
.PHONY: check build build-dev serve client midgaardlocal midgaardrelease midgaardservice midgaardcheck skeleton-run skeleton-measure skeleton-storage external toolchain deps clean

STAGE := tools/gate/stage.sh
NODE := node --disable-warning=ExperimentalWarning
TSC := node_modules/.bin/tsc
CARGO_FLAGS := --offline --locked
export NO_COLOR := 1

# Biome formats and lints the TypeScript and JavaScript of protocol/, engine/,
# ui/, bench/, integration/ and tools/ (the files biome.json names). vm/ checks
# its own files.
BIOME := node_modules/.bin/biome
TEST_GLOBS := 'protocol/**/*.test.ts' 'engine/**/*.test.ts' 'ui/**/*.test.ts' 'bench/**/*.test.ts' 'integration/**/*.test.ts'
# The bundle the engine fetches before its store starts: the test world and the
# shipped fonts.
BUNDLE_SOURCE := ui/dev/skeleton/world
pack_bundle = $(NODE) tools/bundle/pack.mjs $(BUNDLE_SOURCE) $(1)/bundle/webmush.bundle \
                --notices tools/bundle/test-bundle-notices.txt
PACK_BUNDLE := $(call pack_bundle,dist/web)
# How the built client stores: file-worker or fast.
STORAGE ?= file-worker
# The test page's runs ask for fast mode when the build is one.
FAST_STORAGE := $(if $(filter fast,$(STORAGE)),--fast-storage,)
BUILD_WEB := $(NODE) tools/build/strip-types.mjs dist/web --storage=$(STORAGE)
BUILD_DEV := $(NODE) tools/build/strip-types.mjs dist/dev --dev --storage=$(STORAGE)

# Runs `make -C $(1) check` if $(1)/Makefile exists, otherwise skips.
sub_check = sh -c 'if [ -f $(1)/Makefile ]; then exec $(MAKE) --no-print-directory -C $(1) check; \
                   else echo "not present yet"; exit 77; fi'

check:
	@$(STAGE) "tools: node, cargo and the npm packages present" tools/gate/toolchain.sh
	@$(STAGE) "format: TypeScript and JavaScript (biome format)" $(BIOME) format
	@$(STAGE) "lint: TypeScript and JavaScript (biome lint)" $(BIOME) lint
	@$(STAGE) "lint: the lint rules' own tests (tools/)" $(NODE) --test 'tools/**/*.test.mjs'
	@$(STAGE) "lint: dependency direction" $(NODE) tools/lint/deps.mjs
	@$(STAGE) "lint: licenses of npm packages and vendored sources" $(NODE) tools/lint/licenses.mjs
	@$(STAGE) "types: tsc --noEmit, strict (protocol)" $(TSC) -p protocol
	@$(STAGE) "types: tsc --noEmit, strict (engine)" $(TSC) -p engine
	@$(STAGE) "types: tsc --noEmit, strict (ui)" $(TSC) -p ui
	@$(STAGE) "types: tsc --noEmit, strict (bench)" sh -c '$(TSC) -p bench && $(TSC) -p bench/tsconfig.page.json'
	@$(STAGE) "types: the tests, with Node's types" sh -c '$(TSC) -p protocol/tsconfig.test.json && $(TSC) -p engine/tsconfig.test.json && $(TSC) -p ui/tsconfig.test.json && $(TSC) -p bench/tsconfig.test.json && $(TSC) -p integration'
	@$(STAGE) "types: tools/ (JavaScript, checkJs)" $(TSC) -p tools
	@$(STAGE) "vm: make -C vm check" $(call sub_check,vm)
	@$(STAGE) "tests: protocol, engine, ui, bench, integration (node --test)" $(NODE) --test $(TEST_GLOBS)
	@$(STAGE) "build: strip types into dist/web" $(BUILD_WEB)
	@$(STAGE) "build: the same with bench/ into dist/dev" $(BUILD_DEV)
	@$(STAGE) "build: pack the bundle into dist/web" $(PACK_BUNDLE)
	@$(STAGE) "proxy: cargo fmt --check" sh -c 'cd proxy && cargo fmt --all -- --check'
	@$(STAGE) "proxy: cargo clippy -D warnings" sh -c 'cd proxy && cargo clippy $(CARGO_FLAGS) --workspace --all-targets -- -D warnings'
	@$(STAGE) "proxy: cargo test" sh -c 'cd proxy && cargo test $(CARGO_FLAGS) --workspace'
	@$(STAGE) "proxy: wire conformance suite (built binary, fake MUD)" $(MAKE) --no-print-directory -C proxy conformance
	@$(STAGE) "proxy: cargo deny (licenses, bans, sources, cached advisories)" tools/gate/cargo-deny.sh
	@echo "make check: all stages passed"

build:
	$(MAKE) --no-print-directory -C vm build
	$(BUILD_WEB)
	$(PACK_BUNDLE)
	cd proxy && cargo build $(CARGO_FLAGS) --release

build-dev: build
	$(BUILD_DEV)
	$(call pack_bundle,dist/dev)

serve: build-dev
	$(NODE) tools/serve/serve.mjs $(if $(SECONDS),--seconds $(SECONDS),) $(if $(WEB_ACCESS),--web-access "$(WEB_ACCESS)",) $(FAST_STORAGE)

skeleton-run: build-dev
	$(NODE) tools/serve/run.mjs $(if $(BROWSERS),--browsers "$(BROWSERS)",) $(FAST_STORAGE)

skeleton-measure: build-dev
	$(NODE) tools/serve/run.mjs --measure $(if $(BROWSERS),--browsers "$(BROWSERS)",) $(FAST_STORAGE)

skeleton-storage: build-dev
	$(NODE) tools/serve/run.mjs --storage $(if $(BROWSERS),--browsers "$(BROWSERS)",)

CLIENT_CONFIG := webmush-proxy.local.toml

client: build
	@$(NODE) tools/serve/client.mjs $(CLIENT_CONFIG)
	@exec proxy/target/release/webmush-proxy --config $(CLIENT_CONFIG) --static dist/web

MIDGAARD_RULES := tools/bundle/midgaard.json
MIDGAARD_CONFIG := webmush-midgaard.local.toml
# LAN=1: made from MIDGAARD_CONFIG on every run, listening on every interface.
MIDGAARD_LAN_CONFIG := webmush-midgaard-lan.local.toml

midgaardlocal:
	@$(NODE) tools/bundle/preloaded-client.mjs --check $(MIDGAARD_RULES) --as midgaardlocal
	@$(MAKE) --no-print-directory build
	@$(NODE) tools/bundle/preloaded-client.mjs $(MIDGAARD_RULES) $(MIDGAARD_CONFIG) --as midgaardlocal --out dist/midgaard $(if $(LAN),--lan $(MIDGAARD_LAN_CONFIG) --binary-as midgaardrelease,)
	@exec proxy/target/release/webmush-proxy --config $(if $(LAN),$(MIDGAARD_LAN_CONFIG),$(MIDGAARD_CONFIG)) --static dist/midgaard/web

# The release and the service folder build in their own folder from the
# committed tree (or SOURCE), with that tree's own tools, so the working
# files and the running clients' folders are never part of them.
FROM_TREE = $(NODE) tools/release/from-tree.mjs $(1) $(if $(SOURCE),--source '$(SOURCE)',) -- \
  --rules $(MIDGAARD_RULES) --local-as midgaardlocal $(if $(TARGET),--target '$(TARGET)',)
SERVICE_USER := webmush
INSTALL_DIR := /opt/webmush-midgaard

midgaardrelease:
	@$(call FROM_TREE,release) --as midgaardrelease --out dist/release

midgaardservice:
	@$(call FROM_TREE,service) --as midgaardservice --out dist/service/midgaard \
	  $(if $(HOST),--host '$(HOST)',) $(if $(DISTRO),--distro '$(DISTRO)',) \
	  --user '$(SERVICE_USER)' --dir '$(INSTALL_DIR)' --check-as midgaardcheck

midgaardcheck:
	@sh tools/release/check.sh '$(HOST)'

# NODE_USE_ENV_PROXY: Node's fetch goes through the proxy that HTTPS_PROXY
# names, as curl and git do.
external:
	@NODE_USE_ENV_PROXY=1 $(NODE) tools/external/fetch.mjs $(if $(CHECK),--check,) external.json external

toolchain:
	@sh tools/toolchain/emsdk.sh

deps:
	npm ci --ignore-scripts --no-audit --no-fund

clean:
	rm -rf dist
	cd proxy && cargo clean
