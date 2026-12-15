// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// File > Log Session on the page (logsession.ts holds the rules): the close
// question while a log is open; otherwise the "Log game session" dialog, a
// modal with OK and Cancel, then the file name in a text field holding the
// engine's suggestion; the engine opens the log and says why when it cannot.
// And the log file downloaded when a connection closes, with a notice
// offering the download again when no click led to it (a browser may refuse
// a download the page starts by itself, and the page cannot tell).

import type { PageCore } from "./core.ts";
import { askModal, button, el } from "./dom-kit.ts";
import { downloadBytes } from "./dom-files.ts";
import {
  checkLogDialog,
  closeLogQuestion,
  downloadedText,
  downloadFailedText,
  LOG_DIALOG,
  LOG_NAME_DIALOG,
  type LogDialogValues,
  logNameProblem,
  MAX_LOG_LINES,
  replaceQuestion,
} from "./logsession.ts";
import { replyProblem } from "./requests.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** The title of MUSHclient's message boxes. */
const BOX = "MUSHclient";

/** A labelled checkbox. */
function check(label: string, on: boolean): { row: HTMLElement; box: HTMLInputElement } {
  const box = el("input");
  box.type = "checkbox";
  box.checked = on;
  return { row: el("label", "option flag", box, label), box };
}

/**
 * Shows a modal form until `ok` accepts it (resolves true) or the player
 * cancels (Cancel, Escape: resolves false). `ok` returns false to keep the
 * form open.
 */
function modalForm(
  cls: string,
  title: string,
  body: readonly HTMLElement[],
  labels: { readonly ok: string; readonly cancel: string },
  ok: () => Promise<boolean>,
  focus: HTMLElement,
): Promise<boolean> {
  const box = el("dialog", `config-dialog ${cls}`);
  const heading = el("h2", "", title);
  heading.id = `${cls}-${Date.now()}`;
  box.setAttribute("aria-labelledby", heading.id);
  const form = el("form", "");
  const okButton = el("button", "page-question-button", labels.ok);
  okButton.type = "submit";
  const cancel = button(labels.cancel, "page-question-button", () => box.close());
  form.append(...body, el("div", "form-buttons", okButton, cancel));
  box.append(heading, form);
  return new Promise((resolve) => {
    let accepted = false;
    let busy = false;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      void ok().then((done) => {
        busy = false;
        if (!done) return;
        accepted = true;
        box.close();
      });
    });
    box.addEventListener("close", () => {
      box.remove();
      resolve(accepted);
    });
    document.body.append(box);
    box.showModal();
    focus.focus();
  });
}

export class DomLogSession {
  readonly #core: PageCore;
  readonly #back: () => void;
  /** The notice offering the download again. */
  readonly bar = el("div", "log-download-bar");
  #running = false;

  constructor(core: PageCore, focusBack: () => void) {
    this.#core = core;
    this.#back = focusBack;
    this.bar.hidden = true;
  }

  /** The command: close the open log after asking, or ask for a new one and open it. */
  async run(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      if (this.#core.view.logFile.open) await this.#close();
      else await this.#open();
    } finally {
      this.#running = false;
      this.#back();
    }
  }

  #text(bytes: Uint8Array): string {
    return decodeBytes(bytes, this.#core.view.encoding);
  }

