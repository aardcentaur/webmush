// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The calls that wait for the page: each request kind built from MUSHclient's
// arguments, each answer turned into what MUSHclient's function returns,
// cancel distinct from an empty string, a stop ending the script as stopped,
// and an error at once when there is no page to ask.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AskRequest } from "../../protocol/ask.ts";
import { bytes, text } from "./bytes.ts";
import { createNotepadRegistry, type NotepadBook } from "./functions/notepads.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const answered = (value: unknown) => ({ status: "answered" as const, value: value as never });
const cancelled = { status: "cancelled" as const };

test("msgbox: request, each button, dismissal and argument errors", async () => {
  const w = await testWorld();
  w.asker.answers.push(answered(bytes("yes")), cancelled, cancelled);
  assert.deepEqual(w.lua(null, `return utils.msgbox ("hi", "T", "yesno", "?", 2)`), ["yes"]);
  const r = w.asker.asked[0]!.request as Extract<AskRequest, { type: "msgbox" }>;
  assert.equal(text(r.message), "hi");
  assert.equal(r.buttons, "yesno");
  assert.equal(r.icon, "question");
  assert.equal(r.defaultButton, 2);
  assert.equal(r.utf8, false);
  assert.deepEqual(w.asker.asked[0]!.from, { plugin: null });
  assert.deepEqual(w.lua(null, `return utils.msgbox ("hi")`), ["ok"]);
  assert.deepEqual(w.lua(null, `return utils.msgbox ("hi", nil, "okcancel")`), ["cancel"]);
  for (const [call, message] of [
    [`utils.msgbox ("x", "t", "bad")`, "msgbox type unknown"],
    [`utils.msgbox ("x", "t", "ok", "z")`, "msgbox icon unknown"],
    [`utils.msgbox ("x", "t", "ok", "!", 4)`, "msgbox default button must be 1, 2 or 3"],
    [`utils.msgbox (string.rep ("x", 1001))`, "msgbox message too long (max 1000 characters)"],
  ]) {
    const out = w.lua(null, `local ok, e = pcall (function () ${call} end) return e`);
    assert.match(String(out[0]), new RegExp(message!.replace(/[()]/g, "\\$&")));
  }
});

