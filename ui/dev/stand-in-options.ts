// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's world options with their defaults and ranges, as its option
// tables give them (a flag is 0 to 1), for the stand-in worker to answer
// `getOptions` and `setOptions` as the engine does.

import type { ItemFields } from "../../protocol/requests.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const b = (text: string): Uint8Array => enc.encode(text);

/** Each numeric option: its name, default, least and greatest value. */
export const NUMERIC_OPTIONS: readonly (readonly [string, number, number, number])[] = [
  ["accept_chat_connections", 0, 0, 1],
  ["alternative_inverse", 0, 0, 1],
  ["alt_arrow_recalls_partial", 0, 0, 1],
  ["always_record_command_history", 0, 0, 1],
  ["arrows_change_history", 1, 0, 1],
  ["arrow_keys_wrap", 0, 0, 1],
  ["arrow_recalls_partial", 0, 0, 1],
  ["autosay_exclude_macros", 0, 0, 1],
  ["autosay_exclude_non_alpha", 0, 0, 1],
  ["auto_allow_files", 0, 0, 1],
  ["auto_allow_snooping", 0, 0, 1],
  ["auto_copy_to_clipboard_in_html", 0, 0, 1],
  ["auto_pause", 1, 0, 1],
  ["keep_pause_at_bottom", 0, 0, 1],
  ["auto_repeat", 0, 0, 1],
  ["auto_resize_command_window", 0, 0, 1],
  ["auto_resize_minimum_lines", 1, 1, 100],
  ["auto_resize_maximum_lines", 20, 1, 100],
  ["auto_wrap_window_width", 0, 0, 1],
  ["carriage_return_clears_line", 0, 0, 1],
  ["chat_foreground_colour", 255, 0, 16777215],
  ["chat_background_colour", 0, 0, 16777215],
  ["chat_max_lines_per_message", 0, 0, 10000],
  ["chat_max_bytes_per_message", 0, 0, 2147483647],
  ["chat_port", 4050, 0, 65535],
  ["confirm_before_replacing_typing", 1, 0, 1],
  ["confirm_on_paste", 1, 0, 1],
  ["confirm_on_send", 1, 0, 1],
  ["connect_method", 0, 0, 3],
  ["copy_selection_to_clipboard", 0, 0, 1],
  ["convert_ga_to_newline", 0, 0, 1],
  ["ctrl_n_goes_to_next_command", 0, 0, 1],
  ["ctrl_p_goes_to_previous_command", 0, 0, 1],
  ["ctrl_z_goes_to_end_of_buffer", 0, 0, 1],
  ["ctrl_backspace_deletes_last_word", 0, 0, 1],
  ["custom_16_is_default_colour", 0, 0, 1],
  ["default_trigger_send_to", 0, 0, 14],
  ["default_trigger_sequence", 100, 0, 10000],
  ["default_trigger_regexp", 0, 0, 1],
  ["default_trigger_expand_variables", 0, 0, 1],
  ["default_trigger_keep_evaluating", 0, 0, 1],
  ["default_trigger_ignore_case", 0, 0, 1],
  ["default_alias_send_to", 0, 0, 14],
  ["default_alias_sequence", 100, 0, 10000],
  ["default_alias_regexp", 0, 0, 1],
  ["default_alias_expand_variables", 0, 0, 1],
  ["default_alias_keep_evaluating", 0, 0, 1],
  ["default_alias_ignore_case", 0, 0, 1],
  ["default_timer_send_to", 0, 0, 14],
  ["detect_pueblo", 1, 0, 1],
  ["do_not_add_macros_to_command_history", 0, 0, 1],
  ["do_not_show_outstanding_lines", 0, 0, 1],
  ["do_not_translate_iac_to_iac_iac", 0, 0, 1],
  ["disable_compression", 0, 0, 1],
  ["display_my_input", 1, 0, 1],
  ["double_click_inserts", 0, 0, 1],
  ["double_click_sends", 0, 0, 1],
  ["echo_colour", 0, 0, 16],
  ["echo_hyperlink_in_output_window", 1, 0, 1],
  ["edit_script_with_notepad", 1, 0, 1],
  ["enable_aliases", 1, 0, 1],
  ["enable_auto_say", 0, 0, 1],
  ["enable_beeps", 1, 0, 1],
  ["enable_command_stack", 0, 0, 1],
  ["enable_scripts", 1, 0, 1],
  ["enable_spam_prevention", 0, 0, 1],
  ["enable_speed_walk", 0, 0, 1],
  ["enable_timers", 1, 0, 1],
  ["enable_triggers", 1, 0, 1],
  ["enable_trigger_sounds", 1, 0, 1],
  ["escape_deletes_input", 0, 0, 1],
  ["fade_output_buffer_after_seconds", 0, 0, 3600],
  ["fade_output_opacity_percent", 20, 0, 100],
  ["fade_output_seconds", 8, 1, 60],
  ["flash_taskbar_icon", 0, 0, 1],
  ["history_lines", 1000, 20, 5000],
  ["hyperlink_adds_to_command_history", 1, 0, 1],
  ["hyperlink_colour", 16744448, 0, 16777215],
  ["ignore_chat_colours", 0, 0, 1],
  ["ignore_mxp_colour_changes", 0, 0, 1],
  ["indent_paras", 1, 0, 1],
  ["input_background_colour", 16777215, 0, 16777215],
  ["input_font_height", 12, 1, 1000],
  ["input_font_italic", 0, 0, 1],
  ["input_font_weight", 0, 0, 1000],
  ["input_font_charset", 1, 0, 65536],
  ["input_text_colour", 0, 0, 16777215],
  ["keep_commands_on_same_line", 0, 0, 1],
  ["keypad_enable", 1, 0, 1],
  ["line_information", 1, 0, 1],
  ["line_spacing", 0, 0, 100],
  ["log_html", 0, 0, 1],
  ["log_input", 0, 0, 1],
  ["log_in_colour", 0, 0, 1],
  ["log_notes", 0, 0, 1],
  ["log_output", 1, 0, 1],
  ["log_raw", 0, 0, 1],
  ["log_script_errors", 0, 0, 1],
  ["lower_case_tab_completion", 0, 0, 1],
  ["map_failure_regexp", 0, 0, 1],
  ["max_output_lines", 5000, 200, 500000],
  ["mud_can_change_link_colour", 1, 0, 1],
  ["mud_can_remove_underline", 0, 0, 1],
  ["mud_can_change_options", 1, 0, 1],
  ["mxp_debug_level", 0, 0, 4],
  ["naws", 0, 0, 1],
  ["note_text_colour", 4, 0, 16777215],
  ["no_echo_off", 0, 0, 1],
  ["omit_date_from_save_files", 0, 0, 1],
  ["output_font_height", 12, 1, 1000],
  ["output_font_weight", 0, 0, 1000],
  ["output_font_charset", 1, 0, 65536],
  ["paste_commented_softcode", 0, 0, 1],
  ["paste_delay", 0, 0, 100000],
  ["paste_delay_per_lines", 1, 1, 100000],
  ["paste_echo", 0, 0, 1],
  ["play_sounds_in_background", 0, 0, 1],
  ["pixel_offset", 1, 0, 20],
  ["port", 4000, 1, 65535],
  ["proxy_port", 1080, 0, 65535],
  ["proxy_type", 0, 0, 2],
  ["re_evaluate_auto_say", 0, 0, 1],
  ["save_deleted_command", 0, 0, 1],
  ["save_world_automatically", 0, 0, 1],
  ["script_reload_option", 0, 0, 2],
  ["script_errors_to_output_window", 0, 0, 1],
  ["send_echo", 0, 0, 1],
  ["send_file_commented_softcode", 0, 0, 1],
  ["send_file_delay", 0, 0, 100000],
  ["send_file_delay_per_lines", 1, 1, 100000],
  ["send_keep_alives", 0, 0, 1],
  ["send_mxp_afk_response", 1, 0, 1],
  ["show_bold", 0, 0, 1],
  ["show_connect_disconnect", 1, 0, 1],
  ["show_italic", 1, 0, 1],
  ["show_underline", 1, 0, 1],
  ["spam_line_count", 20, 5, 500],
  ["speed_walk_delay", 0, 0, 30000],
  ["spell_check_on_send", 0, 0, 1],
  ["start_paused", 0, 0, 1],
  ["tab_completion_lines", 200, 1, 500000],
  ["tab_completion_space", 0, 0, 1],
  ["timestamp_input_text_colour", 128, 0, 16777215],
  ["timestamp_notes_text_colour", 16711680, 0, 16777215],
  ["timestamp_output_text_colour", 16777215, 0, 16777215],
  ["timestamp_input_back_colour", 0, 0, 16777215],
  ["timestamp_notes_back_colour", 0, 0, 16777215],
  ["timestamp_output_back_colour", 0, 0, 16777215],
  ["tool_tip_visible_time", 5000, 0, 120000],
  ["tool_tip_start_time", 400, 0, 120000],
  ["translate_backslash_sequences", 0, 0, 1],
  ["translate_german", 0, 0, 1],
  ["treeview_triggers", 1, 0, 1],
  ["treeview_aliases", 1, 0, 1],
  ["treeview_timers", 1, 0, 1],
  ["underline_hyperlinks", 1, 0, 1],
  ["unpause_on_send", 1, 0, 1],
  ["use_custom_link_colour", 1, 0, 1],
  ["use_default_aliases", 0, 0, 1],
  ["use_default_colours", 0, 0, 1],
  ["use_default_input_font", 0, 0, 1],
  ["use_default_macros", 0, 0, 1],
  ["use_default_output_font", 0, 0, 1],
  ["use_default_timers", 0, 0, 1],
  ["use_default_triggers", 0, 0, 1],
  ["use_mxp", 0, 0, 3],
  ["use_ssl", 0, 0, 1],
  ["utf_8", 0, 0, 1],
  ["validate_incoming_chat_calls", 0, 0, 1],
  ["warn_if_scripting_inactive", 1, 0, 1],
  ["wrap", 1, 0, 1],
  ["wrap_input", 0, 0, 1],
  ["wrap_column", 80, 20, 500],
  ["write_world_name_to_log", 1, 0, 1],
];

