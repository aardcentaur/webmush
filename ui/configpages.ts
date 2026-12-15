// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world's configuration pages as data, without the DOM: MUSHclient's
// tree of pages (its groups, page names and order), and for each page this
// client builds, its controls in MUSHclient's order with MUSHclient's labels,
// group boxes and ranges, the option each control sets, and whether the
// engine acts on it (see configfields.ts for the three states).
//
// Controls with no meaning in a browser are left out: the sounds' Test
// buttons, the proxy server,
// Clear Cached IP, the links to MUSHclient's web pages, Load, Save and Find
// on Notes, the script editor's buttons, MXP's script handlers, Register DLL
// and the counters of time spent.
//
// The item pages (Triggers, Aliases, Timers) are the World panel's own; only
// their switches are here.

import type { CommandId } from "./commands.ts";
import type { PanelSection } from "./commandrun.ts";
import type { Encoding } from "../protocol/envelope.ts";
import type { ItemFields } from "../protocol/requests.ts";
import {
  type BrowseSpec,
  type ConfigField,
  type ConfigKind,
  type ConfigValue,
  fieldChanges,
  type FieldEdits,
  fieldName,
  fontOptions,
  type FontParts,
  missingOptions,
  readField,
} from "./configfields.ts";

// ---------------------------------------------------------------------------
// Building fields

function field(
  key: string,
  label: string,
  group: string,
  kind: ConfigKind,
  more: Partial<ConfigField> = {},
): ConfigField {
  return { key, options: [key], label, group, kind, state: "live", ...more };
}

const flag = (key: string, label: string, group: string, more: Partial<ConfigField> = {}) =>
  field(key, label, group, "flag", more);
const text = (key: string, label: string, group: string, more: Partial<ConfigField> = {}) =>
  field(key, label, group, "text", more);
const multiline = (key: string, label: string, group: string, more: Partial<ConfigField> = {}) =>
  field(key, label, group, "multiline", more);
const number = (
  key: string,
  label: string,
  group: string,
  min: number,
  max: number,
  more: Partial<ConfigField> = {},
) => field(key, label, group, "number", { min, max, ...more });
const choice = (
  key: string,
  label: string,
  group: string,
  choices: readonly string[],
  more: Partial<ConfigField> = {},
) => field(key, label, group, "choice", { choices, ...more });
const colour = (key: string, label: string, group: string, more: Partial<ConfigField> = {}) =>
  field(key, label, group, "colour", more);
const font = (label: string, group: string, parts: FontParts, more: Partial<ConfigField> = {}) =>
  field(parts.name, label, group, "font", { options: fontOptions(parts), font: parts, ...more });

/** The same field, kept by the engine but not acted on: shown disabled, as MUSHclient shows a disabled control. */
const stored = (f: ConfigField): ConfigField => ({ ...f, state: "stored" });

/** The same field, shown disabled with a value the player cannot change here. */
const fixed = (f: ConfigField, value?: ConfigValue): ConfigField => ({
  ...f,
  state: "fixed",
  ...(value === undefined ? {} : { fixedValue: value }),
});

/**
 * The file dialog of Output's two Browse buttons, as MUSHclient opens it:
 * its title and its list of sound types.
 */
const SOUND_BROWSE: BrowseSpec = {
  title: "Select sound to play",
  save: false,
  defaultExtension: "wav",
  filters: [
    { label: "Waveaudio files (*.wav)", extensions: ["wav"] },
    { label: "MIDI files (*.mid)", extensions: ["mid"] },
    { label: "Sequencer files (*.rmi)", extensions: ["rmi"] },
  ],
};

/** The custom colours' names a new world has (`Custom1` to `Custom16`). */
const DEFAULT_CUSTOM_NAMES: readonly string[] = Array.from(
  { length: 16 },
  (_, i) => `Custom${i + 1}`,
);

/**
 * A colour list as MUSHclient fills one: its first choice, then the sixteen
 * custom colours by the names they have on the Custom Colour page (read
 * again each time a page holding such a list is shown; see
 * `withCustomColourNames`).
 */
const customColourList = (first: string): readonly string[] => [first, ...DEFAULT_CUSTOM_NAMES];

/**
 * The log's "Standard HTML preamble/postamble" button's texts, as
 * MUSHclient fills the two fields with them (line ends CR LF).
 */
export const STANDARD_HTML_PREAMBLE = [
  "<html>",
  " <head>",
  " <title>Log of %N session</title>",
  ' <style type="text/css">',
  "   body {background-color: black;}",
  " </style>",
  " </head>",
  " <body>",
  "   <pre><code>",
  '   <font size=2 face="FixedSys, Lucida Console, Courier New, Courier">',
  "",
].join("\r\n");
export const STANDARD_HTML_POSTAMBLE = ["</font></code></pre>", "</body>", "</html>", ""].join(
  "\r\n",
);

