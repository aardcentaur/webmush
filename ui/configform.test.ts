// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The shared configuration form without the DOM: the layout of group boxes
// and lines, what each field shows (live, disabled with its reason, or an
// error line), the unsaved edits kept, marked, saved and discarded, the
// Logging question, the sub-dialogs' fields, and the switches saved at once.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigField } from "./configfields.ts";
import {
  closeQuestion,
  CommitQueue,
  commitsOn,
  ConfigEdits,
  fieldCommit,
  FieldDrafts,
  fieldSavedWords,
  type FormBlock,
  formLayout,
  pageEdited,
  pageWarning,
  savedWords,
  savePlan,
  showField,
  switchChange,
  switchWords,
} from "./configform.ts";
import {
  CONFIG_PAGES,
  configPage,
  ITEM_PAGE_SWITCHES,
  pageFields,
  STANDARD_HTML_POSTAMBLE,
  STANDARD_HTML_PREAMBLE,
  valueGetter,
} from "./configpages.ts";
import { defaultOptions } from "./dev/stand-in-options.ts";

const ENGINE = defaultOptions("Here");

/** The layout as text: groups by name, each line its fields' keys. */
function sketch(blocks: readonly FormBlock[], depth = 0): string[] {
  const pad = "  ".repeat(depth);
  return blocks.flatMap((b) =>
    b.kind === "row"
      ? [`${pad}${b.fields.map((f) => f.key).join(" + ")}`]
      : [`${pad}[${b.name}]`, ...sketch(b.blocks, depth + 1)],
  );
}

function show(pageId: Parameters<typeof configPage>[0], key: string, edits = {}, engine = ENGINE) {
  const page = configPage(pageId);
  const fields = pageFields(page);
  const f = fields.find((x) => x.key === key)!;
  return showField(f, engine, edits, "utf-8", valueGetter(fields, engine, edits, "utf-8"));
}

test("layout: group boxes where MUSHclient's page has them, nested, with shared lines", () => {
  const commands = configPage("commands");
  assert.deepEqual(sketch(formLayout(commands.fields, commands.groupParents)), [
    "[Output Window]",
    "  display_my_input + echo_colour",
    "[Speed Walking]",
    "  enable_speed_walk + speed_walk_prefix",
    "  speed_walk_filler + speed_walk_delay",
    "[Command Stacking]",
    "  enable_command_stack + command_stack_character",
    "[Command Window]",
    "  [Command Colours]",
    "    input_text_colour + input_background_colour",
    "  [Font]",
    "    input_font_name",
    "    use_default_input_font",
    "[Spam prevention]",
    "  enable_spam_prevention",
    "  spam_line_count",
    "  spam_message",
    "auto_repeat",
    "lower_case_tab_completion",
    "translate_german",
    "spell_check_on_send",
    "translate_backslash_sequences",
    "keep_commands_on_same_line",
    "no_echo_off",
    "[Command History]",
    "  history_lines",
  ]);
  const output = configPage("output");
  const lines = sketch(formLayout(output.fields, output.groupParents));
  assert.ok(lines.includes("  wrap + wrap_column"));
  assert.ok(lines.includes("copy_selection_to_clipboard + auto_copy_to_clipboard_in_html"));
  // Every field of every page is laid out exactly once.
  for (const page of CONFIG_PAGES) {
    const keys = sketch(formLayout(page.fields, page.groupParents))
      .filter((l) => !l.trim().startsWith("["))
      .flatMap((l) => l.trim().split(" + "));
    assert.deepEqual(keys.sort(), page.fields.map((f) => f.key).sort(), page.id);
  }
});

test("a live field shows the engine's value, then the player's edit", () => {
  const s = show("output", "wrap_column");
  assert.ok(s.kind === "control");
  assert.deepEqual([s.value, s.disabled, s.edited], ["80", false, false]);
  const e = show("output", "wrap_column", { wrap_column: "100" });
  assert.ok(e.kind === "control" && e.value === "100" && e.edited);
  const same = show("output", "wrap_column", { wrap_column: "80" });
  assert.ok(same.kind === "control" && !same.edited, "an edit back to the engine's value");
});