  async #message(text: string): Promise<void> {
    await askModal(BOX, text, [{ label: "OK", value: "ok" }]);
  }

  async #close(): Promise<void> {
    const name = this.#text(this.#core.view.logFile.path);
    const answer = await askModal(BOX, closeLogQuestion(name), [
      { label: "OK", value: "ok" },
      { label: "Cancel", value: "cancel" },
    ]);
    if (answer !== "ok") return;
    const reply = await this.#core.requests.request<"closeLog">({ op: "closeLog" });
    if (reply.outcome !== "ok") await this.#message(replyProblem(reply) ?? "");
  }

  async #open(): Promise<void> {
    const c = this.#core;
    const start = await c.requests.request<"logSession">({ op: "logSession" });
    if (start.outcome !== "ok") {
      await this.#message(replyProblem(start) ?? "");
      return;
    }
    const s = start.result;
    let values: LogDialogValues = {
      lines: String(s.lines),
      preamble: this.#text(s.preamble),
      output: s.output,
      commands: s.commands,
      notes: s.notes,
      append: s.append,
      worldName: s.worldName,
    };
    let lines = 0;
    if (!s.raw) {
      const answered = await this.#dialog(values);
      if (answered === null) return;
      values = answered.values;
      lines = answered.lines;
    }
    let name = this.#text(s.name);
    for (;;) {
      const typed = await this.#name(name);
      if (typed === null) return;
      name = typed;
      const ask = (replace: boolean) =>
        c.requests.request<"openLog">({
          op: "openLog",
          name: encodeText(name, c.view.encoding),
          append: values.append,
          lines,
          linesThen: s.lines,
          worldName: values.worldName,
          preamble: encodeText(values.preamble.replace(/\r?\n/g, "\r\n"), c.view.encoding),
          output: values.output,
          commands: values.commands,
          notes: values.notes,
          replace,
        });
      let reply = await ask(false);
      if (reply.outcome === "ok" && !reply.result.opened) {
        const replace = await askModal(
          BOX,
          replaceQuestion(this.#text(reply.result.path)),
          [
            { label: "Yes", value: "yes" },
            { label: "No", value: "no" },
          ],
          1,
        );
        if (replace !== "yes") continue;
        reply = await ask(true);
      }
      if (reply.outcome !== "ok") await this.#message(replyProblem(reply) ?? "");
      return;
    }
  }

  /** The "Log game session" dialog; null when cancelled. */
  async #dialog(
    v: LogDialogValues,
  ): Promise<{ readonly values: LogDialogValues; readonly lines: number } | null> {
    const linesBox = el("input", "log-lines");
    linesBox.type = "text";
    linesBox.inputMode = "numeric";
    linesBox.size = 8;
    linesBox.value = v.lines;
    linesBox.setAttribute("aria-label", `${LOG_DIALOG.include} ${LOG_DIALOG.lines}`);
    linesBox.title = `0 to ${MAX_LOG_LINES}`;
    const problem = el("p", "problem");
    problem.setAttribute("role", "alert");
    problem.hidden = true;
    const comment = el("textarea", "log-comment");
    comment.rows = 3;
    comment.value = v.preamble;
    const commentLabel = el("label", "log-comment-label", LOG_DIALOG.comment, comment);
    const output = check(LOG_DIALOG.output, v.output);
    const commands = check(LOG_DIALOG.commands, v.commands);
    const notes = check(LOG_DIALOG.notes, v.notes);
    const append = check(LOG_DIALOG.append, v.append);
    const worldName = check(LOG_DIALOG.worldName, v.worldName);
    const read = (): LogDialogValues => ({
      lines: linesBox.value,
      preamble: comment.value,
      output: output.box.checked,
      commands: commands.box.checked,
      notes: notes.box.checked,
      append: append.box.checked,
      worldName: worldName.box.checked,
    });
    let result: { values: LogDialogValues; lines: number } | null = null;
    const ok = async (): Promise<boolean> => {
      const values = read();
      let outcome = checkLogDialog(values);
      if (outcome.kind === "problem") {
        problem.textContent = outcome.text;
        problem.hidden = false;
        linesBox.focus();
        linesBox.select();
        return false;
      }
      problem.hidden = true;
      if (outcome.kind === "ask") {
        const answer = await askModal(
          BOX,
          outcome.question,
          [
            { label: "Yes", value: "yes" },
            { label: "No", value: "no" },
          ],
          1,
        );
        if (answer !== "yes") return false;
        outcome = checkLogDialog(values, true);
      }
      if (outcome.kind !== "ok") return false;
      result = { values, lines: outcome.lines };
      return true;
    };
    const accepted = await modalForm(
      "log-dialog",
      LOG_DIALOG.title,
      [
        el("p", "log-lines-row", LOG_DIALOG.include, " ", linesBox, " ", LOG_DIALOG.lines),
        problem,
        commentLabel,
        output.row,
        commands.row,
        notes.row,
        append.row,
        worldName.row,
      ],
      LOG_DIALOG,
      ok,
      linesBox,
    );
    return accepted ? result : null;
  }

  /** The file name, starting from `name`; null when cancelled. */
  async #name(name: string): Promise<string | null> {
    const field = el("input", "log-name");
    field.type = "text";
    field.value = name;
    field.spellcheck = false;
    field.setAttribute("aria-label", LOG_NAME_DIALOG.title);
    const problem = el("p", "problem");
    problem.setAttribute("role", "alert");
    problem.hidden = true;
    const ok = (): Promise<boolean> => {
      const p = logNameProblem(field.value);
      problem.textContent = p ?? "";
      problem.hidden = p === null;
      return Promise.resolve(p === null);
    };
    const accepted = await modalForm(
      "log-name-dialog",
      LOG_NAME_DIALOG.title,
      [field, problem, el("p", "note", "The log is written into your files (File > Files...).")],
      LOG_NAME_DIALOG,
      ok,
      field,
    );
    return accepted ? field.value : null;
  }

  /**
   * The log file at `path` downloaded under its own name. Started by the
   * page with no click behind it, the download is offered again in a notice.
   */
  async download(path: Uint8Array): Promise<void> {
    const reply = await this.#core.requests.request<"exportFile">({ op: "exportFile", path });
    if (reply.outcome !== "ok") {
      this.#core.addNotice({
        kind: "commandRefused",
        text: downloadFailedText(replyProblem(reply) ?? ""),
        detail: null,
        key: null,
        lasting: true,
      });
      return;
    }
    const name = this.#text(reply.result.name);
    const data = reply.result.data;
    const save = (): void => downloadBytes(name, data, "text/plain");
    const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
    save();
    if (activation?.isActive === true) return;
    const dismiss = (): void => {
      this.bar.hidden = true;
      this.bar.replaceChildren();
      this.#back();
    };
    this.bar.replaceChildren(
      el("span", "", downloadedText(name), " "),
      button("Download", "log-download", () => {
        save();
        dismiss();
      }),
      button("Dismiss", "log-download-dismiss", dismiss),
    );
    this.bar.hidden = false;
  }
}
