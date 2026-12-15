// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The attributes of a link in the output, as a rule without the DOM.
//
// A link's address comes from MUD text, so the element is built so that no
// route around the page's own click handler (a middle click, "Open link in
// new tab", "Copy link", dragging the link, keyboard activation) can reach an
// address the page would refuse: only an address that passes the one shared
// rule is given a real `href`. Every other link has no `href` at all, so the
// browser treats it as no link, and is reached from the keyboard through
// `tabindex` and `role` instead; the page acts on it itself.

import { openableUrl } from "../protocol/openable.ts";
import type { SegmentLink } from "./output.ts";

/** The attributes a link's element is given, by name. */
export type LinkAttributes = Readonly<Record<string, string>>;

/**
 * The attributes for `link`'s element. A web or mail address the rule allows
 * gets its `href`, opens in a new tab with no opener and sends no referrer;
 * anything else gets none of those. The hover title is plain text (the hint,
 * or the link's own text) and never navigable.
 */
export function linkAttributes(link: SegmentLink): LinkAttributes {
  const title = link.hint !== "" ? link.hint : link.text;
  if (link.type === "url" && openableUrl(link.text)) {
    return {
      href: link.text,
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
      title,
    };
  }
  return { role: "link", tabindex: "0", title };
}

/** Whether the browser itself may follow `link` (a middle click, a new tab, a drag). */
export function browserMayFollow(link: SegmentLink): boolean {
  return link.type === "url" && openableUrl(link.text);
}
