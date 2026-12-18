// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import type { AnswerValue, WebAsk, WebHeader } from "../../../protocol/ask.ts";
import { readWebAnswer, WEB_LIMITS } from "../../../protocol/web.ts";
import type { LuaTable, LuaValue } from "../../api/vm.ts";
import type { WorldArg, WorldReturn } from "../../api/world.ts";
import { bytes, luaNumberText, text } from "../bytes.ts";
import { field, isTable, waited } from "./asks.ts";
import { ctx, done, type Registry } from "./common.ts";

export const NO_WEB = "web requests need a cross-origin isolated page, and this one is not";

const stringish = (v: LuaValue | undefined): string | null =>
  v instanceof Uint8Array ? text(v) : typeof v === "number" ? luaNumberText(v) : null;

// what a raw request line would carry for bytes a URL parser would read as text
function urlText(b: Uint8Array): string {
  let out = "";
  for (const c of b) {
    out +=
      c > 0x20 && c < 0x7f
        ? String.fromCharCode(c)
        : `%${c.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** The ask for `host.web_request`'s table, or the message to return with nil. */
export function webAsk(reqt: WorldArg): WebAsk | string {
  if (!isTable(reqt)) return "invalid request";
  const url = field(reqt, "url");
  if (!(url instanceof Uint8Array)) return "invalid url";
  const method = stringish(field(reqt, "method")) ?? "GET";
  const headers: WebHeader[] = [];
  const given = field(reqt, "headers");
  if (isTable(given)) {
    for (const [k, v] of given.keyed) {
      const name = stringish(k);
      const value = stringish(v);
      if (name !== null && value !== null) headers.push({ name: bytes(name), value: bytes(value) });
    }
  }
  const body = field(reqt, "body");
  if (body instanceof Uint8Array && body.length > WEB_LIMITS.BODY_BYTES) {
    return `request body larger than ${WEB_LIMITS.BODY_BYTES} bytes`;
  }
  const seconds = field(reqt, "timeout");
  const timeoutMs =
    typeof seconds === "number" && seconds > 0
      ? Math.min(seconds * 1000, WEB_LIMITS.TIMEOUT_MS)
      : WEB_LIMITS.TIMEOUT_MS;
  return {
    type: "web",
    url: urlText(url),
    method,
    headers,
    body: body instanceof Uint8Array ? body : null,
    timeoutMs,
    redirect: field(reqt, "redirect") !== false,
  };
}

/** What `host.web_request` returns for the page's answer. */
export function webReturn(value: AnswerValue): WorldReturn {
  const r = readWebAnswer(value);
  if (r === null) return [null, "invalid answer from the page"];
  if (!r.ok) return [null, r.message];
  const headers: LuaTable = { kind: "table", array: [], keyed: r.headers };
  return [r.body, r.status, headers, r.statusLine];
}

export const WEB_FUNCTIONS: Registry = {
  // (request table) -> body, code, headers, status line | nil, message
  "host.web_request": done((c, a): WorldReturn => {
    const ask = webAsk(a[0]);
    if (typeof ask === "string") return [null, ask];
    if (ctx(c).s.asker === null) return [null, NO_WEB];
    return waited(c, ask, (answer) =>
      answer.status === "answered" ? webReturn(answer.value) : [null, "cancelled"],
    );
  }),
};
