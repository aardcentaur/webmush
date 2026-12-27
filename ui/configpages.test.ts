// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The configuration pages as data: MUSHclient's tree in its order, every
// page's controls with MUSHclient's labels, groups and ranges, no option on
// two pages, and the rules MUSHclient's pages refuse to save against.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ConfigField, readField } from "./configfields.ts";
import {
  CONFIG_PAGES,
  CONFIG_TREE,
  configPage,
  type ConfigPageId,
  ITEM_PAGE_SWITCHES,
  pageChanges,
  pageFields,
  pageProblems,
  shownFields,
  STANDARD_HTML_POSTAMBLE,
  STANDARD_HTML_PREAMBLE,
  TREE_END,
} from "./configpages.ts";
import { defaultOptions } from "./optionfakes.test.ts";
import { asciiBytes } from "./text.ts";

const t = asciiBytes;

/** One field as a line: key, kind, state, label, group, and a number's range. */
const row = (f: ConfigField): string =>
  [
    f.key,
    f.kind,
    f.state,
    f.label,
    f.group,
    ...(f.kind === "number" ? [`${f.min}-${f.max}`] : []),
  ].join(" | ");

const rows = (id: ConfigPageId): string[] => pageFields(configPage(id)).map(row);

test("the tree is MUSHclient's: its groups, pages and order, then Plugins", () => {
  // The order of the `sheet.AddPage` calls in MUSHclient's configuration.cpp.
  assert.deepEqual(
    CONFIG_TREE.map((g) => [g.name, g.pages.map((p) => p.name)]),
    [
      ["General", ["IP address", "Connecting", "Logging", "Timers", "Chat", "Info", "Notes"]],
      [
        "Appearance",
        ["Output", "MXP / Pueblo", "ANSI Colour", "Custom Colour", "Triggers", "Printing"],
      ],
      ["Input", ["Commands", "Aliases", "Keypad", "Macros", "Auto Say", "Paste", "Send"]],
      ["Scripting", ["Scripts", "Variables"]],
    ],
  );
  assert.deepEqual(
    TREE_END.map((p) => [p.name, p.status, p.command]),
    [["Plugins", "existing", "Plugins"]],
  );
});

test("each tree page says what it is: built here, an existing section, not built, or absent", () => {
  const all = [...CONFIG_TREE.flatMap((g) => g.pages), ...TREE_END];
  const by = (status: string) => all.filter((p) => p.status === status).map((p) => p.name);
  assert.deepEqual(by("existing"), [
    "Timers",
    "Info",
    "ANSI Colour",
    "Custom Colour",
    "Triggers",
    "Aliases",
    "Macros",
    "Variables",
    "Plugins",
  ]);
  assert.deepEqual(by("notBuilt"), []);
  assert.deepEqual(by("absent"), ["Chat", "Printing"]);
  // Every built page in the tree is a page with a table, named as the tree names it.
  const built = all.filter((p) => p.status === "built");
  assert.deepEqual(
    built.map((p) => p.page),
    CONFIG_PAGES.map((p) => p.id),
  );
  for (const p of built) assert.equal(configPage(p.page ?? "general").name, p.name);
  for (const p of all) {
    if (p.status === "notBuilt" || p.status === "absent") {
      assert.ok((p.reason ?? "") !== "", p.name);
    }
    if (p.status === "existing") assert.ok(p.section !== undefined, p.name);
  }
  // Each opens from its own menu command.
  const commands = all.map((p) => p.command);
  assert.equal(new Set(commands).size, commands.length);
});

