// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which addresses a script or a line of output may have the browser open:
// one rule, used by the engine's `OpenBrowser` and by the page for every link
// it draws or opens.

/**
 * Whether `url` may be opened, offered as a link, copied as a link or dragged
 * out of the page: it starts `http://`, `https://` or `mailto:` (in any case)
 * at its very first character, and holds no control character or space
 * anywhere.
 *
 * The browser's own address parser drops leading and trailing control
 * characters and spaces and removes tabs and line breaks wherever they are,
 * so `" javascript:x"` or `"java\tscript:x"` would become a script address
 * once parsed. Refusing those characters outright, rather than stripping
 * them, means the text checked is the text the browser reads, and its scheme
 * is the one tested here. Addresses come from MUD text (plugins turn what
 * other players say into links), so anything else is refused: `javascript:`,
 * `data:`, `file:`, `blob:` and the schemes that start other programs.
 *
 * `url` is a string of characters as the page shows them, or one byte per
 * character as the engine holds them; the rule reads both the same way.
 */
export function openableUrl(url: string): boolean {
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return false;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return false;
  }
  return true;
}