// ---------------------------------------------------------------------------
// Pages

/** A dialog a page's button opens, whose fields are saved with the page. */
export interface ConfigDialog {
  readonly id: string;
  /** The button's label on the page. */
  readonly button: string;
  /** The dialog's title. */
  readonly caption: string;
  readonly fields: readonly ConfigField[];
  readonly notes?: readonly string[];
}

/** A button that fills fields with fixed text. */
export interface PageAction {
  readonly label: string;
  readonly fills: Readonly<Record<string, string>>;
  readonly enabledWhen?: string;
}

/** A field's value as the form now holds it: the player's edit, else the engine's. */
export type ValueOf = (key: string) => ConfigValue | undefined;

export type ConfigPageId =
  | "general"
  | "connecting"
  | "logging"
  | "notes"
  | "output"
  | "mxp"
  | "commands"
  | "autosay"
  | "paste"
  | "send"
  | "scripts"
  | "keypad";

/** Where a field sits on a page laid out as a grid: its row and column from 1, and how many columns it takes. */
export interface GridCell {
  readonly row: number;
  readonly column: number;
  readonly span?: number;
}

/**
 * A page whose fields sit in a grid rather than in lines (the Keypad page's
 * keys, laid out as a numeric keypad): each such field's cell, and a group
 * box drawn around some of the cells. Fields with no cell follow the grid
 * in lines, as on any other page.
 */
export interface PageGrid {
  readonly cells: Readonly<Record<string, GridCell>>;
  readonly box?: {
    readonly label: string;
    readonly rows: readonly [number, number];
    readonly columns: readonly [number, number];
  };
}

/**
 * A tick on the page that is not an option but changes what the page
 * shows: unticked, the fields of `off` show; ticked, the fields of `on` show
 * in their places, one for one (the same cell, the same order). It starts
 * unticked each time the page is shown.
 */
export interface PageView {
  readonly label: string;
  readonly off: readonly string[];
  readonly on: readonly string[];
}

export interface ConfigPage {
  readonly id: ConfigPageId;
  /** The page's name in MUSHclient's tree. */
  readonly name: string;
  /** The title of MUSHclient's page. */
  readonly caption: string;
  readonly fields: readonly ConfigField[];
  /** Group boxes that sit inside another group box. */
  readonly groupParents?: Readonly<Record<string, string>>;
  readonly dialogs?: readonly ConfigDialog[];
  readonly actions?: readonly PageAction[];
  /** Plain lines at the top of the page, above its fields (MUSHclient's status text). */
  readonly lead?: readonly string[];
  /** MUSHclient's explanatory texts on the page. */
  readonly notes?: readonly string[];
  /** A rule MUSHclient's page refuses to save against, as its sentence; null when met. */
  readonly check?: (value: ValueOf) => string | null;
  /**
   * A warning MUSHclient's page asks as a question before saving: shown here
   * as a line on the page while it holds (each edit is saved as it is made,
   * so there is no moment before saving to ask it); null when it does not.
   */
  readonly warning?: (value: ValueOf) => string | null;
  /**
   * When an edit is saved: "field", as the player finishes with each field;
   * "button", only when the page's Save is pressed (a page holding script,
   * which a half-typed edit could break).
   */
  readonly commit: "field" | "button";
  /** The page's fields in a grid, where it lays them out so. */
  readonly grid?: PageGrid;
  /** A tick that swaps which of the page's fields show. */
  readonly view?: PageView;
}

const isOn = (v: ConfigValue | undefined): boolean => v === true;
const textOf = (v: ConfigValue | undefined): string => (typeof v === "string" ? v : "");

const GENERAL: ConfigPage = {
  id: "general",
  name: "IP address",
  caption: "General",
  commit: "field",
  fields: [
    text("name", "World Name:", "", {
      trim: true,
    }),
    fixed(text("site", "TCP/IP Address:", "MUD address and port")),
    fixed(number("port", "Port Number:", "MUD address and port", 1, 65535)),
    stored(flag("save_world_automatically", "Save World Automatically On Close", "")),
  ],
  check: (v) => (textOf(v("name")).trim() === "" ? "Your world name cannot be blank." : null),
};

const CONNECTING: ConfigPage = {
  id: "connecting",
  name: "Connecting",
  caption: "Connecting",
  commit: "field",
  fields: [
    text("player", "Name:", "Character name and password", {
      trim: true,
      suffix: "(This is your avatar name for this game)",
    }),
    fixed({ ...text("password", "Password:", "Character name and password"), options: [] }, ""),
    // The world's own setting is shown, since the engine follows part of it:
    // the Diku-style method still sends the name.
    fixed(
      choice("connect_method", "Connect:", "Character name and password", [
        "No auto-connect",
        "MUSH/MOO ( CONNECT name password )",
        "Diku-style ( name, password)",
        "MXP (automatically when requested)",
      ]),
    ),
    multiline("connect_text", "Connect Text. (Sent after connected):", ""),
  ],
  notes: [
    'You can use "%name%" or "%password%" if you wish the name or password supplied above to be inserted.',
  ],
};

