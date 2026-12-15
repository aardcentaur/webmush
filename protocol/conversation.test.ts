// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The recorded conversations, checked against the message types and the
// protocol's order rules; and the checker itself,
// shown to catch what it should. Run from the repository root (as the gate
// does): the conversations are read from protocol/conversations/.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { checkConversation, reviveConversation } from "./conversation.ts";
import { checkMessage } from "./messages.ts";
import { REQUESTS } from "./requests.ts";
import { STOP_SIGNAL } from "./stop.ts";

const DIR = "protocol/conversations/";

/** The conversations that must exist, and the file that covers each. */
const REQUIRED: Record<string, string> = {
  "start-up with storage and shared memory": "startup-full",
  "start-up without storage": "startup-no-storage",
  "start-up without shared memory": "startup-no-shared-memory",
  "version mismatch": "startup-version-mismatch",
  "opening a world": "open-world",
  "a session of lines": "session-lines",
  "an ask answered": "ask-answered",
  "an ask cancelled": "ask-cancelled",
  "an ask stopped": "ask-stopped",
  "a request answered late": "request-late",
  "a restart with pending requests": "restart-pending",
  "an unknown message": "unknown-message",
  "worlds listed, made and deleted": "worlds-managed",
  "the store's notices and keeping its data": "storage-notices",
  "an import planned and run, a file listed and deleted, and exports": "files-moved",
  "start-up with the store kept in memory by a test hook": "startup-forced-no-storage",
  "plugins that did not load, their language, missing functions by owner, a pattern tried":
    "plugins-reported",
  "keys bound by scripts and pressed, and the clipboard": "keys-and-clipboard",
  "a world's MUD chosen": "world-target-chosen",
  "what scripts change on the page, and what the page reports for them": "page-scripted",
  "a client for one MUD opening its world by itself": "single-mud-opens",
  "a client for one MUD with no preloaded files, a world file imported and chosen":
    "single-mud-import",
  "a file request the browser's storage failed, with the logged detail": "store-error-detail",
  "a plugin that did not load, with the files it asked for and did not get": "plugin-missing-files",
  "a folder dropped on the Plugins tab, each file with its folder": "folder-dropped",
  "the world's output font, told and changed": "output-font",
  "a font file for the output the browser lacks, and a bitmap font it cannot draw":
    "output-font-file",
  "the MUD turning echo off for a password": "echo-off",
  "a password typed as the MUD turns echo off, before the page heard": "echo-off-race",
  "the info bar shown, written, sized, cleared and hidden, and kept when the world closes":
    "info-bar",
  "a store that could not open all its files at start: copied out, files left out or read without a handle named":
    "files-export-only",
  "tab completion asked and answered, and the view back at its end": "tab-complete",
  "the page's facts for scripts, and the titles a script sets": "page-facts",
  "a notepad made, appended to, styled and brought to the front; a send-to notepad": "notepad-made",
  "the player's typing in a notepad read back by a script, with appends and a replace between":
    "notepad-edited",
  "notepads with unsaved changes closed by a script (asking) and by the player": "notepad-closed",
  "the windows' colours, flashing, coming forward, a bar's place, and Menu's word list":
    "window-effects",
  "a filter picker whose script filters, asked again as the filter changes; the menu font set":
    "filter-picker",
  "text pasted to the world with a delay and cancelled, a file sent, packet debugging switched on":
    "paste-to-world",
  "the world's macros read, one changed and saved, a send-now macro's command": "macro-edit",
  "lines wrapped at the wrap column, with where each piece starts": "wrapped-lines",
  "a log session opened from its dialog and closed, the wrap and echo toggles, the log downloaded":
    "log-session",
  "the Info page's figures read before and after connecting": "world-info",
  "the font families the engine holds, with their pitch": "font-families",
  "the world's colours read, a colour picked, colours made lighter, a custom colour renamed, an empty name refused":
    "world-colours",
  "Save... of the world's colours as a colours file, a file already there replaced when the player says so":
    "colours-file-saved",
  "Load... of a colours file into the world's colours, the world saved, a text file refused":
    "colours-file-loaded",
  "the world's unseen lines told for the tab's icon while the page lacks the focus, and cleared":
    "unseen-lines",
};

