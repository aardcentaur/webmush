// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's DOM edge: builds the layout, checks what the browser offers,
// starts the worker, and connects the player's actions and the browser's
// events to `PageCore`. All the decisions are in core.ts and the modules it
// uses; this file only reads the DOM and writes it.

import type { PageMenuCommand } from "../protocol/session.ts";
import type { PageFindings } from "../protocol/startup.ts";
import type { PageEnv, ViewPart } from "./core.ts";
import { PageCore } from "./core.ts";
import { showDialog } from "./dom-dialogs.ts";
import { DomOutput } from "./dom-output.ts";
import { DomAbout } from "./dom-about.ts";
import type { ClientConfig } from "./client.ts";
import { MANY, maskTypingDefault } from "./client.ts";
import { readSettings, retryDelayMs, SETTINGS_TIMEOUT_MS } from "../protocol/client-settings.ts";
import type { SettingsResponse } from "../protocol/client-settings.ts";
import { DomWorldPanel } from "./dom-worldpanel.ts";
import { DomFileBrowser } from "./dom-filebrowser.ts";
import { DomNotepads } from "./dom-notepads.ts";
import { DomExportOnly } from "./dom-exportonly.ts";
import { DomSpace } from "./dom-space.ts";
import { InfoBarDom } from "./dom-infobar.ts";
import { infoBarView } from "./infobar.ts";
import { DomWorlds } from "./dom-worlds.ts";
import type { Outcome } from "./history.ts";
import { keypadCommand } from "./history.ts";
import { commandKeyName } from "./keys.ts";
import { scrollNotice } from "./words.ts";
import { DomImages } from "./dom-images.ts";
import { DomNotices } from "./dom-notices.ts";
import { WATCH_MS } from "./runwatch.ts";
import { DomSound } from "./dom-sound.ts";
import { DomSurfaces } from "./dom-surfaces.ts";
import { closeFileBlock } from "../protocol/file-block.ts";
import { startFileWorker, type StorageMode } from "./fileworker.ts";
import { createSharedBlocks, findingsFrom, pageStateFrom } from "./startup.ts";
import { ThreadWorkers } from "./threads.ts";
import { cssFamily, fontAvailable, outputColumns, outputStyle } from "./outputfont.ts";
import type { MaskChange } from "./noecho.ts";
import { InputMask } from "./noecho.ts";
import { clearLine, describeMasked, guardMaskedLine } from "./dom-noecho.ts";
import { type Keys, type PointerLook, PointerLooks, type WheelMode } from "./surfaces.ts";
import { asksCompletion, byteCaret, completionEdit, type LineState } from "./tabcomplete.ts";
import { encodeText, rgbToCss } from "./text.ts";
import { sessionWarnings } from "./words.ts";
import { DomKeptSelection } from "./dom-keptselection.ts";
import { registerFontFiles, removeFontFiles } from "./dom-fontfiles.ts";
import { DomFavicon } from "./dom-favicon.ts";
import { DomPageFacts } from "./dom-pagefacts.ts";
import { DomInput } from "./dom-input.ts";
import { tabTitle } from "./pagefacts.ts";
import { DomWindowEffects } from "./dom-windowfx.ts";
import { DomLinePlace } from "./dom-maskline.ts";
import type { CommandId } from "./commands.ts";
import { isCommandId } from "./commands.ts";
import { commandRunner } from "./dom-commands.ts";
import { DomMenuBar } from "./dom-menubar.ts";
import { DomLogSession } from "./dom-logsession.ts";
import { DomStatusBar } from "./dom-statusbar.ts";
import type { FlyBySource } from "./dom-statusbar.ts";
import { DomToolbars } from "./dom-toolbars.ts";
import { localChoice } from "./dom-prefs.ts";
import type { MenuInput } from "./menus.ts";
import { commandForKey, stopsScript } from "./menukeys.ts";
import { pagePlatform } from "./platform.ts";
import { barPlacement, KeptSize } from "./pagefacts.ts";
import {
  Flag,
  SHOW_DEBUG_LOG_KEY,
  SHOW_STATUS_BAR_KEY,
  SHOW_TOOLBAR_KEY,
  SHOW_WORLD_TOOLBAR_KEY,
  ShownFlag,
} from "./pagesettings.ts";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  e.append(...children);
  return e;
}