const LOGGING: ConfigPage = {
  id: "logging",
  name: "Logging",
  caption: "Logging",
  commit: "field",
  fields: [
    multiline("log_file_preamble", "File Preamble:", ""),
    multiline("log_file_postamble", "File Postamble:", "", {}),
    flag("log_output", "Log Output", "What to log"),
    flag("log_input", "Log Commands", "What to log"),
    flag("log_notes", "Log Notes", "What to log"),
    flag("log_html", "HTML", "Format of log"),
    flag("log_in_colour", "Colour", "Format of log", { enabledWhen: "log_html" }),
    flag("log_raw", "Raw", "Format of log"),
    flag("write_world_name_to_log", "Write world name to log file", "", {}),
    text("auto_log_file_name", "Automatically log to this file:", "", {
      // A save dialog: the log file need not exist yet.
      browse: {
        title: "Log file name",
        save: true,
        defaultExtension: "txt",
        filters: [{ label: "Text files (*.txt)", extensions: ["txt"] }],
      },
    }),
    text("log_line_preamble_output", "Output lines:", "Preamble", {
      accessibleName: "Output lines preamble",
    }),
    text("log_line_preamble_input", "Commands:", "Preamble", {
      accessibleName: "Commands preamble",
    }),
    text("log_line_preamble_notes", "Script notes:", "Preamble", {
      accessibleName: "Script notes preamble",
    }),
    text("log_line_postamble_output", "Output lines:", "Postamble", {
      accessibleName: "Output lines postamble",
    }),
    text("log_line_postamble_input", "Commands:", "Postamble", {
      accessibleName: "Commands postamble",
    }),
    text("log_line_postamble_notes", "Script notes:", "Postamble", {
      accessibleName: "Script notes postamble",
    }),
  ],
  actions: [
    {
      label: "Standard HTML preamble/postamble",
      fills: {
        log_file_preamble: STANDARD_HTML_PREAMBLE,
        log_file_postamble: STANDARD_HTML_POSTAMBLE,
      },
      enabledWhen: "log_html",
    },
  ],
  notes: ["All fields above can include date fields, eg. %a %d %b %Y"],
  warning: (v) =>
    !isOn(v("log_output")) && !isOn(v("log_raw"))
      ? "You are not logging output from the MUD - is this intentional?"
      : null,
};

const NOTES: ConfigPage = {
  id: "notes",
  name: "Notes",
  caption: "Notes",
  commit: "field",
  fields: [multiline("notes", "", "", { accessibleName: "Notes", maxLength: 32000 })],
};

const OUTPUT: ConfigPage = {
  id: "output",
  name: "Output",
  caption: "Output",
  commit: "field",
  fields: [
    flag("enable_beeps", "Enable beeps", 'Sound to play when receiving a "bell" character'),
    text("beep_sound", "Beep Sound:", 'Sound to play when receiving a "bell" character', {
      browse: SOUND_BROWSE,
    }),
    number("pixel_offset", "Text offset from edge (pixels):", "Spacing", 0, 20),
    number("line_spacing", "Line spacing (pixels):", "Spacing", 0, 100, {
      suffix: "(0 = use font default)",
    }),
    font(
      "Font...",
      "Font",
      {
        name: "output_font_name",
        height: "output_font_height",
        weight: "output_font_weight",
        charset: "output_font_charset",
      },
      { accessibleName: "Output font" },
    ),
    stored(flag("use_default_output_font", "Override with default", "Font")),
    stored(flag("show_bold", "Bold", "Font", { accessibleName: "Show bold" })),
    stored(flag("show_italic", "Italic", "Font", { accessibleName: "Show italic" })),
    stored(flag("show_underline", "Underline", "Font", { accessibleName: "Show underline" })),
    text("new_activity_sound", "New activity sound:", "Sound to play on new activity", {
      browse: { ...SOUND_BROWSE, noSound: true },
    }),
    number(
      "max_output_lines",
      "Number of lines in output buffer:",
      "Output buffer size",
      200,
      500000,
      { suffix: "(200 to 500,000)" },
    ),
    flag("wrap", "Wrap output at column number:", "Output buffer size"),
    number("wrap_column", "", "Output buffer size", 20, 500, {
      inline: true,
      suffix: "(20 to 500)",
      accessibleName: "Wrap column",
    }),
    stored(flag("line_information", "Show Line Information", "")),
    stored(flag("start_paused", "Start Paused", "")),
    flag("auto_pause", "Auto Pause", "", {}),
    flag("unpause_on_send", "Un-Pause on send", ""),
    stored(flag("flash_taskbar_icon", "New activity flashes taskbar", "")),
    flag("disable_compression", "Disable compression", ""),
    flag("indent_paras", "Indent paragraphs", ""),
    flag("naws", "Negotiate About Window Size", ""),
    flag("carriage_return_clears_line", "Carriage-return clears line", ""),
    flag("utf_8", "UTF-8 (Unicode)", "", {}),
    flag("auto_wrap_window_width", "Auto-wrap to window size", "", {}),
    flag("alternative_inverse", "Alternative inverse/highlight display", ""),
    flag("show_connect_disconnect", "Show connect/disconnect message", ""),
    stored(flag("copy_selection_to_clipboard", "Copy selection to Clipboard", "")),
    stored(
      flag("auto_copy_to_clipboard_in_html", "HTML", "", {
        inline: true,
        accessibleName: "Copy selection as HTML",
        enabledWhen: "copy_selection_to_clipboard",
      }),
    ),
    flag("convert_ga_to_newline", "Convert IAC EOR/GA to new line", ""),
    text("terminal_identification", "Telnet Terminal Type:", "", { maxLength: 20 }),
  ],
};

