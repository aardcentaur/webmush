// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's plugin callbacks: when each is called, with what, what its
// return value does, and how it is dispatched across plugins (plugins.cpp,
// `SendToAllPluginCallbacks` and its relatives). Plugins are always called in
// plugin-list order (sequence, then load order), enabled plugins only, with
// that plugin as the current owner. A callback is looked up once, when the
// plugin is installed; one that raises an error is never called again for
// that plugin. In a `veto` callback the call that failed counts as false, and
// in the other kinds the plugin is passed over. A plugin that is unloaded or
// reloaded while a callback is being called in each plugin is not called for
// that event. While a callback is being called in each plugin, a `Note` written
// while a MUD line is half received is held back until that line has been
// processed. `OnPluginBroadcast` and the `one` callbacks do not hold notes.
//
// The world's own script gets none of these; it has the `on_world_*`
// handlers named in the world's options instead (`WORLD_HANDLERS`), called
// with no arguments before the plugins' equivalent.

/**
 * How a callback is dispatched:
 *
 * - `all`: every plugin; the return value is ignored;
 * - `veto`: every plugin is called; the result is false if any returned false
 *   or if any call failed or was stopped;
 * - `chain`: every plugin; each may return a string that replaces the text
 *   the next one receives;
 * - `first`: plugins in order until one has the function;
 * - `stopTrue` / `stopFalse`: stops at the first plugin that has the function
 *   and returns true / false;
 * - `one`: only the plugin concerned.
 *
 * A Lua callback's return value counts as true when it returns nothing, as
 * itself when it is a boolean, and otherwise as a number (so nil, or a string
 * that is not a number, counts as false; `lua_scripting.cpp`).
 */
export type CallbackKind = "all" | "veto" | "chain" | "first" | "stopTrue" | "stopFalse" | "one";

export interface CallbackSpec {
  readonly name: string;
  readonly kind: CallbackKind;
  /** The arguments, in Lua order. */
  readonly args: string;
  /** When it is called. */
  readonly when: string;
  /** What its return value does. */
  readonly returns: string;
}

/**
 * Every plugin callback MUSHclient 5.07 calls, and
 * `OnPluginCommandSelectionChanged` and `OnPluginWorldSettingsChanged` of
 * Fiendish's MUSHclient.
 */
