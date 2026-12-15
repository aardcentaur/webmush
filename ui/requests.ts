// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Requests from the page's panels and tools: each gets an id and a promise
// that settles when the reply with that id arrives. The page never waits on
// one; a reply may come late (the engine answers between tasks), and every
// request pending when the engine restarts is answered "restarted".

import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ReplyMessage, RequestMessage, RequestOf, RequestOp } from "../protocol/requests.ts";

interface Pending {
  readonly op: RequestOp;
  readonly resolve: (reply: ReplyMessage) => void;
}

export class RequestClient {
  readonly #post: (message: RequestMessage) => void;
  readonly #log: (text: string) => void;
  #next = 1;
  #pending = new Map<number, Pending>();

  constructor(post: (message: RequestMessage) => void, log: (text: string) => void = () => {}) {
    this.#post = post;
    this.#log = log;
  }

  /** Sends a request. The promise always resolves, with the reply: ok, error or restarted. */
  request<K extends RequestOp>(request: RequestOf<K>): Promise<ReplyMessage<K>> {
    const id = this.#next++;
    const message: RequestMessage<K> = { version: PROTOCOL_VERSION, kind: "request", id, request };
    return new Promise<ReplyMessage<K>>((resolve) => {
      this.#pending.set(id, {
        op: request.op,
        resolve: resolve as (reply: ReplyMessage) => void,
      });
      this.#post(message as unknown as RequestMessage);
    });
  }

  /** A reply arrived. One for no pending request (answered already, or never asked) is logged and ignored. */
  receive(reply: ReplyMessage): void {
    const p = this.#pending.get(reply.id);
    if (p === undefined) {
      this.#log(`ignored a reply to request ${reply.id} (${reply.op}), which is not pending`);
      return;
    }
    if (p.op !== reply.op) {
      this.#log(`ignored a reply to request ${reply.id}: it is for ${reply.op}, not ${p.op}`);
      return;
    }
    this.#pending.delete(reply.id);
    p.resolve(reply);
  }

  /**
   * The worker itself is gone (it failed to load, or crashed): no reply will
   * come, so every pending request is answered "restarted" here.
   */
  engineGone(): void {
    const pending = [...this.#pending];
    this.#pending.clear();
    for (const [id, p] of pending) {
      p.resolve({ version: PROTOCOL_VERSION, kind: "reply", id, op: p.op, outcome: "restarted" });
    }
  }

  /** How many requests wait for a reply. */
  get pendingCount(): number {
    return this.#pending.size;
  }
}

/**
 * What the engine logged about a failed request (what the browser's storage
 * said), for a Details disclosure; null when there is none.
 */
export function replyDetail(reply: ReplyMessage): string | null {
  return reply.outcome === "error" ? (reply.error.detail ?? null) : null;
}

/** Why a reply is not ok, for the player; null when it is ok. */
export function replyProblem(reply: ReplyMessage): string | null {
  if (reply.outcome === "ok") return null;
  if (reply.outcome === "restarted") return "the engine restarted before it answered; try again";
  return reply.error.message;
}