const MXP_PAGE: ConfigPage = {
  id: "mxp",
  name: "MXP / Pueblo",
  caption: "MXP",
  commit: "field",
  lead: ["MXP is not yet implemented in this client."],
  fields: [
    stored(
      choice("use_mxp", "Use MXP/Pueblo:", "", [
        "On command",
        "On query",
        "Yes - always",
        "No - never",
      ]),
    ),
    stored(flag("detect_pueblo", "Detect Pueblo initiation string", "")),
    stored(
      choice("mxp_debug_level", "MXP debug level:", "", [
        "None",
        "Errors",
        "Warnings",
        "Information",
        "The Lot",
      ]),
    ),
    colour("hyperlink_colour", "Custom link colour:", "Hyperlinks"),
    stored(flag("use_custom_link_colour", "Use custom link colour", "Hyperlinks")),
    stored(flag("mud_can_change_link_colour", "MUD can change link colour", "Hyperlinks")),
    stored(flag("underline_hyperlinks", "Underline hyperlinks", "Hyperlinks")),
    stored(flag("mud_can_remove_underline", "MUD can remove underline", "Hyperlinks")),
    flag(
      "hyperlink_adds_to_command_history",
      "Save hyperlink mouse clicks in history",
      "Hyperlinks",
    ),
    flag("echo_hyperlink_in_output_window", "Echo hyperlink mouse clicks in output", "Hyperlinks"),
    stored(flag("ignore_mxp_colour_changes", "Ignore colour changes", "")),
    stored(flag("send_mxp_afk_response", "Send AFK response", "")),
    stored(flag("mud_can_change_options", "MUD can change some options", "")),
  ],
  notes: ["(Debugging messages appear in a separate window)"],
};

