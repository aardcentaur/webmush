// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The item lists without the DOM: rows with MUSHclient's columns, sorting
// and filtering, and the requests that read and change items, played
// against the stand-in worker's store of items (which keeps the engine's
// rules the page relies on).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ReplyMessage } from "../protocol/requests.ts";
import { StandInItems } from "./dev/stand-in-items.ts";
import { editorValues, itemChanges } from "./items.ts";
import {
  DEFAULT_VIEW,
  deleteItemQuestion,
  groupsOf,
  itemRow,
  loadRows,
  NO_GROUP,
  removeItem,
  sortBy,
  storeItem,
  switchItem,
  timeText,
  visibleRows,
} from "./itemlists.ts";
import { RequestClient } from "./requests.ts";
import { asciiBytes } from "./text.ts";

const t = asciiBytes;

/** A request client answered by the stand-in's items; saving the world answers `saveOk`. */
function standIn(saveOk = true, files = new Map<string, Uint8Array>()) {
  const items = new StandInItems((p) => files.get(p));
  const saves: number[] = [];
  const client: RequestClient = new RequestClient((m) => {
    const r = m.request;
    const a =
      r.op === "saveWorld"
        ? (saves.push(1), saveOk ? { ok: { savedAt: 1 } } : null)
        : items.answer(r);
    const reply = (
      a === null
        ? { outcome: "error", error: { code: "failed", message: "the disk is full" } }
        : "ok" in a
          ? { outcome: "ok", result: a.ok }
          : { outcome: "error", error: a.error }
    ) as Partial<ReplyMessage>;
    queueMicrotask(() =>
      client.receive({
        version: PROTOCOL_VERSION,
        kind: "reply",
        id: m.id,
        op: r.op,
        ...reply,
      } as ReplyMessage),
    );
  });
  const changer = {
    requests: client,
    saveWorld: async () => {
      const r = await client.request<"saveWorld">({ op: "saveWorld" });
      return r.outcome === "ok";
    },
  };
  return { items, client, changer, saves };
}

test("rows carry MUSHclient's columns; a timer shows when it fires", () => {
  const trig = itemRow(
    "trigger",
    t("hp"),
    {
      name: t("hp"),
      match: t("hp *"),
      sequence: 50,
      enabled: false,
      group: t("g"),
    },
    "utf-8",
  );
  assert.deepEqual(
    [trig.what, trig.label, trig.sequence, trig.group, trig.enabled],
    ["hp *", "hp", 50, "g", false],
  );
  const every = itemRow(
    "timer",
    t("*timer1"),
    {
      every_minute: 5,
      every_second: 2.5,
      enabled: true,
    },
    "utf-8",
  );
  assert.deepEqual([every.type, every.what, every.sequence], ["Every", "00:05:02.50", null]);
  const at = itemRow("timer", t("x"), { at_time: true, at_hour: 13, at_minute: 7 }, "utf-8");
  assert.deepEqual([at.type, at.what], ["At", "13:07:00"]);
  const v = itemRow("variable", t("target"), { name: t("target"), contents: t("rat") }, "utf-8");
  assert.deepEqual([v.label, v.what, v.enabled], ["target", "rat", null]);
  assert.equal(timeText(0, 0, 59.999), "00:00:59.99");
});

test("sorting by sequence first, any column on request, reversed on a second click; filters by text and group", () => {
  const rows = [
    itemRow(
      "trigger",
      t("a"),
      {
        match: t("zeta"),
        sequence: 100,
        group: t("combat"),
        send: t("kill"),
      },
      "utf-8",
    ),
    itemRow(
      "trigger",
      t("b"),
      {
        match: t("alpha"),
        sequence: 100,
        group: t(""),
        script: t("on_alpha"),
      },
      "utf-8",
    ),
    itemRow("trigger", t("c"), { match: t("mid"), sequence: 10, group: t("combat") }, "utf-8"),
  ];
  assert.deepEqual(
    visibleRows(rows, DEFAULT_VIEW).map((r) => r.what),
    ["mid", "alpha", "zeta"],
  );
  const byWhat = sortBy(DEFAULT_VIEW, "what");
  assert.deepEqual(
    visibleRows(rows, byWhat).map((r) => r.what),
    ["alpha", "mid", "zeta"],
  );
  const reversed = sortBy(byWhat, "what");
  assert.equal(reversed.reverse, true);
  assert.deepEqual(
    visibleRows(rows, reversed).map((r) => r.what),
    ["zeta", "mid", "alpha"],
  );
  assert.deepEqual(
    visibleRows(rows, { ...DEFAULT_VIEW, text: "KILL" }).map((r) => r.what),
    ["zeta"],
  );
  assert.deepEqual(
    visibleRows(rows, { ...DEFAULT_VIEW, text: "on_al" }).map((r) => r.what),
    ["alpha"],
  );
  assert.deepEqual(
    visibleRows(rows, { ...DEFAULT_VIEW, group: "combat" }).map((r) => r.what),
    ["mid", "zeta"],
  );
  assert.deepEqual(
    visibleRows(rows, { ...DEFAULT_VIEW, group: NO_GROUP }).map((r) => r.what),
    ["alpha"],
  );
  assert.deepEqual(groupsOf(rows), ["combat"]);
});