test("IP address and Connecting", () => {
  assert.equal(configPage("general").caption, "General");
  assert.deepEqual(rows("general"), [
    "name | text | live | World Name: | ",
    "site | text | fixed | TCP/IP Address: | MUD address and port",
    "port | number | fixed | Port Number: | MUD address and port | 1-65535",
    "save_world_automatically | flag | stored | Save World Automatically On Close | ",
  ]);
  assert.deepEqual(rows("connecting"), [
    "player | text | live | Name: | Character name and password",
    "password | text | fixed | Password: | Character name and password",
    "connect_method | choice | fixed | Connect: | Character name and password",
    "connect_text | multiline | live | Connect Text. (Sent after connected): | ",
  ]);
  const connecting = configPage("connecting").fields;
  assert.deepEqual(connecting[1]?.options, []);
  assert.equal(connecting[1]?.fixedValue, "");
  assert.deepEqual(connecting[2]?.choices, [
    "No auto-connect",
    "MUSH/MOO ( CONNECT name password )",
    "Diku-style ( name, password)",
    "MXP (automatically when requested)",
  ]);
  // The world's own method is shown, never a value of the page's.
  assert.equal(connecting[2]?.fixedValue, undefined);
  for (const [held, shown] of [
    [0, 0],
    [2, 2],
  ] as const) {
    assert.deepEqual(readField({ connect_method: held }, connecting[2] as ConfigField, "utf-8"), {
      ok: true,
      value: shown,
    });
  }
});

test("Logging and Notes", () => {
  assert.deepEqual(rows("logging"), [
    "log_file_preamble | multiline | live | File Preamble: | ",
    "log_file_postamble | multiline | live | File Postamble: | ",
    "log_output | flag | live | Log Output | What to log",
    "log_input | flag | live | Log Commands | What to log",
    "log_notes | flag | live | Log Notes | What to log",
    "log_html | flag | live | HTML | Format of log",
    "log_in_colour | flag | live | Colour | Format of log",
    "log_raw | flag | live | Raw | Format of log",
    "write_world_name_to_log | flag | live | Write world name to log file | ",
    "auto_log_file_name | text | live | Automatically log to this file: | ",
    "log_line_preamble_output | text | live | Output lines: | Preamble",
    "log_line_preamble_input | text | live | Commands: | Preamble",
    "log_line_preamble_notes | text | live | Script notes: | Preamble",
    "log_line_postamble_output | text | live | Output lines: | Postamble",
    "log_line_postamble_input | text | live | Commands: | Postamble",
    "log_line_postamble_notes | text | live | Script notes: | Postamble",
  ]);
  const action = configPage("logging").actions?.[0];
  assert.equal(action?.label, "Standard HTML preamble/postamble");
  assert.equal(action?.enabledWhen, "log_html");
  assert.equal(action?.fills["log_file_preamble"], STANDARD_HTML_PREAMBLE);
  assert.ok(STANDARD_HTML_PREAMBLE.startsWith("<html>\r\n <head>\r\n <title>Log of %N session"));
  assert.equal(STANDARD_HTML_POSTAMBLE, "</font></code></pre>\r\n</body>\r\n</html>\r\n");
  assert.deepEqual(rows("notes"), ["notes | multiline | live |  | "]);
  assert.equal(configPage("notes").fields[0]?.maxLength, 32000);
});

