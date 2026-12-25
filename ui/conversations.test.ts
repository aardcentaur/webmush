// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's logic driven by the recorded conversations in
// protocol/conversations/, with a scripted stand-in for the worker. For each
// step the engine sends, the page receives it; for each step the page should
// send, the test takes the player's action that produces it and checks the
// page posted exactly that message; answers are read back out of the shared
// answer window as the worker would read them. After the steps, the view
// model is checked. Run from the repository root (as the gate does).

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { AnswerValue } from "../protocol/ask.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import type { Step } from "../protocol/conversation.ts";
import { reviveConversation } from "../protocol/conversation.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { ReplyMessage, RequestMessage, WorldColours } from "../protocol/requests.ts";
import { STOP_DETAIL, STOP_SIGNAL } from "../protocol/stop.ts";
import { decodeAnswer, takePiece } from "../protocol/answer.ts";
import { PageCore } from "./core.ts";
import { fontChoices } from "./fontlist.ts";
import { infoPage } from "./infopage.ts";
import {
  adjustInput,
  adjustOutput,
  BUTTONS,
  colourChanges,
  colourSet,
  messageBoxes,
} from "./colourpages.ts";
import { replaceQuestion } from "./logsession.ts";
import { configPage, pageFields, withCustomColourNames } from "./configpages.ts";
import type { DialogResult } from "./dialogs.ts";
import { choiceAnswer, textAnswer } from "./dialogs.ts";
import { FakeEnv } from "./fakes.test.ts";
import { createSharedBlocks } from "./startup.ts";
import { configFromSetup } from "./client.ts";
import { charAtByte } from "./scripted.ts";
import { decodeBytes } from "./text.ts";
import { infoBarView } from "./infobar.ts";
import { VERSION_MISMATCH } from "./words.ts";
import { replyDetail, replyProblem } from "./requests.ts";
import { ImportPlan } from "./files.ts";
import { pluginsToInstall } from "./plugins.ts";
import { completionEdit } from "./tabcomplete.ts";
import { exportOnlyMessage, stepText } from "./exportonly.ts";
import { asciiBytes } from "./text.ts";
import type { NotepadAction } from "../protocol/notepads.ts";
import { boxText } from "./notepads.ts";

const DIR = "protocol/conversations/";

/** What a test can look at while and after a conversation plays. */
interface Played {
  readonly core: PageCore;
  readonly env: FakeEnv;
  readonly replies: Map<number, ReplyMessage | "pending">;
  /** The answers the worker read out of the window, in order. */
  readonly answers: { ask: number; status: string; value: AnswerValue | undefined }[];
}

/** Lets promise callbacks run. */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Shared memory as compared: its size, not its identity. */
function normalise(value: unknown): unknown {
  if (value instanceof SharedArrayBuffer) return { shared: value.byteLength };
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(normalise);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v)]));
  }
  return value;
}

/** The value the player gives a dialog so that the page answers with `value`. */
function resultFor(core: PageCore, value: AnswerValue): DialogResult {
  const ask = core.view.dialog;
  assert.ok(ask !== null, "an answer step, but no dialog is showing");
  switch (ask.request.type) {
    case "inputbox":
    case "editbox":
      assert.ok(value instanceof Uint8Array);
      return textAnswer(decodeBytes(value, core.view.encoding), core.view.encoding);
    case "listbox":
    case "choose":
      assert.ok(value === null || typeof value === "number");
      return choiceAnswer(value);
    default:
      return { status: "answered", value };
  }
}

/** Plays a conversation; `at` runs checks after a step (numbered from 1, as the files' notes count). */
async function play(
  name: string,
  at: Record<number, (p: Played) => void | Promise<void>> = {},
  // The player's setting of dots while echo is off (off unless a conversation was recorded with it).
  options: { readonly hideTyping?: boolean } = {},
): Promise<Played> {
  const conversation = reviveConversation(JSON.parse(readFileSync(`${DIR}${name}.json`, "utf8")));
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.hideTyping = options.hideTyping === true;
  const p: Played = { core, env, replies: new Map(), answers: [] };
  let shared: { stop: Int32Array | null; window: SharedArrayBuffer | null } = {
    stop: null,
    window: null,
  };
  const steps = conversation.steps;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] as Step;
    const n = i + 1;
    if ("wait" in step) {
      env.time += step.wait.ms;
    } else if ("stop" in step) {
      // The worker records the run in progress; the page's stop control reads it.
      assert.ok(shared.stop !== null, `step ${n}: a stop without a stop signal`);
      Atomics.store(shared.stop, STOP_SIGNAL.RUNNING, step.stop.run);
      core.stop(step.stop.disable);
      assert.equal(Atomics.load(shared.stop, STOP_SIGNAL.REQUEST), step.stop.run, `step ${n}`);
      assert.equal(
        Atomics.load(shared.stop, STOP_SIGNAL.DETAIL),
        step.stop.disable ? STOP_DETAIL.AND_DISABLE : STOP_DETAIL.STOP,
        `step ${n}: the detail`,
      );
    } else if ("answer" in step) {
      if (step.answer.status === "answered" && core.view.dialog !== null) {
        core.answerDialog(resultFor(core, step.answer.value ?? null));
      } else if (step.answer.status === "cancelled") {
        core.answerDialog({ status: "cancelled" });
      }
      // The worker wakes and reads the window.
      assert.ok(shared.window !== null, `step ${n}: an answer without an answer window`);
      const piece = takePiece(shared.window);
      assert.ok(piece !== null, `step ${n}: the page wrote nothing into the answer window`);
      assert.equal(piece.ask, step.answer.ask, `step ${n}: the answer's ask`);
      assert.equal(piece.status, step.answer.status, `step ${n}: the answer's status`);
      assert.equal(piece.total, piece.bytes.length, `step ${n}: a one-piece answer`);
      const value = piece.status === "answered" ? decodeAnswer(piece.bytes) : undefined;
      if (step.answer.value !== undefined) assert.deepEqual(value, step.answer.value);
      p.answers.push({ ask: piece.ask, status: piece.status, value });
    } else if (step.from === "engine") {
      core.receive(step.send);
      await settle();
    } else if (step.foreign === true) {
      // A message only a stale or foreign page sends: this page never does.
    } else {
      const expected = step.send as PageToEngine;
      // A message the page sent by itself (a client for one MUD opening its
      // world, say) is already waiting: no player's action is needed.
      if (env.posted.length === 0) act(p, expected);
      await settle();
      const sent = env.take();
      assert.equal(sent.length, 1, `step ${n}: the page should send one ${expected.kind}`);
      assert.deepEqual(normalise(sent[0]), normalise(expected), `step ${n}`);
      if (expected.kind === "start" && sent[0]?.kind === "start") {
        shared = {
          stop: sent[0].stopSignal === null ? null : new Int32Array(sent[0].stopSignal),
          window: sent[0].answerWindow,
        };
      }
    }
    // A stop sends no message.
    if ("stop" in step) assert.deepEqual(env.take(), [], `step ${n}: nothing sent after the stop`);
    env.runFrames();
    await at[n]?.(p);
  }
  assert.deepEqual(env.take(), [], `${name}: the page sent something the conversation does not`);
  return p;
}

