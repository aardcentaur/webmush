// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

/*
 * compat/mfc/dmetaph.h -- MUSHclient's Dmetaph.h under the name Dmetaph.cpp
 * includes it by, for file systems where the case of a name matters.
 * MUSHclient's directory has to come before this one on the include path, so
 * that this file does not include itself where case does not matter.
 */
#include <Dmetaph.h>
