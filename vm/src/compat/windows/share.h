// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/windows/share.h -- a shim for the Windows header of that name,
 * with the file-sharing mode _SH_DENYWR for _wfsopen. See
 * compat/windows/windows.h.
 */
#ifndef WEBMUSH_COMPAT_SHARE_H
#define WEBMUSH_COMPAT_SHARE_H

#define _SH_DENYWR 0x20

#endif