test("stored and fixed fields are disabled; their edits are never shown", () => {
  const stored = show("output", "line_information", { line_information: false });
  assert.ok(stored.kind === "control");
  assert.equal(stored.disabled, true);
  assert.equal(stored.value, true, "the engine's value, not an edit");
  const site = show("general", "site");
  assert.ok(site.kind === "control" && site.disabled);
  const password = show("connecting", "password");
  assert.ok(password.kind === "control" && password.value === "" && password.disabled);
  const method = show("connecting", "connect_method", {}, { ...ENGINE, connect_method: 2 });
  assert.ok(method.kind === "control" && method.value === 2 && method.disabled, "world's own");
  const language = show("scripts", "script_language");
  assert.ok(language.kind === "control" && language.value === "lua" && language.disabled);
});

test("a control waiting on a flag is disabled until the flag is ticked, in the form", () => {
  const off = show("logging", "log_in_colour", { log_html: false });
  assert.ok(off.kind === "control" && off.disabled);
  const on = show("logging", "log_in_colour", { log_html: true });
  assert.ok(on.kind === "control" && !on.disabled);
});

test("an option the engine did not give is an error line with readField's sentence", () => {
  const { wrap_column: _, ...lacking } = ENGINE;
  const s = show("output", "wrap_column", {}, lacking);
  assert.deepEqual(
    s.kind === "error" && s.problem,
    "Wrap column: the engine did not give the option wrap_column.",
  );
  const { port: __, ...noPort } = ENGINE;
  const p = show("general", "port", {}, noPort);
  assert.ok(p.kind === "error" && /option port/.test(p.problem), "a fixed field too");
});

test("unsaved edits: kept per page, marked while they differ, cleared when saved or discarded", () => {
  const edits = new ConfigEdits();
  const output = configPage("output");
  const logging = configPage("logging");
  assert.equal(pageEdited(output, ENGINE, edits.of("output"), "utf-8"), false);
  edits.set("output", "wrap_column", "100");
  edits.set("logging", "log_html", true);
  assert.equal(pageEdited(output, ENGINE, edits.of("output"), "utf-8"), true);
  assert.equal(pageEdited(logging, ENGINE, edits.of("logging"), "utf-8"), true);
  // Back to the engine's value: kept, but no longer a change.
  edits.set("output", "wrap_column", "80");
  assert.equal(pageEdited(output, ENGINE, edits.of("output"), "utf-8"), false);
  // A value that cannot be sent still counts as unsaved.
  edits.set("output", "wrap_column", "5");
  assert.equal(pageEdited(output, ENGINE, edits.of("output"), "utf-8"), true);
  // A change the engine now holds (after a reload) no longer counts.
  assert.equal(
    pageEdited(logging, { ...ENGINE, log_html: 1 }, edits.of("logging"), "utf-8"),
    false,
  );
  edits.clear("output");
  assert.deepEqual(edits.of("output"), {});
  assert.deepEqual(edits.of("logging"), { log_html: true });
  edits.clearAll();
  assert.deepEqual(edits.of("logging"), {});
});

test("Save: refused with the plain sentence, nothing, or only what changed", () => {
  const output = configPage("output");
  assert.deepEqual(savePlan(output, ENGINE, {}, "utf-8"), { kind: "nothing" });
  assert.deepEqual(savePlan(output, ENGINE, { wrap_column: "19" }, "utf-8"), {
    kind: "refused",
    problem: "Wrap column: give a whole number from 20 to 500.",
  });
  assert.deepEqual(savePlan(output, ENGINE, { wrap_column: "120", wrap: true }, "utf-8"), {
    kind: "send",
    changes: { wrap_column: 120 },
  });
  const commands = configPage("commands");
  assert.deepEqual(
    savePlan(commands, ENGINE, { enable_speed_walk: true, speed_walk_prefix: "" }, "utf-8"),
    {
      kind: "refused",
      problem: "You must supply a speed-walk prefix.",
    },
  );
  // A dialog's fields are saved with its page.
  const plan = savePlan(
    commands,
    ENGINE,
    { tab_completion_lines: "300", arrow_keys_wrap: true },
    "utf-8",
  );
  assert.deepEqual(plan, {
    kind: "send",
    changes: { tab_completion_lines: 300, arrow_keys_wrap: 1 },
  });
});