/** The player's action that makes the page send `m`. */
function act(p: Played, m: PageToEngine): void {
  const { core } = p;
  switch (m.kind) {
    case "start":
      core.start(
        m.found,
        createSharedBlocks(m.found),
        m.page,
        m.servedFrom,
        configFromSetup(m.client, "Amethyst"),
      );
      break;
    case "openWorld":
      core.openWorld(m.file);
      break;
    case "closeWorld":
      core.closeWorld();
      break;
    case "connect":
      core.connect();
      break;
    case "disconnect":
      core.disconnect();
      break;
    case "command":
      if (m.origin === "macro") {
        // A send-now macro key: the page sends its text.
        core.sendMacro(decodeBytes(m.text, core.view.encoding), true);
        break;
      }
      assert.equal(m.origin, "typed");
      core.sendCommand(decodeBytes(m.text, core.view.encoding));
      break;
    case "pageState":
      core.updatePageState(m.page);
      break;
    case "request": {
      p.replies.set(m.id, "pending");
      const request = (m as RequestMessage).request;
      if (request.op === "storageUsage") {
        // The page reads the store's figures into its view.
        void core.checkFiles().then(() => p.replies.set(m.id, "pending"));
        break;
      }
      if (request.op === "useWorld") {
        // The player chose the imported world file as the client's world.
        void core.useWorld(request.file).then(() => p.replies.set(m.id, "pending"));
        break;
      }
      void core.requests.request(request).then((r) => p.replies.set(m.id, r));
      break;
    }
    case "pointer":
      assert.fail(`no conversation is expected to have a lone ${m.kind}`);
      break;
    case "accelerator":
      // The player pressed a bound key; the page named it as the engine did.
      assert.equal(core.pressAccelerator(m.key), true, `${m.key} was not bound`);
      break;
    case "persistenceResult":
      // The player pressed the button, and the browser answered as recorded.
      void core.askPersistence(() => Promise.resolve(m.granted));
      break;
    case "commandLine": {
      // The player typed (or a script's change landed): the line as the page holds it.
      const text = decodeBytes(m.text, core.view.encoding);
      const at = (n: number): number => charAtByte(text, n, core.view.encoding);
      p.env.line = {
        text,
        start: at(m.selectionStart),
        end: at(m.selectionEnd),
        ...(m.backward === true ? { backward: true } : {}),
        ...(m.focused === true ? { focused: true } : {}),
      };
      core.commandLineChanged(m.keyed === true);
      p.env.runFrames();
      break;
    }
    case "selection":
      core.selectionChanged(m.selection);
      break;
    case "soundEnded":
      core.soundEnded(m.buffer);
      break;
    case "fontWanted":
      // Measuring found the browser lacks the world's output font.
      core.outputFontMeasured(false);
      break;
    case "notepadAction":
      notepadAct(p, m.action);
      break;
    case "sendToWorld":
      // The player confirmed a paste or a file, or pressed Cancel on the progress line.
      if (m.action.op === "start") {
        core.inputTools.send(m.action.source, m.action.text, m.action.settings);
      } else core.inputTools.cancel();
      break;
    case "debugPackets":
      // The packet debugging switch.
      core.inputTools.setDebugPackets(m.on);
      break;
    case "pageCommand":
      // A menu item or toolbar button whose command the engine carries out.
      core.pageCommand(m.command);
      break;
  }
}

/** Each page's notepad text boxes, as a presentation would hold them. */
const notepadBoxes = new WeakMap<PageCore, Map<number, { value: string }>>();

/** The player's typing, saving or closing that makes the page send `a`. */
function notepadAct(p: Played, a: NotepadAction): void {
  const pads = p.core.notepads;
  const pad = pads.pad(a.id);
  assert.ok(pad !== undefined, `no notepad ${a.id} on the page`);
  switch (a.op) {
    case "edit": {
      let boxes = notepadBoxes.get(p.core);
      if (boxes === undefined) notepadBoxes.set(p.core, (boxes = new Map()));
      let box = boxes.get(a.id);
      if (box === undefined) {
        const made = { value: "" };
        boxes.set(a.id, (box = made));
        pads.attach(a.id, () => made.value);
      }
      const work = pads.takeWork(a.id);
      if (work?.kind === "set") box.value = work.value;
      else if (work?.kind === "append") box.value += work.text;
      // The text the player leaves in the box (these conversations' text is one byte a character).
      const text = pad.text;
      const typed = decodeBytes(a.text, pad.encoding);
      box.value = boxText(text.slice(0, a.start) + typed + text.slice(a.end));
      pads.typed(a.id);
      p.env.runFrames();
      break;
    }
    case "save":
      pads.save(a.id, decodeBytes(a.path, pad.encoding));
      break;
    case "close":
      pads.close(a.id, a.save === null ? null : decodeBytes(a.save, pad.encoding));
      break;
  }
}