export const PLUGIN_CALLBACKS: readonly CallbackSpec[] = [
  {
    name: "OnPluginInstall",
    kind: "one",
    args: "",
    when: "the plugin is loaded, after its script ran and it took its place in the list",
    returns: "ignored; an error leaves the plugin loaded",
  },
  {
    name: "OnPluginListChanged",
    kind: "all",
    args: "",
    when: "after the world's plugins load, and after a plugin is loaded, reloaded or unloaded. If a plugin changes the list while handling it, every plugin is called once more later, up to 20 times in a row.",
    returns: "ignored",
  },
  {
    name: "OnPluginClose",
    kind: "one",
    args: "",
    when: "the plugin is removed (unload, reload, world close)",
    returns: "ignored",
  },
  {
    name: "OnPluginSaveState",
    kind: "one",
    args: "",
    when: "before the plugin's state file is written",
    returns: "ignored",
  },
  {
    name: "OnPluginEnable",
    kind: "one",
    args: "",
    when: "EnablePlugin switched it on",
    returns: "ignored",
  },
  {
    name: "OnPluginDisable",
    kind: "one",
    args: "",
    when: "EnablePlugin switched it off",
    returns: "ignored",
  },
  {
    name: "OnPluginConnect",
    kind: "all",
    args: "",
    when: "the connection is up, after the world's connect handler",
    returns: "ignored",
  },
  {
    name: "OnPluginDisconnect",
    kind: "all",
    args: "",
    when: "the connection closed, after the world's disconnect handler",
    returns: "ignored",
  },
  {
    name: "OnPluginWorldSave",
    kind: "all",
    args: "",
    when: "the world file is being saved, after the world's save handler",
    returns: "ignored",
  },
  {
    name: "OnPluginWorldSettingsChanged",
    kind: "all",
    args: "",
    when: "A change made on one of the world's settings pages took effect. From Fiendish's MUSHclient.",
    returns: "ignored",
  },
  {
    name: "OnPluginGetFocus",
    kind: "all",
    args: "",
    when: "the world's window gained focus",
    returns: "ignored",
  },
  {
    name: "OnPluginLoseFocus",
    kind: "all",
    args: "",
    when: "the world's window lost focus",
    returns: "ignored",
  },
  {
    name: "OnPluginPacketReceived",
    kind: "chain",
    args: "packet",
    when: "each decompressed chunk from the MUD, before it is parsed",
    returns: "a string replaces the chunk; an empty one discards it",
  },
  {
    name: "OnPluginPartialLine",
    kind: "all",
    args: "physical line text",
    when: "end of every chunk that changed the current line, and at every MUD line break",
    returns: "ignored",
  },
  {
    name: "OnPluginLineReceived",
    kind: "veto",
    args: "line",
    when: "each completed MUD line, before its triggers",
    returns: "false omits the line from output",
  },
  {
    name: "OnPluginTelnetRequest",
    kind: "stopTrue",
    args: 'option number, "WILL" / "DO" / "SENT_DO" / "SENT_WILL"',
    when: "the MUD offered or asked for an option the client does not handle itself",
    returns: "true agrees",
  },
  {
    name: "OnPluginTelnetSubnegotiation",
    kind: "all",
    args: "option number, data",
    when: "a completed subnegotiation for such an option",
    returns: "ignored",
  },
  {
    name: "OnPluginTelnetOption",
    kind: "all",
    args: "data (to its first zero byte)",
    when: "a completed subnegotiation of option 102",
    returns: "ignored",
  },
  { name: "OnPlugin_IAC_GA", kind: "all", args: "", when: "IAC GA or IAC EOR", returns: "ignored" },
  {
    name: "OnPluginCommandEntered",
    kind: "chain",
    args: "command",
    when: "the player pressed Enter, before anything else",
    returns: 'a string replaces the command; "\\t" discards it; "\\r" leaves it in the box',
  },
  {
    name: "OnPluginCommand",
    kind: "veto",
    args: "line",
    when: "each line of a command in Execute",
    returns: "false skips the line",
  },
  {
    name: "OnPluginSend",
    kind: "veto",
    args: "line",
    when: "each line about to be sent",
    returns: "false: not sent",
  },
  {
    name: "OnPluginSent",
    kind: "all",
    args: "line",
    when: "each line sent",
    returns: "ignored; sending is refused meanwhile",
  },
  {
    name: "OnPluginCommandChanged",
    kind: "all",
    args: "",
    when: "the command box changed",
    returns: "ignored",
  },
  {
    name: "OnPluginCommandSelectionChanged",
    kind: "all",
    args: "",
    when: "A key moved the command box's caret or selection while a script's width is set. It is not re-entered. From Fiendish's MUSHclient.",
    returns: "ignored",
  },
  {
    name: "OnPluginTabComplete",
    kind: "chain",
    args: "word",
    when: "tab completion chose a word",
    returns: "a string replaces it",
  },
  {
    name: "OnPluginTick",
    kind: "all",
    args: "",
    when: "about every 40 ms, unless a plugin's script is running",
    returns: "ignored",
  },
  {
    name: "OnPluginBroadcast",
    kind: "all",
    args: "message, caller id, caller name, text",
    when: "BroadcastPlugin, every enabled plugin except the caller",
    returns: "ignored",
  },
  {
    name: "OnPluginScreendraw",
    kind: "all",
    args: "type, logged, text",
    when: "a note or command line ended, or a MUD line was kept; not re-entered",
    returns: "ignored",
  },
  {
    name: "OnPluginTrace",
    kind: "first",
    args: "message",
    when: "Trace while tracing is on",
    returns: "ignored; replaces the trace note",
  },
  {
    name: "OnPluginPacketDebug",
    kind: "first",
    args: "dump",
    when: "packet debugging is on: each piece of the dump of a packet received or sent (heading, then 16 bytes a line)",
    returns: "ignored",
  },
  {
    name: "OnPluginPlaySound",
    kind: "first",
    args: "file name",
    when: "Sound, a trigger's sound, the beep sound and the new activity sound; not while this callback runs",
    returns: "ignored; replaces the client's sound",
  },
  {
    name: "OnPluginMouseMoved",
    kind: "all",
    args: "x, y, miniwindow id",
    when: "the mouse moved over the output",
    returns: "ignored",
  },
  {
    name: "OnPluginDrawOutputWindow",
    kind: "all",
    args: 'first line, pixel offset, ""',
    when: "each output paint",
    returns: "ignored",
  },
  {
    name: "OnPluginWorldOutputResized",
    kind: "all",
    args: "",
    when: "the output area changed size",
    returns: "ignored",
  },
  {
    name: "OnPluginSelectionChanged",
    kind: "all",
    args: "",
    when: "the output selection changed",
    returns: "ignored",
  },
  { name: "OnPluginMXPstart", kind: "all", args: "", when: "MXP switched on", returns: "ignored" },
  { name: "OnPluginMXPstop", kind: "all", args: "", when: "MXP switched off", returns: "ignored" },
  {
    name: "OnPluginMXPopenTag",
    kind: "stopFalse",
    args: '"name,args"',
    when: "an MXP tag opened",
    returns: "false suppresses the tag",
  },
  {
    name: "OnPluginMXPcloseTag",
    kind: "all",
    args: "name",
    when: "an MXP tag closed",
    returns: "ignored",
  },
  {
    name: "OnPluginMXPsetVariable",
    kind: "all",
    args: '"name=value"',
    when: "MXP set a variable",
    returns: "ignored",
  },
  {
    name: "OnPluginMXPsetEntity",
    kind: "all",
    args: '"name=value"',
    when: "MXP set an entity",
    returns: "ignored",
  },
  {
    name: "OnPluginMXPerror",
    kind: "all",
    args: '"level,number,line,message"',
    when: "an MXP error",
    returns: "ignored",
  },
  {
    name: "OnPluginChatAccept",
    kind: "stopFalse",
    args: '"ip,name"',
    when: "an incoming chat call",
    returns: "false rejects it",
  },
  {
    name: "OnPluginChatMessage",
    kind: "stopFalse",
    args: "id, message number, text",
    when: "a chat message arrived",
    returns: "false: handled",
  },
  {
    name: "OnPluginChatMessageOut",
    kind: "stopFalse",
    args: "id, message number, text",
    when: "a chat message is about to go",
    returns: "false discards it",
  },
  {
    name: "OnPluginChatDisplay",
    kind: "stopFalse",
    args: "type, text",
    when: "a chat message is about to be shown",
    returns: "false: not shown",
  },
  {
    name: "OnPluginChatNewUser",
    kind: "all",
    args: "id, name",
    when: "a chat session started",
    returns: "ignored",
  },
  {
    name: "OnPluginChatUserDisconnect",
    kind: "all",
    args: "id, name",
    when: "a chat session ended",
    returns: "ignored",
  },
];

/** The world script's handlers: the option that names each, and when it runs. */
export const WORLD_HANDLERS = {
  open: "on_world_open",
  close: "on_world_close",
  save: "on_world_save",
  connect: "on_world_connect",
  disconnect: "on_world_disconnect",
  getFocus: "on_world_get_focus",
  loseFocus: "on_world_lose_focus",
} as const;