const COMMANDS: ConfigPage = {
  id: "commands",
  name: "Commands",
  caption: "Commands",
  commit: "field",
  fields: [
    flag("display_my_input", "Echo My Input In:", "Output Window"),
    choice("echo_colour", "", "Output Window", customColourList("(no change)"), {
      inline: true,
      accessibleName: "Echo colour",
      customColourNames: true,
    }),
    flag("enable_speed_walk", "Enable Speed Walking, prefix is:", "Speed Walking"),
    text("speed_walk_prefix", "", "Speed Walking", {
      inline: true,
      accessibleName: "Speed walk prefix",
    }),
    text("speed_walk_filler", "Filler:", "Speed Walking", {
      accessibleName: "Speed walk filler",
    }),
    number("speed_walk_delay", "Delay:", "Speed Walking", 0, 30000, {
      inline: true,
      suffix: "ms.",
      accessibleName: "Speed walk delay",
    }),
    flag("enable_command_stack", "Command Stacking Using:", "Command Stacking"),
    text("command_stack_character", "", "Command Stacking", {
      inline: true,
      maxLength: 1,
      accessibleName: "Command stack character",
    }),
    colour("input_text_colour", "", "Command Colours", {
      accessibleName: "Command text colour",
    }),
    colour("input_background_colour", "on", "Command Colours", {
      inline: true,
      accessibleName: "Command background colour",
    }),
    font(
      "Change Font...",
      "Font",
      {
        name: "input_font_name",
        height: "input_font_height",
        weight: "input_font_weight",
        italic: "input_font_italic",
        charset: "input_font_charset",
      },
      { accessibleName: "Input font" },
    ),
    stored(flag("use_default_input_font", "Override With Default", "Font")),
    flag("enable_spam_prevention", "Enable Spam Prevention", "Spam prevention"),
    number("spam_line_count", "Every", "Spam prevention", 5, 500, {
      suffix: "identical commands",
      accessibleName: "Spam prevention: every so many identical commands",
    }),
    text("spam_message", "Send", "Spam prevention", {
      accessibleName: "Spam prevention: send",
    }),
    flag("auto_repeat", "Auto-repeat Command", ""),
    flag("lower_case_tab_completion", "Tab Completion In Lower Case", ""),
    stored(flag("translate_german", "Translate German characters", "")),
    stored(flag("spell_check_on_send", "Spell Check On Send", "")),
    flag("translate_backslash_sequences", "Translate Backslash Sequences", ""),
    flag("keep_commands_on_same_line", "Keep Commands On Prompt Line", ""),
    flag("no_echo_off", "Ignore 'Echo Off' messages", ""),
    number("history_lines", "Keep:", "Command History", 20, 5000, {
      suffix: "lines.",
      accessibleName: "Command history: lines kept",
    }),
  ],
  groupParents: { "Command Colours": "Command Window", Font: "Command Window" },
  dialogs: [
    {
      id: "tabCompletion",
      button: "Tab Completion...",
      caption: "Tab completion",
      fields: [
        multiline("tab_completion_defaults", "Default Word List:", ""),
        number("tab_completion_lines", "Lines To Check:", "", 1, 500000),
        flag("tab_completion_space", "Insert Space After Word", "", { inline: true }),
      ],
      notes: [
        "Words below will be checked for first when you press <tab> to complete a word in the command window. Enter each word with a space between them.",
      ],
    },
    {
      id: "keyboard",
      button: "Keyboard preferences...",
      caption: "Keyboard preferences",
      fields: [
        stored(flag("double_click_inserts", "Double-click Pastes Word", "Double click")),
        stored(flag("double_click_sends", "Double-click Sends Word", "Double click")),
        flag("escape_deletes_input", "Escape Deletes Typing", "Deleting"),
        flag("save_deleted_command", "Save Deleted Command", "Deleting"),
        flag("confirm_before_replacing_typing", "Confirm Before Replacing Typing", "Deleting"),
        flag("arrow_keys_wrap", "Arrow Keys Wrap History", "Arrow keys"),
        flag("arrows_change_history", "Arrow Keys Traverse History", "Arrow keys"),
        flag("arrow_recalls_partial", "Arrow Key Recalls Partial Command", "Arrow keys"),
        flag("alt_arrow_recalls_partial", "Alt+Arrow Key Recalls Partial Command", "Arrow keys"),
        stored(
          flag(
            "ctrl_z_goes_to_end_of_buffer",
            "Ctrl+Z Goes To End Of Output Window",
            "Compatibility",
          ),
        ),
        stored(
          flag(
            "ctrl_p_goes_to_previous_command",
            "Ctrl+P Recalls Previous Command",
            "Compatibility",
          ),
        ),
        stored(flag("ctrl_n_goes_to_next_command", "Ctrl+N Recalls Next Command", "Compatibility")),
      ],
    },
  ],
  check: (v) => {
    if (isOn(v("enable_speed_walk")) && textOf(v("speed_walk_prefix")) === "") {
      return "You must supply a speed-walk prefix.";
    }
    const stack = textOf(v("command_stack_character"));
    if (isOn(v("enable_command_stack")) && stack === "") {
      return "You must supply a command stack character.";
    }
    // The engine also refuses a space, as MUSHclient's option does.
    if (isOn(v("enable_command_stack")) && !/^[\x21-\x7e]$/.test(stack)) {
      return "The command stack character is invalid.";
    }
    return null;
  },
};

const AUTOSAY: ConfigPage = {
  id: "autosay",
  name: "Auto Say",
  caption: "Auto-say",
  commit: "field",
  fields: [
    flag("enable_auto_say", "Enable Auto Say", ""),
    flag(
      "autosay_exclude_non_alpha",
      "Exclude commands starting with special characters",
      "Exclusions",
    ),
    stored(flag("autosay_exclude_macros", "Exclude macros", "Exclusions")),
    text("auto_say_override_prefix", "Override prefix:", "Exclusions"),
    text("auto_say_string", "Auto Say text:", "Auto say configuration"),
    flag(
      "re_evaluate_auto_say",
      "Send auto-say response to command interpreter (for aliases etc.)",
      "Auto say configuration",
    ),
  ],
  groupParents: { Exclusions: "Auto say configuration" },
  check: (v) =>
    isOn(v("enable_auto_say")) && textOf(v("auto_say_string")) === ""
      ? 'Your "auto say" string cannot be blank'
      : null,
};

