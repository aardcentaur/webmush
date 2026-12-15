// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// A clicked link whose action goes into the input line (a "prompt" link), as
// MUSHclient's output view handles the click (`CMUSHView::OnLButtonUp`):
//
// - nothing happens for an empty action or one holding `&text;`;
// - only the first action counts (a pop-up menu's actions are separated by
//   "|");
// - the connection is checked first, wherever the link is, a note line
//   included (`CheckConnected`): while connecting the player is told so;
//   while not connected the player is asked whether to connect (yes
//   connects); either way the input line is left alone;
// - then typing that would be replaced is asked about (`CheckTyping`, as the
//   history keys ask) and the action is put in the line, caret at the end
//   (`SetCommand`).
//
// WebMUSH adds one rule: nothing goes into the input line while it is masked
// because the MUD has turned echo off (a password is being typed).

import type { ConnectionStatus } from "../protocol/session.ts";
import type { CommandHistory, Outcome } from "./history.ts";

/** What a prompt link's click asks the page to do. */
export type PromptStep =
  /** Nothing; `why` is for the debug log when there is a reason worth logging. */
  | { readonly kind: "none"; readonly why: string | null }
  /** Tell the player the connection is being made (MUSHclient's information box). */
  | { readonly kind: "connecting"; readonly text: string }
  /** Ask whether to connect; yes connects. */
  | { readonly kind: "reconnect"; readonly text: string }
  /** What to do with the input line (set it, or ask first about replacing typing). */
  | { readonly kind: "input"; readonly outcome: Outcome };

/** The first action of a link's action text, or null when the click does nothing. */
export function firstAction(action: string): string | null {
  if (action === "" || action.includes("&text;")) return null;
  const bar = action.indexOf("|");
  return bar === -1 ? action : action.slice(0, bar);
}

/** The page's state a prompt link's click depends on. */
export interface PromptState {
  readonly connection: ConnectionStatus;
  /** The world's name, as MUSHclient names the connection. */
  readonly worldName: string;
  /** The input line is masked (echo off). */
  readonly masked: boolean;
  /** The input line's text now. */
  readonly current: string;
}

export function promptLink(
  action: string,
  state: PromptState,
  history: CommandHistory,
): PromptStep {
  const text = firstAction(action);
  if (text === null) return { kind: "none", why: null };
  switch (state.connection.state) {
    case "connected":
      break;
    case "connecting":
      return {
        kind: "connecting",
        text: `The connection to ${state.worldName} is currently being established.`,
      };
    default:
      return {
        kind: "reconnect",
        text: `The connection to ${state.worldName} is not open. Attempt to reconnect?`,
      };
  }
  if (state.masked) {
    return {
      kind: "none",
      why: "a link's text was not put in the input line: it is masked for a password",
    };
  }
  return { kind: "input", outcome: history.prompted(state.current, text) };
}
