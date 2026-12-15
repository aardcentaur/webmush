// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The DOM edge of the input line's features that are not typing:
//
// - macro keys (macros.ts), caught after the keys scripts bound and before
//   the input line and the browser, while the input line or the output has
//   the focus;
// - Paste to World and Send File (sendtext.ts): the clipboard read with the
//   player's click (a box to paste into when the browser refuses), a file
//   picked with a file input of this module's own, MUSHclient's question with
//   every setting open to change, and a progress line with Cancel above the
//   input line;
// - the Shift+Tab menu of function names (functionmenu.ts), a list box over
//   the input line chosen with the arrow keys and Enter or the mouse, closed
//   by Escape;
// - the input line in the world's input font (inputfont.ts);
// - the packet debugging switch, beside the debug log.
//
// While the input line is masked for a password none of these reads,
// changes or sends it.

import type { SendSource } from "../protocol/input.ts";
import type { PageMenuCommand } from "../protocol/session.ts";
import type { PageCore } from "./core.ts";
import { registerFontFiles } from "./dom-fontfiles.ts";
import { button, el } from "./dom-kit.ts";
import {
  chooseItem,
  type MenuItem,
  menuItems,
  type MenuWord,
  NO_MATCHES,
  opensMenu,
} from "./functionmenu.ts";
import type { Outcome } from "./history.ts";
import { inputStyle } from "./inputfont.ts";
import { macKeyText } from "./keys.ts";
import { macroForCommand, macroForKey, macrosFrom, macroStep } from "./macros.ts";
import { cssFamily, fontAvailable } from "./outputfont.ts";
import { pagePlatform } from "./platform.ts";
import { replyProblem } from "./requests.ts";
import {
  aboutToSend,
  cannotSend,
  formProblem,
  progressText,
  type SendForm,
  sendFormFrom,
  sendSettings,
} from "./sendtext.ts";
import { encodeText } from "./text.ts";

/** What the input features need from the rest of the page. */
export interface DomInputDeps {
  readonly core: PageCore;
  readonly input: HTMLInputElement;
  /** The page-drawn discs over a masked line, drawn in the line's font. */
  readonly inputMask: HTMLElement;
  /** The output area: keys pressed there reach the macros too. */
  readonly area: HTMLElement;
  /**
   * Whether the input line shows dots now (echo off and the player hides
   * typing then). Rules about secrecy go by the core's `view.noEcho` instead.
   */
  masked(): boolean;
  /** Carries out a history outcome (set the line, or ask about replacing typing). */
  apply(o: Outcome): void;
  /** Asks a yes-or-no question in the bar over the input line; `yes` runs on yes. */
  ask(question: string, yesLabel: string, yes: () => void): void;
  /** Measures a CSS font's width of a string. */
  measure(font: string, text: string): number;
  /** The page state measured again and sent. */
  pushState(): void;
}

export class DomInput {
  /** The progress line, placed above the input line. */
  readonly progress = el("div", "send-progress");
  /** The packet debugging switch, placed with the debug log. */
  readonly debugSwitch = el("label", "debug-packets");
  /** The question and the paste box, modal dialogs. */
  readonly dialog = el("dialog", "send-dialog");
  /** The Shift+Tab menu, placed over the input line. */
  readonly menu = el("div", "function-menu");
  readonly #deps: DomInputDeps;
  readonly #file = el("input", "send-file-input");
  readonly #debugBox = el("input", "debug-packets-box");
  readonly #list = el("select", "function-list");
  #menuWord: MenuWord | null = null;
  /** The progress line shows a sending's progress (not a message of its own). */
  #showingProgress = false;
  #menuItems: MenuItem[] = [];
  #fontKey = "";