/** Paste and Send share a layout: four texts, the delays, three switches. */
function pasteOrSend(
  id: "paste" | "send",
  name: string,
  caption: string,
  what: string,
  o: {
    readonly preamble: string;
    readonly linePreamble: string;
    readonly linePostamble: string;
    readonly postamble: string;
    readonly delay: string;
    readonly perLines: string;
    readonly softcode: string;
    readonly echo: string;
    readonly confirm: string;
  },
): ConfigPage {
  return {
    id,
    name,
    caption,
    commit: "field",
    fields: [
      multiline(o.preamble, `1. Send this at the start of a "${what}":`, ""),
      text(o.linePreamble, "2. Send this at the start of each line:", ""),
      text(o.linePostamble, "3. Send this at the end of each line:", ""),
      multiline(o.postamble, `4. Send this at the end of a "${what}":`, ""),
      number(o.delay, "Delay between lines:", "", 0, 10000, {
        suffix: "milliseconds (1000 milliseconds = 1 second)",
      }),
      number(o.perLines, "Every:", "", 1, 100000, { suffix: "lines." }),
      flag(o.softcode, "Commented Softcode", ""),
      flag(o.echo, "Echo to output window", ""),
      flag(o.confirm, `Confirm on each "${what}"`, ""),
    ],
  };
}

const PASTE = pasteOrSend("paste", "Paste", "Paste", "paste to world", {
  preamble: "paste_preamble",
  linePreamble: "paste_line_preamble",
  linePostamble: "paste_line_postamble",
  postamble: "paste_postamble",
  delay: "paste_delay",
  perLines: "paste_delay_per_lines",
  softcode: "paste_commented_softcode",
  echo: "paste_echo",
  confirm: "confirm_on_paste",
});

const SEND = pasteOrSend("send", "Send", "Send to world", "send file to world", {
  preamble: "send_to_world_file_preamble",
  linePreamble: "send_to_world_line_preamble",
  linePostamble: "send_to_world_line_postamble",
  postamble: "send_to_world_file_postamble",
  delay: "send_file_delay",
  perLines: "send_file_delay_per_lines",
  softcode: "send_file_commented_softcode",
  echo: "send_echo",
  confirm: "confirm_on_send",
});

/** A world event's handler: MUSHclient trims the name it is given. */
const handler = (key: string, label: string, name: string) =>
  text(key, label, "World Events", { trim: true, accessibleName: `World event: ${name}` });

const SCRIPTS: ConfigPage = {
  id: "scripts",
  name: "Scripts",
  caption: "Scripting",
  commit: "button",
  fields: [
    // The world's own language is shown by its name: one that is not Lua
    // runs no script, and the page must not say otherwise.
    fixed(text("script_language", "Scripting Language:", "")),
    text("script_prefix", "Script Prefix:", ""),
    flag("enable_scripts", "Enable scripting", "", {}),
    flag("warn_if_scripting_inactive", "Warn if inactive", "", { inline: true }),
    text("script_filename", "Script File:", "External Script File", {
      // MUSHclient's list for a Lua world; this client runs Lua only.
      browse: {
        title: "Script source file",
        save: false,
        defaultExtension: "lua",
        filters: [
          { label: "Lua source files (*.lua)", extensions: ["lua"] },
          { label: "All files (*.*)", extensions: null },
        ],
      },
    }),
    stored(
      choice(
        "script_reload_option",
        "Recompile when script file changes:",
        "External Script File",
        ["Confirm", "Always", "Never"],
      ),
    ),
    flag("script_errors_to_output_window", "Note errors", ""),
    choice("note_text_colour", "Note Colour:", "", customColourList("(default)"), {
      inline: true,
      customColourNames: true,
      // The option holds the custom colour's index (0 to 15), or 65535 for none.
      choiceValues: [65535, ...Array.from({ length: 16 }, (_, i) => i)],
      otherChoice: 0,
    }),
    handler("on_world_open", "Open:", "open"),
    handler("on_world_connect", "Connect:", "connect"),
    handler("on_world_get_focus", "Get Focus:", "get focus"),
    handler("on_world_lose_focus", "Lose Focus:", "lose focus"),
    handler("on_world_disconnect", "Disconnect:", "disconnect"),
    handler("on_world_close", "Close:", "close"),
    handler("on_world_save", "Save:", "save"),
  ],
};

/**
 * The Keypad page's keys as MUSHclient's page places them, a numeric
 * keypad: the top row, then 7 8 9 with + beside them, 4 5 6, 1 2 3, and 0
 * two columns wide with the point; its tab order is the same.
 */
const KEYPAD_CELLS: readonly (readonly [string, GridCell])[] = [
  ["/", { row: 1, column: 2 }],
  ["*", { row: 1, column: 3 }],
  ["-", { row: 1, column: 4 }],
  ["7", { row: 2, column: 1 }],
  ["8", { row: 2, column: 2 }],
  ["9", { row: 2, column: 3 }],
  ["+", { row: 2, column: 4 }],
  ["4", { row: 3, column: 1 }],
  ["5", { row: 3, column: 2 }],
  ["6", { row: 3, column: 3 }],
  ["1", { row: 4, column: 1 }],
  ["2", { row: 4, column: 2 }],
  ["3", { row: 4, column: 3 }],
  ["0", { row: 5, column: 1, span: 2 }],
  [".", { row: 5, column: 3 }],
];

