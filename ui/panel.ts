// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The panel that uses requests: the world's triggers, aliases,
// timers and variables by name, and how much storage is used and whether the
// browser agreed to keep it. Read-only.

import type { Encoding } from "../protocol/envelope.ts";
import type { ItemType, ReplyMessage } from "../protocol/requests.ts";
import type { RequestClient } from "./requests.ts";
import { replyProblem } from "./requests.ts";
import { usageSummary } from "./space.ts";
import { decodeBytes } from "./text.ts";

export interface PanelSection {
  readonly type: ItemType;
  readonly title: string;
  /** The names, or null when the reply was not ok. */
  readonly names: readonly string[] | null;
  /** Why there are no names. */
  readonly problem: string | null;
}

export interface PanelModel {
  readonly sections: readonly PanelSection[];
  readonly storage: string;
}

const TITLES: Record<ItemType, string> = {
  trigger: "Triggers",
  alias: "Aliases",
  timer: "Timers",
  variable: "Variables",
};

function problemOf(reply: ReplyMessage): string | null {
  const p = replyProblem(reply);
  return p === null ? null : `${p.charAt(0).toUpperCase()}${p.slice(1)}.`;
}

/** Asks for every list and the storage usage at once and waits for all the replies. */
export async function loadPanel(client: RequestClient, encoding: Encoding): Promise<PanelModel> {
  const types: ItemType[] = ["trigger", "alias", "timer", "variable"];
  const lists = types.map((type) =>
    client.request<"listItems">({ op: "listItems", type, owner: null }),
  );
  const usage = client.request<"storageUsage">({ op: "storageUsage" });
  const replies = await Promise.all(lists);
  const sections = replies.map((reply, i): PanelSection => {
    const type = types[i] ?? "trigger";
    return {
      type,
      title: TITLES[type],
      names:
        reply.outcome === "ok" ? reply.result.names.map((n) => decodeBytes(n, encoding)) : null,
      problem: problemOf(reply),
    };
  });
  const u = await usage;
  const storage =
    u.outcome === "ok"
      ? usageSummary(u.result)
      : `How much storage is used is not known: ${replyProblem(u) ?? ""}.`;
  return { sections, storage };
}
