// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/* parens_limit.h -- TEST BUILD ONLY. Force-included into pcre_compile.c and
 * pcre_config.c together with -DPARENS_NEST_LIMIT=webmush_pcre_parens_limit,
 * so the probes can raise the limit at run time. MUSHclient's pcre/config.h defines PARENS_NEST_LIMIT
 * (250) only #ifndef; PCRE 8.45 uses it in one run-time comparison in
 * pcre_compile.c (error 82) and in pcre_config(PCRE_CONFIG_PARENS_LIMIT).
 * The variable (default 50) is in vm/test/c/probe.c. The production module
 * gets -DPARENS_NEST_LIMIT=50 instead. */
extern int webmush_pcre_parens_limit;
