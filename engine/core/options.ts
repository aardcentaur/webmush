// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world options: every name in MUSHclient 5.07's two option tables
// (`OptionsTable` and `AlphaOptionsTable` in scriptingoptions.cpp), with its
// default, range and flags, and `GetOption` / `SetOption` /
// `GetAlphaOption` / `SetAlphaOption` as MUSHclient answers them. Options
// WebMUSH does nothing with are kept and returned all the same, so scripts and
// saved files see them.
//
// Values are kept as scripts read them: a boolean option reads 0 or 1; a
// custom-colour option (`echo_colour`) reads 0 for "same colour" and 1..16
// for a custom colour (MUSHclient stores one less and adds one when read).

import type {
  AlphaOptionSpec,
  ByteString,
  NumericOptionSpec,
  ResultCode,
  WorldOptions,
} from "../api/model.ts";
import { RESULT } from "./results.ts";
import { asciiLower, cTrim } from "./text.ts";

/** MUSHclient's `OPT_*` flags (doc.h) that change what scripts may do. */
export const OPTION_FLAG = {
  CUSTOM_COLOUR: 0x000001,
  RGB_COLOUR: 0x000002,
  DOUBLE: 0x000004,
  PLUGIN_CANNOT_READ: 0x100000,
  PLUGIN_CANNOT_WRITE: 0x200000,
  CANNOT_WRITE: 0x400000,
  // Text options.
  MULTILINE: 0x000001,
  KEEP_SPACES: 0x000002,
  PASSWORD: 0x000004,
  COMMAND_STACK: 0x000008,
  WORLD_ID: 0x000010,
} as const;

