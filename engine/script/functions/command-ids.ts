// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's names for its menu and key commands, in the order of its
// table (`CommandIDs`, accelerators.cpp): the names `DoCommand` accepts.
// MUSHclient posts the command to its frame for every name here and returns
// success, whether or not the command then does anything. The table, with
// who carries out each command, is shared with the page.

export { MUSHCLIENT_COMMANDS } from "../../../protocol/commands.ts";