test("Logging's warning is a standing line while no output is logged", () => {
  const logging = configPage("logging");
  assert.equal(pageWarning(logging, ENGINE, "utf-8"), null);
  assert.equal(
    pageWarning(logging, { ...ENGINE, log_output: 0 }, "utf-8"),
    "You are not logging output from the MUD - is this intentional?",
  );
  assert.equal(pageWarning(logging, { ...ENGINE, log_output: 0, log_raw: 1 }, "utf-8"), null);
  assert.equal(pageWarning(configPage("output"), ENGINE, "utf-8"), null);
});

test("Standard HTML preamble/postamble fills both fields and saves them in one send", () => {
  const logging = configPage("logging");
  const action = logging.actions?.[0];
  assert.ok(action !== undefined && action.label === "Standard HTML preamble/postamble");
  const c = fieldCommit(logging, action.fills, ENGINE, "utf-8");
  assert.ok(c.kind === "send");
  assert.deepEqual(Object.keys(c.changes).sort(), ["log_file_postamble", "log_file_preamble"]);
  const edits = new ConfigEdits();
  edits.fill("logging", action.fills);
  assert.deepEqual(edits.of("logging"), {
    log_file_preamble: STANDARD_HTML_PREAMBLE,
    log_file_postamble: STANDARD_HTML_POSTAMBLE,
  });
});

test("the sub-dialogs: their fields, saved as each is finished with like the page's own", () => {
  const commands = configPage("commands");
  const [tab, keyboard] = commands.dialogs ?? [];
  assert.equal(tab?.button, "Tab Completion...");
  assert.deepEqual(
    tab?.fields.map((f) => f.key),
    ["tab_completion_defaults", "tab_completion_lines", "tab_completion_space"],
  );
  assert.equal(keyboard?.button, "Keyboard preferences...");
  assert.deepEqual(
    keyboard?.fields.map((f: ConfigField) => [f.key, f.state]),
    [
      ["double_click_inserts", "stored"],
      ["double_click_sends", "stored"],
      ["escape_deletes_input", "live"],
      ["save_deleted_command", "live"],
      ["confirm_before_replacing_typing", "live"],
      ["arrow_keys_wrap", "live"],
      ["arrows_change_history", "live"],
      ["arrow_recalls_partial", "live"],
      ["alt_arrow_recalls_partial", "live"],
      ["ctrl_z_goes_to_end_of_buffer", "stored"],
      ["ctrl_p_goes_to_previous_command", "stored"],
      ["ctrl_n_goes_to_next_command", "stored"],
    ],
  );
  const commands_ = configPage("commands");
  assert.deepEqual(fieldCommit(commands_, { arrow_keys_wrap: true }, ENGINE, "utf-8"), {
    kind: "send",
    changes: { arrow_keys_wrap: 1 },
  });
  assert.deepEqual(fieldCommit(commands_, { tab_completion_lines: "0" }, ENGINE, "utf-8"), {
    kind: "invalid",
    problem: "Lines To Check: give a whole number from 1 to 500000.",
  });
  // The page that waits for its button keeps edits; a snapshot puts them back.
  const edits = new ConfigEdits();
  edits.set("commands", "auto_repeat", true);
  const before = edits.snapshot("commands");
  edits.set("commands", "arrow_keys_wrap", true);
  edits.restore("commands", before);
  assert.deepEqual(edits.of("commands"), { auto_repeat: true });
  edits.restore("commands", {});
  assert.deepEqual(edits.of("commands"), {});
});