const keypadKey = (key: string, ctrl: boolean): ConfigField => {
  const name = ctrl ? `Ctrl+${key}` : key;
  return text(`keypad:${name}`, key, "", { accessibleName: `Keypad ${name}` });
};

/**
 * MUSHclient's Keypad page: what each key of the numeric keypad sends, and
 * with Ctrl held. "Show Contents If CTRL Held Down" is not an option: it
 * shows and edits the Ctrl strings in the same fifteen places.
 */
const KEYPAD: ConfigPage = {
  id: "keypad",
  name: "Keypad",
  caption: "Numeric Keypad",
  commit: "field",
  fields: [
    ...KEYPAD_CELLS.map(([k]) => keypadKey(k, false)),
    ...KEYPAD_CELLS.map(([k]) => keypadKey(k, true)),
    flag("keypad_enable", "Enable Keypad Keys", ""),
  ],
  grid: {
    cells: Object.fromEntries(
      KEYPAD_CELLS.flatMap(([k, cell]) => [
        [`keypad:${k}`, cell],
        [`keypad:Ctrl+${k}`, cell],
      ]),
    ),
    box: {
      label: '"NumLock" must be active for these keys to work',
      rows: [2, 5],
      columns: [1, 3],
    },
  },
  view: {
    label: "Show Contents If CTRL Held Down",
    off: KEYPAD_CELLS.map(([k]) => `keypad:${k}`),
    on: KEYPAD_CELLS.map(([k]) => `keypad:Ctrl+${k}`),
  },
};

/** The fields of a page that show, with its view switch ticked (`viewOn`) or not. */
export function shownFields(page: ConfigPage, viewOn: boolean): ConfigField[] {
  const hidden = new Set(page.view === undefined ? [] : viewOn ? page.view.off : page.view.on);
  return page.fields.filter((f) => !hidden.has(f.key));
}

/** Every page this client builds, in the tree's order. */
export const CONFIG_PAGES: readonly ConfigPage[] = [
  GENERAL,
  CONNECTING,
  LOGGING,
  NOTES,
  OUTPUT,
  MXP_PAGE,
  COMMANDS,
  KEYPAD,
  AUTOSAY,
  PASTE,
  SEND,
  SCRIPTS,
];

/** A page by its id. */
export function configPage(id: ConfigPageId): ConfigPage {
  const page = CONFIG_PAGES.find((p) => p.id === id);
  if (page === undefined) throw new Error(`no configuration page ${id}`);
  return page;
}

/** The switches under the item lists on MUSHclient's Triggers, Aliases and Timers pages. */
export const ITEM_PAGE_SWITCHES: Readonly<
  Record<"trigger" | "alias" | "timer", readonly ConfigField[]>
> = {
  trigger: [
    flag("enable_triggers", "Enable Triggers", ""),
    flag("enable_trigger_sounds", "Enable Trigger Sounds", "", { inline: true }),
    stored(flag("use_default_triggers", "Override with default triggers", "")),
  ],
  alias: [
    flag("enable_aliases", "Enable Aliases", ""),
    stored(flag("use_default_aliases", "Override with default aliases", "")),
  ],
  timer: [
    flag("enable_timers", "Enable Timers", ""),
    stored(flag("use_default_timers", "Override with default timers", "")),
  ],
};

/** A page's fields and its dialogs' fields, in order. */
export function pageFields(page: ConfigPage): ConfigField[] {
  return [...page.fields, ...(page.dialogs ?? []).flatMap((d) => d.fields)];
}

/**
 * The options to send for what the player set on a page (its dialogs
 * included): each field's own checks, then the page's rule, against the
 * values the form would save. Returns the changes, or the first sentence.
 */
export function pageChanges(
  page: ConfigPage,
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): { readonly changes: ItemFields } | { readonly problem: string } {
  const fields = pageFields(page);
  const result = fieldChanges(fields, current, edits, encoding);
  if ("problem" in result || page.check === undefined) return result;
  const problem = page.check(valueGetter(fields, current, edits, encoding));
  return problem === null ? result : { problem };
}

/** The value of each field as the form would save it: the edit, else the engine's. */
export function valueGetter(
  fields: readonly ConfigField[],
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): ValueOf {
  return (key) => {
    const edit = edits[key];
    if (edit !== undefined) return edit;
    const f = fields.find((x) => x.key === key);
    if (f === undefined) return undefined;
    const read = readField(current, f, encoding);
    return read.ok ? read.value : undefined;
  };
}

/** Whether a page shows a colour list naming the custom colours. */
export function namesCustomColours(page: ConfigPage): boolean {
  return pageFields(page).some((f) => f.customColourNames === true);
}