test("inputbox and editbox: typed text, an empty answer, cancel, the extra table", async () => {
  const w = await testWorld();
  w.asker.answers.push(answered(bytes("typed")), answered(bytes("")), cancelled);
  assert.deepEqual(
    w.lua(
      null,
      `return utils.inputbox ("Name?", "Who", "def", "Courier", 12,
        { max_length = 5, read_only = true, ok_button = "Go", validate = function () end })`,
    ),
    ["typed"],
  );
  const r = w.asker.asked[0]!.request as Extract<AskRequest, { type: "inputbox" }>;
  assert.equal(text(r.default), "def");
  assert.equal(r.fontSize, 12);
  assert.equal(r.extra.maxLength, 5);
  assert.equal(r.extra.readOnly, true);
  assert.equal(text(r.extra.okLabel), "Go");
  assert.equal(r.validate, true);
  assert.deepEqual(w.lua(null, `return utils.editbox ("Text?")`), [""]);
  assert.equal(w.asker.asked[1]!.request.type, "editbox");
  assert.deepEqual(w.lua(null, `return utils.inputbox ("x") == nil`), [true]);
  const e = w.lua(
    null,
    `local ok, e = pcall (utils.inputbox, "x", "t", "", "", 9, { validate = 1 }) return e`,
  );
  assert.match(String(e[0]), /inputbox argument #6 value for 'validate' must be a function/);
});

test("listbox, choose and multilistbox return keys", async () => {
  const w = await testWorld();
  w.asker.answers.push(
    (r) => {
      const req = r as Extract<AskRequest, { type: "listbox" }>;
      const i = req.choices.findIndex((c) => text(c.value) === "Second");
      return answered(i);
    },
    answered(null),
    cancelled,
    (r) => {
      const req = r as Extract<AskRequest, { type: "multilistbox" }>;
      return answered({ kind: "table", array: [...req.defaults, req.defaults[0]], keyed: [] });
    },
  );
  assert.deepEqual(
    w.lua(null, `return utils.listbox ("m", "t", { a = "First", [7] = "Second" }, 7)`),
    [7],
  );
  const lb = w.asker.asked[0]!.request as Extract<AskRequest, { type: "listbox" }>;
  assert.equal(lb.choices[lb.default ?? -1]?.key, 7);
  assert.deepEqual(w.lua(null, `return utils.choose ("m", "t", { "x" }) == nil`), [true]);
  assert.deepEqual(w.lua(null, `return utils.choose ("m", "t", { "x" }) == nil`), [true]);
  const keys = w.lua(
    null,
    `local t = utils.multilistbox ("m", "t", { a = "A", b = "B", c = "C" }, { a = true, c = true })
     local out = {} for k in pairs (t) do out[#out + 1] = k end table.sort (out)
     return table.concat (out, ",")`,
  );
  assert.deepEqual(keys, ["a,c"]);
  const e = w.lua(null, `local ok, e = pcall (utils.listbox, "m", "t", "no") return e`);
  assert.match(String(e[0]), /must have table of choices as 3rd argument/);
  const e2 = w.lua(null, `local ok, e = pcall (utils.choose, "m", "t", { {} }) return e`);
  assert.match(String(e2[0]), /table must have string or number values/);
});

test("pickers, PickColour and GetClipboard", async () => {
  const w = await testWorld();
  w.asker.answers.push(
    answered(0x123456),
    cancelled,
    answered({
      kind: "table",
      array: [],
      keyed: [
        [bytes("name"), bytes("Dina")],
        [bytes("size"), 9],
      ],
    }),
    answered(bytes("C:\\MUSHclient\\a.txt")),
    answered(bytes("C:\\MUSHclient\\worlds\\")),
    answered(bytes("clip")),
    cancelled,
  );
  assert.deepEqual(w.lua(null, `return PickColour (-1)`), [0x123456]);
  assert.equal(
    (w.asker.asked[0]!.request as Extract<AskRequest, { type: "colour" }>).suggested,
    null,
  );
  assert.deepEqual(w.lua(null, `return PickColour (255)`), [-1]);
  assert.deepEqual(w.lua(null, `local f = utils.fontpicker ("Dina", 9) return f.name, f.size`), [
    "Dina",
    9,
  ]);
  assert.deepEqual(
    w.lua(null, `return utils.filepicker ("t", "a", "txt", { txt = "Text" }, true)`),
    ["C:\\MUSHclient\\a.txt"],
  );
  const f = w.asker.asked[3]!.request as Extract<AskRequest, { type: "file" }>;
  assert.equal(f.save, true);
  assert.equal(text(f.filters[0]!.suffix), "txt");
  assert.deepEqual(w.lua(null, `return utils.directorypicker ("t")`), ["C:\\MUSHclient\\worlds\\"]);
  assert.deepEqual(w.lua(null, `return GetClipboard ()`), ["clip"]);
  assert.deepEqual(w.lua(null, `return GetClipboard ()`), [""]);
});

test("a plugin's dialog says which plugin asks", async () => {
  const id = "cccccccccccccccccccccccc";
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Asker", id, script: "" }),
    },
    worldFile: "worlds\\w.mcl",
  });
  w.asker.answers.push(answered(bytes("ok")));
  w.lua(id, `utils.msgbox ("hello")`);
  assert.equal(w.asker.asked[0]!.from.plugin?.id, id);
  assert.equal(text(w.asker.asked[0]!.from.plugin!.name), "Asker");
});

test("a stop while waiting ends the script as stopped, even inside pcall; the next runs", async () => {
  const w = await testWorld();
  w.asker.answers.push({ status: "stopped" });
  const r = w.scripts.run(
    null,
    `pcall (utils.inputbox, "x") Note ("after the dialog") for i = 1, 1e7 do end`,
    "=t",
  );
  assert.equal(r.kind, "stopped");
  assert.ok(!w.lines().includes("after the dialog"));
  assert.deepEqual(w.lua(null, `return 1 + 1`), [2]);
});

test("a stop while waiting ends the run as stopped when the script catches it and finishes", async () => {
  const w = await testWorld();
  w.asker.answers.push({ status: "stopped" }, { status: "stopped" });
  const r = w.scripts.run(null, `local ok = pcall (utils.inputbox, "x") caught = ok`, "=t");
  assert.equal(r.kind, "stopped");
  const r2 = w.scripts.run(null, `pcall (utils.msgbox, "x") return 42`, "=t");
  assert.equal(r2.kind, "stopped");
  // the stop belongs to those runs only
  assert.deepEqual(w.lua(null, `return caught, 1 + 1`), [false, 2]);
});

const ASKING_PLUGIN = "aaaaaaaaaaaaaaaaaaaaaaaa";
const CALLED_PLUGIN = "bbbbbbbbbbbbbbbbbbbbbbbb";

test("stop and disable while waiting switches off the alias that started the run, even inside pcall", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({
        name: "Teapot",
        id: ASKING_PLUGIN,
        items: `<aliases><alias name="brew" match="brew" enabled="y" script="brew" sequence="100" /></aliases>`,
        script: `function brew () pcall (utils.inputbox, "How strong?") end`,
      }),
    },
    worldFile: "worlds\\w.mcl",
  });
  w.asker.answers.push(() => {
    // the page writes its choice into the stop signal before it answers
    w.scripts.host!.requestStop(true);
    return { status: "stopped" };
  });
  w.type("brew");
  assert.equal(w.asker.asked.length, 1);
  assert.equal(w.core.model.plugin(ASKING_PLUGIN)?.aliases.get("brew")?.fields.enabled, false);
  assert.ok(
    w.trace.some((l) => l.startsWith("notice stopped")),
    w.trace.join("|"),
  );
  assert.ok(
    w.trace.some((l) => l.startsWith("notice disabled")),
    w.trace.join("|"),
  );
});