const load = (name: string): unknown => JSON.parse(readFileSync(`${DIR}${name}.json`, "utf8"));

test("every required conversation is there, and nothing else", () => {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5));
  assert.deepEqual(files.sort(), Object.values(REQUIRED).sort());
});

for (const [what, name] of Object.entries(REQUIRED)) {
  test(`conversation ${name} (${what}) is valid`, () => {
    const json = load(name);
    assert.deepEqual(checkConversation(json), []);
    const conversation = reviveConversation(json);
    assert.equal(conversation.name, name);
  });
}

test("reviving turns $bytes and $shared into real values", () => {
  const c = reviveConversation(load("startup-full"));
  const step = c.steps[0];
  assert.ok(step !== undefined && "send" in step);
  const start = step.send as Record<string, unknown>;
  assert.ok(start["stopSignal"] instanceof SharedArrayBuffer);
  assert.equal((start["answerWindow"] as SharedArrayBuffer).byteLength, 65600);
  const lines = reviveConversation(load("session-lines")).steps.find(
    (s) => "send" in s && (s.send as { kind: string }).kind === "lines",
  );
  assert.ok(lines !== undefined && "send" in lines);
  const change = (lines.send as { changes: { line: { text: unknown } }[] }).changes[0];
  assert.ok(change?.line.text instanceof Uint8Array);
});

test("every recorded start gives a stop signal of the layout's size, or none", () => {
  for (const name of Object.values(REQUIRED)) {
    for (const step of reviveConversation(load(name)).steps) {
      if (!("send" in step) || (step.send as { kind: string }).kind !== "start") continue;
      const signal = (step.send as { stopSignal: SharedArrayBuffer | null }).stopSignal;
      if (signal !== null) assert.equal(signal.byteLength, STOP_SIGNAL.BYTES, name);
    }
  }
});

// --- The checker catches mistakes ------------------------------------------

/** A copy of a conversation with one change made to its JSON. */
function edited(name: string, edit: (steps: Record<string, unknown>[]) => void): unknown {
  const json = load(name) as { steps: Record<string, unknown>[] };
  edit(json.steps);
  return json;
}

const send = (step: Record<string, unknown> | undefined): Record<string, unknown> =>
  step?.["send"] as Record<string, unknown>;

const expectProblem = (json: unknown, pattern: RegExp): void => {
  const problems = checkConversation(json);
  assert.ok(
    problems.some((p) => pattern.test(p)),
    `expected ${pattern}, got ${problems.join("; ")}`,
  );
};

test("a field of the wrong type is caught", () => {
  expectProblem(
    edited("startup-full", (steps) => {
      send(steps[1])["degraded"] = ["no-cheese"];
    }),
    /degraded\[0\]/,
  );
});

test("a missing field and an extra field are caught", () => {
  expectProblem(
    edited("startup-full", (steps) => {
      delete send(steps[1])["worlds"];
    }),
    /worlds: missing/,
  );
  expectProblem(
    edited("startup-full", (steps) => {
      send(steps[1])["colour"] = "blue";
    }),
    /colour: not a field/,
  );
});

test("a message sent by the wrong side is caught", () => {
  expectProblem(
    edited("startup-full", (steps) => {
      (steps[1] as Record<string, unknown>)["from"] = "page";
    }),
    /not a message the page sends/,
  );
});

test("a wrong version is caught unless marked foreign", () => {
  expectProblem(
    edited("startup-version-mismatch", (steps) => {
      delete (steps[0] as Record<string, unknown>)["foreign"];
    }),
    /version/,
  );
  expectProblem(
    edited("startup-full", (steps) => {
      (steps[0] as Record<string, unknown>)["foreign"] = true;
    }),
    /marked foreign, but it is a valid message/,
  );
});