test("Output", () => {
  assert.deepEqual(rows("output"), [
    'enable_beeps | flag | live | Enable beeps | Sound to play when receiving a "bell" character',
    'beep_sound | text | live | Beep Sound: | Sound to play when receiving a "bell" character',
    "pixel_offset | number | live | Text offset from edge (pixels): | Spacing | 0-20",
    "line_spacing | number | live | Line spacing (pixels): | Spacing | 0-100",
    "output_font_name | font | live | Font... | Font",
    "use_default_output_font | flag | stored | Override with default | Font",
    "show_bold | flag | stored | Bold | Font",
    "show_italic | flag | stored | Italic | Font",
    "show_underline | flag | stored | Underline | Font",
    "new_activity_sound | text | live | New activity sound: | Sound to play on new activity",
    "max_output_lines | number | live | Number of lines in output buffer: | Output buffer size | 200-500000",
    "wrap | flag | live | Wrap output at column number: | Output buffer size",
    "wrap_column | number | live |  | Output buffer size | 20-500",
    "line_information | flag | stored | Show Line Information | ",
    "start_paused | flag | stored | Start Paused | ",
    "auto_pause | flag | live | Auto Pause | ",
    "unpause_on_send | flag | live | Un-Pause on send | ",
    "flash_taskbar_icon | flag | stored | New activity flashes taskbar | ",
    "disable_compression | flag | live | Disable compression | ",
    "indent_paras | flag | live | Indent paragraphs | ",
    "naws | flag | live | Negotiate About Window Size | ",
    "carriage_return_clears_line | flag | live | Carriage-return clears line | ",
    "utf_8 | flag | live | UTF-8 (Unicode) | ",
    "auto_wrap_window_width | flag | live | Auto-wrap to window size | ",
    "alternative_inverse | flag | live | Alternative inverse/highlight display | ",
    "show_connect_disconnect | flag | live | Show connect/disconnect message | ",
    "copy_selection_to_clipboard | flag | stored | Copy selection to Clipboard | ",
    "auto_copy_to_clipboard_in_html | flag | stored | HTML | ",
    "convert_ga_to_newline | flag | live | Convert IAC EOR/GA to new line | ",
    "terminal_identification | text | live | Telnet Terminal Type: | ",
  ]);
  const f = configPage("output").fields.find((x) => x.kind === "font");
  assert.deepEqual(f?.options, [
    "output_font_name",
    "output_font_height",
    "output_font_weight",
    "output_font_charset",
  ]);
  assert.equal(f?.font?.italic, undefined);
});

test("MXP / Pueblo: the hyperlink settings live, MXP's own disabled", () => {
  assert.equal(configPage("mxp").caption, "MXP");
  assert.deepEqual(configPage("mxp").lead, ["MXP is not yet implemented in this client."]);
  assert.deepEqual(rows("mxp"), [
    "use_mxp | choice | stored | Use MXP/Pueblo: | ",
    "detect_pueblo | flag | stored | Detect Pueblo initiation string | ",
    "mxp_debug_level | choice | stored | MXP debug level: | ",
    "hyperlink_colour | colour | live | Custom link colour: | Hyperlinks",
    "use_custom_link_colour | flag | stored | Use custom link colour | Hyperlinks",
    "mud_can_change_link_colour | flag | stored | MUD can change link colour | Hyperlinks",
    "underline_hyperlinks | flag | stored | Underline hyperlinks | Hyperlinks",
    "mud_can_remove_underline | flag | stored | MUD can remove underline | Hyperlinks",
    "hyperlink_adds_to_command_history | flag | live | Save hyperlink mouse clicks in history | Hyperlinks",
    "echo_hyperlink_in_output_window | flag | live | Echo hyperlink mouse clicks in output | Hyperlinks",
    "ignore_mxp_colour_changes | flag | stored | Ignore colour changes | ",
    "send_mxp_afk_response | flag | stored | Send AFK response | ",
    "mud_can_change_options | flag | stored | MUD can change some options | ",
  ]);
  const fields = configPage("mxp").fields;
  assert.deepEqual(fields[0]?.choices, ["On command", "On query", "Yes - always", "No - never"]);
  assert.deepEqual(fields[2]?.choices, ["None", "Errors", "Warnings", "Information", "The Lot"]);
});

