// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The one place the page carries out MUSHclient's menu and toolbar commands:
// the menu bar, the toolbars, the accelerator keys and a script's
// `DoCommand` all come here. Which commands exist, and the rules each
// follows, are in commandrun.ts; whether one can be used now is menus.ts's
// (`menuItemState`); this file does each with the page's elements.

import type { PageCore } from "./core.ts";
import type { CommandId } from "./commands.ts";
import type { PageCommandId } from "./commandrun.ts";
import {
  connectOrDisconnect,
  copySource,
  isPageCommand,
  mailFromSelection,
  pageOf,
  savedText,
  selectAllTarget,
  selectionFile,
  urlFromSelection,
} from "./commandrun.ts";
import type { DomAbout } from "./dom-about.ts";
import type { DomFileBrowser } from "./dom-filebrowser.ts";
import { downloadBytes } from "./dom-files.ts";
import type { DomInput } from "./dom-input.ts";
import type { DomKeptSelection } from "./dom-keptselection.ts";
import type { DomNotepads } from "./dom-notepads.ts";
import type { DomOutput } from "./dom-output.ts";
import type { DomWorldPanel } from "./dom-worldpanel.ts";
import type { DomWorlds } from "./dom-worlds.ts";
import type { Outcome } from "./history.ts";
import { macKeyText } from "./keys.ts";
import type { MenuInput } from "./menus.ts";
import { menuItemState } from "./menus.ts";
import { pagePlatform } from "./platform.ts";
import { replyProblem } from "./requests.ts";
import { decodeBytes } from "./text.ts";

/** What carrying out the commands needs from the page. */
export interface CommandDeps {
  readonly core: PageCore;
  readonly input: HTMLInputElement;
  /** The output's lines. */
  readonly lines: HTMLElement;
  readonly output: DomOutput;
  readonly kept: DomKeptSelection;
  readonly worlds: DomWorlds;
  readonly worldPanel: DomWorldPanel;
  readonly fileBrowser: DomFileBrowser;
  readonly notepads: DomNotepads;
  readonly inputUi: DomInput;
  readonly about: DomAbout;
  /** File > Log Session (dom-logsession.ts). */
  readonly logSession: { run(): Promise<void> };
  /** The page's state for the menus, as `menuItemState` reads it. */
  readonly state: () => MenuInput;
  /** The input line holds a secret (the MUD has echo off) or shows dots. */
  readonly masked: () => boolean;
  /** The element the player is in: the focus, or where it was before a bar took it. */
  readonly focusOwner: () => Element | null;
  /** Carries out a history outcome (set the line, or ask about replacing typing). */
  readonly apply: (o: Outcome) => void;
  readonly find: {
    /** Opens the find bar with the focus in it. */
    open(): void;
    /** Finds again: older (`true`), newer (`false`), or the direction of the last find. */
    again(up: boolean | null): void;
    /** Whether there is a text to find again. */
    has(): boolean;
  };
  readonly bars: {
    /** Shows or hides a bar, remembering the choice. */
    toggle(which: "toolbar" | "world" | "status" | "debugLog"): void;
    /** Both toolbars back in the top row, in their order. */
    reset(): void;
  };
  /** Writes text to the clipboard; true when the browser took it. */
  readonly writeClipboard: (text: string) => Promise<boolean>;
  /** Opens an address the shared rule allows, in a new tab. */
  readonly openUrl: (url: string) => void;
  /** The output shows its scroll bar (a script can hide it). */
  readonly scrollBarShown: () => boolean;
}

/**
 * The command runner: `run` carries out a command, whether the player chose
 * it (a menu item, a toolbar button, a key) or a script asked for it with
 * `DoCommand`. It does nothing for a command that is absent or cannot be
 * used now, without an error.
 */