test("the item lists' switches and the keypad switch are sent at once, only when changed", () => {
  const [triggers, sounds, override] = ITEM_PAGE_SWITCHES.trigger;
  assert.deepEqual(switchChange(triggers!, false, ENGINE, "utf-8"), { enable_triggers: 0 });
  assert.deepEqual(switchChange(triggers!, true, ENGINE, "utf-8"), {});
  assert.deepEqual(switchChange(sounds!, false, ENGINE, "utf-8"), { enable_trigger_sounds: 0 });
  assert.deepEqual(switchChange(override!, true, ENGINE, "utf-8"), {}, "a stored switch");
  const s = showField(override!, ENGINE, {}, "utf-8", () => undefined);
  assert.ok(s.kind === "control" && s.disabled);
  // Saved: the tick shows it, so nothing is said.
  assert.equal(switchWords(triggers!, false, { problem: null, saved: true }), null);
  assert.equal(switchWords(triggers!, true, { problem: "no", saved: false })?.ok, false);
  assert.deepEqual(switchWords(triggers!, false, { problem: null, saved: false }), {
    text: "Enable Triggers unticked, but the world could not be saved (see the notices).",
    ok: false,
  });
});

test("words: the outcome of a save and the question before closing", () => {
  assert.deepEqual(savedWords({ problem: "wrap_column must be from 20 to 500.", saved: false }), {
    text: "Not changed: wrap_column must be from 20 to 500.",
    ok: false,
  });
  assert.equal(savedWords({ problem: null, saved: true }), null);
  assert.equal(savedWords({ problem: null, saved: false })?.ok, false);
  assert.equal(
    closeQuestion(["Output"]),
    "Output has changes that are not saved. Save them before closing?",
  );
  assert.equal(
    closeQuestion(["Output", "Logging", "Commands"]),
    "Output, Logging and Commands have changes that are not saved. Save them before closing?",
  );
});

test("when each kind sends: at once for flags, choices, colours and fonts; on finishing for the rest", () => {
  const kinds = new Map<string, string>();
  for (const page of CONFIG_PAGES) {
    for (const f of pageFields(page)) kinds.set(f.kind, commitsOn(f));
  }
  assert.deepEqual(Object.fromEntries([...kinds].sort()), {
    choice: "change",
    colour: "change",
    flag: "change",
    font: "change",
    multiline: "finish",
    number: "finish",
    text: "finish",
  });
});

test("a field's commit: only its change, an invalid value refused, nothing when unchanged", () => {
  const output = configPage("output");
  assert.deepEqual(fieldCommit(output, { wrap_column: "100" }, ENGINE, "utf-8"), {
    kind: "send",
    changes: { wrap_column: 100 },
  });
  assert.deepEqual(fieldCommit(output, { wrap_column: "80" }, ENGINE, "utf-8"), {
    kind: "nothing",
  });
  assert.deepEqual(fieldCommit(output, { wrap_column: "lots" }, ENGINE, "utf-8"), {
    kind: "invalid",
    problem: "Wrap column: give a whole number from 20 to 500.",
  });
  assert.deepEqual(fieldCommit(configPage("general"), { name: "  " }, ENGINE, "utf-8"), {
    kind: "invalid",
    problem: "Your world name cannot be blank.",
  });
  const font = fieldCommit(
    output,
    {
      output_font_name: {
        name: "Courier New",
        height: "10",
        weight: "400",
        italic: false,
        charset: "1",
      },
    },
    ENGINE,
    "utf-8",
  );
  assert.ok(font.kind === "send");
  assert.deepEqual(Object.keys(font.changes).sort(), [
    "output_font_height",
    "output_font_name",
    "output_font_weight",
  ]);
});