/** Each text option: its name, default, whether it may hold line breaks, and whether it is the command stack character. */
export const ALPHA_OPTIONS: readonly (readonly [string, string, boolean, boolean])[] = [
  ["auto_log_file_name", "", false, false],
  ["auto_say_override_prefix", "-", false, false],
  ["auto_say_string", "say ", false, false],
  ["beep_sound", "", false, false],
  ["chat_file_save_directory", "", false, false],
  ["chat_name", "", false, false],
  ["chat_message_prefix", "", false, false],
  ["command_stack_character", ";", false, true],
  ["connect_text", "", true, false],
  ["editor_window_name", "", false, false],
  ["filter_aliases", "", true, false],
  ["filter_timers", "", true, false],
  ["filter_triggers", "", true, false],
  ["filter_variables", "", true, false],
  ["id", "", false, false],
  ["input_font_name", "FixedSys", false, false],
  ["log_file_postamble", "", true, false],
  ["log_file_preamble", "", true, false],
  ["log_line_postamble_input", "", false, false],
  ["log_line_postamble_notes", "", false, false],
  ["log_line_postamble_output", "", false, false],
  ["log_line_preamble_input", "", false, false],
  ["log_line_preamble_notes", "", false, false],
  ["log_line_preamble_output", "", false, false],
  ["mapping_failure", "Alas, you cannot go that way.", false, false],
  ["name", "", false, false],
  ["new_activity_sound", "(No sound)", false, false],
  ["notes", "", true, false],
  ["on_mxp_close_tag", "", false, false],
  ["on_mxp_error", "", false, false],
  ["on_mxp_open_tag", "", false, false],
  ["on_mxp_set_variable", "", false, false],
  ["on_mxp_start", "", false, false],
  ["on_mxp_stop", "", false, false],
  ["on_world_close", "", false, false],
  ["on_world_save", "", false, false],
  ["on_world_connect", "", false, false],
  ["on_world_disconnect", "", false, false],
  ["on_world_get_focus", "", false, false],
  ["on_world_lose_focus", "", false, false],
  ["on_world_open", "", false, false],
  ["output_font_name", "FixedSys", false, false],
  ["password", "", false, false],
  ["paste_line_postamble", "", false, false],
  ["paste_line_preamble", "", false, false],
  ["paste_postamble", "", true, false],
  ["paste_preamble", "", true, false],
  ["player", "", false, false],
  ["proxy_server", "", false, false],
  ["proxy_username", "", false, false],
  ["proxy_password", "", false, false],
  ["recall_line_preamble", "", false, false],
  ["script_editor", "notepad", false, false],
  ["script_editor_argument", "%file", false, false],
  ["script_filename", "", false, false],
  ["script_language", "lua", false, false],
  ["script_prefix", "", false, false],
  ["send_to_world_file_postamble", "", true, false],
  ["send_to_world_file_preamble", "", true, false],
  ["send_to_world_line_postamble", "", false, false],
  ["send_to_world_line_preamble", "", false, false],
  ["site", "", false, false],
  ["spam_message", "look", false, false],
  ["speed_walk_filler", "", false, false],
  ["speed_walk_prefix", "#", false, false],
  ["tab_completion_defaults", "", true, false],
  ["terminal_identification", "mushclient", false, false],
  ["timestamp_input", "", false, false],
  ["timestamp_notes", "", false, false],
  ["timestamp_output", "", false, false],
];