export function commandRunner(d: CommandDeps): {
  run(id: CommandId): void;
} {
  const c = d.core;
  const say = (text: string): void =>
    c.addNotice({ kind: "commandRefused", text, detail: null, key: null, lasting: false });

  /** The output's selection as a copy gives it, the kept one included; null for none. */
  const outputText = (): string | null => d.output.selectedText() ?? d.kept.text();

  const inputSelection = (): string => {
    const i = d.input;
    const start = i.selectionStart ?? 0;
    const end = i.selectionEnd ?? 0;
    return i.value.slice(Math.min(start, end), Math.max(start, end));
  };

  /** Text typed into the input line at the caret, so the browser's undo takes it back. */
  const typeIn = (text: string): void => {
    const i = d.input;
    i.focus();
    if (!document.execCommand("insertText", false, text)) {
      i.setRangeText(text, i.selectionStart ?? 0, i.selectionEnd ?? 0, "end");
      i.dispatchEvent(new Event("input", { bubbles: true }));
    }
    c.commandLineChanged();
  };

  const copy = (): void => {
    const source = copySource({
      output: outputText(),
      input: inputSelection(),
      masked: d.masked(),
    });
    if (source === null) return;
    void d.writeClipboard(source.text).then((ok) => {
      if (!ok) say("The browser would not let the page put the text on the clipboard.");
    });
  };

  const cut = (): void => {
    if (d.masked()) return;
    const text = inputSelection();
    if (text === "") return;
    void d.writeClipboard(text).then((ok) => {
      if (!ok) {
        say("The browser would not let the page put the text on the clipboard.");
        return;
      }
      typeIn("");
    });
  };

  const paste = (): void => {
    if (d.masked()) return;
    const clipboard = navigator.clipboard as Clipboard | undefined;
    const refused = (): void =>
      say(
        "The browser would not give the page the clipboard's text. Paste it into the input " +
          `line with the keyboard (${
            pagePlatform() === "mac" ? macKeyText("Cmd+V") : "Ctrl+V, or Cmd+V on a Mac"
          }) instead.`,
      );
    if (clipboard === undefined || typeof clipboard.readText !== "function") {
      refused();
      return;
    }
    clipboard.readText().then((text) => {
      if (!d.masked()) typeIn(text.replace(/\r?\n/g, " "));
    }, refused);
  };

  const selectAll = (): void => {
    const target = selectAllTarget({
      inputFocused: d.focusOwner() === d.input,
      outputSelection: d.state().outputSelection,
    });
    if (target === "input") {
      d.input.focus();
      d.input.select();
      c.commandLineChanged();
      return;
    }
    const lines = d.lines.querySelectorAll<HTMLElement>(".line");
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first === undefined || last === undefined) return;
    d.output.select(
      { line: Number(first.dataset["id"]), offset: 0 },
      { line: Number(last.dataset["id"]), offset: (last.textContent ?? "").length },
    );
  };

  const save = (): void => {
    void c.requests.request<"saveWorld">({ op: "saveWorld" }).then((reply) => {
      const ok = reply.outcome === "ok";
      c.addNotice({
        kind: ok ? "saved" : "saveFailed",
        text: ok
          ? savedText(reply.result.savedAt, null)
          : savedText(null, replyProblem(reply) ?? ""),
        detail: null,
        key: ok ? "saved" : "saveFailed",
        lasting: !ok,
      });
    });
  };

  const saveAs = (): void => {
    const w = c.view.world;
    if (w.state !== "open") return;
    void d.worlds.files.downloadWorld(w.file, decodeBytes(w.name, w.encoding));
  };

  const saveSelection = (): void => {
    const text = outputText();
    if (text === null) return;
    const file = selectionFile(text);
    downloadBytes(file.name, new TextEncoder().encode(file.text), "text/plain;charset=utf-8");
  };

  const address = (outcome: { url: string } | { problem: string }): void => {
    if ("problem" in outcome) say(outcome.problem);
    else d.openUrl(outcome.url);
    d.input.focus();
  };

  const fullScreen = (): void => {
    const log =
      (what: string) =>
      (e: unknown): void =>
        c.addLog("info", `the browser refused to ${what} full screen: ${String(e)}`);
    if (document.fullscreenElement !== null) {
      void document.exitFullscreen().catch(log("leave"));
      return;
    }
    const root = document.documentElement;
    if (typeof root.requestFullscreen !== "function") {
      log("go")("this browser has no full screen for a page");
      return;
    }
    void root.requestFullscreen().catch(log("go"));
  };

  const showWorlds = (): void => {
    d.worlds.panel.hidden = false;
    d.worlds.panel.scrollIntoView({ block: "nearest" });
  };

  /** The World panel at the page a command opens (commandrun.ts). */
  const tab = (id: CommandId): void => {
    const page = pageOf(id);
    if (page !== null) void d.worldPanel.open(page);
  };

  const ways: Readonly<Record<PageCommandId, () => void>> = {
    New: () => {
      d.worlds.openForm();
    },
    Open: showWorlds,
    Close: () => c.closeWorld(),
    Import: () => {
      d.worlds.files.pick();
      showWorlds();
    },
    // Export... is the file browser with the focus on "Download everything".
    "page:Export": () => void d.fileBrowser.open("everything"),
    "page:Files": () => void d.fileBrowser.open(),
    Plugins: () => tab("Plugins"),
    Save: save,
    SaveAs: saveAs,
    SaveSelection: saveSelection,
    GlobalPreferences: () => tab("GlobalPreferences"),
    LogSession: () => void d.logSession.run(),
    Preferences: () => void d.worldPanel.open(),
    Undo: () => {
      if (d.masked()) return;
      d.input.focus();
      document.execCommand("undo");
      c.commandLineChanged();
    },
    Cut: cut,
    Copy: copy,
    Paste: paste,
    PasteToMush: () => d.inputUi.menuCommand("PasteToMush"),
    SelectAll: selectAll,
    // The info bar and notepads are the engine's: it carries these out as it
    // does `DoCommand ("InfoBar")` and `("NotesWorkArea")`.
    NotesWorkArea: () => c.pageCommand("NotesWorkArea"),
    FlipToNotepad: () => void d.notepads.focusFront(),
    DebugIncomingPackets: () => d.inputUi.menuCommand("DebugIncomingPackets"),
    ViewToolbar: () => d.bars.toggle("toolbar"),
    ViewWorldToolbar: () => d.bars.toggle("world"),
    ViewStatusbar: () => d.bars.toggle("status"),
    "page:DebugLog": () => d.bars.toggle("debugLog"),
    InfoBar: () => c.pageCommand("InfoBar"),
    ResetToolbars: () => d.bars.reset(),
    FullScreenMode: fullScreen,
    Connect: () => c.connect(),
    Disconnect: () => c.disconnect(),
    ActivateInputArea: () => d.input.focus(),
    NextCommand: () => d.apply(c.history.next(d.input.value)),
    PreviousCommand: () => d.apply(c.history.previous(d.input.value)),
    RepeatLastCommand: () => c.repeatLastCommand(),
    Quit: () => d.inputUi.menuCommand("Quit"),
    ClearCommandHistory: () => c.clearCommandHistory(),
    PasteFile: () => d.inputUi.menuCommand("PasteFile"),
    Start: () => d.output.scrollTo(0, d.scrollBarShown()),
    Pageup: () => d.output.page(-1),
    PageDown: () => d.output.page(1),
    End: () => d.output.toBottom(),
    LineUp: () => d.output.lines(-1),
    LineDown: () => d.output.lines(1),
    FreezeOutput: () => d.output.pause(d.output.lock.following),
    Find: () => d.find.open(),
    // MUSHclient's Find Again opens Find when there is nothing to find again.
    FindAgain: () => (d.find.has() ? d.find.again(null) : d.find.open()),
    GoToURL: () => address(urlFromSelection(outputText() ?? "")),
    SendMailTo: () => address(mailFromSelection(outputText() ?? "")),
    // The world's wrap option and the echo-off state are the engine's: it
    // carries these out as it does `DoCommand ("WrapOutput")` and
    // `("NoCommandEcho")`, and sends the new state back.
    NoCommandEcho: () => c.pageCommand("NoCommandEcho"),
    WrapOutput: () => c.pageCommand("WrapOutput"),
    ConfigureMudaddress: () => tab("ConfigureMudaddress"),
    ConfigureNameAndPassword: () => tab("ConfigureNameAndPassword"),
    ConfigureLogging: () => tab("ConfigureLogging"),
    ConfigureNotes: () => tab("ConfigureNotes"),
    ConfigureOutput: () => tab("ConfigureOutput"),
    ConfigureMxpPueblo: () => tab("ConfigureMxpPueblo"),
    ConfigureColours: () => tab("ConfigureColours"),
    ConfigureCustomColours: () => tab("ConfigureCustomColours"),
    ConfigureCommands: () => tab("ConfigureCommands"),
    ConfigureKeypad: () => tab("ConfigureKeypad"),
    ConfigureMacros: () => tab("ConfigureMacros"),
    ConfigureAutosay: () => tab("ConfigureAutosay"),
    ConfigurePasteToWorld: () => tab("ConfigurePasteToWorld"),
    ConfigureSendFile: () => tab("ConfigureSendFile"),
    ConfigureScripting: () => tab("ConfigureScripting"),
    ConfigureVariables: () => tab("ConfigureVariables"),
    ConfigureTimers: () => tab("ConfigureTimers"),
    ConfigureTriggers: () => tab("ConfigureTriggers"),
    ConfigureAliases: () => tab("ConfigureAliases"),
    Info: () => tab("Info"),
    About: () => d.about.open(),
    Connect_Or_Reconnect: () => {
      if (connectOrDisconnect(c.view.connection) === "connect") c.connect();
      else c.disconnect();
    },
    "page:FindAgainForwards": () => d.find.again(false),
    "page:FindAgainBackwards": () => d.find.again(true),
  };

  return {
    run(id: CommandId): void {
      if (!isPageCommand(id)) return;
      const s = menuItemState(id, d.state());
      if (!s.present || !s.enabled) return;
      ways[id]();
    },
  };
}
