// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's two toolbars as data (`IDR_MAINFRAME` and `IDR_GAME_TOOLBAR`,
// MUSHclient.rc), in its order with its separators. Each button names a
// command of commands.ts, whose tooltip and status-line text it shows, and
// an icon of icons.ts. Its state is its command's (`menuItemState`, menus.ts),
// so a button and the menu item for the same command never disagree; a key
// in its tooltip is the platform's (menukeys.ts), as the menus show it.
//
// MUSHclient's third bar, the Activity toolbar (a button for each of ten open
// worlds), is not built: a tab holds one world.

import type { CommandId } from "./commands.ts";
import { commandOf } from "./commands.ts";
import type { IconName } from "./icons.ts";
import type { MenuInput, MenuSeparator } from "./menus.ts";
import { menuItemState, tidySeparators } from "./menus.ts";
import { tooltipText } from "./menukeys.ts";
import type { Platform } from "./platform.ts";

export interface ToolbarButton {
  readonly kind: "button";
  readonly command: CommandId;
  /** null for a button this client never shows (Print, and Help's context help). */
  readonly icon: IconName | null;
  /** The icon while the button is pressed, where it differs. */
  readonly pressedIcon?: IconName;
}

export type ToolbarEntry = ToolbarButton | MenuSeparator;

export interface Toolbar {
  readonly id: "toolbar" | "world";
  /** The bar's title, as MUSHclient's. */
  readonly title: string;
  readonly entries: readonly ToolbarEntry[];
}

const SEPARATOR: MenuSeparator = { kind: "separator" };
const button = (
  command: CommandId,
  icon: IconName | null,
  pressedIcon?: IconName,
): ToolbarButton =>
  pressedIcon === undefined
    ? { kind: "button", command, icon }
    : { kind: "button", command, icon, pressedIcon };

/** The bars, top to bottom, each button left to right. */
export const TOOLBARS: readonly Toolbar[] = [
  {
    id: "toolbar",
    title: "Toolbar",
    entries: [
      button("New", "file-plus"),
      SEPARATOR,
      button("Open", "folder-open"),
      button("Save", "device-floppy"),
      button("Print", null),
      SEPARATOR,
      button("NotesWorkArea", "notebook"),
      SEPARATOR,
      button("Cut", "cut"),
      button("Copy", "copy"),
      button("Paste", "clipboard"),
      SEPARATOR,
      button("About", "info-circle"),
      button("ContextHelp", null),
    ],
  },
  {
    id: "world",
    title: "World",
    entries: [
      button("WrapOutput", "text-wrap"),
      button("LogSession", "file-text"),
      SEPARATOR,
      // Connect / Disconnect: the icon shows the connection's state, and the
      // button is pressed while connected or connecting.
      button("Connect_Or_Reconnect", "plug-connected-x", "plug-connected"),
      SEPARATOR,
      button("Preferences", "settings"),
      button("ConfigureTriggers", "bolt"),
      button("ConfigureAliases", "at"),
      button("ConfigureTimers", "clock"),
      button("ConfigureOutput", "device-desktop"),
      button("ConfigureCommands", "keyboard"),
      button("ConfigureScripting", "script"),
      button("ConfigureNotes", "note"),
      button("ConfigureVariables", "variable"),
      SEPARATOR,
      button("ResetAllTimers", "history"),
      button("ReloadScriptFile", "refresh"),
      SEPARATOR,
      button("AutoSay", "message"),
      button("FreezeOutput", "player-pause"),
      SEPARATOR,
      button("Find", "binoculars"),
      button("page:FindAgainForwards", "arrow-down"),
      button("page:FindAgainBackwards", "arrow-up"),
    ],
  },
];

/** A button as shown: its words, its icon and its state. */
export interface ShownButton {
  readonly kind: "button";
  readonly command: CommandId;
  readonly icon: IconName;
  /** The tooltip ("" where MUSHclient has none). */
  readonly tooltip: string;
  /** The status line's text while the button is pointed at. */
  readonly status: string;
  readonly enabled: boolean;
  /** Whether the button is pressed; null for a button that is not a toggle. */
  readonly pressed: boolean | null;
}

export type ShownToolbarEntry = ShownButton | MenuSeparator;

/** A button's state for the page's state, or null when the button is absent. */
export function buttonState(
  b: ToolbarButton,
  v: MenuInput,
  platform: Platform = "other",
): ShownButton | null {
  const s = menuItemState(b.command, v);
  if (!s.present || b.icon === null) return null;
  const c = commandOf(b.command);
  return {
    kind: "button",
    command: b.command,
    icon: s.checked === true && b.pressedIcon !== undefined ? b.pressedIcon : b.icon,
    tooltip: tooltipText(b.command, platform),
    status: c.status,
    enabled: s.enabled,
    pressed: s.checked,
  };
}

/** A bar as the page shows it now: absent buttons dropped, separators tidied. */
export function shownToolbar(
  bar: Toolbar,
  v: MenuInput,
  platform: Platform = "other",
): ShownToolbarEntry[] {
  const out: ShownToolbarEntry[] = [];
  for (const e of bar.entries) {
    if (e.kind === "separator") {
      out.push(e);
      continue;
    }
    const b = buttonState(e, v, platform);
    if (b !== null) out.push(b);
  }
  return tidySeparators(out);
}

/** Every icon the bars name, each once. */
export function toolbarIcons(bars: readonly Toolbar[] = TOOLBARS): IconName[] {
  const out = new Set<IconName>();
  for (const bar of bars) {
    for (const e of bar.entries) {
      if (e.kind !== "button") continue;
      if (e.icon !== null) out.add(e.icon);
      if (e.pressedIcon !== undefined) out.add(e.pressedIcon);
    }
  }
  return [...out];
}

/**
 * The ARIA toolbar pattern's keys: the button with the focus after a key, by
 * its index among a bar's `count` buttons, or null for a key the bar leaves
 * alone. Left and Right (Up and Down on a bar that runs down) move to the
 * previous and next button, wrapping; Home and End go to the first and last.
 * Disabled buttons take the focus too, so their tooltips can be read.
 */
export function toolbarKey(
  index: number,
  count: number,
  key: string,
  vertical = false,
): number | null {
  if (count <= 0) return null;
  const back = vertical ? "ArrowUp" : "ArrowLeft";
  const on = vertical ? "ArrowDown" : "ArrowRight";
  switch (key) {
    case back:
      return (index - 1 + count) % count;
    case on:
      return (index + 1) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