test("every recorded conversation is played here", () => {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5));
  assert.deepEqual(files.sort(), Object.keys(PLAYED).sort());
});

const ready = (p: Played) => {
  assert.equal(p.core.view.phase, "ready");
  assert.deepEqual(
    p.core.view.worlds.map((w) => w.name),
    ["Example MUD"],
  );
};

/** Each conversation's checks. */
const PLAYED: Record<string, () => Promise<void>> = {
  "startup-full": async () => {
    const p = await play("startup-full", { 2: ready });
    assert.deepEqual(p.core.view.warnings, []);
    assert.equal(p.core.canStop, true);
  },
  "startup-no-storage": async () => {
    const p = await play("startup-no-storage", { 2: ready });
    assert.deepEqual(
      p.core.view.warnings.map((w) => w.id),
      ["no-storage"],
    );
    assert.match(p.core.view.warnings[0]?.text ?? "", /Nothing will be saved/);
  },
  "startup-no-shared-memory": async () => {
    const p = await play("startup-no-shared-memory", {
      1: ({ core }) => {
        // Shown from what the page found, before the engine answers.
        assert.deepEqual(
          core.view.warnings.map((w) => w.id),
          ["no-dialogs", "no-stop"],
        );
      },
      2: ready,
    });
    assert.deepEqual(
      p.core.view.warnings.map((w) => w.id),
      ["no-dialogs", "no-stop"],
    );
    assert.match(p.core.view.warnings[0]?.text ?? "", /Dialogs from scripts cannot work/);
    assert.equal(p.core.canStop, false);
    p.core.stop(true);
    assert.deepEqual(p.env.take(), []);
    assert.match(p.core.view.notices.at(-1)?.text ?? "", /cannot be stopped/);
  },
  "startup-version-mismatch": async () => {
    const p = await play("startup-version-mismatch");
    assert.equal(p.core.view.phase, "failed");
    assert.equal(p.core.view.failure, VERSION_MISMATCH);
  },
  "open-world": async () => {
    const p = await play("open-world", {
      4: ({ core }) => assert.match(core.view.worldText, /Opening worlds\\Example\.mcl: loading/),
      5: ({ core }) => {
        assert.equal(core.view.worldText, "Example MUD");
        assert.equal(core.view.encoding, "windows-1252");
      },
      7: ({ core }) => assert.equal(core.view.connectionText, "Connecting…"),
      8: ({ core }) => assert.equal(core.view.connectionText, "Connected."),
      10: ({ core }) => assert.equal(core.view.connectionText, "Disconnected (code 1000)."),
    });
    assert.equal(p.core.view.worldText, "No world open.");
  },
  "session-lines": async () => {
    const p = await play("session-lines", {
      9: ({ env }) => {
        assert.deepEqual(env.output.texts(), ["Welcome to the Example MUD.", "<100hp "]);
        assert.equal(env.output.views.get(2)?.open, true, "the prompt shows before its line ends");
        const welcome = env.output.views.get(1)?.segments ?? [];
        assert.deepEqual(
          welcome.map((s) => [s.text, s.fore, s.bold]),
          [
            ["Welcome to ", "#c0c0c0", false],
            ["the Example MUD.", "#00ff00", true],
          ],
        );
      },
      10: ({ env }) => {
        assert.equal(env.output.text(2), "<100hp 50mn> ");
        assert.deepEqual(env.output.calls.slice(-1), ["replace 2"], "updated in place");
      },
      12: ({ env }) => {
        assert.equal(env.output.views.get(2)?.open, false);
        assert.deepEqual(env.output.order, [1, 2, 3, 4, 5, 6]);
        assert.equal(env.output.views.get(5)?.segments[0]?.fore, "#ff0000");
        assert.equal(env.output.views.get(6)?.open, true);
      },
      13: ({ env }) => assert.deepEqual(env.output.order, [1, 2, 3, 4, 5, 7]),
    });
    assert.deepEqual(p.env.output.texts(), [
      "Welcome to the Example MUD.",
      "<100hp 50mn> ",
      "look",
      "A dark room.",
      "[mapper] room 1234",
    ]);
    assert.deepEqual(
      p.core.output.lines.map((l) => l.line.id),
      [1, 2, 3, 4, 5],
    );
  },
  "wrapped-lines": async () => {
    const p = await play("wrapped-lines", {
      9: ({ env }) => {
        const fox = env.output.views.get(1);
        assert.equal(env.output.text(1), "the quick brown fox jumps over the lazy dog");
        assert.deepEqual(fox?.breaks, [19, 34]);
        assert.deepEqual(env.output.views.get(2)?.breaks, []);
      },
      10: ({ env }) => {
        assert.equal(env.output.views.get(2)?.open, true);
        assert.deepEqual(env.output.views.get(2)?.breaks, [17], "broken while still open");
      },
      12: ({ env }) => {
        assert.equal(env.output.views.get(2)?.open, false);
        assert.deepEqual(env.output.views.get(2)?.breaks, [17]);
        assert.equal(env.output.text(3), "say the quick brown fox jumps over");
        assert.deepEqual(env.output.views.get(3)?.breaks, [19]);
      },
    });
    assert.deepEqual(
      p.core.output.lines.map((l) => l.line.breaks),
      [[19, 34], [17], [19]],
    );
  },
  "ask-answered": async () => {
    const p = await play("ask-answered", {
      10: ({ core }) => {
        assert.equal(core.view.dialog?.request.type, "inputbox");
        assert.equal(core.view.dialog?.from.plugin?.id, "a1b2c3d4e5f6a1b2c3d4e5f6");
      },
      11: ({ core }) => assert.equal(core.view.paused, 1),
      13: ({ core }) => {
        assert.equal(core.view.dialog, null, "the dialog closes once answered");
        assert.equal(core.view.paused, 1, "still paused until the worker resumes");
      },
      14: ({ core }) => assert.equal(core.view.paused, null),
    });
    assert.deepEqual(
      p.answers.map((a) => a.status),
      ["answered"],
    );
    assert.deepEqual(p.env.output.texts().at(-1), "Name set to Bilbo");
  },
  "filter-picker": async () => {
    const p = await play("filter-picker", {
      7: ({ core }) => assert.equal(core.view.menuFontSize, 14),
      8: ({ core }) => {
        const r = core.view.dialog?.request;
        assert.ok(r?.type === "filter");
        assert.equal(r.round, 0);
        assert.deepEqual(r.shown, [0, 1, 2]);
      },
      12: ({ core }) => {
        const r = core.view.dialog?.request;
        assert.ok(r?.type === "filter");
        assert.equal(r.round, 1);
        assert.deepEqual(r.shown, [0, 2]);
      },
    });
    assert.deepEqual(
      p.answers.map((a) => a.value),
      [new Uint8Array([0x73, 0x77]), 2],
    );
    assert.equal(p.env.output.texts().at(-1), "Wielding l");
  },
  "ask-cancelled": async () => {
    const p = await play("ask-cancelled", {
      10: ({ core }) => assert.equal(core.view.dialog?.request.type, "listbox"),
    });
    assert.deepEqual(p.answers, [{ ask: 1, status: "cancelled", value: undefined }]);
    assert.equal(p.core.view.paused, null);
    assert.equal(p.env.output.texts().at(-1), "Nothing picked");
  },
  "ask-stopped": async () => {
    const p = await play("ask-stopped", {
      12: ({ core }) => {
        assert.equal(core.view.dialog, null, "stopping closes the dialog");
        assert.equal(core.view.paused, 1);
      },
    });
    assert.deepEqual(
      p.answers.map((a) => a.status),
      ["stopped"],
    );
    assert.deepEqual(
      p.core.view.notices.map((n) => n.text),
      [
        "Stopped plugin “Example plugin”, alias “confirm”.",
        "Disabled plugin “Example plugin”, alias “confirm” because it was stopped.",
      ],
    );
  },
  "request-late": async () => {
    const p = await play("request-late", {
      11: ({ replies, core }) => {
        assert.equal(replies.get(1), "pending", "the page carries on while the engine is busy");
        assert.equal(core.requests.pendingCount, 1);
      },
      12: ({ replies }) => assert.equal(replies.get(1), "pending"),
    });
    const r1 = p.replies.get(1);
    assert.ok(r1 !== undefined && r1 !== "pending" && r1.outcome === "ok" && r1.op === "listItems");
    assert.deepEqual(
      r1.result.names.map((n) => decodeBytes(n, "windows-1252")),
      ["prompt", "hp_low"],
    );
    const r2 = p.replies.get(2);
    assert.ok(
      r2 !== undefined && r2 !== "pending" && r2.outcome === "ok" && r2.op === "enableItem",
    );
    assert.equal(r2.result.item["enabled"], false);
  },
  "restart-pending": async () => {
    const p = await play("restart-pending", {
      11: ({ core }) => assert.match(core.view.restarting ?? "", /deep_recursion.*reloading/),
      13: ({ replies }) => {
        for (const id of [1, 2]) {
          const r = replies.get(id);
          assert.ok(r !== undefined && r !== "pending" && r.outcome === "restarted");
        }
      },
      14: ({ env }) => assert.equal(env.output.text(1), "The rain falls."),
      15: ({ core }) => assert.equal(core.view.restarting, null),
    });
    // What the restart lost is in the worlds notice until dismissed, and in the debug log.
    assert.match(p.core.view.restarted ?? "", /^The world is loaded again\./);
    assert.ok(p.core.view.log.some((l) => /^The world is loaded again\./.test(l.text)));
    assert.equal(
      p.core.view.notices[0]?.text,
      "Disabled the world's trigger “deep_recursion” because it was running when the engine failed.",
    );
    const r3 = p.replies.get(3);
    assert.ok(r3 !== undefined && r3 !== "pending" && r3.outcome === "ok");
  },
  "worlds-managed": async () => {
    const p = await play("worlds-managed");
    assert.deepEqual(
      [...p.replies.values()].map((r) => (r === "pending" ? r : r.outcome)),
      ["error", "ok", "ok", "error", "ok", "ok"],
    );
  },
  "storage-notices": async () => {
    const p = await play("storage-notices", {
      2: ({ core }) =>
        assert.deepEqual(
          core.view.warnings.map((w) => w.id),
          ["not-persistent"],
        ),
      3: ({ core }) => {
        assert.deepEqual(core.view.persistence, { state: "ask" });
        assert.deepEqual(core.view.warnings, [], "the question stands in for the warning");
      },
      4: ({ core }) => assert.deepEqual(core.view.persistence, { state: "granted" }),
      7: ({ core }) => assert.equal(core.view.space?.level, "low"),
    });
    assert.equal(p.replies.size, 1);
    assert.deepEqual(p.core.view.space, { level: "full", used: 62914560, quota: 62914560 });
  },
  "files-moved": async () => {
    const p = await play("files-moved");
    assert.equal(p.replies.size, 8);
    // A file that came with the client is deleted like any other.
    const bundled = p.replies.get(7);
    assert.ok(bundled !== undefined && bundled !== "pending" && bundled.outcome === "ok");
    const refused = p.replies.get(8);
    assert.ok(refused !== undefined && refused !== "pending" && refused.outcome === "error");
    assert.match(refused.error.message, /is open \(a log being written/);
  },
  "startup-forced-no-storage": async () => {
    const p = await play("startup-forced-no-storage", { 2: ready });
    assert.deepEqual(
      p.core.view.warnings.map((w) => w.id),
      ["no-storage"],
    );
  },
  "plugins-reported": async () => {
    const p = await play("plugins-reported", {
      4: ({ core }) => {
        const n = core.view.notices.at(-1);
        assert.match(
          n?.text ?? "",
          /^The plugin worlds\\plugins\\broken\.xml did not load: \[string "Plugin: Broken"\]:3:/,
        );
        assert.match(n?.detail ?? "", /broken\.xml, line 14: Error parsing script \(Cannot load\)/);
      },
    });
    assert.ok(
      p.core.view.notices.some(
        (n) =>
          /^The world file C:\\MUSHclient\\worlds\\Example\.mcl gave 1 warning/.test(n.text) &&
          /line 9: Bad regular expression syntax \(trigger not loaded\)/.test(n.detail ?? ""),
      ),
    );
    const r2 = p.replies.get(2);
    assert.ok(r2 !== undefined && r2 !== "pending" && r2.outcome === "error");
    assert.equal(r2.error.load?.failure?.line, 14);
    const r5 = p.replies.get(5);
    assert.ok(r5 !== undefined && r5 !== "pending" && r5.outcome === "error");
    assert.deepEqual(r5.error.pattern, { message: "missing )", offset: 9 });
  },
  "keys-and-clipboard": async () => {
    const p = await play("keys-and-clipboard", {
      4: ({ core }) =>
        assert.deepEqual(
          core.view.accelerators.map((a) => a.key),
          ["F9", "Ctrl+F5"],
        ),
    });
    assert.deepEqual(p.env.clipboard, ["copied 42"]);
    assert.deepEqual(p.core.view.accelerators, []);
  },
  "world-target-chosen": async () => {
    const p = await play("world-target-chosen");
    assert.deepEqual(
      p.core.view.worlds.map((w) => w.target),
      ["mud.example.org"],
    );
    const r3 = p.replies.get(3);
    assert.ok(
      r3 !== undefined && r3 !== "pending" && r3.outcome === "ok" && r3.op === "listWorlds",
    );
    p.core.setWorlds(r3.result.worlds);
    assert.deepEqual(
      p.core.view.worlds.map((w) => [w.name, w.target, w.site, w.port]),
      [["Imported", "example", "mud.example.org", 4000]],
    );
  },
  "page-facts": async () => {
    const p = await play("page-facts", {
      6: ({ core }) => {
        assert.equal(core.view.mainTitle, "Example - fighting");
        assert.equal(core.view.title, "Example (main)");
      },
    });
    // the titles went with the world
    assert.equal(p.core.view.mainTitle, "");
    assert.equal(p.core.view.title, "");
  },
  "page-scripted": async () => {
    const p = await play("page-scripted");
    assert.deepEqual(p.env.controlled, [
      "image background 0 none",
      "image foreground 0 none",
      "cursor move",
      "open https://example.org/help opened",
      'line "kill goblin" 11 11',
      'line "kill goblin" 5 9 backward',
      "select 1:0 1:5",
      "scroll -1 false",
      "menu Pageup",
      "image background 12 png 70",
    ]);
    assert.deepEqual(
      p.env.played.map((x) => x.split(" ").slice(0, 3).join(" ")),
      ["play 1 52"],
    );
  },
  "single-mud-opens": async () => {
    const p = await play("single-mud-opens", {
      2: ({ core }) => {
        assert.equal(core.view.client.mode, "single");
        assert.equal(core.view.clientWorld?.exists, true);
      },
    });
    assert.equal(p.core.view.connectionText, "Connecting…");
  },
  "single-mud-import": async () => {
    const p = await play("single-mud-import", {
      2: ({ core, env }) => {
        // Nothing opens: the file is not there.
        assert.equal(core.view.clientWorld?.exists, false);
        assert.deepEqual(env.posted, []);
      },
    });
    assert.deepEqual(
      [
        decodeBytes(p.core.view.clientWorld!.world, "windows-1252"),
        p.core.view.clientWorld!.chosen,
      ],
      ["worlds\\Mine.mcl", true],
    );
    const r4 = p.replies.get(4);
    assert.ok(r4 !== undefined && r4 !== "pending" && r4.outcome === "error");
    assert.match(r4.error.message, /does not make new worlds/);
  },
  "store-error-detail": async () => {
    const p = await play("store-error-detail");
    const r1 = p.replies.get(1);
    assert.ok(r1 !== undefined && r1 !== "pending");
    assert.equal(replyProblem(r1), "The browser's storage could not read or write the file.");
    assert.match(
      replyDetail(r1) ?? "",
      /^the browser's storage failed \(exportZip\): NotReadableError/,
    );
  },
  "plugin-missing-files": async () => {
    const p = await play("plugin-missing-files");
    const n = p.core.view.notices.find((x) => x.kind === "pluginNotLoaded");
    assert.ok(n !== undefined);
    assert.equal(
      n.missing,
      "The module “gizmo_core”, looked for first in C:\\MUSHclient\\worlds\\plugins\\gizmo_lib\\\n" +
        "C:\\MUSHclient\\gizmo_lib\\colours.txt (asked for as gizmo_lib\\colours.txt)",
    );
  },
  "paste-to-world": async () => {
    const p = await play("paste-to-world", {
      10: ({ core }) => {
        assert.ok(core.inputTools.sending);
        assert.equal(core.inputTools.progress?.sent, 10);
      },
      12: ({ core }) => {
        assert.equal(core.inputTools.sending, false);
        assert.equal(core.inputTools.progress?.state, "cancelled");
      },
    });
    assert.equal(p.core.inputTools.progress?.state, "done");
    assert.equal(p.core.inputTools.debugPackets, true);
  },
  "macro-edit": async () => {
    const p = await play("macro-edit", {
      9: ({ core }) => assert.deepEqual(core.history.entries, []),
    });
    assert.deepEqual(p.core.history.entries, ["score"], "a send-now macro goes into the history");
  },
  "tab-complete": async () => {
    const p = await play("tab-complete");
    const found = p.replies.get(1);
    assert.ok(found !== undefined && found !== "pending" && found.outcome === "ok");
    assert.ok(found.op === "tabComplete" && found.result.completion !== null);
    const asked = { value: "kill gob", selectionStart: 8, selectionEnd: 8, masked: false };
    assert.deepEqual(completionEdit(asked, asked, found.result.completion, "windows-1252"), {
      start: 5,
      end: 8,
      text: "goblin",
      caret: 11,
    });
    const none = p.replies.get(2);
    assert.ok(none !== undefined && none !== "pending" && none.outcome === "ok");
    assert.ok(none.op === "tabComplete" && none.result.completion === null);
  },
  "log-session": async () => {
    const path = (core: PageCore) => decodeBytes(core.view.logFile.path, "windows-1252");
    const p = await play("log-session", {
      6: ({ core }) => assert.deepEqual([core.view.logFile.open, path(core)], [false, ""]),
      7: ({ core }) => assert.equal(core.view.wrap, true),
      11: ({ core }) =>
        assert.deepEqual(
          [core.view.logFile.open, path(core)],
          [true, "C:\\MUSHclient\\logs\\Example MUD log.txt"],
        ),
      17: ({ core }) => assert.equal(core.view.wrap, false),
      19: ({ core }) => {
        // The player's cause: ticked, the input line's rules untouched.
        assert.equal(core.view.noEcho, false);
        assert.equal(core.view.playerNoEcho, true);
        assert.equal(core.commandEchoOff, true);
      },
      21: ({ core }) => assert.equal(core.commandEchoOff, false),
      23: ({ core }) =>
        assert.deepEqual(
          [core.view.logFile.open, path(core)],
          [false, "C:\\MUSHclient\\logs\\Example MUD log.txt"],
        ),
    });
    // The download setting is off: the page asked for nothing when the connection closed.
    assert.equal(p.core.view.logToDownload, null);
  },
  "world-info": async () => {
    const p = await play("world-info");
    const result = (id: number) => {
      const r = p.replies.get(id);
      assert.ok(r !== undefined && r !== "pending" && r.outcome === "ok" && r.op === "worldInfo");
      return r.result;
    };
    const before = infoPage(result(1), result(1));
    assert.equal(before[0]?.rows[0]?.value, "mud.example.org");
    assert.equal(before[2]?.rows[0]?.value, "n/a");
    assert.equal(before[4]?.rows[0]?.value, "(world is not using compression)");
    const after = infoPage(result(2), result(2));
    assert.equal(after[0]?.rows[0]?.value, "192.0.2.10");
    assert.equal(after[2]?.rows[1]?.value, "0d 01h 02m 05s");
    assert.equal(after[4]?.rows[0]?.value, "  25.0% (lower is better) MCCP v 2");
    assert.equal(after[5]?.rows[0]?.value, "1532 bytes (1 Kb)");
  },
  "world-colours": async () => {
    const p = await play("world-colours", { 2: ready });
    const result = (id: number) => {
      const r = p.replies.get(id);
      assert.ok(r !== undefined && r !== "pending" && r.outcome === "ok");
      return r.result as { colours: WorldColours };
    };
    const picked = colourSet(result(2).colours);
    // Lighter under Normal sends the eight normal colours, and sets every one the engine changed.
    const lighter = BUTTONS.normalLighter.effect;
    assert.ok(lighter.kind === "adjust");
    assert.equal(adjustInput(picked, lighter.tables).length, 8);
    const adjusted = p.replies.get(4);
    assert.ok(adjusted !== undefined && adjusted !== "pending" && adjusted.outcome === "ok");
    const sent = colourChanges(
      picked,
      adjustOutput(picked, lighter.tables, (adjusted.result as { colours: number[] }).colours),
    );
    assert.equal(sent.length, 8);
    assert.deepEqual(
      colourSet(result(5).colours).normal,
      sent.map((c) => c.rgb),
    );
    // The rename reaches the Commands page's echo colour list.
    const names = result(7).colours.customNames.map((n) => decodeBytes(n, p.core.view.encoding));
    const echo = pageFields(withCustomColourNames(configPage("commands"), names)).find(
      (f) => f.key === "echo_colour",
    );
    assert.equal(echo?.choices?.[5], "Danger");
    const refused = p.replies.get(9);
    assert.ok(refused !== undefined && refused !== "pending" && refused.outcome === "error");
  },
  "colours-file-saved": async () => {
    const p = await play("colours-file-saved", { 2: ready });
    const first = p.replies.get(2);
    assert.ok(first !== undefined && first !== "pending" && first.outcome === "ok");
    const r = first.result as { saved: boolean; path: Uint8Array };
    assert.equal(r.saved, false);
    // The page asks before replacing, in the save dialog's words.
    assert.equal(
      replaceQuestion(decodeBytes(r.path, p.core.view.encoding)),
      "C:\\MUSHclient\\worlds\\Example MUD colours.mcc already exists. Do you want to replace it?",
    );
    const second = p.replies.get(3);
    assert.ok(second !== undefined && second !== "pending" && second.outcome === "ok");
    assert.equal((second.result as { saved: boolean }).saved, true);
  },
  "colours-file-loaded": async () => {
    const p = await play("colours-file-loaded", { 2: ready });
    const loaded = p.replies.get(2);
    assert.ok(loaded !== undefined && loaded !== "pending" && loaded.outcome === "ok");
    const c = (loaded.result as { colours: WorldColours }).colours;
    assert.equal(colourSet(c).normal[2], 0x123456);
    assert.equal(decodeBytes(c.customNames[3]!, p.core.view.encoding), "Shout");
    // The refusal is MUSHclient's two message boxes.
    const refused = p.replies.get(4);
    assert.ok(refused !== undefined && refused !== "pending");
    assert.deepEqual(messageBoxes(replyProblem(refused) ?? ""), [
      "File does not have a valid MUSHclient XML signature.",
      "The file C:\\MUSHclient\\notes.txt is not in the correct format",
    ]);
  },
  "unseen-lines": async () => {
    const counts: number[] = [];
    const p = await play("unseen-lines", {
      7: ({ core }) => assert.equal(core.view.unseenLines, 1),
      10: ({ core }) => void counts.push(core.view.unseenLines),
    });
    assert.deepEqual(counts, [150]);
    // Back to none: the plain icon.
    assert.equal(p.core.view.unseenLines, 0);
  },
  "font-families": async () => {
    const p = await play("font-families", { 2: ready });
    const r = p.replies.get(1);
    assert.ok(r !== undefined && r !== "pending" && r.outcome === "ok" && r.op === "fontFamilies");
    // The page offers the fixed-pitch families, with the world's own font.
    assert.deepEqual(fontChoices(r.result.families, [], "Courier New"), [
      "Courier New",
      "Dina",
      "Tiny Fixed",
    ]);
  },
  "echo-off": async () => {
    const p = await play("echo-off", {
      9: ({ core }) => assert.equal(core.view.noEcho, true),
      10: ({ core }) => assert.deepEqual(core.history.entries, [], "the password is not kept"),
      11: ({ core }) => assert.equal(core.view.noEcho, false),
    });
    assert.deepEqual(p.core.history.entries, []);
  },
  "echo-off-race": async () => {
    const p = await play(
      "echo-off-race",
      {
        9: ({ core }) => assert.deepEqual(core.history.entries, ["s3cret"], "not known yet"),
        11: ({ core }) => assert.deepEqual(core.history.entries, [], "forgotten"),
        13: ({ core }) => assert.deepEqual(core.history.entries, []),
      },
      { hideTyping: true },
    );
    assert.deepEqual(p.core.history.entries, []);
  },
  "output-font": async () => {
    const p = await play("output-font", {
      5: ({ core }) => {
        assert.equal(core.view.outputFont?.name, "Courier New");
        assert.equal(core.view.outputFont?.points, 10);
        assert.equal(core.view.outputFont?.pixelOffset, 1);
      },
      7: ({ core }) => assert.equal(core.view.outputFont?.points, 12),
    });
    assert.equal(p.core.view.outputFont, null, "the world closed: the page's own font");
  },
  "output-font-file": async () => {
    const logged = (p: Played, re: RegExp) => p.core.view.log.filter((l) => re.test(l.text)).length;
    const p = await play("output-font-file", {
      8: (q) => {
        const files = q.core.fontFiles.take();
        assert.deepEqual(
          files.map((f) => [f.family, f.weight, f.path]),
          [["WebMUSH Test Wide", "400", "C:\\MUSHclient\\worlds\\plugins\\wide.ttf"]],
        );
        assert.equal(
          logged(q, /using the font file C:\\MUSHclient\\worlds\\plugins\\wide\.ttf/),
          1,
        );
      },
    });
    assert.equal(
      logged(p, /"FixedSys" is a bitmap font .* which a browser cannot draw as text/),
      1,
    );
    assert.equal(p.core.fontFiles.take().length, 0);
  },
  "notepad-made": async () => {
    const p = await play("notepad-made", {
      9: (q) => {
        assert.equal(q.core.notepads.front, 1);
        assert.equal(q.core.notepads.pad(1)?.text, "one\r\n" + "x".repeat(100));
      },
    });
    const pads = p.core.notepads;
    assert.deepEqual(
      pads.pads.map((n) => n.title),
      ["Review", "Trigger: tells"],
    );
    assert.equal(pads.front, 1, "a notepad made by appending stays behind");
    const look = pads.pad(1)?.look;
    assert.deepEqual(
      [look?.readOnly, look?.font.name, look?.font.weight],
      [true, "Courier New", 700],
    );
  },
  "notepad-edited": async () => {
    const p = await play("notepad-edited");
    assert.equal(p.core.notepads.pad(1)?.text, "fresh", "the replacement wins over the typing");
    assert.deepEqual(p.core.notepads.takeWork(1), { kind: "set", value: "fresh", caret: "end" });
  },
  "notepad-closed": async () => {
    const p = await play("notepad-closed", {
      20: (q) => {
        // The page's own question first: changed, with text, and a method that asks.
        assert.deepEqual(q.core.notepads.closeStep(2), { kind: "ask", name: "Scratch" });
      },
    });
    assert.deepEqual(p.core.notepads.pads, []);
    assert.deepEqual(
      p.answers.map((a) => a.status),
      ["answered", "answered"],
    );
  },
  "window-effects": async () => {
    const p = await play("window-effects", {
      12: ({ core }) => {
        const req = core.view.dialog?.request;
        assert.ok(req?.type === "menu");
        assert.equal(req.place, "input");
        assert.equal(req.selected, 2);
      },
    });
    assert.deepEqual(
      p.env.controlled.filter((c) => c.startsWith("window ")),
      [
        'window {"op":"outputBackground","colour":3351057}',
        'window {"op":"frameBackground","colour":4210752}',
        'window {"op":"flash"}',
        'window {"op":"activate"}',
        'window {"op":"toolbar","which":4,"float":false,"side":2,"top":0,"left":0}',
      ],
    );
    assert.deepEqual(p.answers, [{ ask: 1, status: "answered", value: 2 }]);
    assert.equal(p.env.output.texts().at(-1), "Chose north");
  },
  "info-bar": async () => {
    const bar = (p: Played) => infoBarView(p.core.view.infoBar, p.core.view.encoding);
    const p = await play("info-bar", {
      6: (q) => {
        const v = bar(q);
        assert.equal(v.visible, true);
        assert.deepEqual(
          v.spans.map((s) => [s.text, s.fontFamily.split(",")[0], s.fontSize]),
          [
            ["Example MUD", '"Arial"', "12pt"],
            ["  HP: ", '"Arial"', "10pt"],
            ["gggg", '"Webdings"', "10pt"],
          ],
        );
        assert.equal(v.spans[0]!.fontWeight, "bold");
      },
      8: (q) => assert.deepEqual(bar(q).spans, []),
      9: (q) => assert.equal(bar(q).visible, false),
    });
    assert.equal(p.core.view.infoBar?.visible, false, "the bar outlives the world");
  },
  "folder-dropped": async () => {
    const p = await play("folder-dropped");
    const plan = p.replies.get(1);
    assert.ok(plan !== undefined && plan !== "pending" && plan.outcome === "ok");
    assert.ok(plan.op === "planImport");
    const picked = [
      {
        name: asciiBytes("Some_Plugin.xml"),
        data: asciiBytes("<muclient/>"),
        folder: asciiBytes("Some_Plugin"),
      },
      {
        name: asciiBytes("a.lua"),
        data: asciiBytes("return 1"),
        folder: asciiBytes("Some_Plugin\\modules"),
      },
      {
        name: asciiBytes("c.wav"),
        data: asciiBytes("RIFF"),
        folder: asciiBytes("Some_Plugin\\sounds"),
      },
    ];
    const shown = new ImportPlan(picked, plan.result);
    assert.deepEqual(
      shown.rows.map((r) => [r.source, r.target]),
      [
        ["Some_Plugin\\Some_Plugin.xml", "C:\\MUSHclient\\worlds\\plugins\\Some_Plugin.xml"],
        ["Some_Plugin\\modules\\a.lua", "C:\\MUSHclient\\worlds\\plugins\\modules\\a.lua"],
        ["Some_Plugin\\sounds\\c.wav", "C:\\MUSHclient\\worlds\\plugins\\sounds\\c.wav"],
      ],
    );
    const request = shown.request();
    assert.ok(request?.op === "importFiles");
    assert.equal(request.files.length, 3, "every file from the folder goes, with its folder");
    const done = p.replies.get(2);
    assert.ok(done !== undefined && done !== "pending" && done.outcome === "ok");
    assert.ok(done.op === "importFiles");
    assert.deepEqual(pluginsToInstall(done.result), [
      "C:\\MUSHclient\\worlds\\plugins\\Some_Plugin.xml",
    ]);
  },
  "files-export-only": async () => {
    const p = await play("files-export-only", {
      2: ({ core }) => {
        assert.equal(core.view.phase, "exportOnly");
        assert.deepEqual(core.view.exportOnly, { files: 2, folders: 3, unreadable: false });
        assert.match(exportOnlyMessage(2, 3), /^WebMUSH could not open all of its files/);
      },
    });
    const outcome = (id: number) => {
      const r = p.replies.get(id);
      assert.ok(r !== undefined && r !== "pending");
      return r;
    };
    const partial = outcome(2);
    assert.ok(partial.outcome === "ok" && partial.op === "exportEverything");
    const named = (xs: readonly { readonly path: Uint8Array }[] | undefined) =>
      (xs ?? []).map((x) => decodeBytes(x.path, "windows-1252"));
    assert.deepEqual(named(partial.result.notExported), ["worlds\\Far.mcl"]);
    assert.deepEqual(named(partial.result.notLatest), ["worlds\\plugins\\far.xml"]);
    const said = stepText({
      step: "exported",
      name: "copy.zip",
      files: partial.result.files,
      bytes: 22,
      notExported: named(partial.result.notExported).map((path) => ({ path, reason: "r" })),
      notLatest: named(partial.result.notLatest).map((path) => ({ path, reason: "r" })),
      notCarried: [],
      marks: 0,
    });
    assert.ok(said !== null && !said.includes("Every one"), "never called complete");
    assert.match(said, /may not hold the latest changes: worlds\\plugins\\far\.xml/);
    const whole = outcome(3);
    assert.ok(whole.outcome === "ok" && whole.op === "exportEverything");
    assert.equal(whole.result.notExported.length, 0);
    assert.equal((whole.result.notLatest ?? []).length, 0);
    assert.deepEqual(named(whole.result.notCarried), ["worlds\\Far.mcl:Zone.Identifier"]);
    assert.equal(whole.result.marks, 2);
    assert.equal(outcome(4).outcome, "error");
    assert.equal(p.core.view.phase, "exportOnly", "the page stays on the panel until reloaded");
  },
  "unknown-message": async () => {
    const p = await play("unknown-message");
    assert.equal(p.core.view.phase, "ready", "an unknown message is not fatal");
    const texts = p.core.view.log.map((l) => l.text);
    assert.ok(texts.includes("ignored an unknown message from the page: teleport"));
    assert.ok(texts.includes("ignored an unknown message from the engine: sparkle"));
  },
};

for (const [name, check] of Object.entries(PLAYED)) {
  test(`conversation ${name}: the page follows it`, check);
}

test("a message with another protocol version is reported, never handled", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.receive({ version: PROTOCOL_VERSION + 1, kind: "ready", worlds: [], degraded: [] });
  assert.equal(core.view.phase, "failed");
  assert.equal(core.view.failure, VERSION_MISMATCH);
  assert.match(core.view.log.at(-1)?.text ?? "", /protocol version 2/);
});

test("a malformed message is logged and the page carries on", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.receive({ version: PROTOCOL_VERSION, kind: "lines" });
  core.receive("not even an object");
  assert.match(core.view.log[0]?.text ?? "", /could not handle a lines message/);
  assert.match(core.view.log[1]?.text ?? "", /unknown message from the engine: string/);
});

test("the answer window's size matches the start message the conversations expect", () => {
  assert.equal(ANSWER_WINDOW.BYTES, 65600);
  assert.equal(STOP_SIGNAL.BYTES, 12);
});
