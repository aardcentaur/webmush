// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * Force-included into the SHA-256 source (crypto-algorithms' sha256.c),
 * whose own header says it uses little-endian byte order. WebAssembly is
 * little-endian, so the module always meets that; a build for a big-endian
 * target stops here instead of producing a module that could give wrong
 * digests. The source itself is not edited.
 */
#if !defined(__BYTE_ORDER__) || !defined(__ORDER_LITTLE_ENDIAN__) || \
    __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "the SHA-256 source is compiled only for little-endian targets"
#endif