test("a reply to no request, a missing reply and a wrong op are caught", () => {
  expectProblem(
    edited("request-late", (steps) => {
      send(steps.find((s) => send(s)?.["kind"] === "reply"))["id"] = 99;
    }),
    /reply 99 to no request/,
  );
  expectProblem(
    edited("request-late", (steps) => {
      steps.splice(
        steps.findIndex((s) => send(s)?.["kind"] === "reply"),
        1,
      );
    }),
    /request 1 \(listItems\) never got its reply/,
  );
});

test("a request pending at a restart must be answered 'restarted'", () => {
  expectProblem(
    edited("restart-pending", (steps) => {
      steps.splice(
        steps.findIndex((s) => send(s)?.["outcome"] === "restarted"),
        1,
      );
    }),
    /pending at the restart/,
  );
  expectProblem(
    edited("request-late", (steps) => {
      const reply = send(steps.find((s) => send(s)?.["kind"] === "reply"));
      reply["outcome"] = "restarted";
      delete reply["result"];
    }),
    /no restart was under way/,
  );
});

test("the engine may not speak while asleep in an ask", () => {
  expectProblem(
    edited("ask-answered", (steps) => {
      const i = steps.findIndex((s) => send(s)?.["kind"] === "paused");
      steps.splice(i + 1, 0, {
        from: "engine",
        send: { version: 1, kind: "log", level: "info", text: "awake?" },
      });
    }),
    /while asleep/,
  );
});

test("an answer must fit its kind and match the resumed status", () => {
  expectProblem(
    edited("ask-answered", (steps) => {
      const s = steps.find((s) => "answer" in s) as { answer: Record<string, unknown> };
      s.answer["value"] = 42;
    }),
    /answer\.value/,
  );
  expectProblem(
    edited("ask-cancelled", (steps) => {
      send(steps.find((s) => send(s)?.["kind"] === "resumed"))["status"] = "answered";
    }),
    /resumed with answered, but the page wrote cancelled/,
  );
});

test("line rules: runs cover the text; a finished line is not reopened", () => {
  expectProblem(
    edited("session-lines", (steps) => {
      const lines = send(steps.find((s) => send(s)?.["kind"] === "lines"));
      const changes = lines["changes"] as { line: { runs: { length: number }[] } }[];
      const first = changes[0]?.line.runs[0];
      if (first) first.length += 1;
    }),
    /runs cover/,
  );
  expectProblem(
    edited("session-lines", (steps) => {
      steps.push({
        from: "engine",
        send: {
          version: 1,
          kind: "lines",
          changes: [
            {
              op: "open",
              line: {
                id: 1,
                kind: "mud",
                text: { $bytes: "" },
                runs: [],
                ended: false,
                time: 0,
              },
            },
          ],
        },
      });
    }),
    /line 1 was already finished/,
  );
});

test("a line's breaks must lie inside its text, in rising order", () => {
  const breaksOf = (steps: Record<string, unknown>[]): number[] => {
    const lines = send(steps.find((s) => send(s)?.["kind"] === "lines"));
    const changes = lines["changes"] as { line: { breaks: number[] } }[];
    const first = changes[0];
    assert.ok(first !== undefined);
    return first.line.breaks;
  };
  expectProblem(
    edited("wrapped-lines", (steps) => breaksOf(steps).reverse()),
    /breaks\[1\]: 19 does not come after 34/,
  );
  expectProblem(
    edited("wrapped-lines", (steps) => breaksOf(steps).push(43)),
    /breaks\[2\]: 43 is not inside the text of 43 bytes/,
  );
  expectProblem(
    edited("wrapped-lines", (steps) => breaksOf(steps).unshift(0)),
    /breaks\[0\]: 0 is not inside the text/,
  );
});

test("$bytes may hold only bytes", () => {
  expectProblem(
    edited("session-lines", (steps) => {
      send(steps.find((s) => send(s)?.["kind"] === "command"))["text"] = { $bytes: "Ā" };
    }),
    /above U\+00FF/,
  );
});