test("Commands, with its Tab Completion and Keyboard preferences dialogs", () => {
  assert.deepEqual(rows("commands"), [
    "display_my_input | flag | live | Echo My Input In: | Output Window",
    "echo_colour | choice | live |  | Output Window",
    "enable_speed_walk | flag | live | Enable Speed Walking, prefix is: | Speed Walking",
    "speed_walk_prefix | text | live |  | Speed Walking",
    "speed_walk_filler | text | live | Filler: | Speed Walking",
    "speed_walk_delay | number | live | Delay: | Speed Walking | 0-30000",
    "enable_command_stack | flag | live | Command Stacking Using: | Command Stacking",
    "command_stack_character | text | live |  | Command Stacking",
    "input_text_colour | colour | live |  | Command Colours",
    "input_background_colour | colour | live | on | Command Colours",
    "input_font_name | font | live | Change Font... | Font",
    "use_default_input_font | flag | stored | Override With Default | Font",
    "enable_spam_prevention | flag | live | Enable Spam Prevention | Spam prevention",
    "spam_line_count | number | live | Every | Spam prevention | 5-500",
    "spam_message | text | live | Send | Spam prevention",
    "auto_repeat | flag | live | Auto-repeat Command | ",
    "lower_case_tab_completion | flag | live | Tab Completion In Lower Case | ",
    "translate_german | flag | stored | Translate German characters | ",
    "spell_check_on_send | flag | stored | Spell Check On Send | ",
    "translate_backslash_sequences | flag | live | Translate Backslash Sequences | ",
    "keep_commands_on_same_line | flag | live | Keep Commands On Prompt Line | ",
    "no_echo_off | flag | live | Ignore 'Echo Off' messages | ",
    "history_lines | number | live | Keep: | Command History | 20-5000",
    // Tab Completion...
    "tab_completion_defaults | multiline | live | Default Word List: | ",
    "tab_completion_lines | number | live | Lines To Check: |  | 1-500000",
    "tab_completion_space | flag | live | Insert Space After Word | ",
    // Keyboard preferences...
    "double_click_inserts | flag | stored | Double-click Pastes Word | Double click",
    "double_click_sends | flag | stored | Double-click Sends Word | Double click",
    "escape_deletes_input | flag | live | Escape Deletes Typing | Deleting",
    "save_deleted_command | flag | live | Save Deleted Command | Deleting",
    "confirm_before_replacing_typing | flag | live | Confirm Before Replacing Typing | Deleting",
    "arrow_keys_wrap | flag | live | Arrow Keys Wrap History | Arrow keys",
    "arrows_change_history | flag | live | Arrow Keys Traverse History | Arrow keys",
    "arrow_recalls_partial | flag | live | Arrow Key Recalls Partial Command | Arrow keys",
    "alt_arrow_recalls_partial | flag | live | Alt+Arrow Key Recalls Partial Command | Arrow keys",
    "ctrl_z_goes_to_end_of_buffer | flag | stored | Ctrl+Z Goes To End Of Output Window | Compatibility",
    "ctrl_p_goes_to_previous_command | flag | stored | Ctrl+P Recalls Previous Command | Compatibility",
    "ctrl_n_goes_to_next_command | flag | stored | Ctrl+N Recalls Next Command | Compatibility",
  ]);
  const page = configPage("commands");
  assert.deepEqual(
    page.dialogs?.map((d) => [d.button, d.caption]),
    [
      ["Tab Completion...", "Tab completion"],
      ["Keyboard preferences...", "Keyboard preferences"],
    ],
  );
  assert.deepEqual(page.groupParents, {
    "Command Colours": "Command Window",
    Font: "Command Window",
  });
  const echo = page.fields.find((f) => f.key === "echo_colour");
  assert.equal(echo?.choices?.length, 17);
  assert.equal(echo?.choices?.[0], "(no change)");
  assert.equal(echo?.choices?.[16], "Custom16");
});