  constructor(deps: DomInputDeps) {
    this.#deps = deps;
    const c = deps.core;
    this.progress.hidden = true;
    this.progress.setAttribute("role", "status");
    this.#file.type = "file";
    this.#file.accept = ".mud,.mush,.txt,text/plain";
    this.#file.hidden = true;
    this.#file.addEventListener("change", () => {
      const file = this.#file.files?.[0];
      this.#file.value = "";
      if (file === undefined) return;
      void file.arrayBuffer().then((data) => this.#confirm("file", new Uint8Array(data)));
    });
    this.#debugBox.type = "checkbox";
    this.#debugBox.addEventListener("change", () => {
      // Only a world's core dumps packets; with none open the switch stays off.
      if (c.view.world.state === "open") c.inputTools.setDebugPackets(this.#debugBox.checked);
      this.render();
    });
    this.debugSwitch.append(
      this.#debugBox,
      " Debug packets: dump what the MUD sends and what is sent to it into a notepad " +
        "(or to plugins that ask). A password is never dumped.",
    );
    this.dialog.addEventListener("click", (e) => {
      if (e.target === this.dialog) this.dialog.close();
    });
    this.dialog.addEventListener("close", () => deps.input.focus());
    this.menu.hidden = true;
    this.menu.setAttribute("aria-label", "Functions");
    this.#list.setAttribute("aria-label", "Functions starting with the word at the caret");
    this.menu.append(this.#list);
    this.#list.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.#choose(this.#list.selectedIndex);
      } else if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        this.#closeMenu();
      }
    });
    this.#list.addEventListener("click", (e) => {
      if (e.target instanceof HTMLOptionElement) this.#choose(e.target.index);
    });
    this.#list.addEventListener("blur", () => {
      // A click elsewhere closes the menu, as a dialog's would.
      setTimeout(() => {
        if (document.activeElement !== this.#list) this.#closeMenu(false);
      }, 0);
    });
  }

  /** The file input, which the page keeps out of sight. */
  get fileInput(): HTMLInputElement {
    return this.#file;
  }

  // --- Macros -------------------------------------------------------------------------

  /**
   * A key pressed while the input line or the output has the focus, after
   * the keys scripts bound: true when it was a macro with something to do.
   */
  macroKey(e: KeyboardEvent): boolean {
    if (e.isComposing || e.defaultPrevented) return false;
    const name = macroForKey(
      {
        code: e.code,
        key: e.key,
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        meta: e.metaKey,
      },
      pagePlatform(),
    );
    if (name === null) return false;
    return this.#runMacro(name);
  }

  /** Runs a macro; false when it has nothing to do (empty, masked, no world). */
  #runMacro(name: string): boolean {
    const d = this.#deps;
    const c = d.core;
    const v = c.view;
    if (v.world.state !== "open") return false;
    const options = v.worldOptions;
    const option = options?.["do_not_add_macros_to_command_history"];
    const noHistory = option === true || (typeof option === "number" && option !== 0);
    const step = macroStep(
      macrosFrom(options, v.encoding),
      name,
      {
        masked: d.masked(),
        echoOff: v.noEcho,
        current: d.input.value,
        noHistory,
        worldName: v.worldText,
      },
      c.history,
    );
    switch (step.kind) {
      case "none":
        return false;
      case "send":
        c.sendMacro(step.text, step.history);
        return true;
      case "line":
        d.input.focus();
        d.apply(step.outcome);
        return true;
      case "insert":
        d.input.focus();
        if (!document.execCommand("insertText", false, step.text)) {
          d.input.setRangeText(
            step.text,
            d.input.selectionStart ?? 0,
            d.input.selectionEnd ?? 0,
            "end",
          );
          d.input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        c.commandLineChanged();
        return true;
      case "ask":
        d.ask(step.question, "Quit", () => c.sendMacro(step.text, !noHistory));
        return true;
    }
  }

  // --- DoCommand ------------------------------------------------------------------------

  /** `DoCommand`'s commands for these features. */
  menuCommand(command: PageMenuCommand): void {
    const c = this.#deps.core;
    switch (command) {
      case "PasteToMush":
        this.pasteToWorld();
        return;
      case "PasteFile":
        this.sendFile();
        return;
      case "CompleteFunction":
        this.#deps.input.focus();
        this.#openMenu();
        return;
      case "DebugIncomingPackets":
        if (c.view.world.state !== "open") return;
        c.inputTools.setDebugPackets(!c.inputTools.debugPackets);
        this.render();
        return;
    }
    const macro = macroForCommand(command);
    if (macro === null) return;
    if (macro.needsConnection && c.view.connection.state !== "connected") return;
    this.#runMacro(macro.name);
  }

  // --- Paste to World and Send File ---------------------------------------------------

  #refused(): string | null {
    const c = this.#deps.core;
    return cannotSend({
      connected: c.view.connection.state === "connected",
      masked: this.#deps.masked() || c.view.noEcho,
    });
  }

  #say(text: string): void {
    this.#showingProgress = false;
    this.progress.replaceChildren(
      el("span", "send-text", text),
      button("Dismiss", "send-dismiss", () => {
        this.progress.hidden = true;
        this.#deps.input.focus();
      }),
    );
    this.progress.hidden = false;
  }

  /** Paste to World: the clipboard's text, read with the player's consent. */
  pasteToWorld(): void {
    const why = this.#refused();
    if (why !== null) {
      this.#say(why);
      return;
    }
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard === undefined || typeof clipboard.readText !== "function") {
      this.#pasteBox("This browser does not let the page read the clipboard.");
      return;
    }
    clipboard.readText().then(
      (text) => this.#pasted(text),
      () => this.#pasteBox("The browser did not let the page read the clipboard."),
    );
  }

  #pasted(text: string): void {
    if (text === "") {
      this.#say("The clipboard holds no text.");
      return;
    }
    this.#confirm("paste", encodeText(text, this.#deps.core.view.encoding));
  }

  /** The box to paste into when the clipboard cannot be read, with a button to try again. */
  #pasteBox(why: string): void {
    const area = el("textarea", "send-paste");
    area.rows = 8;
    area.cols = 60;
    area.spellcheck = false;
    const keys = pagePlatform() === "mac" ? macKeyText("Cmd+V") : "Ctrl+V or Cmd+V";
    const said = el("p", "note", `${why} Paste into the box (${keys}), then Send.`);
    const tryAgain = button("Paste from clipboard", "send-try", () => {
      navigator.clipboard?.readText().then(
        (t) => (area.value = t),
        () => (said.textContent = "The browser refused again. Paste into the box, then Send."),
      );
    });
    this.dialog.replaceChildren(
      el("h2", "", "Paste to world"),
      said,
      tryAgain,
      area,
      el(
        "div",
        "form-buttons",
        button("Send", "send-ok", () => {
          this.dialog.close();
          this.#pasted(area.value);
        }),
        button("Cancel", "send-cancel", () => this.dialog.close()),
      ),
    );
    this.dialog.showModal();
    area.focus();
  }

  /** Send File: a file the player picks. */
  sendFile(): void {
    const why = this.#refused();
    if (why !== null) {
      this.#say(why);
      return;
    }
    const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
    if (activation === undefined || activation.isActive) {
      this.#file.click();
      return;
    }
    // A picker opens only from a click: a script's command offers one.
    this.dialog.replaceChildren(
      el("h2", "", "Send a file to the world"),
      el("p", "", "A script asked to send a file to the world."),
      el(
        "div",
        "form-buttons",
        button("Choose a file…", "send-ok", () => {
          this.dialog.close();
          this.#file.click();
        }),
        button("Cancel", "send-cancel", () => this.dialog.close()),
      ),
    );
    this.dialog.showModal();
  }

  /** MUSHclient's question, when the world asks for it; then the sending. */
  #confirm(source: SendSource, text: Uint8Array): void {
    const c = this.#deps.core;
    const why = this.#refused();
    if (why !== null) {
      this.#say(why);
      return;
    }
    const { form, confirm } = sendFormFrom(c.view.worldOptions, source, c.view.encoding);
    if (!confirm) {
      this.#send(source, text, form);
      return;
    }
    const field = (label: string, value: string, multi: boolean) => {
      const input = multi ? el("textarea", "") : el("input", "");
      input.value = value;
      if (input instanceof HTMLTextAreaElement) input.rows = 2;
      input.spellcheck = false;
      return { input, row: el("label", "send-field", label, input) };
    };
    const pre = field("Preamble", form.preamble, true);
    const linePre = field("Line preamble", form.linePreamble, false);
    const linePost = field("Line postamble", form.linePostamble, false);
    const post = field("Postamble", form.postamble, true);
    const number = (label: string, value: number) => {
      const input = el("input", "");
      input.type = "number";
      input.value = String(value);
      return { input, row: el("label", "send-field", label, input) };
    };
    const delay = number("Delay between lines (milliseconds)", form.delay);
    const per = number("Delay after every this many lines", form.perLines);
    const check = (label: string, value: boolean) => {
      const input = el("input", "");
      input.type = "checkbox";
      input.checked = value;
      return { input, row: el("label", "send-check", input, ` ${label}`) };
    };
    const softcode = check("Commented softcode", form.commentedSoftcode);
    const echo = check("Echo to the output", form.echo);
    const problem = el("p", "send-problem");
    problem.setAttribute("role", "alert");
    const ok = button("Send", "send-ok", () => {
      const edited: SendForm = {
        preamble: pre.input.value,
        linePreamble: linePre.input.value,
        linePostamble: linePost.input.value,
        postamble: post.input.value,
        commentedSoftcode: softcode.input.checked,
        delay: Number(delay.input.value),
        perLines: Number(per.input.value),
        echo: echo.input.checked,
      };
      const wrong = formProblem(edited);
      if (wrong !== null) {
        problem.textContent = wrong;
        return;
      }
      this.dialog.close();
      this.#send(source, text, edited);
    });
    this.dialog.replaceChildren(
      el("h2", "", source === "paste" ? "Paste to world" : "Send file to world"),
      el("p", "send-message", aboutToSend(text, c.view.worldText)),
      pre.row,
      linePre.row,
      linePost.row,
      post.row,
      delay.row,
      per.row,
      softcode.row,
      echo.row,
      problem,
      el(
        "div",
        "form-buttons",
        ok,
        button("Cancel", "send-cancel", () => this.dialog.close()),
      ),
    );
    this.dialog.showModal();
    ok.focus();
  }

  #send(source: SendSource, text: Uint8Array, form: SendForm): void {
    const c = this.#deps.core;
    const why = this.#refused();
    if (why !== null) {
      this.#say(why);
      return;
    }
    c.inputTools.send(source, text, sendSettings(form, c.view.encoding));
    this.render();
  }

  // --- The Shift+Tab menu -------------------------------------------------------------

  /**
   * Shift+Tab in the input line: true when it opened the menu (a word just
   * before the caret, the line not masked); otherwise the browser moves the
   * focus backwards, as it always has.
   */
  shiftTab(e: KeyboardEvent): boolean {
    if (e.key !== "Tab" || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return false;
    const d = this.#deps;
    const word = opensMenu(
      d.input.value,
      d.input.selectionStart ?? 0,
      d.input.selectionEnd ?? 0,
      d.masked(),
    );
    if (word === null || d.core.view.world.state !== "open") return false;
    e.preventDefault();
    this.#openMenu(word);
    return true;
  }

  #openMenu(found?: MenuWord): void {
    const d = this.#deps;
    const word =
      found ??
      opensMenu(d.input.value, d.input.selectionStart ?? 0, d.input.selectionEnd ?? 0, d.masked());
    if (word === null) return;
    const line = d.input.value;
    void d.core.requests.request<"functionMenu">({ op: "functionMenu" }).then((reply) => {
      if (reply.outcome !== "ok") {
        d.core.addLog("warning", `the function menu could not be shown: ${replyProblem(reply)}`);
        return;
      }
      // The line changed meanwhile, or was masked: the menu is not shown.
      if (d.input.value !== line || d.masked()) return;
      this.#menuWord = word;
      this.#menuItems = menuItems(reply.result, word.word, d.core.view.encoding);
      const options =
        this.#menuItems.length === 0
          ? [new Option(NO_MATCHES, "", true, true)]
          : this.#menuItems.map((item, i) => new Option(item.name, String(i), i === 0, i === 0));
      if (this.#menuItems.length === 0) options[0]!.disabled = true;
      this.#list.replaceChildren(...options);
      this.#list.size = Math.max(2, Math.min(12, options.length));
      this.menu.hidden = false;
      this.#list.focus();
    });
  }

  #choose(index: number): void {
    const d = this.#deps;
    const item = this.#menuItems[index];
    const word = this.#menuWord;
    this.#closeMenu();
    if (item === undefined || word === null || d.masked()) return;
    const chosen = chooseItem(d.input.value, word, item);
    // Typed in, so the browser's undo takes it back.
    d.input.setSelectionRange(0, d.input.value.length);
    if (
      !document.execCommand("insertText", false, chosen.value) ||
      d.input.value !== chosen.value
    ) {
      d.input.value = chosen.value;
      d.input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    d.input.setSelectionRange(chosen.caret, chosen.caret);
    d.core.commandLineChanged();
  }

  #closeMenu(refocus = true): void {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    this.#menuWord = null;
    this.#menuItems = [];
    if (refocus) this.#deps.input.focus();
  }

  // --- Drawing ------------------------------------------------------------------------

  /** Draws the progress line, the switch and the input font from the core's state. */
  render(): void {
    const c = this.#deps.core;
    const t = c.inputTools;
    this.#debugBox.checked = t.debugPackets;
    const p = t.progress;
    if (p !== null) {
      const sending = p.state === "sending";
      this.progress.replaceChildren(
        el("span", "send-text", progressText(p)),
        sending
          ? button("Cancel", "send-cancel", () => c.inputTools.cancel())
          : button("Dismiss", "send-dismiss", () => {
              c.inputTools.progress = null;
              this.render();
              this.#deps.input.focus();
            }),
      );
      this.progress.hidden = false;
      this.#showingProgress = true;
    } else if (this.#showingProgress) {
      this.#showingProgress = false;
      this.progress.hidden = true;
    }
    this.#applyFont();
  }

  /** The input line in the world's input font, measured again when it changes. */
  #applyFont(): void {
    const d = this.#deps;
    const c = d.core;
    const f = c.inputTools.inputFont;
    registerFontFiles(
      c.inputTools.fontFiles.take(),
      (file) => {
        c.addLog("info", `the browser has loaded the font file ${file.path} for the input line`);
        d.pushState();
        c.commandLineChanged();
      },
      (file, why) => c.addLog("warning", `the browser refused the font file ${file.path}: ${why}`),
    );
    const key = JSON.stringify(f);
    if (key === this.#fontKey) return;
    this.#fontKey = key;
    const st = inputStyle(f, "var(--font)");
    for (const target of [d.input.style, d.inputMask.style]) {
      if (st === null) {
        target.removeProperty("font-family");
        target.removeProperty("font-size");
        target.removeProperty("font-weight");
        target.removeProperty("font-style");
      } else {
        target.fontFamily = st.family;
        target.fontSize = `${st.sizePx}px`;
        target.fontWeight = st.weight;
        target.fontStyle = st.style;
      }
    }
    d.pushState();
    c.commandLineChanged();
    if (f === null || st === null) return;
    c.inputFontMeasured(fontAvailable(f.name, d.measure));
    // A font the page loads is measured again once it has loaded.
    void document.fonts.load(`${st.style} ${st.sizePx}px ${cssFamily(f.name)}`).then(
      () => {
        d.pushState();
        c.commandLineChanged();
      },
      () => undefined,
    );
  }
}