test("the file list, deleting a file, the clipboard effect and a forced degradation are checked", () => {
  const b = (t: string): Uint8Array => Uint8Array.from(t, (c) => c.charCodeAt(0));
  const ok = (from: "engine" | "page", m: unknown): string[] => checkMessage(from, m);
  assert.deepEqual(
    ok("engine", { version: 1, kind: "ready", worlds: [], degraded: ["no-storage"] }),
    [],
  );
  assert.deepEqual(
    ok("engine", {
      version: 1,
      kind: "ready",
      worlds: [],
      degraded: ["no-storage"],
      forced: ["no-storage"],
    }),
    [],
  );
  assert.notDeepEqual(
    ok("engine", { version: 1, kind: "ready", worlds: [], degraded: [], forced: ["kept"] }),
    [],
  );
  assert.deepEqual(
    ok("engine", { version: 1, kind: "effect", effect: { effect: "clipboard", text: b("x") } }),
    [],
  );
  assert.notDeepEqual(
    ok("engine", { version: 1, kind: "effect", effect: { effect: "clipboard", text: "x" } }),
    [],
  );
  assert.deepEqual(
    ok("page", { version: 1, kind: "request", id: 1, request: { op: "listFiles" } }),
    [],
  );
  assert.deepEqual(
    ok("page", {
      version: 1,
      kind: "request",
      id: 2,
      request: { op: "deleteFile", path: b("logs\\x.txt") },
    }),
    [],
  );
  assert.notDeepEqual(
    ok("page", { version: 1, kind: "request", id: 3, request: { op: "deleteFile" } }),
    [],
  );
  const file = { path: b("a.txt"), size: 1, modifiedMs: 0, layer: "elsewhere" };
  assert.notDeepEqual(
    ok("engine", {
      version: 1,
      kind: "reply",
      id: 1,
      op: "listFiles",
      outcome: "ok",
      result: { files: [file] },
    }),
    [],
  );
});

test("the files that came with the client: states, locks, the deleted ones and restoring a default are checked", () => {
  const b = (t: string): Uint8Array => Uint8Array.from(t, (c) => c.charCodeAt(0));
  const ok = (from: "engine" | "page", m: unknown): string[] => checkMessage(from, m);
  const request = (id: number, r: unknown) => ({ version: 1, kind: "request", id, request: r });
  const reply = (op: string, result: unknown) => ({
    version: 1,
    kind: "reply",
    id: 1,
    op,
    outcome: "ok",
    result,
  });
  const listed = (extra: Record<string, unknown>) =>
    reply("listFiles", {
      files: [{ path: b("lua\\x.lua"), size: 1, modifiedMs: 0, layer: "bundle", ...extra }],
    });
  assert.deepEqual(ok("page", request(1, { op: "listFiles", deleted: true })), []);
  assert.deepEqual(ok("page", request(1, { op: "listFiles", folder: b("lua") })), []);
  assert.notDeepEqual(ok("page", request(1, { op: "listFiles", deleted: "yes" })), []);
  for (const state of ["default", "modified", "deleted", "own"]) {
    assert.deepEqual(ok("engine", listed({ state })), [], state);
  }
  assert.deepEqual(
    ok("engine", listed({ state: "modified", noDelete: "Not now.", noRestore: "Not now." })),
    [],
  );
  assert.notDeepEqual(ok("engine", listed({ state: "changed" })), [], "an unknown state");
  assert.notDeepEqual(ok("engine", listed({})), [], "no state");
  assert.notDeepEqual(ok("engine", listed({ state: "own", noDelete: b("x") })), [], "bytes");
  assert.deepEqual(ok("page", request(2, { op: "restoreDefault", path: b("lua\\x.lua") })), []);
  assert.notDeepEqual(ok("page", request(2, { op: "restoreDefault" })), []);
  assert.notDeepEqual(ok("page", request(2, { op: "restoreDefault", path: "lua\\x.lua" })), []);
  assert.deepEqual(ok("engine", reply("restoreDefault", {})), []);
  assert.deepEqual(
    ok("engine", {
      version: 1,
      kind: "reply",
      id: 2,
      op: "restoreDefault",
      outcome: "error",
      error: { code: "rejected", message: "x did not come with the client." },
    }),
    [],
  );
  assert.equal(REQUESTS.restoreDefault.group, "files");
});