/**
 * The page with its colour lists naming the custom colours by `names` (the
 * world's, in order from custom colour 1), as MUSHclient fills them each
 * time its page opens. A list keeps its first choice. Without sixteen
 * names the page is returned as it is.
 */
export function withCustomColourNames(page: ConfigPage, names: readonly string[]): ConfigPage {
  if (names.length !== 16 || !namesCustomColours(page)) return page;
  const name = (f: ConfigField): ConfigField =>
    f.customColourNames === true && f.choices !== undefined
      ? { ...f, choices: [f.choices[0] ?? "", ...names] }
      : f;
  return {
    ...page,
    fields: page.fields.map(name),
    ...(page.dialogs === undefined
      ? {}
      : { dialogs: page.dialogs.map((d) => ({ ...d, fields: d.fields.map(name) })) }),
  };
}

/** Every field of a page whose options the engine's result lacks, with the sentence to show. */
export function pageProblems(
  page: ConfigPage,
  current: ItemFields,
  encoding: Encoding,
): { readonly key: string; readonly problem: string }[] {
  const out: { key: string; problem: string }[] = [];
  for (const f of pageFields(page)) {
    // Even a field showing a fixed value should name an option the engine has.
    const missing = missingOptions(current, f);
    if (missing.length > 0) {
      const problem = `${fieldName(f)}: the engine did not give the option ${missing.join(", ")}.`;
      out.push({ key: f.key, problem });
      continue;
    }
    const read = readField(current, f, encoding);
    if (!read.ok) out.push({ key: f.key, problem: read.problem });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The tree

/**
 * "built": one of the pages above. "existing": a World panel section this
 * client already had. "notBuilt": MUSHclient's page, not built yet (shown,
 * disabled). "absent": left out, with the reason.
 */
export type TreePageStatus = "built" | "existing" | "notBuilt" | "absent";

export interface TreePage {
  /** The page's name in MUSHclient's tree. */
  readonly name: string;
  readonly status: TreePageStatus;
  readonly page?: ConfigPageId;
  readonly section?: PanelSection;
  /** The menu command that opens the page (Game > Configure, or File > Plugins). */
  readonly command: CommandId;
  readonly reason?: string;
}

export interface TreeGroup {
  readonly name: string;
  readonly pages: readonly TreePage[];
}

const built = (name: string, page: ConfigPageId, command: CommandId): TreePage => ({
  name,
  status: "built",
  page,
  command,
});
const existing = (name: string, section: PanelSection, command: CommandId): TreePage => ({
  name,
  status: "existing",
  section,
  command,
});
const absent = (name: string, command: CommandId, reason: string): TreePage => ({
  name,
  status: "absent",
  command,
  reason,
});

/** MUSHclient's world configuration tree: its four groups, their pages, in its order. */
export const CONFIG_TREE: readonly TreeGroup[] = [
  {
    name: "General",
    pages: [
      built("IP address", "general", "ConfigureMudaddress"),
      built("Connecting", "connecting", "ConfigureNameAndPassword"),
      built("Logging", "logging", "ConfigureLogging"),
      existing("Timers", "timer", "ConfigureTimers"),
      absent("Chat", "ConfigureChat", "A browser cannot make or accept chat connections."),
      existing("Info", "info", "Info"),
      built("Notes", "notes", "ConfigureNotes"),
    ],
  },
  {
    name: "Appearance",
    pages: [
      built("Output", "output", "ConfigureOutput"),
      built("MXP / Pueblo", "mxp", "ConfigureMxpPueblo"),
      existing("ANSI Colour", "ansiColour", "ConfigureColours"),
      existing("Custom Colour", "customColour", "ConfigureCustomColours"),
      existing("Triggers", "trigger", "ConfigureTriggers"),
      absent("Printing", "ConfigurePrinting", "The browser prints the page."),
    ],
  },
  {
    name: "Input",
    pages: [
      built("Commands", "commands", "ConfigureCommands"),
      existing("Aliases", "alias", "ConfigureAliases"),
      built("Keypad", "keypad", "ConfigureKeypad"),
      existing("Macros", "macro", "ConfigureMacros"),
      built("Auto Say", "autosay", "ConfigureAutosay"),
      built("Paste", "paste", "ConfigurePasteToWorld"),
      built("Send", "send", "ConfigureSendFile"),
    ],
  },
  {
    name: "Scripting",
    pages: [
      built("Scripts", "scripts", "ConfigureScripting"),
      existing("Variables", "variable", "ConfigureVariables"),
    ],
  },
];

/**
 * After the tree: Plugins, which MUSHclient opens from File > Plugins...
 * rather than from its tree; kept last so it is still one place among the
 * world's settings.
 */
export const TREE_END: readonly TreePage[] = [existing("Plugins", "plugins", "Plugins")];