/** MUSHclient's keypad key names, in its order. */
const KEYPAD_KEYS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "/", "*", "-", "+"];
const KEYPAD_NAMES = new Set(KEYPAD_KEYS.flatMap((k) => [k, `Ctrl+${k}`]));

/**
 * MUSHclient's defaults for every world option (the tables above), as
 * `getOptions` gives them: numbers, and text as bytes; the passwords left
 * out, as the engine leaves them out; and the 30 keypad strings.
 */
export function defaultOptions(name = ""): Record<string, Uint8Array | number> {
  const keys = KEYPAD_KEYS;
  const pad = ["look", "sw", "south", "se", "west", "WHO", "east", "nw", "north", "ne"].concat([
    "hide",
    "inventory",
    "score",
    "up",
    "down",
  ]);
  const out: Record<string, Uint8Array | number> = {};
  for (const [option, value] of NUMERIC_OPTIONS) out[option] = value;
  for (const [option, value] of ALPHA_OPTIONS) {
    if (!PASSWORDS.has(option)) out[option] = b(value);
  }
  out["name"] = b(name);
  keys.forEach((k, i) => {
    out[`keypad:${k}`] = b(pad[i] ?? "");
    out[`keypad:Ctrl+${k}`] = b("");
  });
  return out;
}

/** Options the page may neither read nor set, as the engine keeps them from it. */
export const PASSWORDS = new Set(["password", "proxy_password"]);
const NUMERIC = new Map(NUMERIC_OPTIONS.map(([n, , min, max]) => [n, { min, max }]));
const ALPHA = new Map(ALPHA_OPTIONS.map(([n, , multiline, stack]) => [n, { multiline, stack }]));

