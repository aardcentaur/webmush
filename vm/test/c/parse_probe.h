// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/* parse_probe.h -- TEST BUILD ONLY. Force-included into the patched lparser.c
 * by the test build only: turns the parser's webmush_parse_probe() hook (a
 * no-op by default) into a call that records the syntax level reached
 * (webmush_probe_parse in probe.c), so a probe that
 * kills the instance in the parser still leaves its depth in linear memory. */
struct lua_State;
void webmush_probe_parse(struct lua_State *L);
#define webmush_parse_probe(L) webmush_probe_parse(L)