test("Auto Say, Paste, Send and Scripts", () => {
  assert.equal(configPage("autosay").caption, "Auto-say");
  assert.deepEqual(rows("autosay"), [
    "enable_auto_say | flag | live | Enable Auto Say | ",
    "autosay_exclude_non_alpha | flag | live | Exclude commands starting with special characters | Exclusions",
    "autosay_exclude_macros | flag | stored | Exclude macros | Exclusions",
    "auto_say_override_prefix | text | live | Override prefix: | Exclusions",
    "auto_say_string | text | live | Auto Say text: | Auto say configuration",
    "re_evaluate_auto_say | flag | live | Send auto-say response to command interpreter (for aliases etc.) | Auto say configuration",
  ]);
  assert.deepEqual(rows("paste"), [
    'paste_preamble | multiline | live | 1. Send this at the start of a "paste to world": | ',
    "paste_line_preamble | text | live | 2. Send this at the start of each line: | ",
    "paste_line_postamble | text | live | 3. Send this at the end of each line: | ",
    'paste_postamble | multiline | live | 4. Send this at the end of a "paste to world": | ',
    "paste_delay | number | live | Delay between lines: |  | 0-10000",
    "paste_delay_per_lines | number | live | Every: |  | 1-100000",
    "paste_commented_softcode | flag | live | Commented Softcode | ",
    "paste_echo | flag | live | Echo to output window | ",
    'confirm_on_paste | flag | live | Confirm on each "paste to world" | ',
  ]);
  assert.equal(configPage("send").caption, "Send to world");
  assert.deepEqual(rows("send"), [
    'send_to_world_file_preamble | multiline | live | 1. Send this at the start of a "send file to world": | ',
    "send_to_world_line_preamble | text | live | 2. Send this at the start of each line: | ",
    "send_to_world_line_postamble | text | live | 3. Send this at the end of each line: | ",
    'send_to_world_file_postamble | multiline | live | 4. Send this at the end of a "send file to world": | ',
    "send_file_delay | number | live | Delay between lines: |  | 0-10000",
    "send_file_delay_per_lines | number | live | Every: |  | 1-100000",
    "send_file_commented_softcode | flag | live | Commented Softcode | ",
    "send_echo | flag | live | Echo to output window | ",
    'confirm_on_send | flag | live | Confirm on each "send file to world" | ',
  ]);
  assert.equal(configPage("scripts").caption, "Scripting");
  assert.deepEqual(rows("scripts"), [
    "script_language | text | fixed | Scripting Language: | ",
    "script_prefix | text | live | Script Prefix: | ",
    "enable_scripts | flag | live | Enable scripting | ",
    "warn_if_scripting_inactive | flag | live | Warn if inactive | ",
    "script_filename | text | live | Script File: | External Script File",
    "script_reload_option | choice | stored | Recompile when script file changes: | External Script File",
    "script_errors_to_output_window | flag | live | Note errors | ",
    "note_text_colour | choice | live | Note Colour: | ",
    "on_world_open | text | live | Open: | World Events",
    "on_world_connect | text | live | Connect: | World Events",
    "on_world_get_focus | text | live | Get Focus: | World Events",
    "on_world_lose_focus | text | live | Lose Focus: | World Events",
    "on_world_disconnect | text | live | Disconnect: | World Events",
    "on_world_close | text | live | Close: | World Events",
    "on_world_save | text | live | Save: | World Events",
  ]);
  const scripts = configPage("scripts").fields;
  // The world's own language is shown, whatever it is.
  assert.equal(scripts[0]?.fixedValue, undefined);
  for (const language of ["Lua", "VBscript"]) {
    assert.deepEqual(
      readField({ script_language: asciiBytes(language) }, scripts[0] as ConfigField, "utf-8"),
      { ok: true, value: language },
    );
  }
  assert.deepEqual(scripts[5]?.choices, ["Confirm", "Always", "Never"]);
});

test("the item pages' switches, with Override shown disabled", () => {
  assert.deepEqual(
    Object.entries(ITEM_PAGE_SWITCHES).map(([k, fs]) => [k, fs.map(row)]),
    [
      [
        "trigger",
        [
          "enable_triggers | flag | live | Enable Triggers | ",
          "enable_trigger_sounds | flag | live | Enable Trigger Sounds | ",
          "use_default_triggers | flag | stored | Override with default triggers | ",
        ],
      ],
      [
        "alias",
        [
          "enable_aliases | flag | live | Enable Aliases | ",
          "use_default_aliases | flag | stored | Override with default aliases | ",
        ],
      ],
      [
        "timer",
        [
          "enable_timers | flag | live | Enable Timers | ",
          "use_default_timers | flag | stored | Override with default timers | ",
        ],
      ],
    ],
  );
});