/**
 * The engine's checks on `setOptions`, in its words: every name and value
 * checked before anything changes. Returns the options to store (a
 * one-line option loses its line breaks, as MUSHclient's does), or why not.
 */
export function checkedOptions(
  options: ItemFields,
): { readonly ok: Record<string, Uint8Array | number> } | { readonly problem: string } {
  const out: Record<string, Uint8Array | number> = {};
  for (const [name, value] of Object.entries(options)) {
    if (name.startsWith("keypad:")) {
      const key = name.slice("keypad:".length);
      if (!KEYPAD_NAMES.has(key)) return { problem: `There is no keypad key ${key}.` };
      if (!(value instanceof Uint8Array)) return { problem: `${name} must be text.` };
      out[name] = value;
      continue;
    }
    if (PASSWORDS.has(name)) {
      return { problem: `WebMUSH keeps no password, so ${name} cannot be set.` };
    }
    const range = NUMERIC.get(name);
    const alpha = ALPHA.get(name);
    if (range !== undefined) {
      const n = typeof value === "boolean" ? (value ? 1 : 0) : value;
      if (typeof n !== "number" || !Number.isFinite(n)) {
        return { problem: `${name} must be a number.` };
      }
      if (n < range.min || n > range.max) {
        return { problem: `${name} must be from ${range.min} to ${range.max}.` };
      }
      out[name] = n;
    } else if (alpha !== undefined) {
      if (!(value instanceof Uint8Array)) return { problem: `${name} must be text.` };
      const text = dec.decode(value);
      // MUSHclient's command stack character: one printable character, not a space.
      if (alpha.stack && !/^[\x21-\x7e]$/.test(text)) {
        return {
          problem: "An option was refused: option out of range. The options before it were set.",
        };
      }
      out[name] = alpha.multiline ? value : b(text.replace(/[\r\n]/g, ""));
    } else {
      return { problem: `There is no option ${name}.` };
    }
  }
  return { ok: out };
}