test("a client for one MUD, a world file's site, an input line's height and an error's detail are checked", () => {
  const b = (t: string): Uint8Array => Uint8Array.from(t, (c) => c.charCodeAt(0));
  const ok = (from: "engine" | "page", m: unknown): string[] => checkMessage(from, m);
  const start = send((load("single-mud-opens") as { steps: Record<string, unknown>[] }).steps[0]);
  const revived = reviveConversation(load("single-mud-opens")).steps[0];
  assert.ok(revived !== undefined && "send" in revived);
  assert.deepEqual(ok("page", revived.send), []);
  assert.notDeepEqual(
    ok("page", { ...(revived.send as object), client: { target: "x", world: b("w") } }),
    [],
    "a client with no skip list",
  );
  assert.ok(start["client"] !== undefined);
  const ready = { version: 1, kind: "ready", worlds: [], degraded: [] };
  assert.deepEqual(
    ok("engine", { ...ready, client: { world: b("w.mcl"), exists: false, chosen: false } }),
    [],
  );
  assert.notDeepEqual(ok("engine", { ...ready, client: { world: b("w.mcl"), exists: false } }), []);
  for (const op of ["clientWorld", "useWorld"] as const) {
    assert.deepEqual(
      ok("page", {
        version: 1,
        kind: "request",
        id: 1,
        request: op === "useWorld" ? { op, file: b("worlds\\x.mcl") } : { op },
      }),
      [],
      op,
    );
  }
  assert.notDeepEqual(
    ok("page", { version: 1, kind: "request", id: 1, request: { op: "useWorld" } }),
    [],
  );
  const planned = (site: unknown) => ({
    version: 1,
    kind: "reply",
    id: 1,
    op: "planImport",
    outcome: "ok",
    result: {
      files: [
        {
          source: b("a.mcl"),
          target: b("C:\\a.mcl"),
          status: "new",
          reason: null,
          size: 1,
          site,
        },
      ],
      folders: [],
      topFolders: [],
    },
  });
  assert.deepEqual(ok("engine", planned(b("mud.example.org"))), []);
  assert.notDeepEqual(ok("engine", planned("mud.example.org")), []);
  const height = (h: unknown) => ({
    version: 1,
    kind: "effect",
    effect: { effect: "commandWindow", action: { op: "height", height: h } },
  });
  assert.deepEqual(ok("engine", height(0)), []);
  assert.notDeepEqual(ok("engine", height(1.5)), []);
  const failed = (detail: unknown) => ({
    version: 1,
    kind: "reply",
    id: 1,
    op: "readFile",
    outcome: "error",
    error: { code: "failed", message: "x", ...(detail === undefined ? {} : { detail }) },
  });
  assert.deepEqual(ok("engine", failed(undefined)), []);
  assert.deepEqual(ok("engine", failed("the browser's storage failed (readFile): x")), []);
  assert.notDeepEqual(ok("engine", failed(5)), []);
});

test("a plugin load report's missing files are checked", () => {
  const b = (t: string): Uint8Array => Uint8Array.from(t, (c) => c.charCodeAt(0));
  const notice = (missing: unknown) => ({
    version: 1,
    kind: "notify",
    notice: {
      notice: "pluginNotLoaded",
      report: { file: b("p.xml"), failure: null, warnings: [], missing },
    },
  });
  const file = { kind: "file", use: "open", asked: b("a"), resolved: b("C:\\a") };
  const module = { kind: "module", name: b("m"), folder: b("C:\\x\\") };
  assert.deepEqual(checkMessage("engine", notice({ files: [file, module], total: 7 })), []);
  assert.notDeepEqual(checkMessage("engine", notice({ files: [file] })), []);
  assert.notDeepEqual(
    checkMessage("engine", notice({ files: [{ ...file, use: "write" }], total: 1 })),
    [],
  );
});
