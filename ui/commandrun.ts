// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// What the menus' and toolbars' commands do on this page, as rules without
// the DOM: which commands the page carries out at all, which of the World
// panel's pages a command opens, which way the world toolbar's Connect /
// Disconnect goes, which text Copy, Cut and Select All take, the file Save
// Selection gives, and the addresses Go To URL and Send Mail To open. The
// DOM edge (dom-commands.ts) carries each out.

import type { ConnectionStatus } from "../protocol/session.ts";
import { openableUrl } from "../protocol/openable.ts";
import type { CommandId } from "./commands.ts";
import type { ConfigPageId } from "./configpages.ts";
import { CONFIG_TREE, TREE_END } from "./configpages.ts";

/**
 * The World panel's own sections: the item lists, the macros, the plugins,
 * the Info page, the ANSI Colour and Custom Colour pages, and the page of
 * options MUSHclient's tree has no page for.
 */
export type PanelSection =
  | "trigger"
  | "alias"
  | "timer"
  | "variable"
  | "macro"
  | "plugins"
  | "info"
  | "ansiColour"
  | "customColour"
  | "options";

/** A page the World panel shows: one of its sections, or a configuration page. */
export type PanelPage = PanelSection | ConfigPageId;

/**
 * Every command the page carries out, in the menu bar's order, then those
 * only on a toolbar. A command missing here is never enabled (menus.ts
 * shows it disabled, or not at all), so asking for it does nothing.
 */
export const PAGE_COMMANDS = [
  // File
  "New",
  "Open",
  "Close",
  "Import",
  "Plugins",
  "Save",
  "SaveAs",
  "SaveSelection",
  "GlobalPreferences",
  "LogSession",
  "Preferences",
  // Edit
  "Undo",
  "Cut",
  "Copy",
  "Paste",
  "PasteToMush",
  "SelectAll",
  "NotesWorkArea",
  "FlipToNotepad",
  "DebugIncomingPackets",
  // View
  "ViewToolbar",
  "ViewWorldToolbar",
  "ViewStatusbar",
  "InfoBar",
  "ResetToolbars",
  "FullScreenMode",
  // Connection
  "Connect",
  "Disconnect",
  // Input
  "ActivateInputArea",
  "NextCommand",
  "PreviousCommand",
  "RepeatLastCommand",
  "Quit",
  "ClearCommandHistory",
  "PasteFile",
  // Display
  "Start",
  "Pageup",
  "PageDown",
  "End",
  "LineUp",
  "LineDown",
  "FreezeOutput",
  "Find",
  "FindAgain",
  "GoToURL",
  "SendMailTo",
  "NoCommandEcho",
  // Game
  "WrapOutput",
  // Game > Configure
  "ConfigureMudaddress",
  "ConfigureNameAndPassword",
  "ConfigureLogging",
  "ConfigureNotes",
  "ConfigureOutput",
  "ConfigureMxpPueblo",
  "ConfigureColours",
  "ConfigureCustomColours",
  "ConfigureCommands",
  "ConfigureKeypad",
  "ConfigureMacros",
  "ConfigureAutosay",
  "ConfigurePasteToWorld",
  "ConfigureSendFile",
  "ConfigureScripting",
  "ConfigureVariables",
  "ConfigureTimers",
  "ConfigureTriggers",
  "ConfigureAliases",
  "Info",
  // Help
  "About",
  // This client's own
  "page:Export",
  "page:Files",
  "page:DebugLog",
  // Only on a toolbar
  "Connect_Or_Reconnect",
  "page:FindAgainForwards",
  "page:FindAgainBackwards",
] as const satisfies readonly CommandId[];

/** A command the page carries out. */
export type PageCommandId = (typeof PAGE_COMMANDS)[number];

const PAGE_SET: ReadonlySet<string> = new Set(PAGE_COMMANDS);

/** Whether the page carries out a command. */
export function isPageCommand(id: CommandId): id is PageCommandId {
  return PAGE_SET.has(id);
}