test("adding, changing, enabling and deleting a world's trigger, each followed by a save", async () => {
  const { client, changer, saves } = standIn();
  const values = {
    ...editorValues("trigger", { enabled: true, sequence: 100 }, "utf-8"),
    match: "You said: hello",
    send: "smile",
    name: "greet",
  };
  const add = itemChanges("trigger", values, null, "utf-8");
  assert.ok("fields" in add);
  const added = await storeItem(changer, "trigger", null, null, add.fields);
  assert.ok(added.ok && added.saved);
  let loaded = await loadRows(client, "trigger", null, "utf-8");
  assert.ok("rows" in loaded);
  const row = loaded.rows[0]!;
  assert.deepEqual([row.label, row.what, row.send], ["greet", "You said: hello", "smile"]);
  const before = editorValues("trigger", row.fields, "utf-8");
  const change = itemChanges("trigger", { ...before, send: "wave" }, before, "utf-8");
  assert.ok("fields" in change);
  assert.ok((await storeItem(changer, "trigger", null, row.name, change.fields)).ok);
  assert.ok((await switchItem(changer, "trigger", null, row.name, false)).ok);
  loaded = await loadRows(client, "trigger", null, "utf-8");
  assert.ok("rows" in loaded);
  assert.deepEqual([loaded.rows[0]!.send, loaded.rows[0]!.enabled], ["wave", false]);
  assert.equal(
    deleteItemQuestion("trigger", loaded.rows[0]!),
    "Delete the trigger “greet”? This cannot be undone.",
  );
  assert.ok((await removeItem(changer, "trigger", null, row.name)).ok);
  loaded = await loadRows(client, "trigger", null, "utf-8");
  assert.ok("rows" in loaded && loaded.rows.length === 0);
  assert.equal(saves.length, 4);
});

test("the engine's refusal comes back in words; a failed save is reported but the change stands", async () => {
  const { changer } = standIn(false);
  const bad = await storeItem(changer, "trigger", null, null, {
    match: t("(unclosed"),
    regexp: true,
  });
  assert.ok(!bad.ok);
  assert.match(bad.problem, /^The trigger was not added: bad regular expression syntax\.$/);
  const ok = await storeItem(changer, "alias", null, null, { match: t("x"), send: t("y") });
  assert.ok(ok.ok && !ok.saved);
});

test("an unlabelled item is named by the engine and asked about by what it matches", async () => {
  const { client, changer } = standIn();
  await storeItem(changer, "timer", null, null, { every_second: 30, send: t("look") });
  const loaded = await loadRows(client, "timer", null, "utf-8");
  assert.ok("rows" in loaded);
  const row = loaded.rows[0]!;
  assert.match(row.id, /^\*timer/);
  assert.equal(
    deleteItemQuestion("timer", row),
    "Delete the timer firing every 00:00:30? This cannot be undone.",
  );
});

test("a plugin's items are read by its id, and a change to them does not save the world", async () => {
  const path = "C:\\MUSHclient\\worlds\\plugins\\p.xml";
  const id = "0123456789abcdef01234567";
  const files = new Map([
    [path, t(`<plugin name="P" id="${id}"></plugin><trigger match="x" name="pt" />`)],
  ]);
  const { items, client, changer, saves } = standIn(true, files);
  items.seedPlugin(path);
  const rows = await loadRows(client, "trigger", id, "utf-8");
  assert.ok("rows" in rows);
  assert.deepEqual(
    rows.rows.map((r) => r.label),
    ["pt"],
  );
  assert.ok((await switchItem(changer, "trigger", id, rows.rows[0]!.name, false)).ok);
  assert.equal(saves.length, 0);
  const none = await loadRows(client, "trigger", "nosuchplugin", "utf-8");
  assert.ok("problem" in none && /no plugin/.test(none.problem));
});
