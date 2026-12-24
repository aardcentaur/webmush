// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/windows/StdAfx.h -- a shim for MUSHclient's precompiled header, with
 * what its color code uses: Windows' COLORREF and its macros, and the min
 * and max macros. See compat/windows/windows.h.
 */
#ifndef WEBMUSH_COMPAT_STDAFX_H
#define WEBMUSH_COMPAT_STDAFX_H

#include <math.h>
#include <stdlib.h>

#include "windows.h"

typedef DWORD COLORREF;

#define RGB(r, g, b) \
  ((COLORREF)((BYTE)(r) | ((DWORD)(BYTE)(g) << 8) | ((DWORD)(BYTE)(b) << 16)))
#define GetRValue(c) ((BYTE)(c))
#define GetGValue(c) ((BYTE)((c) >> 8))
#define GetBValue(c) ((BYTE)((c) >> 16))
#define ASSERT(condition) ((void)0)
#define min(a, b) ((a) < (b) ? (a) : (b))
#define max(a, b) ((a) > (b) ? (a) : (b))

#endif