const everyField = (): ConfigField[] => [
  ...CONFIG_PAGES.flatMap(pageFields),
  ...Object.values(ITEM_PAGE_SWITCHES).flat(),
];

test("no option is named twice across the pages", () => {
  // MUSHclient shows no option on two of these pages; were one ever shown
  // twice, it would be listed here.
  const shownTwice: string[] = [];
  const seen = new Map<string, number>();
  for (const f of everyField()) {
    for (const o of f.options) seen.set(o, (seen.get(o) ?? 0) + 1);
  }
  const twice = [...seen].filter(([o, n]) => n > 1 && !shownTwice.includes(o)).map(([o]) => o);
  assert.deepEqual(twice, []);
  for (const page of CONFIG_PAGES) {
    const keys = pageFields(page).map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length, page.id);
  }
});

test("every field is well formed", () => {
  for (const page of CONFIG_PAGES) {
    const fields = pageFields(page);
    const keys = new Set(fields.map((f) => f.key));
    fields.forEach((f, i) => {
      const at = `${page.id}.${f.key}`;
      assert.ok(!f.label.includes("&"), `${at}: no accelerator marks`);
      assert.ok(f.label !== "" || f.accessibleName !== undefined, `${at}: has a name`);
      if (f.fixedValue !== undefined) assert.equal(f.state, "fixed", at);
      if (f.kind === "number") assert.ok(f.min !== undefined && f.max !== undefined, at);
      if (f.kind === "choice") assert.ok((f.choices?.length ?? 0) > 1, at);
      if (f.kind === "font") assert.ok(f.font !== undefined && f.options.length >= 4, at);
      if (f.enabledWhen !== undefined) assert.ok(keys.has(f.enabledWhen), at);
      if (f.inline === true) assert.ok(i > 0, `${at}: follows a field`);
      if (f.kind !== "font" && f.key !== "password") assert.deepEqual(f.options, [f.key], at);
    });
    for (const a of page.actions ?? []) {
      for (const k of Object.keys(a.fills)) assert.ok(keys.has(k), `${page.id}: ${a.label}`);
    }
  }
});

test("counts: pages, fields, and how many are live, stored or fixed", () => {
  const all = everyField();
  const count = (s: string) => all.filter((f) => f.state === s).length;
  assert.equal(CONFIG_PAGES.length, 12);
  // The Keypad page adds thirty strings and the keypad switch.
  assert.equal(all.length, 183);
  assert.deepEqual([count("live"), count("stored"), count("fixed")], [145, 33, 5]);
});

/** Options as the engine gives them, enough for each page. */
function engineOptions(): Record<string, Uint8Array | number> {
  const out: Record<string, Uint8Array | number> = {};
  for (const f of everyField()) {
    for (const o of f.options) {
      const isText =
        f.kind === "text" ||
        f.kind === "multiline" ||
        (f.kind === "font" && o === f.font?.name) ||
        o === "script_language";
      out[o] = isText ? t("") : 0;
    }
  }
  return {
    ...out,
    name: t("Test"),
    wrap_column: 80,
    note_text_colour: 65535,
    script_language: t("lua"),
    tab_completion_lines: 200,
    history_lines: 1000,
  };
}

test("a page whose options the engine gives has no problems; a missing one is reported", () => {
  const options = engineOptions();
  for (const page of CONFIG_PAGES) {
    assert.deepEqual(pageProblems(page, options, "utf-8"), [], page.id);
  }
  const { wrap_column: _gone, ...without } = options;
  assert.deepEqual(pageProblems(configPage("output"), without, "utf-8"), [
    { key: "wrap_column", problem: "Wrap column: the engine did not give the option wrap_column." },
  ]);
});

test("the default options answer every option the pages and the item switches name", () => {
  const o = defaultOptions("Here");
  for (const page of CONFIG_PAGES) {
    assert.deepEqual(pageProblems(page, o, "utf-8"), [], page.id);
    for (const f of pageFields(page)) for (const name of f.options) assert.ok(name in o, name);
  }
  for (const f of Object.values(ITEM_PAGE_SWITCHES).flat()) assert.ok(f.key in o, f.key);
  assert.ok("keypad_enable" in o);
});