test("a stop while another plugin's script waits ends the outermost run as stopped", async () => {
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["b.xml"] }),
      "worlds\\plugins\\b.xml": pluginXml({
        name: "Kettle",
        id: CALLED_PLUGIN,
        script: `function waits () pcall (utils.inputbox, "x") return "boiled" end`,
      }),
    },
    worldFile: "worlds\\w.mcl",
  });
  w.asker.answers.push({ status: "stopped" });
  const r = w.core.runAs(null, () =>
    w.scripts.run(
      null,
      `local ok, a, b = pcall (CallPlugin, "${CALLED_PLUGIN}", "waits")
       caught = tostring (ok) .. " " .. tostring (a) .. " " .. tostring (b)`,
      "=t",
    ),
  );
  assert.equal(r.kind, "stopped");
  // CallPlugin told its caller the called script was stopped, not what it returned
  const caught = String(w.lua(null, `return caught`)[0]);
  assert.match(caught, /^false .*stopped/);
});

/** A world with one changed notepad, never yet saved, that closing asks about. */
async function notepadWorld() {
  // Nothing here should be reached but the dialogs and the close.
  const unused = () => assert.fail("not expected");
  const closed: number[] = [];
  const book: NotepadBook = {
    find: () => 1,
    create: unused,
    append: unused,
    activate: unused,
    text: () => "",
    titles: () => ["pad"],
    place: unused,
    move: unused,
    colours: unused,
    font: unused,
    readOnly: unused,
    saveMethod: unused,
    saveQuestion: () => "pad",
    path: () => null,
    saveName: () => "pad",
    save: unused,
    close: (id) => void closed.push(id),
    flush: () => {},
  };
  const w = await testWorld({
    setup: { sessionRegistries: () => [createNotepadRegistry({ book, world: () => 1 })] },
  });
  return { w, closed };
}

test("a stop while a notepad's save dialog waits ends the run as stopped, even inside pcall", async () => {
  const { w } = await notepadWorld();
  w.asker.answers.push({ status: "stopped" });
  const r = w.scripts.run(null, `pcall (SaveNotepad, "pad", "", false)`, "=t");
  assert.equal(w.asker.asked.length, 1);
  assert.equal(r.kind, "stopped");
});

test("a stop pressed after a notepad's close question was answered shows no save dialog", async () => {
  const { w, closed } = await notepadWorld();
  w.asker.answers.push(
    () => {
      // the whole answer was already written when the player pressed stop
      w.scripts.host!.requestStop();
      return answered(bytes("yes"));
    },
    answered(bytes("pad.txt")),
  );
  const r = w.scripts.run(null, `pcall (CloseNotepad, "pad", true)`, "=t");
  assert.equal(w.asker.asked.length, 1);
  assert.equal(r.kind, "stopped");
  assert.deepEqual(closed, []);
});

test("a stop while filterpicker waits ends the run as stopped, even inside pcall", async () => {
  const w = await testWorld();
  w.asker.answers.push({ status: "stopped" });
  const r = w.scripts.run(null, `pcall (utils.filterpicker, { "a", "b" }, "Pick")`, "=t");
  assert.equal(w.asker.asked.length, 1);
  assert.equal(r.kind, "stopped");
});

test("a stop pressed after a dialog's answer was complete shows no second dialog", async () => {
  const w = await testWorld();
  w.asker.answers.push(
    () => {
      // the whole answer was already written when the player pressed stop
      w.scripts.host!.requestStop();
      return answered(bytes("ok"));
    },
    answered(bytes("ok")),
  );
  const r = w.scripts.run(null, `pcall (utils.msgbox, "one") pcall (utils.msgbox, "two")`, "=t");
  assert.equal(w.asker.asked.length, 1);
  assert.equal(r.kind, "stopped");
});

test("without a page to ask, each waiting function raises at once", async () => {
  const w = await testWorld({ asker: "none" });
  for (const call of [
    `utils.msgbox ("x")`,
    `utils.inputbox ("x")`,
    `utils.listbox ("x", "t", {})`,
    `PickColour (0)`,
    `GetClipboard ()`,
  ]) {
    const e = w.lua(null, `local ok, e = pcall (function () return ${call} end) return ok, e`);
    assert.equal(e[0], false);
    assert.match(String(e[1]), /cannot wait for the player/);
  }
});