function control(label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** The page's elements, built once. */
function layout(root: HTMLElement) {
  const parts = {
    stopBar: el("div", "stop-bar"),
    stop: control("Stop the script", "stop", () => {}),
    stopDisable: control("Stop and disable what started it", "stop-disable", () => {}),
    startup: el("div", "startup"),
    warnings: el("ul", "warnings"),
    restarting: el("div", "restarting"),
    infoBar: el("div", "info-bar"),
    area: el("div", "output-area"),
    backImage: el("canvas", "image-layer background"),
    foreImage: el("canvas", "image-layer foreground"),
    under: el("div", "layer under"),
    over: el("div", "layer over"),
    border: el("div", "text-border"),
    textBox: el("div", "text-box"),
    lines: el("div", "lines"),
    lock: control("", "scroll-lock", () => {}),
    findBar: el("form", "find-bar"),
    findText: el("input", "find-text"),
    findCase: el("input", "find-case"),
    findRegex: el("input", "find-regex"),
    findMessage: el("span", "find-message"),
    confirm: el("div", "confirm-typing"),
    probe: el("span", "probe", "0".repeat(100)),
    inputProbe: el("span", "probe", "0".repeat(100)),
    tooltip: el("div", "tooltip"),
    form: el("form", "input-line"),
    input: el("input", "command"),
    inputHint: el("span", "input-hint", "The MUD has asked for this not to be shown"),
    inputMask: el("span", "input-mask"),
    clipBar: el("div", "clip-bar"),
    linkBar: el("div", "link-bar"),
    main: el("div", "main"),
    log: el("ol", "log-lines"),
    // View > Debug Log shows it; hidden, it takes no room.
    debug: el("details", "debug"),
    dialogs: el("div", "dialog-layer"),
  };
  parts.clipBar.hidden = true;
  parts.clipBar.setAttribute("role", "status");
  parts.linkBar.hidden = true;
  parts.linkBar.setAttribute("role", "status");
  parts.tooltip.hidden = true;
  parts.infoBar.hidden = true;
  parts.restarting.hidden = true;
  // Shown only while a script has kept the engine busy for over a second.
  parts.stopBar.hidden = true;
  parts.stopBar.setAttribute("role", "alert");
  parts.stopBar.append(
    el(
      "span",
      "stop-text",
      "A script has been running for a while and the page is waiting for it.",
    ),
    parts.stop,
    parts.stopDisable,
  );
  parts.lock.hidden = true;
  parts.findBar.hidden = true;
  parts.confirm.hidden = true;
  parts.confirm.setAttribute("role", "alertdialog");
  parts.findText.setAttribute("aria-label", "Find in the output");
  parts.findText.spellcheck = false;
  parts.findCase.type = "checkbox";
  parts.findRegex.type = "checkbox";
  const older = el("button", "find-older", "Find older");
  older.type = "submit";
  parts.findBar.append(
    parts.findText,
    older,
    control("Find newer", "find-newer", () => {}),
    el("label", "", parts.findCase, "Match case"),
    el("label", "", parts.findRegex, "Regular expression"),
    parts.findMessage,
    control("Close", "find-close", () => {}),
  );
  parts.input.setAttribute("aria-label", "Command");
  parts.input.autocomplete = "off";
  parts.input.spellcheck = false;
  parts.textBox.setAttribute("aria-live", "off");
  parts.textBox.append(parts.lines, parts.probe);
  parts.area.append(
    parts.backImage,
    parts.under,
    parts.border,
    parts.textBox,
    parts.foreImage,
    parts.over,
    parts.tooltip,
    parts.lock,
  );
  parts.inputHint.hidden = true;
  parts.inputMask.hidden = true;
  parts.inputMask.setAttribute("aria-hidden", "true");
  parts.form.append(parts.input, parts.inputMask, parts.inputHint, parts.inputProbe);
  parts.main.append(parts.area);
  parts.debug.append(el("summary", "", "Debug log"), parts.log);
  parts.debug.hidden = true;
  // The menu bar, the toolbars and the status bar are put in place by `boot`
  // around these: the menu bar and the top row of toolbars first, the status
  // bar last.
  root.replaceChildren(
    parts.startup,
    parts.warnings,
    parts.restarting,
    parts.stopBar,
    parts.findBar,
    parts.main,
    parts.confirm,
    parts.clipBar,
    parts.linkBar,
    parts.form,
    // MUSHclient docks its info bar below the world windows.
    parts.infoBar,
    parts.debug,
    parts.dialogs,
  );
  return parts;
}

async function privateFileSystem(): Promise<boolean> {
  try {
    const storage = navigator.storage as StorageManager | undefined;
    if (storage === undefined || typeof storage.getDirectory !== "function") return false;
    await storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

const keysOf = (e: MouseEvent | KeyboardEvent): Keys => ({
  shift: e.shiftKey,
  ctrl: e.ctrlKey || e.metaKey,
  alt: e.altKey,
});

const buttonOf = (e: MouseEvent): "left" | "right" | "middle" =>
  e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";

/**
 * The copy command on a hidden text box: works only during a click or key
 * press (the browser checks), whatever the clipboard permission says.
 */
function copyCommand(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  const focused = document.activeElement;
  document.body.append(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  area.remove();
  if (focused instanceof HTMLElement) focused.focus();
  return ok;
}

/** What a page may set when it starts WebMUSH. */
export interface BootOptions {
  /** How many lines the output keeps, whatever the world's option says. */
  readonly scrollback?: number;
  /** Where the proxy lists its targets (`GET targets`); without it the page offers no new-world form. */
  readonly targetsUrl?: URL;
  /**
   * Where the server says how this client is set up (`GET client`); without
   * it the page draws itself for any number of worlds until the engine,
   * which always asks, says otherwise. An answer that is not definite is
   * asked for again; it never counts as "many".
   */
  readonly clientUrl?: URL;
  /** The client's root, where the build puts build.json and the notices. */
  readonly rootUrl?: URL;
  /** How the engine reaches its files; through the file worker when absent. */
  readonly storage?: StorageMode;
}

/** One request for the server's client settings, as it came back. */
async function askClient(url: URL): Promise<SettingsResponse> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), SETTINGS_TIMEOUT_MS);
  try {
    const r = await fetch(url, { cache: "no-store", signal: stop.signal });
    return { status: r.status, body: await r.text() };
  } catch (e) {
    return { error: stop.signal.aborted ? `no answer in ${SETTINGS_TIMEOUT_MS} ms` : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The server's client settings, asked for until the answer is definite;
 * `waiting` is told, in plain words, each time it is not and when the page
 * asks again. Without an address the page has none to ask: "many", until
 * the engine says otherwise.
 */
async function fetchClient(
  url: URL | undefined,
  waiting: (text: string) => void,
): Promise<ClientConfig> {
  if (url === undefined) return MANY;
  for (let attempt = 1; ; attempt++) {
    const answer = readSettings(await askClient(url));
    if (answer.definite) return answer.settings;
    const wait = retryDelayMs(attempt);
    waiting(
      `This page could not reach the server's settings (${answer.reason}). Nothing opens ` +
        `until it does; trying again in ${Math.round(wait / 1000)} s.`,
    );
    await new Promise((done) => setTimeout(done, wait));
  }
}

/** The class that keeps the page out of sight while `boot` puts it together. */
const BOOTING = "booting";

/**
 * Starts WebMUSH in `root` with the worker at `workerUrl`. The page stays out
 * of sight while it is put together, until its bars are drawn and the
 * player's settings applied, so its first picture is its final frame rather
 * than empty bars that then grow; however the start ends, the page is shown.
 */
export async function boot(
  root: HTMLElement,
  workerUrl: URL,
  options: BootOptions = {},
): Promise<PageCore> {
  root.classList.add(BOOTING);
  try {
    return await assemble(root, workerUrl, options);
  } finally {
    root.classList.remove(BOOTING);
  }
}

async function assemble(
  root: HTMLElement,
  workerUrl: URL,
  options: BootOptions,
): Promise<PageCore> {
  const p = layout(root);
  // --- The menu bar, the toolbars and the status bar ----------------------------------
  // Each command they offer is carried out by `runCommand` (dom-commands.ts),
  // set once the page's controls exist; until the page has its state the bars
  // draw nothing.
  let runCommand: (id: CommandId) => void = () => {};
  let barsReady = false;
  const barsInput = (): MenuInput | null => (barsReady ? menuInput() : null);
  const flyBy =
    (from: FlyBySource) =>
    (text: string | null): void =>
      statusBar.flyBy(from, text);
  const menubar = new DomMenuBar({
    input: barsInput,
    run: (id) => runCommand(id),
    flyBy: flyBy("menu"),
    fallbackFocus: () => p.input.focus(),
  });
  const toolbars = new DomToolbars({
    input: barsInput,
    run: (id) => runCommand(id),
    flyBy: flyBy("toolbar"),
  });
  const statusBar = new DomStatusBar(() => {
    const v = c.view;
    return {
      statusText: v.statusText,
      world: v.world,
      worldName: v.world.state === "open" ? v.worldText : "",
      connection: v.connection,
      frozen: !output.lock.following,
      atEnd: output.atEnd,
      lines: v.lineCount,
      logOpen: v.logFile.open,
      connectionText: v.connectionText,
      worldText: v.worldText,
      title: v.title,
    };
  });
  root.prepend(menubar.element, toolbars.top);
  p.main.prepend(toolbars.left);
  p.area.after(toolbars.right);
  p.main.after(toolbars.bottom);
  root.append(toolbars.floating, statusBar.element);
  // View > Toolbar, World Toolbar and Status Bar, kept in this browser.
  const shownBars = {
    toolbar: new ShownFlag(localChoice(SHOW_TOOLBAR_KEY)),
    world: new ShownFlag(localChoice(SHOW_WORLD_TOOLBAR_KEY)),
    status: new ShownFlag(localChoice(SHOW_STATUS_BAR_KEY)),
  };
  // View > Debug Log, kept in this browser; hidden unless kept as shown.
  const debugLog = new Flag(localChoice(SHOW_DEBUG_LOG_KEY));
  p.debug.hidden = !debugLog.on;
  // The sizes `GetInfo` reports: a hidden bar keeps the size it had when last shown.
  const keptSizes = { status: new KeptSize(), main: new KeptSize(), game: new KeptSize() };
  const sizeOf = (e: HTMLElement): { width: number; height: number } => {
    const r = e.getBoundingClientRect();
    return { width: r.width, height: r.height };
  };
  const barSizes = () => ({
    status: keptSizes.status.read(!statusBar.element.hidden, sizeOf(statusBar.element)),
    main: keptSizes.main.read(shownBars.toolbar.on, sizeOf(toolbars.element("toolbar"))),
    game: keptSizes.game.read(shownBars.world.on, sizeOf(toolbars.element("world"))),
  });
  /** Each bar shown or hidden and put where a script placed it (`SetToolBarPosition`). */
  const placeBars = (): void => {
    toolbars.place(
      { toolbar: shownBars.toolbar.on, world: shownBars.world.on },
      {
        toolbar: barPlacement(windowFx.toolbars.get(1)),
        world: barPlacement(windowFx.toolbars.get(2)),
      },
    );
    statusBar.element.hidden = !shownBars.status.on;
    queueBars();
    if (core !== null) pushState();
  };
  /** The menu bar and the toolbars drawn again for the page's state, at most once a frame. */
  let barsQueued = false;
  const drawBars = (): void => {
    barsQueued = false;
    menubar.refresh();
    toolbars.render();
  };
  const queueBars = (): void => {
    if (barsQueued || !barsReady) return;
    barsQueued = true;
    // A page out of sight gets no animation frames; the timer draws the bars there.
    const draw = (): void => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      if (barsQueued) drawBars();
    };
    const raf = requestAnimationFrame(draw);
    const timer = setTimeout(draw, 100);
  };
  const infoBar = new InfoBarDom(p.infoBar, () => p.input.focus());
  const dark = matchMedia("(prefers-color-scheme: dark)");
  let core: PageCore | null = null;
  const log = (text: string): void => core?.addLog("warning", text);
  // The width of the input line's text area, as last seen while it was
  // shown. The engine wraps the command at it while no script set a width.
  let ownTextWidth = 0;
  let inputOffscreen = false;
  const inputTextWidth = (): number => {
    if (!inputOffscreen && !p.form.hidden) {
      const st = getComputedStyle(p.input);
      ownTextWidth =
        p.input.clientWidth -
        (parseFloat(st.paddingLeft) || 0) -
        (parseFloat(st.paddingRight) || 0);
    }
    return ownTextWidth;
  };
  // Where the input line is: in the layout, out of sight, or, while out of
  // sight and masked for a password, shown over the output (dom-maskline.ts).
  const linePlace = new DomLinePlace(p.form, p.input, p.area);
  const output = new DomOutput(
    p.textBox,
    p.lines,
    (link) => core?.clickLink(link),
    () => renderLock(),
  );
  const renderLock = (): void => {
    const notice = scrollNotice(output.lock.following, output.lock.unseen);
    p.lock.hidden = notice === null;
    if (notice !== null) p.lock.textContent = notice;
    // Pause Output's tick and the status bar's PAUSE or MORE follow the view.
    if (core !== null) {
      statusBar.render();
      queueBars();
    }
    // The view paused or following again: the engine is told (GetInfo 114).
    if (core !== null) core.updatePageState(measure());
  };
  const surfaces = new DomSurfaces(p.under, p.over, log);
  const sound = new DomSound(log, (buffer) => core?.soundEnded(buffer));
  const images = new DomImages(p.backImage, p.foreImage, log);
  const windowFx = new DomWindowEffects({
    behind: p.main,
    input: p.input,
    // The flashing mark goes in front of the whole title, the count of new
    // lines included, so the count stays readable while it flashes.
    title: () => fullTitle(),
    setTitle: (t) => setTitle(t),
    redraw: () => renderEffects(),
    placed: () => placeBars(),
  });
  /** The cursor and tooltip over the output, with the cursor a script set. */
  const looks = new PointerLooks();
  const showLook = (look: PointerLook): void => {
    if (look.cursor !== null) p.area.style.cursor = look.cursor;
    p.tooltip.hidden = look.tooltip === null;
    if (look.tooltip !== null) {
      p.tooltip.textContent = look.tooltip.text;
      p.tooltip.style.left = `${look.tooltip.left}px`;
      p.tooltip.style.top = `${look.tooltip.top}px`;
    }
  };
  // Set once the page's controls exist; a script's command waits for nothing else.
  let menu: (command: PageMenuCommand) => void = () => {};
  let worker: Worker | null = null;
  let closeDialog: (() => void) | null = null;
  let frameQueued: (() => void)[] = [];

  const threadUrl = new URL("thread-worker.js", workerUrl);
  const threads = new ThreadWorkers({
    spawn: (events) => {
      const w = new Worker(threadUrl, { type: "module", name: "WebMUSH thread" });
      w.addEventListener("message", (e: MessageEvent) => events.message(e.data));
      w.addEventListener("messageerror", () => events.error("a message could not be read"));
      w.addEventListener("error", (e: Event) => {
        e.preventDefault();
        const text = e instanceof ErrorEvent && typeof e.message === "string" ? e.message : "";
        events.error(text !== "" ? text : "it stopped without saying why");
      });
      return {
        post: (message, transfer) => w.postMessage(message, transfer),
        end: () => w.terminate(),
      };
    },
    log: (level, text) => core?.addLog(level, text),
    web: () => core?.webRequester ?? null,
    files: (id) => core?.threadFiles(id),
  });
  addEventListener("pagehide", () => threads.endAll());
  const env: PageEnv = {
    threads,
    web: {
      fetch: (url, init) => fetch(url, init),
      ownHost: location.hostname,
      timer: (run, ms) => {
        const t = setTimeout(run, ms);
        return () => clearTimeout(t);
      },
    },
    post: (message, transfer) => worker?.postMessage(message, transfer),
    frame: (callback) => {
      frameQueued.push(callback);
      if (frameQueued.length === 1) {
        // A hidden page gets no animation frames; the timer keeps the text
        // current there (browsers slow it to about once a second).
        const run = (): void => {
          cancelAnimationFrame(raf);
          clearTimeout(timer);
          const due = frameQueued;
          frameQueued = [];
          for (const f of due) f();
        };
        const raf = requestAnimationFrame(run);
        const timer = setTimeout(run, 100);
      }
    },
    now: () => performance.now(),
    later: (run, ms) => void setTimeout(run, ms),
    changed: (part) => {
      render(part);
      queueBars();
    },
    output,
    surfaces,
    sound,
    openUrl: (url) => void open(url, "_blank", "noopener,noreferrer"),
    hover: (at) => showLook(looks.refreshed(at)),
    controls: {
      cursor: (css) => {
        looks.setCursor(css);
        p.area.style.cursor = css;
      },
      // A new tab opens only while the browser still counts the player's last
      // click or key press (in Chromium five seconds); `open` returns null when
      // it is refused. The opener is cut, so the page opened cannot reach this one.
      openUrl: (url) => {
        const activation = (navigator as { userActivation?: { isActive: boolean } }).userActivation;
        if (activation !== undefined && !activation.isActive) return false;
        const w = open(url, "_blank");
        if (w === null) return false;
        w.opener = null;
        return true;
      },
      outputImage: (layer, mode, image) => images.set(layer, mode, image),
      commandLine: () => ({
        text: p.input.value,
        start: p.input.selectionStart ?? p.input.value.length,
        end: p.input.selectionEnd ?? p.input.value.length,
        backward: p.input.selectionDirection === "backward",
        focused: document.activeElement === p.input && document.hasFocus(),
      }),
      setCommandLine: (text, start, end, backward) => {
        p.input.value = text;
        p.input.setSelectionRange(start, end, backward === true ? "backward" : "forward");
      },
      forgetCommandLine: () => {
        clearLine(p.input);
        mask.cleared();
        drawMask();
      },
      scrollOutput: (position, visible) => output.scrollTo(position, visible),
      pauseOutput: (paused) => output.pause(paused),
      selectOutput: (start, end) => void output.select(start, end),
      menuCommand: (command) => menu(command),
      // The input line's height in CSS pixels, 0 hiding it; the output, a
      // flexible box, takes the rest. The resize observers report the new sizes.
      // At 0 the line leaves the layout and sight but not the page: it keeps
      // the focus and takes typing, as MUSHclient's hidden command window does
      // (a plugin may draw its own bar from it), and screen readers still find
      // it by its label.
      commandHeight: (height) => {
        inputTextWidth();
        inputOffscreen = height === 0;
        linePlace.setHeight(height);
      },
      window: (action) => windowFx.apply(action),
    },
    debug: (level, text) => console.debug(`WebMUSH [${level}] ${text}`),
    // Chromium writes while the page has the focus and the clipboard
    // permission is not denied; Firefox and Safari only soon after a click or
    // key press on the page. Where the asynchronous clipboard refuses, the
    // older copy command still works inside a click. A refusal is not an error.
    writeClipboard: (text) => {
      const clipboard = navigator.clipboard as Clipboard | undefined;
      if (clipboard === undefined || typeof clipboard.writeText !== "function") {
        return Promise.resolve(copyCommand(text));
      }
      return clipboard.writeText(text).then(
        () => true,
        () => copyCommand(text),
      );
    },
  };
  core = new PageCore(
    env,
    options.scrollback === undefined ? {} : { scrollback: options.scrollback },
  );
  const c = core;
  const client = await fetchClient(options.clientUrl, (text) => {
    c.addLog("warning", text);
    p.startup.textContent = text;
    p.startup.className = "startup failed";
    p.startup.hidden = false;
    // The player waits on this: the page is shown with it.
    root.classList.remove(BOOTING);
  });
  // What depends on the client's settings, drawn from the core's view of
  // them: the page's own reading at first, the engine's once it is ready
  // (the engine's wins when the two differ).
  let drawnClient = "";
  const drawClient = (): void => {
    const v = c.view.client;
    const key = JSON.stringify(v);
    if (key === drawnClient) return;
    drawnClient = key;
    root.classList.toggle("single-mud", v.mode === "single");
  };
  const single = client.mode === "single" ? client : null;
  const worldsUi = new DomWorlds(c, {
    targetsUrl: options.targetsUrl ?? null,
    single,
    closed: () => p.input.focus(),
  });
  const about = new DomAbout();
  p.dialogs.after(about.element);
  // File > Log Session, and the notice offering a log file's download again.
  const logSession = new DomLogSession(c, () => p.input.focus());
  p.clipBar.after(logSession.bar);
  const spaceUi = new DomSpace(c, () => void worldsUi.files.downloadEverything());
  const exportOnlyUi = new DomExportOnly(c);
  p.startup.after(exportOnlyUi.element, worldsUi.banner, spaceUi.element, worldsUi.panel);
  // The World panel and the file browser share the place beside the output:
  // opening one closes the other.
  const fileBrowser = new DomFileBrowser(c, {
    closed: () => p.input.focus(),
    opening: () => worldPanel.close(false),
  });
  const worldPanel = new DomWorldPanel(
    c,
    () => p.input.focus(),
    () => fileBrowser.close(false),
  );
  p.main.append(worldPanel.element, fileBrowser.element);
  // Masking typing while echo is off follows the client's default until the
  // player chooses; the default is drawn again whenever the settings change.
  worldPanel.settings.setHideTypingDefault(maskTypingDefault(client));
  // MUSHclient's notepad windows, as tabs of a panel docked beside the output.
  const notepadsUi = new DomNotepads(c.notepads, {
    focusInput: () => p.input.focus(),
    frame: (run) => env.frame(run),
  });
  p.main.append(notepadsUi.element);
  p.dialogs.after(notepadsUi.dialogs);
  const noticesUi = new DomNotices(c, {
    showPlugins: (warnings) => {
      void (warnings ? worldPanel.openWorldWarnings() : worldPanel.open("plugins"));
    },
    focusInput: () => p.input.focus(),
  });
  // Between the bars and the output: it covers nothing, and the line it takes
  // is the output's oldest showing (the newest stays at the bottom).
  p.main.before(noticesUi.element);
  // Macro keys, Paste to World and Send File, the Shift+Tab menu, the input
  // font and the packet debugging switch (dom-input.ts).
  const inputUi = new DomInput({
    core: c,
    input: p.input,
    inputMask: p.inputMask,
    area: p.area,
    masked: () => mask.masked,
    apply: (o) => apply(o),
    ask: (question, yesLabel, yes) => {
      if (!p.confirm.hidden) return;
      const close = (): void => {
        p.confirm.hidden = true;
        p.confirm.replaceChildren();
        p.input.focus();
      };
      const keep = control("Cancel", "keep", close);
      p.confirm.replaceChildren(
        el("span", "", question),
        control(yesLabel, "replace", () => {
          close();
          yes();
        }),
        keep,
      );
      p.confirm.onkeydown = (e) => {
        if (e.key === "Escape") close();
      };
      p.confirm.hidden = false;
      keep.focus();
    },
    measure: (font, sample) => textWidthIn(font, sample),
    pushState: () => pushState(),
  });
  p.form.before(inputUi.progress, inputUi.fileInput);
  p.form.append(inputUi.menu);
  p.dialogs.after(inputUi.dialog);
  p.log.before(inputUi.debugSwitch);

  // --- The output's font: the world's own when it names one (outputfont.ts) ----------
  const measureCanvas = document.createElement("canvas").getContext("2d");
  const textWidthIn = (font: string, sample: string): number => {
    if (measureCanvas === null) return 0;
    measureCanvas.font = font;
    return measureCanvas.measureText(sample).width;
  };
  /** The line height: the world's line spacing, else the drawn font's own height, measured. */
  const fitLineHeight = (): void => {
    const box = p.textBox.style;
    const f = c.view.outputFont;
    const st = outputStyle(f, "var(--font)");
    if (st === null) return;
    if (st.lineHeight !== null) {
      box.setProperty("--out-line", `${st.lineHeight}px`);
      return;
    }
    box.setProperty("--out-line", "normal");
    const h = p.probe.getBoundingClientRect().height;
    box.setProperty("--out-line", `${Math.max(1, Math.round(h))}px`);
  };
  const applyFont = (): void => {
    const box = p.textBox.style;
    const f = c.view.outputFont;
    const st = outputStyle(f, "var(--font)");
    if (f === null) removeFontFiles();
    if (f === null || st === null) {
      for (const v of ["--out-font", "--out-size", "--out-weight", "--out-line"]) {
        box.removeProperty(v);
      }
      box.removeProperty("--out-pad-left");
      box.removeProperty("--out-pad-right");
      pushState();
      return;
    }
    box.setProperty("--out-font", st.family);
    box.setProperty("--out-size", `${st.sizePx}px`);
    box.setProperty("--out-weight", st.weight);
    box.setProperty("--out-pad-left", `${st.paddingLeft}px`);
    box.setProperty("--out-pad-right", `${st.paddingRight}px`);
    fitLineHeight();
    pushState();
    // A font file the world has for a font the browser lacks: given to the
    // browser, and the output measured again once it has loaded it. Asked
    // for when measuring shows the browser lacks the font; the answer's log
    // line says which file is used, or why the page's own font is.
    registerFontFiles(
      c.fontFiles.take(),
      (file) => {
        c.addLog("info", `the browser has loaded the font file ${file.path} for the output`);
        fitLineHeight();
        pushState();
      },
      (file, why) => c.addLog("warning", `the browser refused the font file ${file.path}: ${why}`),
    );
    c.outputFontMeasured(fontAvailable(f.name, textWidthIn));
    // A font the page loads (rather than one the system has) is measured
    // again once it has loaded, so the columns are not counted from the
    // fallback drawn meanwhile.
    void document.fonts.load(`${st.sizePx}px ${cssFamily(f.name)}`).then(
      () => {
        fitLineHeight();
        pushState();
      },
      () => undefined,
    );
  };
  document.fonts.addEventListener("loadingdone", () => {
    fitLineHeight();
    pushState();
  });

  const measure = () => {
    const rect = p.area.getBoundingClientRect();
    const style = getComputedStyle(p.lines);
    const probe = p.probe.getBoundingClientRect();
    const boxStyle = getComputedStyle(p.textBox);
    const padLeft = parseFloat(boxStyle.paddingLeft) || 0;
    const padRight = parseFloat(boxStyle.paddingRight) || 0;
    // MUSHclient's count: the width inside the text rectangle (without the
    // scroll bar), less the offset before the text, over the character width.
    const available = p.textBox.clientWidth - padRight;
    output.setMetrics(outputColumns(available, padLeft, probe.width / 100), probe.height);
    // The input line's font, measured as the output's is.
    p.inputProbe.style.font = getComputedStyle(p.input).font;
    const inputProbe = p.inputProbe.getBoundingClientRect();
    const form = p.form.getBoundingClientRect();
    // While the line is shown only for a password, the size it has out of sight.
    const frame = {
      width: rect.width,
      height: rect.height + linePlace.reportedHeight(form.height),
    };
    images.resize({ width: Math.round(rect.width), height: Math.round(rect.height) }, frame);
    return pageStateFrom({
      width: rect.width,
      height: rect.height,
      // The characters that fit where the text is drawn: inside the text
      // rectangle, less the lines' padding and scroll bar.
      textWidth: available,
      pixelOffset: padLeft,
      textHeight: p.textBox.clientHeight,
      fontFamily: style.fontFamily,
      fontSize: parseFloat(style.fontSize) || 0,
      charWidth: probe.width / 100,
      lineHeight: probe.height,
      focused: document.hasFocus() && document.visibilityState !== "hidden",
      dark: dark.matches,
      devicePixelRatio: devicePixelRatio,
      screen: { width: screen.width, height: screen.height },
      frame,
      inputFont: { charWidth: inputProbe.width / 100, lineHeight: inputProbe.height },
      inputWidth: inputTextWidth(),
      infoBar: infoBar.size(),
      scroll: { top: output.scrollTop, frozen: !output.lock.following, atEnd: output.atEnd },
      facts: pageFacts.read(),
      aliasesUtf8: worldPanel.settings.aliasesUtf8,
    });
  };
  // The window, its bars, the fixed-pitch font, the mouse, the keys held (dom-pagefacts.ts).
  const pageFacts = new DomPageFacts({
    core: c,
    bars: barSizes,
    area: p.area,
    lines: p.lines,
    input: p.input,
    push: () => c.updatePageState(measure()),
  });
  function titleNow(): string {
    return tabTitle({
      mainTitle: c.view.mainTitle,
      single: c.view.client.mode === "single" ? c.view.client.title : null,
      world: c.view.world.state === "open" ? c.view.worldText : null,
    });
  }
  /** The title led by the count of new lines, when the player's setting shows it. */
  function fullTitle(): string {
    return worldPanel.settings.badge.titleLead + titleNow();
  }
  /** The text last given to the tab's title; null before the first. */
  let titleSet: string | null = null;
  /** Sets the tab's title, only when its text changes. */
  function setTitle(text: string): void {
    if (text === titleSet) return;
    titleSet = text;
    document.title = text;
  }

  let lastConnection = "";
  let lastWorldState = "";
  let filesAsked = false;
  let optionsAsked = false;
  // The count of new lines on the tab's icon, drawn again only when its text changes.
  const favicon = new DomFavicon(document);
  const showBadge = (text: string | null): void => {
    if (text !== null) favicon.show(text);
  };
  function render(part: ViewPart): void {
    const v = c.view;
    switch (part) {
      case "startup": {
        drawClient();
        worldPanel.settings.setHideTypingDefault(maskTypingDefault(v.client));
        // Files open only to be copied out: the panel that says so and offers the download.
        exportOnlyUi.render();
        // Once the engine is ready: the store's file figures, for the storage line.
        if (v.phase === "ready" && !filesAsked) {
          filesAsked = true;
          void c.checkFiles();
        }
        // Starting and failing are shown in the worlds notice, with what can be done.
        const text = "";
        p.startup.textContent = text;
        p.startup.className = `startup ${v.phase}`;
        p.startup.hidden = text === "";
        break;
      }
      case "worlds":
        worldsUi.render();
        if (worldsUi.wanted) worldsUi.panel.hidden = false;
        // Files open only to be copied out: nothing in the worlds panel can be done.
        if (v.phase === "exportOnly") worldsUi.panel.hidden = true;
        // Once connected the output matters more than the list: fold it away.
        if (v.connection.state === "connected" && lastConnection !== "connected") {
          if (!worldsUi.formOpen) worldsUi.panel.hidden = true;
        }
        lastConnection = v.connection.state;
        if (v.world.state === "open" && !optionsAsked) {
          optionsAsked = true;
          void c.loadWorldOptions();
        } else if (v.world.state !== "open") optionsAsked = false;
        if (v.world.state !== lastWorldState) {
          lastWorldState = v.world.state;
          worldPanel.worldChanged();
        }
        statusBar.render();
        break;
      case "warnings":
        p.warnings.replaceChildren(
          ...v.warnings.map((w) => {
            const close = control("Dismiss", "warning-dismiss", () => {
              c.dismissWarning(w.id);
              p.input.focus();
            });
            close.setAttribute("aria-label", `Dismiss: ${w.text}`);
            return el("li", `warning ${w.id}`, el("span", "", w.text), close);
          }),
        );
        break;
      case "runaway":
        // The bar never takes the focus: what the player is typing stays where it is.
        p.stopBar.hidden = !v.runaway;
        break;
      case "status":
        statusBar.render();
        p.restarting.textContent = v.restarting ?? "";
        p.restarting.hidden = v.restarting === null;
        setTitle(fullTitle());
        // The device is kept awake, and leaving the page asked about (when the
        // player chose them), only while connected.
        worldPanel.settings.connected(
          v.world.state === "open" && v.connection.state === "connected",
        );
        break;
      case "dialog":
        closeDialog?.();
        closeDialog = null;
        if (v.dialog !== null) {
          // `Menu`'s list is placed by the input line, a miniwindow's menu in the output area.
          const req = v.dialog.request;
          const byInput = req.type === "menu" && req.place === "input";
          const rect = (byInput ? p.input : p.area).getBoundingClientRect();
          closeDialog = showDialog(p.dialogs, v.dialog, v.encoding, (r) => c.answerDialog(r), {
            left: rect.left,
            top: rect.top,
          });
        }
        break;
      case "paused":
        // Nothing is shown while a script waits for a dialog's answer: the dialog explains itself.
        break;
      case "notices":
        noticesUi.render();
        break;
      case "log": {
        const last = v.log[v.log.length - 1];
        if (last !== undefined) p.log.append(el("li", `log ${last.level}`, last.text));
        while (p.log.childElementCount > 500) p.log.firstElementChild?.remove();
        break;
      }
      case "effects":
        renderEffects();
        break;
      case "space":
        spaceUi.render();
        break;
      case "font":
        applyFont();
        break;
      case "echo":
        setEchoOff(v.noEcho);
        // No Command Echo's tick follows the state, whoever changed it.
        queueBars();
        break;
      case "toggles":
        // Log Session's tick, its button and the LOG pane; Wrap Output's tick.
        statusBar.render();
        queueBars();
        break;
      case "unseen":
        showBadge(worldPanel.settings.badge.setCount(v.unseenLines));
        setTitle(fullTitle());
        break;
      case "logDownload": {
        const path = v.logToDownload;
        v.logToDownload = null;
        if (path !== null) void logSession.download(path);
        break;
      }
      case "options":
        // What the World panel shows of the options follows them; a field
        // the player is editing keeps what was typed.
        worldPanel.optionsChanged();
        break;
      case "accelerators":
        worldPanel.acceleratorsChanged();
        break;
      case "inputTools":
        inputUi.render();
        break;
      case "clipboard": {
        const text = v.clipboardPending;
        p.clipBar.hidden = text === null;
        if (text === null) {
          p.clipBar.replaceChildren();
          break;
        }
        const said = el("span", "clip-said");
        p.clipBar.replaceChildren(
          el(
            "span",
            "",
            `A script put ${text.length} character${text.length === 1 ? "" : "s"} on the ` +
              "clipboard, but the browser takes text only after a click on the page. ",
          ),
          control("Copy", "clip-copy", () => {
            void c.copyPending().then((ok) => {
              if (!ok) said.textContent = "The browser refused again.";
              p.input.focus();
            });
          }),
          control("Dismiss", "clip-dismiss", () => {
            c.dismissClipboard();
            p.input.focus();
          }),
          said,
        );
        break;
      }
      case "links": {
        p.linkBar.hidden = v.links.length === 0;
        p.linkBar.replaceChildren(
          ...v.links.map((url) => {
            const a = el("a", "", url);
            a.href = url;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
            a.addEventListener("click", () => c.dismissLink(url));
            return el(
              "span",
              "",
              "A script asked to open ",
              a,
              control("Dismiss", "link-dismiss", () => c.dismissLink(url)),
            );
          }),
        );
        break;
      }
      case "input": {
        // A clicked prompt link (linkprompt.ts). A question already showing
        // is answered first, as MUSHclient's message boxes are.
        const step = v.inputFill;
        v.inputFill = null;
        if (step === null || !p.confirm.hidden) break;
        if (step.kind === "input") {
          p.input.focus();
          apply(step.outcome);
        } else if (step.kind === "connecting" || step.kind === "reconnect") {
          const close = (): void => {
            p.confirm.hidden = true;
            p.confirm.replaceChildren();
            p.input.focus();
          };
          const buttons =
            step.kind === "connecting"
              ? [control("OK", "keep", close)]
              : [
                  control("Connect", "replace", () => {
                    close();
                    c.connect();
                  }),
                  control("Cancel", "keep", close),
                ];
          p.confirm.replaceChildren(el("span", "", step.text), ...buttons);
          p.confirm.onkeydown = (e) => {
            if (e.key === "Escape") close();
          };
          p.confirm.hidden = false;
          buttons[0]?.focus();
        }
        break;
      }
    }
  }

  function renderEffects(): void {
    const v = c.view;
    statusBar.render();
    // utils.menufontsize: the height script menus are drawn in, once a script sets one.
    p.dialogs.classList.toggle("menu-font-sized", v.menuFontSize !== null);
    p.dialogs.style.setProperty(
      "--menu-font-size",
      v.menuFontSize === null ? "" : `${v.menuFontSize}px`,
    );
    setTitle(fullTitle());
    infoBar.render(infoBarView(v.infoBar, v.encoding));
    // View > Info Bar's tick follows the bar, whoever showed or hid it.
    queueBars();
    const tr = v.textRectangle;
    const box = p.textBox.style;
    const border = p.border.style;
    // A rectangle that covers the whole output area, with no border, is the
    // whole area: drawn so, it follows the area as bars above or below the
    // output come and go, without waiting for the engine (which may be busy
    // in a script) to send the new size.
    const whole =
      tr !== null &&
      tr.left <= 0 &&
      tr.top <= 0 &&
      tr.borderWidth <= 0 &&
      tr.borderOffset <= 0 &&
      tr.outsideFillStyle === 1 &&
      tr.right >= p.area.clientWidth &&
      tr.bottom >= p.area.clientHeight;
    if (tr === null || whole || tr.right <= tr.left || tr.bottom <= tr.top) {
      box.left = box.top = "0";
      box.width = box.height = "100%";
      p.border.hidden = true;
      // `SetBackgroundColour`'s colour fills the whole area (none: the stylesheet's).
      p.area.style.backgroundColor = windowFx.outputBackground;
      p.textBox.style.backgroundColor = "";
    } else {
      box.left = `${tr.left}px`;
      box.top = `${tr.top}px`;
      box.width = `${tr.right - tr.left}px`;
      box.height = `${tr.bottom - tr.top}px`;
      p.border.hidden = tr.borderWidth <= 0;
      const o = tr.borderOffset + tr.borderWidth;
      border.left = `${tr.left - o}px`;
      border.top = `${tr.top - o}px`;
      border.width = `${tr.right - tr.left + 2 * tr.borderOffset}px`;
      border.height = `${tr.bottom - tr.top + 2 * tr.borderOffset}px`;
      border.borderWidth = `${tr.borderWidth}px`;
      border.borderColor = rgbToCss(tr.borderColour);
      // Brush style 1 is MUSHclient's hollow brush: no fill outside the text.
      // Outside the rectangle: the outside fill, or with the hollow brush the
      // background colour, as inside it (`CMUSHView::OnDraw`).
      const filled = tr.outsideFillStyle !== 1;
      p.area.style.backgroundColor = filled
        ? rgbToCss(tr.outsideFillColour)
        : windowFx.outputBackground;
      p.textBox.style.backgroundColor = filled ? windowFx.outputBackground : "";
    }
  }

  // --- What the browser offers, and start-up ---------------------------------------
  const found: PageFindings = findingsFrom({
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    workers: typeof Worker === "function",
    privateFileSystem: await privateFileSystem(),
  });
  if (!found.workers) {
    c.view.warnings = sessionWarnings(found, []);
    render("warnings");
    c.fail("This browser cannot run WebMUSH: it does not offer module workers.");
    return c;
  }
  // The file worker comes first, so that the engine finds it ready.
  const fileUrl = new URL("file-worker.js", workerUrl);
  const fileBlock = await startFileWorker({
    mode: options.storage ?? "file-worker",
    isolated: found.crossOriginIsolated,
    spawn: (events) => {
      const w = new Worker(fileUrl, { type: "module", name: "WebMUSH files" });
      w.addEventListener("message", (e: MessageEvent) => events.message(e.data));
      w.addEventListener("messageerror", () => events.error("a message could not be read"));
      w.addEventListener("error", (e: Event) => {
        e.preventDefault();
        const text = e instanceof ErrorEvent && typeof e.message === "string" ? e.message : "";
        events.error(text !== "" ? text : `${fileUrl.href} did not load, or stopped`);
      });
      return { post: (message) => w.postMessage(message), end: () => w.terminate() };
    },
    timer: (run, ms) => {
      const t = setTimeout(run, ms);
      return () => clearTimeout(t);
    },
    log: (level, text) => c.addLog(level, text),
  });
  // A page that is left for good closes the block, and the file worker then
  // closes every file: the next page of the site finds none of them held.
  if (fileBlock !== null) {
    addEventListener("pagehide", (e) => {
      if (!e.persisted) closeFileBlock(fileBlock);
    });
  }
  const shared = { ...createSharedBlocks(found), fileBlock };
  try {
    worker = new Worker(workerUrl, { type: "module", name: "WebMUSH engine" });
  } catch (e) {
    c.workerNotLoaded(workerUrl.href, String(e));
    return c;
  }
  // Until the worker's first message, an error means its file never ran
  // (missing, refused, or failed as it was evaluated); a browser reports a
  // file that did not load as a plain event with no message.
  let heard = false;
  worker.addEventListener("message", (e: MessageEvent) => {
    heard = true;
    c.receive(e.data);
  });
  worker.addEventListener("messageerror", () => c.addLog("error", "a message could not be read"));
  worker.addEventListener("error", (e: Event) => {
    e.preventDefault();
    const message = e instanceof ErrorEvent && typeof e.message === "string" ? e.message : "";
    if (!heard) c.workerNotLoaded(workerUrl.href, message);
    else c.workerFailed(message !== "" ? message : "it stopped without saying why");
  });
  c.start(found, shared, measure(), location.href, client);
  render("status");
  render("worlds");

  // --- The player's controls --------------------------------------------------------
  // The bar goes once the script stops: the focus goes back to the input line.
  p.stop.addEventListener("click", () => {
    c.stop(false);
    p.input.focus();
  });
  p.stopDisable.addEventListener("click", () => {
    c.stop(true);
    p.input.focus();
  });
  // The stop signal is shared memory, so a script that keeps the worker busy can still be seen.
  setInterval(() => c.watchRun(), WATCH_MS);
  // Ctrl+. stops the script from the keyboard, wherever the focus is; on a
  // Mac Command+. does too, where the page takes its other command keys.
  addEventListener(
    "keydown",
    (e) => {
      const press = {
        key: e.key,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        meta: e.metaKey,
      };
      if (stopsScript(press, pagePlatform(), keyHere(e.target))) {
        e.preventDefault();
        c.stop(false);
      }
    },
    { capture: true },
  );
  // --- The input line ------------------------------------------------------------------
  const apply = (o: Outcome): void => {
    c.commandLineChanged();
    switch (o.kind) {
      case "none":
        return;
      case "set":
        p.input.value = o.text;
        if (o.selectAll) p.input.select();
        else p.input.setSelectionRange(o.text.length, o.text.length);
        return;
      case "confirm": {
        const replace = control("Replace", "replace", () => answer(true));
        const keep = control("Keep my typing", "keep", () => answer(false));
        const answer = (yes: boolean): void => {
          p.confirm.hidden = true;
          p.confirm.replaceChildren();
          p.input.focus();
          apply(o.answer(yes));
        };
        p.confirm.replaceChildren(
          el(
            "span",
            "",
            `Replace your typing of “${o.current}” with ` +
              (o.replacement === "" ? "an empty line?" : `“${o.replacement}”?`),
          ),
          replace,
          keep,
        );
        p.confirm.onkeydown = (e) => {
          if (e.key === "Escape") answer(false);
        };
        p.confirm.hidden = false;
        // MUSHclient's default button here is Cancel: keeping the typing.
        keep.focus();
        return;
      }
    }
  };
  // --- The input line while the MUD has turned echo off (a password) ----------------
  // The characters are drawn as discs with `-webkit-text-security` where the
  // browser has it, and otherwise hidden under a row of discs the page
  // draws; the field stays a text field, never a password field, so the
  // browser has no password to offer to save or to fill in. Copying and
  // dragging out of it are refused while masked. The dots are the player's
  // setting, and until the player chooses, the default the server gives this
  // client (off when it gives none, as MUSHclient shows what is typed); the
  // rules that keep what is typed then a secret go by echo alone (noecho.ts).
  const mask = new InputMask(
    typeof CSS !== "undefined" && CSS.supports("-webkit-text-security", "disc"),
    worldPanel.settings.hideTyping,
  );
  c.hideTyping = mask.hideTyping;
  const drawMask = (): void => {
    p.inputMask.textContent = mask.discs(p.input.value.length);
  };
  const applyMask = (change: MaskChange | null): void => {
    if (change === null) return;
    const dots = change.masked;
    const byPage = mask.method === "page";
    p.input.classList.toggle("masked", dots && !byPage);
    p.input.classList.toggle("masked-by-page", dots && byPage);
    p.inputMask.hidden = !dots || !byPage;
    describeMasked(p.input, p.inputHint, dots);
    // A line a script took out of sight is shown to the player while dotted.
    linePlace.setMasked(dots);
    // Whatever was typed and not sent is cleared, never shown, and the
    // browser's undo cannot bring it back.
    if (change.clear) clearLine(p.input);
    drawMask();
    c.commandLineChanged();
  };
  const setEchoOff = (on: boolean): void => applyMask(mask.set(on));
  c.downloadLog = worldPanel.settings.downloadLog;
  worldPanel.settings.onDownloadLog = (on) => {
    c.downloadLog = on;
  };
  // The engine holds the alias setting as part of the page's state.
  worldPanel.settings.onAliasesUtf8 = () => pushState();
  worldPanel.settings.onUnseenBadge = (text) => {
    showBadge(text);
    setTitle(fullTitle());
  };
  worldPanel.settings.onHideTyping = (on) => {
    c.hideTyping = on;
    applyMask(mask.setHideTyping(on));
  };
  guardMaskedLine(p.input, mask);
  for (const kind of ["copy", "cut", "dragstart"]) {
    p.input.addEventListener(kind, (e) => {
      if (!mask.canCopy) e.preventDefault();
    });
  }
  p.input.addEventListener("input", drawMask);

  p.form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!p.confirm.hidden) return;
    // Sent with echo off (a secret line, in either setting): cleared, and
    // the browser's undo cannot bring it back.
    const secret = mask.echoOff;
    apply(c.sendCommand(p.input.value));
    if (secret) {
      clearLine(p.input);
      mask.cleared();
    }
    drawMask();
    // The engine runs a paused view on to the end when the world's
    // `unpause_on_send` is on, and leaves it where it is when it is off.
  });
  p.input.addEventListener("input", () => {
    c.history.typed();
    c.commandLineChanged();
  });
  // The input line's selection and the output's, reported as they change.
  document.addEventListener("selectionchange", () => {
    if (document.activeElement === p.input) c.commandLineChanged();
  });
  // The output's selection, kept drawn when the input line takes the page's
  // selection (dom-keptselection.ts), reported as it changes.
  const kept = new DomKeptSelection(output, p.lines, p.textBox, p.input, (sel) =>
    c.selectionChanged(sel),
  );
  // Copy, Cut and the other items that depend on a selection follow it.
  document.addEventListener("selectionchange", queueBars);
  p.input.addEventListener("select", () => c.commandLineChanged());
  p.input.addEventListener("keyup", () => c.commandLineChanged());
  p.input.addEventListener("click", () => c.commandLineChanged());
  // What a key press does to the caret is reported as done by a key.
  p.input.addEventListener("keydown", () => c.commandLineChanged(true));
  // Whether the line has the keyboard is reported as it changes.
  p.input.addEventListener("focus", () => c.commandLineChanged());
  p.input.addEventListener("blur", () => c.commandLineChanged());
  addEventListener("focus", () => c.commandLineChanged());
  addEventListener("blur", () => c.commandLineChanged());

  // `DoCommand`'s commands that the page carries out: a menu or toolbar
  // command goes where the menus' own go (and does nothing when it is absent
  // or cannot be used now); the rest are the input line's.
  menu = (command) => {
    if (isCommandId(command)) {
      runCommand(command);
      return;
    }
    switch (command) {
      case "CommandEnd":
      case "CommandHome": {
        const at = command === "CommandEnd" ? p.input.value.length : 0;
        p.input.setSelectionRange(at, at);
        c.commandLineChanged();
        return;
      }
      default:
        // Macros and the function menu.
        inputUi.menuCommand(command);
    }
  };
  // Tab completion: the engine completes the word before the caret.
  const inputState = (): LineState => ({
    value: p.input.value,
    selectionStart: p.input.selectionStart ?? 0,
    selectionEnd: p.input.selectionEnd ?? 0,
    // The engine completes nothing while echo is off, in either setting.
    masked: mask.echoOff,
  });
  const completeWord = (): void => {
    const asked = inputState();
    const encoding = c.view.encoding;
    void c.requests
      .request<"tabComplete">({
        op: "tabComplete",
        line: encodeText(asked.value, encoding),
        caret: byteCaret(asked.value, asked.selectionEnd, encoding),
      })
      .then((reply) => {
        if (reply.outcome !== "ok" || reply.result.completion === null) return;
        const edit = completionEdit(asked, inputState(), reply.result.completion, encoding);
        if (edit === null) return;
        const expected = asked.value.slice(0, edit.start) + edit.text + asked.value.slice(edit.end);
        // Typed in, so the browser's undo takes it back, as MUSHclient's does.
        p.input.setSelectionRange(edit.start, edit.end);
        const typed =
          document.execCommand("insertText", false, edit.text) && p.input.value === expected;
        if (!typed) {
          p.input.value = expected;
          p.input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        p.input.setSelectionRange(edit.caret, edit.caret);
      });
  };
  p.input.addEventListener("keydown", (e) => {
    if (!p.confirm.hidden) {
      e.preventDefault();
      return;
    }
    const value = p.input.value;
    const caretAtEdge =
      p.input.selectionStart === p.input.selectionEnd &&
      (p.input.selectionStart === 0 || p.input.selectionStart === value.length);
    const history = c.history;
    // While masked the history is not recalled: a recalled command would be
    // sent unseen, and nothing typed here is in it.
    const masking = mask.key(e.key);
    if (masking !== null) {
      e.preventDefault();
      if (masking === "clear") {
        p.input.value = "";
        drawMask();
        c.commandLineChanged();
      }
      return;
    }
    // Shift+Tab with a word before the caret: MUSHclient's menu of function names.
    if (inputUi.shiftTab(e)) return;
    if (asksCompletion(e, inputState())) {
      e.preventDefault();
      completeWord();
      return;
    }
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      history.options.arrowsChangeHistory &&
      !e.ctrlKey &&
      !e.metaKey &&
      caretAtEdge
    ) {
      e.preventDefault();
      const up = e.key === "ArrowUp";
      apply(
        e.altKey
          ? up
            ? history.altPrevious(value)
            : history.altNext(value)
          : up
            ? history.previous(value)
            : history.next(value),
      );
      return;
    }
    if (e.key === "Escape") {
      const o = history.escape(value);
      if (o.kind !== "none") {
        e.preventDefault();
        apply(o);
      }
      return;
    }
    if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      output.page(e.key === "PageUp" ? -1 : 1);
      return;
    }
    const keypad = keypadCommand(history.options, {
      code: e.code,
      key: e.key,
      modified: e.altKey || e.metaKey,
      ctrl: e.ctrlKey,
    });
    if (keypad !== null) {
      e.preventDefault();
      c.sendKeypad(keypad);
    }
  });
  p.lock.addEventListener("click", () => {
    output.toBottom();
    p.input.focus();
  });

  /** Keys are the page's accelerators while the input line, the output or the page has the focus. */
  const keyHere = (t: EventTarget | null): boolean =>
    t === p.input ||
    t === document.body ||
    t === document.documentElement ||
    (t instanceof Node && p.area.contains(t));

  // Keys scripts bound (`Accelerator`): caught before anything else uses
  // them, as Windows translates accelerators before the window sees the key,
  // while the command line or the output has the focus (not in a dialog, a
  // form or the World panel). A script may bind any key the page sees,
  // Option with a letter or a digit on a Mac among them: the key then runs
  // the script's command and types no character. The client's own command
  // and macro keys leave those keys to type their characters on a Mac.
  addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || c.view.accelerators.length === 0) return;
      if (!keyHere(e.target)) return;
      const press = {
        code: e.code,
        key: e.key,
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        meta: e.metaKey,
      };
      if (c.pressKey(press)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    { capture: true },
  );

  // Macro keys (macros.ts): after the keys scripts bound (which replace a
  // macro on the same key, as in MUSHclient's accelerator table), before the
  // input line and the browser, in the same places.
  addEventListener(
    "keydown",
    (e) => {
      if (e.defaultPrevented || !p.confirm.hidden || !keyHere(e.target)) return;
      if (inputUi.macroKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    { capture: true },
  );

  // MUSHclient's accelerator table: Alt with a menu's mnemonic, F10, and the
  // keys of the menus' commands (menukeys.ts: the platform's keys, so on a
  // Mac the Command keys), after the keys scripts bound and the macros, in
  // the same places. A key of a command that cannot be used now is left to
  // the browser.
  addEventListener(
    "keydown",
    (e) => {
      if (e.defaultPrevented || e.isComposing || !p.confirm.hidden || !keyHere(e.target)) return;
      const handled = (): void => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (e.key === "F10" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (menubar.f10()) handled();
        return;
      }
      const name = commandKeyName({
        code: e.code,
        key: e.key,
        shift: e.shiftKey,
        ctrl: e.ctrlKey,
        alt: e.altKey,
        meta: e.metaKey,
      });
      const id = name === null ? null : commandForKey(name, menuInput(), pagePlatform());
      if (id !== null) {
        handled();
        runCommand(id);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && menubar.altKey(e.code)) handled();
    },
    { capture: true },
  );

  // Typing anywhere outside a field goes to the input line, as MUSHclient puts
  // the focus back in its command window. Cmd+F opens find, as a Mac's own
  // shortcut, outside dialogs too (Find's accelerators are above: Ctrl+F, and
  // on a Mac Cmd+F).
  addEventListener("keydown", (e) => {
    const t = e.target;
    const inField =
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable);
    const inDialog =
      t instanceof Element &&
      t.closest(".dialog, .confirm-typing, .world-panel, .file-browser, .notepad-panel") !== null;
    if (e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "f" && !inDialog) {
      e.preventDefault();
      runCommand("Find");
      return;
    }
    if (inField || inDialog || e.ctrlKey || e.metaKey || e.altKey) return;
    // Enter and Space on a button, a link or a summary press it; they do not go to the input line.
    const pressable = t instanceof Element && t.closest("button, a[href], summary") !== null;
    if (pressable && (e.key === "Enter" || e.key === " ")) return;
    if (e.key.length === 1 || e.key === "Enter") p.input.focus();
    else if (e.key === "End" && !output.lock.following) output.toBottom();
  });

  // --- Find in the scrollback -------------------------------------------------------------
  let findUp = true;
  const openFind = (): void => {
    p.findBar.hidden = false;
    // Not from the input line while it is masked: it holds a password.
    const fromLine = document.activeElement === p.input;
    // Text selected in the output is read as a copy reads it: the browser's
    // own selection text would put a line ending at each row break of a
    // wrapped line.
    const selected =
      mask.echoOff && fromLine ? "" : (output.selectedText() ?? getSelection()?.toString() ?? "");
    if (selected !== "" && !selected.includes("\n")) p.findText.value = selected;
    p.findText.focus();
    p.findText.select();
  };
  const closeFind = (): void => {
    p.findBar.hidden = true;
    p.findMessage.textContent = "";
    p.input.focus();
  };
  const runFind = (up: boolean): void => {
    findUp = up;
    const found = c.find({
      text: p.findText.value,
      matchCase: p.findCase.checked,
      regex: p.findRegex.checked,
      up,
    });
    if (typeof found === "string") {
      p.findMessage.textContent = found;
      return;
    }
    p.findMessage.textContent = "";
    if (!output.reveal(found.id, found.start, found.end)) {
      p.findMessage.textContent = "That line is not drawn yet; try again in a moment.";
    }
  };
  // Find Again has something to find once the find bar holds a text.
  p.findText.addEventListener("input", queueBars);
  p.findBar.addEventListener("submit", (e) => {
    e.preventDefault();
    runFind(findUp);
  });
  p.findBar.querySelector(".find-older")?.addEventListener("click", (e) => {
    e.preventDefault();
    runFind(true);
  });
  p.findBar.querySelector(".find-newer")?.addEventListener("click", () => runFind(false));
  p.findBar.querySelector(".find-close")?.addEventListener("click", closeFind);
  p.findText.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeFind();
    else if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      runFind(!findUp);
    }
  });

  // --- Pointer over surfaces -----------------------------------------------------------
  const WHEEL_MODES: readonly WheelMode[] = ["pixel", "line", "page"]; // WheelEvent.deltaMode 0, 1, 2
  const local = (e: MouseEvent): { x: number; y: number } => {
    const r = p.area.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  let lastDown = { time: 0, x: 0, y: 0, button: -1 };
  p.area.addEventListener("pointermove", (e) => {
    const { x, y } = local(e);
    const hover = c.pointerMove(x, y, keysOf(e));
    showLook(looks.moved({ x, y, hover }, e.buttons !== 0));
  });
  p.area.addEventListener("pointerdown", (e) => {
    const { x, y } = local(e);
    const double =
      e.button === lastDown.button &&
      e.timeStamp - lastDown.time < 500 &&
      Math.abs(x - lastDown.x) < 4 &&
      Math.abs(y - lastDown.y) < 4;
    lastDown = double
      ? { time: 0, x, y, button: -1 }
      : { time: e.timeStamp, x, y, button: e.button };
    const surface = c.pointer.down(x, y, buttonOf(e), double, keysOf(e));
    if (surface !== null) p.area.setPointerCapture(e.pointerId);
  });
  p.area.addEventListener("pointerup", (e) => {
    const { x, y } = local(e);
    c.pointer.up(x, y, buttonOf(e), keysOf(e));
    if (p.area.hasPointerCapture(e.pointerId)) p.area.releasePointerCapture(e.pointerId);
  });
  p.area.addEventListener("pointerleave", (e) => {
    c.pointer.leave(keysOf(e));
    p.tooltip.hidden = true;
  });
  p.area.addEventListener(
    "wheel",
    (e) => {
      const { x, y } = local(e);
      // `deltaMode` is read before `deltaY`: Firefox reports lines to a page that asks for
      // the mode first, and pixels (a size it chose) to one that does not.
      const mode = WHEEL_MODES[e.deltaMode] ?? "pixel";
      if (c.pointer.wheel(x, y, e.deltaY, mode, keysOf(e))) {
        e.preventDefault();
      }
    },
    { passive: false },
  );
  p.over.addEventListener("contextmenu", (e) => e.preventDefault());

  // --- The page's state ------------------------------------------------------------------
  const pushState = (): void => c.updatePageState(measure());
  // The scroll position, at most once a frame while the output scrolls.
  let scrollQueued = false;
  p.textBox.addEventListener(
    "scroll",
    () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => {
        scrollQueued = false;
        pushState();
      });
    },
    { passive: true },
  );
  // The output's box changes height when a bar above or below it comes or
  // goes: one that was following the newest line keeps it at the bottom.
  new ResizeObserver(() => {
    if (output.lock.following) output.toBottom();
  }).observe(p.textBox);
  // Whether the text rectangle is the whole area depends on the area's size.
  new ResizeObserver(() => renderEffects()).observe(p.area);
  const resized = new ResizeObserver(pushState);
  resized.observe(p.area);
  resized.observe(p.form);
  resized.observe(p.infoBar);
  resized.observe(p.lines);
  resized.observe(p.textBox);
  // A new width of the input line wraps it afresh.
  new ResizeObserver(() => c.commandLineChanged()).observe(p.input);
  addEventListener("focus", pushState);
  addEventListener("blur", pushState);
  // A hidden page lacks the focus whatever the window says; tell the engine when that changes.
  document.addEventListener("visibilitychange", pushState);
  dark.addEventListener("change", pushState);
  const watchRatio = (): void => {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        pushState();
        watchRatio();
      },
      { once: true },
    );
  };
  watchRatio();
  void document.fonts.ready.then(pushState);

  // --- The menus' and toolbars' commands ---------------------------------------------
  /** The page's state as the menus and toolbars read it (menus.ts). */
  function menuInput(): MenuInput {
    const v = c.view;
    return {
      ready: v.phase === "ready",
      world: v.world,
      connection: v.connection,
      mode: v.client.mode,
      infoBar: v.infoBar?.visible === true,
      frozen: !output.lock.following,
      debugPackets: c.inputTools.debugPackets,
      toolbar: shownBars.toolbar.on,
      worldToolbar: shownBars.world.on,
      statusBar: shownBars.status.on,
      debugLog: debugLog.on,
      fullScreen: document.fullscreenElement !== null,
      outputSelection: output.selectedPoints() !== null || kept.logic.kept !== null,
      inputSelection: p.input.selectionStart !== p.input.selectionEnd,
      // Echo off makes the line a secret whether or not it shows dots.
      masked: mask.echoOff || mask.masked,
      notepad: c.notepads.pads.length > 0,
      findAgain: p.findText.value !== "",
      history: c.history.entries.length > 0,
      logOpen: v.logFile.open,
      wrap: v.wrap,
      noCommandEcho: c.commandEchoOff,
    };
  }
  /** Inside the menu bar or a toolbar: the focus there is not where the player works. */
  const inBars = (t: EventTarget | null): boolean =>
    t instanceof Node &&
    [
      menubar.element,
      toolbars.top,
      toolbars.bottom,
      toolbars.left,
      toolbars.right,
      toolbars.floating,
    ].some((b) => b.contains(t));
  let workFocus: Element | null = null;
  document.addEventListener("focusin", (e) => {
    if (!inBars(e.target) && e.target instanceof Element) workFocus = e.target;
  });
  const runner = commandRunner({
    core: c,
    input: p.input,
    lines: p.lines,
    output,
    kept,
    worlds: worldsUi,
    worldPanel,
    fileBrowser,
    notepads: notepadsUi,
    inputUi,
    about,
    logSession,
    state: menuInput,
    masked: () => mask.echoOff || mask.masked,
    focusOwner: () => {
      const a = document.activeElement;
      return inBars(a) ? workFocus : a;
    },
    apply: (o) => apply(o),
    find: {
      open: openFind,
      again: (up) => runFind(up ?? findUp),
      has: () => p.findText.value !== "",
    },
    bars: {
      toggle: (which) => {
        if (which === "debugLog") {
          debugLog.set(!debugLog.on);
          p.debug.hidden = !debugLog.on;
          // Shown from the menu, it opens, so the lines are there at once.
          if (debugLog.on) p.debug.open = true;
          if (core !== null) pushState();
          return;
        }
        const f = shownBars[which];
        f.set(!f.on);
        placeBars();
      },
      // Reset Toolbar Locations: both bars back in the top row, shown or not as they were.
      reset: () => {
        windowFx.toolbars.reset();
        placeBars();
      },
    },
    writeClipboard: (text) => env.writeClipboard(text),
    openUrl: (url) => env.openUrl(url),
    scrollBarShown: () => !p.textBox.classList.contains("no-scroll-bar"),
  });
  runCommand = (id) => {
    runner.run(id);
    queueBars();
  };
  // The notepads, the history, the input line's selection and full screen
  // change what the menus show.
  c.notepads.listen(queueBars);
  p.input.addEventListener("input", queueBars);
  p.form.addEventListener("submit", queueBars);
  document.addEventListener("fullscreenchange", queueBars);
  new ResizeObserver(pushState).observe(statusBar.element);
  for (const id of ["toolbar", "world"] as const) {
    new ResizeObserver(pushState).observe(toolbars.element(id));
  }
  barsReady = true;
  placeBars();
  // Drawn now rather than at the next frame, so the page is first shown with them.
  drawBars();
  statusBar.render();
  drawClient();
  setTitle(fullTitle());

  // Shown before the focus is given: nothing out of sight takes it.
  root.classList.remove(BOOTING);
  p.input.focus();
  return c;
}