test("the default options are MUSHclient's", () => {
  const text = (v: unknown): string => new TextDecoder().decode(v as Uint8Array);
  const o = defaultOptions("Here");
  assert.equal(text(o["name"]), "Here");
  assert.equal(o["wrap_column"], 80);
  assert.equal(o["wrap"], 1);
  assert.equal(o["max_output_lines"], 5000);
  assert.equal(o["history_lines"], 1000);
  assert.equal(o["enable_command_stack"], 0);
  assert.equal(text(o["command_stack_character"]), ";");
  assert.equal(text(o["speed_walk_prefix"]), "#");
  assert.equal(text(o["auto_say_string"]), "say ");
  assert.equal(text(o["output_font_name"]), "FixedSys");
  assert.equal(o["output_font_height"], 12);
  assert.equal(o["hyperlink_colour"], 0x00ff8000);
  assert.equal(o["note_text_colour"], 4);
  assert.equal(text(o["new_activity_sound"]), "(No sound)");
  assert.equal(text(o["terminal_identification"]), "mushclient");
  assert.equal(o["log_output"], 1);
  assert.equal(o["enable_triggers"], 1);
  assert.equal(text(o["keypad:8"]), "north");
  assert.ok(!("password" in o) && !("proxy_password" in o), "passwords are never given");
});

test("a page sends only what changed, and never a stored or fixed field", () => {
  const options = engineOptions();
  assert.deepEqual(
    pageChanges(
      configPage("output"),
      options,
      {
        wrap_column: "100",
        utf_8: false,
        line_information: true,
        show_bold: true,
      },
      "utf-8",
    ),
    { changes: { wrap_column: 100 } },
  );
  assert.deepEqual(
    pageChanges(configPage("connecting"), options, { connect_method: 2, password: "x" }, "utf-8"),
    { changes: {} },
  );
  assert.deepEqual(pageChanges(configPage("commands"), options, { history_lines: "19" }, "utf-8"), {
    problem: "Command history: lines kept: give a whole number from 20 to 5000.",
  });
});

test("the rules MUSHclient's pages refuse to save against", () => {
  const options = engineOptions();
  const commands = configPage("commands");
  assert.deepEqual(pageChanges(commands, options, { enable_speed_walk: true }, "utf-8"), {
    problem: "You must supply a speed-walk prefix.",
  });
  assert.deepEqual(
    pageChanges(commands, options, { enable_speed_walk: true, speed_walk_prefix: "#" }, "utf-8"),
    { changes: { enable_speed_walk: 1, speed_walk_prefix: t("#") } },
  );
  assert.deepEqual(pageChanges(commands, options, { enable_command_stack: true }, "utf-8"), {
    problem: "You must supply a command stack character.",
  });
  assert.deepEqual(
    pageChanges(
      commands,
      options,
      { enable_command_stack: true, command_stack_character: " " },
      "utf-8",
    ),
    { problem: "The command stack character is invalid." },
  );
  assert.deepEqual(
    pageChanges(configPage("autosay"), options, { enable_auto_say: true }, "utf-8"),
    { problem: 'Your "auto say" string cannot be blank' },
  );
  assert.deepEqual(pageChanges(configPage("general"), options, { name: "  " }, "utf-8"), {
    problem: "Your world name cannot be blank.",
  });
  // A rule about one field holds when another field is the one changed.
  const off = { ...options, enable_auto_say: 1 };
  assert.deepEqual(
    pageChanges(configPage("autosay"), off, { re_evaluate_auto_say: true }, "utf-8"),
    { problem: 'Your "auto say" string cannot be blank' },
  );
});