test("rules on two fields: checked whichever is sent, refused beside the one edited", () => {
  const commands = configPage("commands");
  const noPrefix = { ...ENGINE, speed_walk_prefix: new Uint8Array(0) };
  assert.deepEqual(fieldCommit(commands, { enable_speed_walk: true }, noPrefix, "utf-8"), {
    kind: "invalid",
    problem: "You must supply a speed-walk prefix.",
  });
  const walking = { ...ENGINE, enable_speed_walk: 1 };
  assert.deepEqual(fieldCommit(commands, { speed_walk_prefix: "" }, walking, "utf-8"), {
    kind: "invalid",
    problem: "You must supply a speed-walk prefix.",
  });
  const stacking = { ...ENGINE, enable_command_stack: 1 };
  assert.deepEqual(fieldCommit(commands, { command_stack_character: " " }, stacking, "utf-8"), {
    kind: "invalid",
    problem: "The command stack character is invalid.",
  });
  const autosay = configPage("autosay");
  assert.deepEqual(
    fieldCommit(
      autosay,
      { enable_auto_say: true },
      {
        ...ENGINE,
        auto_say_string: new Uint8Array(0),
      },
      "utf-8",
    ),
    { kind: "invalid", problem: 'Your "auto say" string cannot be blank' },
  );
  // A world already breaking a rule still takes edits to other fields.
  const broken = { ...walking, speed_walk_prefix: new Uint8Array(0) };
  assert.deepEqual(fieldCommit(commands, { auto_repeat: true }, broken, "utf-8"), {
    kind: "send",
    changes: { auto_repeat: 1 },
  });
});

test("drafts: typed values kept over a fresh read, an invalid one with its sentence, Escape drops it", () => {
  const drafts = new FieldDrafts();
  drafts.typed("output", "wrap_column", "12");
  // A re-read of the engine's options does not overwrite the field being edited.
  const reread = { ...ENGINE, wrap_column: 90 };
  const edits = drafts.of("output", ["wrap_column", "wrap"]);
  assert.deepEqual(edits, { wrap_column: "12" });
  const s = show("output", "wrap_column", edits, reread);
  assert.ok(s.kind === "control" && s.value === "12");
  drafts.invalid("output", "wrap_column", "12", "Wrap column: give a whole number from 20 to 500.");
  assert.match(drafts.problem("output", "wrap_column") ?? "", /from 20 to 500/);
  drafts.typed("output", "wrap_column", "120");
  assert.ok(
    drafts.problem("output", "wrap_column") !== null,
    "the sentence stays until sent again",
  );
  // Escape (or a save, or the engine's refusal) puts the engine's value back.
  drafts.drop("output", "wrap_column");
  assert.equal(drafts.has("output", "wrap_column"), false);
  const back = show("output", "wrap_column", drafts.of("output", ["wrap_column"]), reread);
  assert.ok(back.kind === "control" && back.value === "90");
});

test("sends go in order: the second waits for the first's answer, even after a failure", async () => {
  const queue = new CommitQueue();
  const log: string[] = [];
  let release = (): void => {};
  const first = queue.run(
    () =>
      new Promise<void>((resolve) => {
        log.push("first sent");
        release = () => {
          log.push("first answered");
          resolve();
        };
      }),
  );
  const failing = queue.run(() => {
    log.push("second sent");
    return Promise.reject(new Error("refused"));
  });
  const third = queue.run(() => {
    log.push("third sent");
    return Promise.resolve(3);
  });
  await Promise.resolve();
  assert.deepEqual(log, ["first sent"]);
  release();
  await first;
  await assert.rejects(failing);
  assert.equal(await third, 3);
  assert.deepEqual(log, ["first sent", "first answered", "second sent", "third sent"]);
});

test("the live region says nothing after a field's save, and the engine's refusal in its words", () => {
  const f = pageFields(configPage("output")).find((x) => x.key === "wrap_column")!;
  // Saved: the field shows the new value, so nothing is said.
  assert.equal(fieldSavedWords(f, { problem: null, saved: true }), null);
  assert.deepEqual(
    fieldSavedWords(f, { problem: "wrap_column must be from 20 to 500.", saved: false }),
    {
      text: "Not changed: wrap_column must be from 20 to 500.",
      ok: false,
    },
  );
});
