# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# vm/Makefile -- the VM build's entry points (the repository gate calls
# `make -C vm check`).
#
#   make -C vm build   build vm/dist/webmush-vm.{js,wasm} (the module) if any
#                      input changed
#   make -C vm check   build (if needed), then run every VM test in Node
#   make -C vm clean   remove vm/build and vm/dist
#   make -C vm lpeg-full  the full lpeg regression sweep (not part of check)
#
# build.sh decides whether anything changed (it hashes every input), so these
# targets are phony and cheap when nothing did.
.PHONY: build build-test check clean lpeg-full

build:
	@./build.sh

# the module, the test build and the API-check build (vm/build/apicheck,
# for the lpeg regression's packed mode)
build-test:
	@./build.sh --apicheck

check: build-test
	@node test/run.mjs

# the full lpeg regression (patches 11 and 13): n = 1..2,000, every shape,
# top / coroutine / deep, exact mode on the module and packed mode on the
# API-check build (several minutes)
lpeg-full: build-test
	node test/lpeg-regress.mjs --module dist --mode exact
	node test/lpeg-regress.mjs --module apicheck --mode packed

clean:
	rm -rf build dist