/** The numeric options, in MUSHclient's table order. A boolean is 0..1. */
export const NUMERIC_OPTIONS: readonly NumericOptionSpec[] = [
  { name: "accept_chat_connections", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "alternative_inverse", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "alt_arrow_recalls_partial", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "always_record_command_history", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "arrows_change_history", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "arrow_keys_wrap", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "arrow_recalls_partial", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "autosay_exclude_macros", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "autosay_exclude_non_alpha", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_allow_files", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_allow_snooping", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_copy_to_clipboard_in_html", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_pause", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "keep_pause_at_bottom", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_repeat", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_resize_command_window", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "auto_resize_minimum_lines", default: 1, min: 1, max: 100, flags: 0x0 },
  { name: "auto_resize_maximum_lines", default: 20, min: 1, max: 100, flags: 0x0 },
  { name: "auto_wrap_window_width", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "carriage_return_clears_line", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "chat_foreground_colour", default: 255, min: 0, max: 16777215, flags: 0x2 },
  { name: "chat_background_colour", default: 0, min: 0, max: 16777215, flags: 0x2 },
  { name: "chat_max_lines_per_message", default: 0, min: 0, max: 10000, flags: 0x0 },
  { name: "chat_max_bytes_per_message", default: 0, min: 0, max: 2147483647, flags: 0x0 },
  { name: "chat_port", default: 4050, min: 0, max: 65535, flags: 0x0 },
  { name: "confirm_before_replacing_typing", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "confirm_on_paste", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "confirm_on_send", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "connect_method", default: 0, min: 0, max: 3, flags: 0x0 },
  { name: "copy_selection_to_clipboard", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "convert_ga_to_newline", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "ctrl_n_goes_to_next_command", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "ctrl_p_goes_to_previous_command", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "ctrl_z_goes_to_end_of_buffer", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "ctrl_backspace_deletes_last_word", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "custom_16_is_default_colour", default: 0, min: 0, max: 1, flags: 0x100 },
  { name: "default_trigger_send_to", default: 0, min: 0, max: 14, flags: 0x0 },
  { name: "default_trigger_sequence", default: 100, min: 0, max: 10000, flags: 0x0 },
  { name: "default_trigger_regexp", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_trigger_expand_variables", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_trigger_keep_evaluating", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_trigger_ignore_case", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_alias_send_to", default: 0, min: 0, max: 14, flags: 0x0 },
  { name: "default_alias_sequence", default: 100, min: 0, max: 10000, flags: 0x0 },
  { name: "default_alias_regexp", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_alias_expand_variables", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_alias_keep_evaluating", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_alias_ignore_case", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "default_timer_send_to", default: 0, min: 0, max: 14, flags: 0x0 },
  { name: "detect_pueblo", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "do_not_add_macros_to_command_history", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "do_not_show_outstanding_lines", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "do_not_translate_iac_to_iac_iac", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "disable_compression", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "display_my_input", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "double_click_inserts", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "double_click_sends", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "echo_colour", default: 0, min: 0, max: 16, flags: 0x101 },
  { name: "echo_hyperlink_in_output_window", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "edit_script_with_notepad", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_aliases", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_auto_say", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "enable_beeps", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_command_stack", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "enable_scripts", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_spam_prevention", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "enable_speed_walk", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "enable_timers", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_triggers", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "enable_trigger_sounds", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "escape_deletes_input", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "fade_output_buffer_after_seconds", default: 0, min: 0, max: 3600, flags: 0x100 },
  { name: "fade_output_opacity_percent", default: 20, min: 0, max: 100, flags: 0x100 },
  { name: "fade_output_seconds", default: 8, min: 1, max: 60, flags: 0x100 },
  { name: "flash_taskbar_icon", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "history_lines", default: 1000, min: 20, max: 5000, flags: 0x0 },
  { name: "hyperlink_adds_to_command_history", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "hyperlink_colour", default: 16744448, min: 0, max: 16777215, flags: 0x102 },
  { name: "ignore_chat_colours", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "ignore_mxp_colour_changes", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "indent_paras", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "input_background_colour", default: 16777215, min: 0, max: 16777215, flags: 0x102 },
  { name: "input_font_height", default: 12, min: 1, max: 1000, flags: 0x300 },
  { name: "input_font_italic", default: 0, min: 0, max: 1, flags: 0x300 },
  { name: "input_font_weight", default: 0, min: 0, max: 1000, flags: 0x300 },
  { name: "input_font_charset", default: 1, min: 0, max: 65536, flags: 0x300 },
  { name: "input_text_colour", default: 0, min: 0, max: 16777215, flags: 0x102 },
  { name: "keep_commands_on_same_line", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "keypad_enable", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "line_information", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "line_spacing", default: 0, min: 0, max: 100, flags: 0x500 },
  { name: "log_html", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "log_input", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "log_in_colour", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "log_notes", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "log_output", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "log_raw", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "log_script_errors", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "lower_case_tab_completion", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "map_failure_regexp", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "max_output_lines", default: 5000, min: 200, max: 500000, flags: 0x800 },
  { name: "mud_can_change_link_colour", default: 1, min: 0, max: 1, flags: 0x800000 },
  { name: "mud_can_remove_underline", default: 0, min: 0, max: 1, flags: 0x800000 },
  { name: "mud_can_change_options", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "mxp_debug_level", default: 0, min: 0, max: 4, flags: 0x0 },
  { name: "naws", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "note_text_colour", default: 4, min: 0, max: 16777215, flags: 0x102 },
  { name: "no_echo_off", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "omit_date_from_save_files", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "output_font_height", default: 12, min: 1, max: 1000, flags: 0x500 },
  { name: "output_font_weight", default: 0, min: 0, max: 1000, flags: 0x500 },
  { name: "output_font_charset", default: 1, min: 0, max: 65536, flags: 0x500 },
  { name: "paste_commented_softcode", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "paste_delay", default: 0, min: 0, max: 100000, flags: 0x0 },
  { name: "paste_delay_per_lines", default: 1, min: 1, max: 100000, flags: 0x0 },
  { name: "paste_echo", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "play_sounds_in_background", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "pixel_offset", default: 1, min: 0, max: 20, flags: 0x1000100 },
  { name: "port", default: 4000, min: 1, max: 65535, flags: 0x200000 },
  { name: "proxy_port", default: 1080, min: 0, max: 65535, flags: 0x200000 },
  { name: "proxy_type", default: 0, min: 0, max: 2, flags: 0x200000 },
  { name: "re_evaluate_auto_say", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "save_deleted_command", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "save_world_automatically", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "script_reload_option", default: 0, min: 0, max: 2, flags: 0x0 },
  { name: "script_errors_to_output_window", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "send_echo", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "send_file_commented_softcode", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "send_file_delay", default: 0, min: 0, max: 100000, flags: 0x0 },
  { name: "send_file_delay_per_lines", default: 1, min: 1, max: 100000, flags: 0x0 },
  { name: "send_keep_alives", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "send_mxp_afk_response", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "show_bold", default: 0, min: 0, max: 1, flags: 0x500 },
  { name: "show_connect_disconnect", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "show_italic", default: 1, min: 0, max: 1, flags: 0x500 },
  { name: "show_underline", default: 1, min: 0, max: 1, flags: 0x500 },
  { name: "spam_line_count", default: 20, min: 5, max: 500, flags: 0x0 },
  { name: "speed_walk_delay", default: 0, min: 0, max: 30000, flags: 0x2000 },
  { name: "spell_check_on_send", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "start_paused", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "tab_completion_lines", default: 200, min: 1, max: 500000, flags: 0x0 },
  { name: "tab_completion_space", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "timestamp_input_text_colour", default: 128, min: 0, max: 16777215, flags: 0x102 },
  { name: "timestamp_notes_text_colour", default: 16711680, min: 0, max: 16777215, flags: 0x102 },
  { name: "timestamp_output_text_colour", default: 16777215, min: 0, max: 16777215, flags: 0x102 },
  { name: "timestamp_input_back_colour", default: 0, min: 0, max: 16777215, flags: 0x102 },
  { name: "timestamp_notes_back_colour", default: 0, min: 0, max: 16777215, flags: 0x102 },
  { name: "timestamp_output_back_colour", default: 0, min: 0, max: 16777215, flags: 0x102 },
  { name: "tool_tip_visible_time", default: 5000, min: 0, max: 120000, flags: 0x2000000 },
  { name: "tool_tip_start_time", default: 400, min: 0, max: 120000, flags: 0x4000000 },
  { name: "translate_backslash_sequences", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "translate_german", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "treeview_triggers", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "treeview_aliases", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "treeview_timers", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "underline_hyperlinks", default: 1, min: 0, max: 1, flags: 0x800000 },
  { name: "unpause_on_send", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "use_custom_link_colour", default: 1, min: 0, max: 1, flags: 0x800000 },
  { name: "use_default_aliases", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_colours", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_input_font", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_macros", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_output_font", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_timers", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_default_triggers", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "use_mxp", default: 0, min: 0, max: 3, flags: 0x4000 },
  { name: "use_ssl", default: 0, min: 0, max: 1, flags: 0x200000 },
  { name: "utf_8", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "validate_incoming_chat_calls", default: 0, min: 0, max: 1, flags: 0x0 },
  { name: "warn_if_scripting_inactive", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "wrap", default: 1, min: 0, max: 1, flags: 0x0 },
  { name: "wrap_input", default: 0, min: 0, max: 1, flags: 0x1000000 },
  { name: "wrap_column", default: 80, min: 20, max: 500, flags: 0x1001000 },
  { name: "write_world_name_to_log", default: 1, min: 0, max: 1, flags: 0x0 },
];

/** The text options, in MUSHclient's table order. */
export const ALPHA_OPTIONS: readonly AlphaOptionSpec[] = [
  { name: "auto_log_file_name", default: "", flags: 0x0 },
  { name: "auto_say_override_prefix", default: "-", flags: 0x0 },
  { name: "auto_say_string", default: "say ", flags: 0x2 },
  { name: "beep_sound", default: "", flags: 0x0 },
  { name: "chat_file_save_directory", default: "", flags: 0x0 },
  { name: "chat_name", default: "", flags: 0x0 },
  { name: "chat_message_prefix", default: "", flags: 0x2 },
  { name: "command_stack_character", default: ";", flags: 0x8 },
  { name: "connect_text", default: "", flags: 0x1 },
  { name: "editor_window_name", default: "", flags: 0x0 },
  { name: "filter_aliases", default: "", flags: 0x1 },
  { name: "filter_timers", default: "", flags: 0x1 },
  { name: "filter_triggers", default: "", flags: 0x1 },
  { name: "filter_variables", default: "", flags: 0x1 },
  { name: "id", default: "", flags: 0x10 },
  { name: "input_font_name", default: "FixedSys", flags: 0x300 },
  { name: "log_file_postamble", default: "", flags: 0x1 },
  { name: "log_file_preamble", default: "", flags: 0x1 },
  { name: "log_line_postamble_input", default: "", flags: 0x2 },
  { name: "log_line_postamble_notes", default: "", flags: 0x2 },
  { name: "log_line_postamble_output", default: "", flags: 0x2 },
  { name: "log_line_preamble_input", default: "", flags: 0x2 },
  { name: "log_line_preamble_notes", default: "", flags: 0x2 },
  { name: "log_line_preamble_output", default: "", flags: 0x2 },
  { name: "mapping_failure", default: "Alas, you cannot go that way.", flags: 0x2 },
  { name: "name", default: "", flags: 0x200000 },
  { name: "new_activity_sound", default: "(No sound)", flags: 0x0 },
  { name: "notes", default: "", flags: 0x1 },
  { name: "on_mxp_close_tag", default: "", flags: 0x0 },
  { name: "on_mxp_error", default: "", flags: 0x0 },
  { name: "on_mxp_open_tag", default: "", flags: 0x0 },
  { name: "on_mxp_set_variable", default: "", flags: 0x0 },
  { name: "on_mxp_start", default: "", flags: 0x0 },
  { name: "on_mxp_stop", default: "", flags: 0x0 },
  { name: "on_world_close", default: "", flags: 0x0 },
  { name: "on_world_save", default: "", flags: 0x0 },
  { name: "on_world_connect", default: "", flags: 0x0 },
  { name: "on_world_disconnect", default: "", flags: 0x0 },
  { name: "on_world_get_focus", default: "", flags: 0x0 },
  { name: "on_world_lose_focus", default: "", flags: 0x0 },
  { name: "on_world_open", default: "", flags: 0x0 },
  { name: "output_font_name", default: "FixedSys", flags: 0x400 },
  { name: "password", default: "", flags: 0x300004 },
  { name: "paste_line_postamble", default: "", flags: 0x2 },
  { name: "paste_line_preamble", default: "", flags: 0x2 },
  { name: "paste_postamble", default: "", flags: 0x1 },
  { name: "paste_preamble", default: "", flags: 0x1 },
  { name: "player", default: "", flags: 0x200000 },
  { name: "proxy_server", default: "", flags: 0x200000 },
  { name: "proxy_username", default: "", flags: 0x300000 },
  { name: "proxy_password", default: "", flags: 0x300004 },
  { name: "recall_line_preamble", default: "", flags: 0x2 },
  { name: "script_editor", default: "notepad", flags: 0x0 },
  { name: "script_editor_argument", default: "%file", flags: 0x0 },
  { name: "script_filename", default: "", flags: 0x0 },
  { name: "script_language", default: "lua", flags: 0x0 },
  { name: "script_prefix", default: "", flags: 0x0 },
  { name: "send_to_world_file_postamble", default: "", flags: 0x1 },
  { name: "send_to_world_file_preamble", default: "", flags: 0x1 },
  { name: "send_to_world_line_postamble", default: "", flags: 0x0 },
  { name: "send_to_world_line_preamble", default: "", flags: 0x0 },
  { name: "site", default: "", flags: 0x200000 },
  { name: "spam_message", default: "look", flags: 0x0 },
  { name: "speed_walk_filler", default: "", flags: 0x2 },
  { name: "speed_walk_prefix", default: "#", flags: 0x2 },
  { name: "tab_completion_defaults", default: "", flags: 0x1 },
  { name: "terminal_identification", default: "mushclient", flags: 0x0 },
  { name: "timestamp_input", default: "", flags: 0x102 },
  { name: "timestamp_notes", default: "", flags: 0x102 },
  { name: "timestamp_output", default: "", flags: 0x102 },
];

function findName<T extends { readonly name: string }>(table: readonly T[], name: string): number {
  // MUSHclient lower-cases and trims the name before looking it up.
  const wanted = cTrim(asciiLower(name));
  return table.findIndex((spec) => spec.name === wanted);
}

/** Whether `c` is a printable, non-space byte (C's `isprint` and not `isspace`). */
function isPrintableNonSpace(c: number): boolean {
  return c > 0x20 && c < 0x7f;
}

/**
 * The world's options. `password` and `proxy_password` are never held: they
 * read as empty and a value set is dropped, because WebMUSH keeps no
 * passwords. Everything else is kept as set.
 */
export class WorldOptionsStore implements WorldOptions {
  readonly numericSpecs = NUMERIC_OPTIONS;
  readonly alphaSpecs = ALPHA_OPTIONS;
  readonly #numbers: number[];
  readonly #alphas: ByteString[];
  #loaded: { numbers: number[]; alphas: ByteString[] } | null = null;
  /** Called with the option's name after a value is stored (the core passes some on to the decoder). */
  onChange: ((name: string) => void) | null = null;

  constructor(worldId: string) {
    this.#numbers = NUMERIC_OPTIONS.map((spec) => spec.default);
    this.#alphas = ALPHA_OPTIONS.map((spec) => spec.default);
    const id = findName(ALPHA_OPTIONS, "id");
    this.#alphas[id] = worldId;
  }

  getNumber(name: string, asPlugin = false): number | null {
    const i = findName(NUMERIC_OPTIONS, name);
    const spec = NUMERIC_OPTIONS[i];
    if (spec === undefined) return null;
    if (asPlugin && (spec.flags & OPTION_FLAG.PLUGIN_CANNOT_READ) !== 0) return null;
    const value = this.#numbers[i] ?? spec.default;
    // Booleans always read as 0 or 1.
    if (spec.min === 0 && spec.max === 1 && (spec.flags & OPTION_FLAG.CUSTOM_COLOUR) === 0) {
      return value !== 0 ? 1 : 0;
    }
    return value;
  }

  setNumber(name: string, value: number, asPlugin = false): ResultCode {
    const i = findName(NUMERIC_OPTIONS, name);
    const spec = NUMERIC_OPTIONS[i];
    if (spec === undefined) return RESULT.UNKNOWN_OPTION;
    if (asPlugin && (spec.flags & OPTION_FLAG.PLUGIN_CANNOT_WRITE) !== 0) {
      return RESULT.PLUGIN_CANNOT_SET_OPTION;
    }
    if (!(value >= spec.min && value <= spec.max)) return RESULT.OPTION_OUT_OF_RANGE;
    this.#numbers[i] = (spec.flags & OPTION_FLAG.DOUBLE) !== 0 ? value : Math.trunc(value);
    this.onChange?.(spec.name);
    return RESULT.OK;
  }

  /**
   * Stores a numeric option's value without its range check, for the few
   * world functions that write MUSHclient's member directly
   * (`SetSpeedWalkDelay`). False for an unknown name.
   */
  setUnchecked(name: string, value: number): boolean {
    const i = findName(NUMERIC_OPTIONS, name);
    const spec = NUMERIC_OPTIONS[i];
    if (spec === undefined) return false;
    this.#numbers[i] = value;
    this.onChange?.(spec.name);
    return true;
  }

  /**
   * The values now, kept as the "loaded" values (`m_NumericConfiguration`
   * and `m_AlphaConfiguration` after loading the world file).
   */
  keepLoaded(): void {
    this.#loaded = { numbers: [...this.#numbers], alphas: [...this.#alphas] };
  }

  /**
   * `GetLoadedValue`, `GetDefaultValue`, `GetCurrentValue`: a numeric
   * option as a number, a text option as text; null for an unknown name or
   * one a plugin may not read. The loaded value of a world never loaded is
   * the default.
   */
  valueOf(
    name: string,
    which: "loaded" | "default" | "current",
    asPlugin = false,
  ): number | ByteString | null {
    const n = findName(NUMERIC_OPTIONS, name);
    const nspec = NUMERIC_OPTIONS[n];
    if (nspec !== undefined) {
      if (asPlugin && (nspec.flags & OPTION_FLAG.PLUGIN_CANNOT_READ) !== 0) return null;
      if (which === "current") return this.getNumber(nspec.name);
      if (which === "default") return nspec.default;
      return this.#loaded?.numbers[n] ?? nspec.default;
    }
    const a = findName(ALPHA_OPTIONS, name);
    const aspec = ALPHA_OPTIONS[a];
    if (aspec === undefined) return null;
    if (asPlugin && (aspec.flags & OPTION_FLAG.PLUGIN_CANNOT_READ) !== 0) return null;
    if (which === "current") return this.getAlpha(aspec.name);
    if (which === "default") return aspec.default;
    if ((aspec.flags & OPTION_FLAG.PASSWORD) !== 0) return "";
    return this.#loaded?.alphas[a] ?? aspec.default;
  }

  getAlpha(name: string, asPlugin = false): ByteString | null {
    const i = findName(ALPHA_OPTIONS, name);
    const spec = ALPHA_OPTIONS[i];
    if (spec === undefined) return null;
    if (asPlugin && (spec.flags & OPTION_FLAG.PLUGIN_CANNOT_READ) !== 0) return null;
    if ((spec.flags & OPTION_FLAG.PASSWORD) !== 0) return "";
    return this.#alphas[i] ?? spec.default;
  }

  setAlpha(name: string, value: ByteString, asPlugin = false): ResultCode {
    const i = findName(ALPHA_OPTIONS, name);
    const spec = ALPHA_OPTIONS[i];
    if (spec === undefined) return RESULT.UNKNOWN_OPTION;
    if (asPlugin && (spec.flags & OPTION_FLAG.PLUGIN_CANNOT_WRITE) !== 0) {
      return RESULT.PLUGIN_CANNOT_SET_OPTION;
    }
    let text = value;
    if ((spec.flags & OPTION_FLAG.COMMAND_STACK) !== 0) {
      // One printable, non-space character; anything else also switches
      // command stacking off (SetAlphaOptionItem).
      if (text.length > 1) return RESULT.OPTION_OUT_OF_RANGE;
      if (text.length === 0 || !isPrintableNonSpace(text.charCodeAt(0))) {
        this.setNumber("enable_command_stack", 0);
        return RESULT.OPTION_OUT_OF_RANGE;
      }
    }
    if ((spec.flags & OPTION_FLAG.WORLD_ID) !== 0) {
      if (text.length !== 0 && text.length !== 24) return RESULT.OPTION_OUT_OF_RANGE;
      if (!/^[0-9a-fA-F]*$/.test(text)) return RESULT.OPTION_OUT_OF_RANGE;
      text = text.toLowerCase();
    }
    if ((spec.flags & OPTION_FLAG.MULTILINE) === 0) text = text.replace(/[\r\n]/g, "");
    // A password is accepted and dropped: WebMUSH keeps none.
    if ((spec.flags & OPTION_FLAG.PASSWORD) !== 0) return RESULT.OK;
    this.#alphas[i] = text;
    this.onChange?.(spec.name);
    return RESULT.OK;
  }

  /** The numeric option by name, for the core's own reads (no plugin rules). */
  num(name: string): number {
    return this.getNumber(name) ?? 0;
  }

  /** The text option by name, for the core's own reads. */
  text(name: string): ByteString {
    return this.getAlpha(name) ?? "";
  }

  /** Whether a numeric (boolean) option is on. */
  on(name: string): boolean {
    return this.num(name) !== 0;
  }
}