test("Logging warns while no output is logged", () => {
  const page = configPage("logging");
  const ask = page.warning;
  assert.ok(ask !== undefined);
  const values: Record<string, boolean> = { log_output: false, log_raw: false };
  assert.equal(
    ask((k) => values[k]),
    "You are not logging output from the MUD - is this intentional?",
  );
  values["log_raw"] = true;
  assert.equal(
    ask((k) => values[k]),
    null,
  );
});

test("only the Scripts page, which holds script, waits for a button to save", () => {
  assert.deepEqual(
    CONFIG_PAGES.filter((p) => p.commit === "button").map((p) => p.id),
    ["scripts"],
  );
  for (const p of CONFIG_PAGES) assert.ok(p.commit === "field" || p.commit === "button", p.id);
});

test("the Keypad page: fifteen keys laid out as a numeric keypad, plain and with Ctrl, MUSHclient's words", () => {
  const page = configPage("keypad");
  assert.equal(page.caption, "Numeric Keypad");
  assert.equal(page.commit, "field", "each field saves at once");
  const order = ["/", "*", "-", "7", "8", "9", "+", "4", "5", "6", "1", "2", "3", "0", "."];
  const keys = page.fields.map((f) => f.key);
  assert.deepEqual(keys, [
    ...order.map((k) => `keypad:${k}`),
    ...order.map((k) => `keypad:Ctrl+${k}`),
    "keypad_enable",
  ]);
  for (const f of page.fields.slice(0, 30)) {
    assert.equal(f.kind, "text", f.key);
    assert.equal(f.state, "live", f.key);
    assert.deepEqual(f.options, [f.key]);
  }
  assert.deepEqual(
    page.fields.slice(0, 15).map((f) => f.label),
    order,
  );
  assert.deepEqual(
    page.fields.slice(15, 30).map((f) => f.label),
    order,
    "the same labels",
  );
  assert.equal(page.fields[30]?.label, "Enable Keypad Keys");
  // The places, as a keypad: / * - on top, 7 8 9 +, 4 5 6, 1 2 3, then 0 two wide and the point.
  const cell = (k: string) => page.grid?.cells[`keypad:${k}`];
  assert.deepEqual(cell("/"), { row: 1, column: 2 });
  assert.deepEqual(cell("+"), { row: 2, column: 4 });
  assert.deepEqual(cell("5"), { row: 3, column: 2 });
  assert.deepEqual(cell("0"), { row: 5, column: 1, span: 2 });
  assert.deepEqual(cell("."), { row: 5, column: 3 });
  for (const k of order) assert.deepEqual(page.grid?.cells[`keypad:Ctrl+${k}`], cell(k), k);
  assert.equal(page.grid?.cells["keypad_enable"], undefined, "the switch is below the keys");
  assert.equal(page.grid?.box?.label, '"NumLock" must be active for these keys to work');
  // The view switch is not an option: unticked the plain strings show, ticked the Ctrl ones.
  assert.equal(page.view?.label, "Show Contents If CTRL Held Down");
  const off = shownFields(page, false).map((f) => f.key);
  const on = shownFields(page, true).map((f) => f.key);
  assert.deepEqual(off, [...order.map((k) => `keypad:${k}`), "keypad_enable"]);
  assert.deepEqual(on, [...order.map((k) => `keypad:Ctrl+${k}`), "keypad_enable"]);
  assert.ok(!pageFields(page).some((f) => f.options.includes("Show Contents If CTRL Held Down")));
  // An edit of a Ctrl string sends that string only, in the world's encoding.
  const current: Record<string, Uint8Array | number> = { keypad_enable: 1 };
  for (const k of keys.slice(0, 30)) current[k] = asciiBytes("");
  const r = pageChanges(page, current, { "keypad:Ctrl+8": "run north" }, "windows-1252");
  assert.ok("changes" in r);
  assert.deepEqual(Object.keys(r.changes), ["keypad:Ctrl+8"]);
  assert.deepEqual([...(r.changes["keypad:Ctrl+8"] as Uint8Array)], [...asciiBytes("run north")]);
});