/**
 * The World panel's page a command opens, or null for one that opens no
 * page: each Game > Configure item whose page is built opens it (as the
 * world toolbar's button for the same command does), File > Plugins... the
 * Plugins section, and File > Global Preferences... the page of options
 * MUSHclient's tree has no page for (this browser's own settings are
 * there). World Properties (and All Configuration...) open the panel at the
 * page it last showed.
 */
export function pageOf(id: CommandId): PanelPage | null {
  if (id === "GlobalPreferences") return "options";
  for (const p of [...CONFIG_TREE.flatMap((g) => g.pages), ...TREE_END]) {
    if (p.command !== id) continue;
    if (p.status === "built" && p.page !== undefined) return p.page;
    if (p.status === "existing" && p.section !== undefined) return p.section;
  }
  return null;
}

/**
 * The world toolbar's Connect / Disconnect (`OnConnectDisconnect`, doc.cpp):
 * it connects when not connected, and otherwise (connecting or connected)
 * disconnects. A connection the MUD closed counts as not connected.
 */
export function connectOrDisconnect(c: ConnectionStatus): "connect" | "disconnect" {
  return c.state === "disconnected" || c.state === "closed" ? "connect" : "disconnect";
}

/**
 * What Copy copies: the output's selection (a kept one included) when there
 * is one, otherwise the input line's selection, never a line masked for a
 * password; null for nothing.
 */
export function copySource(o: {
  readonly output: string | null;
  readonly input: string;
  readonly masked: boolean;
}): { readonly from: "output" | "input"; readonly text: string } | null {
  if (o.output !== null && o.output !== "") return { from: "output", text: o.output };
  if (o.input !== "" && !o.masked) return { from: "input", text: o.input };
  return null;
}

/**
 * What Select All selects: the input line's text when the input line has
 * the focus or nothing is selected in the output, otherwise the output's.
 */
export function selectAllTarget(o: {
  readonly inputFocused: boolean;
  readonly outputSelection: boolean;
}): "input" | "output" {
  return o.inputFocused || !o.outputSelection ? "input" : "output";
}

/**
 * Save Selection's file (`OnFileSaveselection`): named `selection.txt`, the
 * selected text with Windows' line endings, as MUSHclient writes it.
 */
export function selectionFile(text: string): { readonly name: string; readonly text: string } {
  return { name: "selection.txt", text: text.replace(/\r?\n/g, "\r\n") };
}

/** An address to open, or why not, in words. */
export type AddressOutcome = { readonly url: string } | { readonly problem: string };

/** Only addresses the shared rule allows are ever opened (protocol/openable.ts). */
function checked(url: string): AddressOutcome {
  return openableUrl(url)
    ? { url }
    : { problem: `“${url}” was not opened: only web (http, https) and mail addresses are.` };
}

/**
 * Display > Go To URL... (`OnDisplayGotourl`, mushview.cpp): the selected
 * text, trimmed, with `http://` before it when its first 15 characters hold
 * no `://`; refused when empty or longer than 512 characters.
 */
export function urlFromSelection(selection: string): AddressOutcome {
  const s = selection.trim();
  if (s === "") return { problem: "No URL selected." };
  if (s.length > 512) return { problem: "URL too long." };
  return checked(s.slice(0, 15).includes("://") ? s : `http://${s}`);
}

/**
 * Display > Send Mail To... (`OnDisplaySendmailto`, mushview.cpp): the
 * selected text, trimmed, with `mailto:` before it unless it starts so;
 * refused when empty, longer than 128 characters, or without an `@`.
 */
export function mailFromSelection(selection: string): AddressOutcome {
  const s = selection.trim();
  if (s === "") return { problem: "No email address selected." };
  if (s.length > 128) return { problem: "Email address too long." };
  if (!s.includes("@")) {
    return { problem: `Email address “${s}” invalid - does not contain a “@”.` };
  }
  return checked(s.slice(0, 7).toUpperCase() === "MAILTO:" ? s : `mailto:${s}`);
}

/** A save, in words. */
export function savedText(savedAt: number | null, problem: string | null): string {
  if (problem !== null) return `The world could not be saved: ${problem}.`;
  const at = savedAt === null ? "" : ` at ${new Date(savedAt).toLocaleTimeString()}`;
  return `The world was saved${at}.`;
}
