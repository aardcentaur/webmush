# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# The proxy's wire conformance suite: builds the debug binaries and runs
# conformance/run.mjs and conformance/single.mjs against them with the fake MUD.
# The root Makefile's gate runs `make -C proxy conformance`. Several runs may
# go at once: each keeps its files in its own temporary folder and listens on
# ports the system chooses. The one exception is the single-MUD binary built
# with its MUD's address, which run with no arguments listens on its fixed
# built-in port; a run that finds that port taken (by another run going at the
# same time) reports that case NOT RUN, which does not fail the gate. The
# suite ends every process it starts, and is itself ended by
# tools/lib/watchdog.mjs after 600 s of running time if it hangs (running
# time, so that a machine that slept does not end a healthy run).

CARGO_FLAGS := --offline --locked
NODE := node --disable-warning=ExperimentalWarning
RUNLIMIT := $(NODE) ../tools/lib/watchdog.mjs --limit

# The single-MUD binary is checked too, built from its invented test folder
# (crates/webmush-single/testdata), against the proxy serving that folder with
# --static. That build is a named edition, with a license text of the whole.
SINGLE_TESTDATA := crates/webmush-single/testdata

# It is built a second time as the other kind, WebMUSH itself under its own
# license (rules with "aboutLead", a folder with no license text of a whole),
# from a defaults file that also has a built-in MUD address, a loopback
# listening address and sites scripts may request, so that running it with
# no arguments, and the built-in sites, are checked too.
# That build has a target folder of its own, so the two builds do not
# replace each other's binary.
ADDRESS_TARGET := target/with-address
ADDRESS_DEFAULTS := $(CURDIR)/$(SINGLE_TESTDATA)/defaults-address.toml
ADDRESS_WEB := $(CURDIR)/$(SINGLE_TESTDATA)/web-stock

.PHONY: conformance
conformance:
	cargo build $(CARGO_FLAGS) -p webmush-proxy -p webmush-single --bins
	CARGO_TARGET_DIR=$(ADDRESS_TARGET) WEBMUSH_SINGLE_DEFAULTS=$(ADDRESS_DEFAULTS) \
	  WEBMUSH_SINGLE_WEB_DIR=$(ADDRESS_WEB) cargo build $(CARGO_FLAGS) -p webmush-single --bins
	$(RUNLIMIT) 600 $(NODE) conformance/run.mjs --bin target/debug/webmush-proxy
	$(RUNLIMIT) 300 $(NODE) conformance/single.mjs \
	  --bin target/debug/webmush-single --static-bin target/debug/webmush-proxy \
	  --web $(SINGLE_TESTDATA)/web --defaults $(SINGLE_TESTDATA)/defaults.toml
	$(RUNLIMIT) 300 $(NODE) conformance/single.mjs \
	  --bin $(ADDRESS_TARGET)/debug/webmush-single --static-bin target/debug/webmush-proxy \
	  --web $(ADDRESS_WEB) --defaults $(ADDRESS_DEFAULTS)
