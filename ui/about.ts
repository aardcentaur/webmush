// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The About box's words, without the DOM. They are fixed when the client is
// built: the build calls `aboutText` with the build's facts and the texts of
// WebMUSH's `LICENSE`, `THIRD_PARTY_NOTICES.txt` and, for a named build such
// as the Amethyst edition, the build's license text and its preloaded files'
// notices, or, for a build with preloaded files and no name of its own, its
// lead and its preloaded files' notices, and writes the result into the page's code (about-text.ts), so the
// box reads nothing from the server when it opens. A text that is missing
// stops the build. dom-about.ts draws the result.

/** What build.json says; null fields when it could not be read. */
export interface BuildFacts {
  readonly version: string | null;
  readonly built: string | null;
}

/** build.json's text, checked; nothing usable gives nulls. */
export function parseBuild(json: unknown): BuildFacts {
  const o = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  const str = (k: string): string | null =>
    typeof o[k] === "string" && o[k] !== "" ? (o[k] as string) : null;
  return { version: str("version"), built: str("built") };
}

/** The version line: the version when the build has one, and when it was built. */
export function versionLine(b: BuildFacts): string {
  const version =
    b.version === null ? "Development build (no version number)" : `Version ${b.version}`;
  if (b.built === null) return `${version}.`;
  const at = new Date(b.built);
  const when = Number.isNaN(at.getTime())
    ? b.built
    : at
        .toISOString()
        .replace("T", " ")
        .replace(/:\d\d\.\d+Z$/, " UTC");
  return `${version}, built ${when}.`;
}

/** One text box of the About box, under its heading. */
export interface AboutBox {
  readonly heading: string;
  readonly text: string;
}

/** Everything the About box shows, in order. */
export interface AboutText {
  readonly heading: string;
  /** The paragraphs under the heading. */
  readonly lead: readonly string[];
  /** Where the build's source code is published, shown after the lead as a link; null for none. */
  readonly source: string | null;
  readonly boxes: readonly AboutBox[];
  /** The build line, shown last. */
  readonly build: string;
}

/** WebMUSH's own license, in plain words. */
export const OWN_LICENSE = "WebMUSH's own source code is under the MIT license.";
/** The heading over WebMUSH's `LICENSE`. */
export const OWN_HEADING = "WebMUSH's license";
/** The heading over the third-party notices. */
export const NOTICES_HEADING = "Third-party copyright and license notices";

/** A named build: one whose preloaded files put it as a whole under a license. */
export interface NamedBuild {
  /** Its name, such as "WebMUSH Amethyst Edition". */
  readonly product: string;
  /**
   * The lines it leads with: its license, what it is based on, WebMUSH's own
   * license, and that it comes with no warranty and may be redistributed.
   */
  readonly lead: readonly string[];
  /** Where its source code is published (an https:// address), or null when not set. */
  readonly source: string | null;
  /** The heading over its license's text. */
  readonly licenseHeading: string;
  /** Its license's text, in full. */
  readonly licenseText: string;
  /** Its preloaded files' notices. */
  readonly bundleNotices: string;
}

/** A build with preloaded files and no name of its own, whose rules give its lead. */
export interface PreloadedBuild {
  /** The paragraphs it leads with, in place of the plain build's sentence. */
  readonly lead: readonly string[];
  /**
   * Its preloaded files' notices, shown after `THIRD_PARTY_NOTICES.txt`
   * (without the texts already there).
   */
  readonly notices: string;
}

/** The texts the About box is made from. */
export interface AboutSources {
  readonly facts: BuildFacts;
  /** WebMUSH's `LICENSE`. */
  readonly license: string;
  /** `THIRD_PARTY_NOTICES.txt`. */
  readonly thirdParty: string;
  /** Present for a named build only. */
  readonly named?: NamedBuild;
  /** Present for a build with preloaded files and a lead, and no name, only. */
  readonly preloaded?: PreloadedBuild;
}

/**
 * The About box for a build. A named build leads with its own lines, then
 * shows its license, WebMUSH's license and every third-party notice (its
 * preloaded files' first); any other build leads with WebMUSH's own license,
 * then shows WebMUSH's license and the third-party notices. A build with
 * preloaded files and no name leads with its own lead, then shows WebMUSH's
 * license and the third-party notices followed by its preloaded files'. The
 * build line comes last. Giving both `named` and `preloaded` is an error. Throws, naming it, when a text is empty: the build stops
 * rather than show a box without it.
 */
export function aboutText(s: AboutSources): AboutText {
  const need = (name: string, text: string): string => {
    const t = text.replace(/^\uFEFF/, "").replace(/\s+$/, "");
    if (t.trim() === "") throw new Error(`the About box needs ${name}, and it is empty`);
    return t;
  };
  const license = need("WebMUSH's LICENSE", s.license);
  const thirdParty = need("THIRD_PARTY_NOTICES.txt", s.thirdParty);
  const build = versionLine(s.facts);
  if (s.named !== undefined && s.preloaded !== undefined) {
    throw new Error("the About box is for a named build or a preloaded one, not both");
  }
  if (s.preloaded !== undefined) {
    const p = s.preloaded;
    if (p.lead.length === 0 || p.lead.some((l) => l.trim() === "")) {
      throw new Error("the About box needs the build's lead lines, and they are empty");
    }
    return {
      heading: "WebMUSH",
      lead: [...p.lead],
      source: null,
      boxes: [
        { heading: OWN_HEADING, text: license },
        {
          heading: NOTICES_HEADING,
          text: `${thirdParty}\n\n${need("the preloaded files' notices", p.notices)}`,
        },
      ],
      build,
    };
  }
  if (s.named === undefined) {
    return {
      heading: "WebMUSH",
      lead: [OWN_LICENSE],
      source: null,
      boxes: [
        { heading: OWN_HEADING, text: license },
        { heading: NOTICES_HEADING, text: thirdParty },
      ],
      build,
    };
  }
  const n = s.named;
  if (n.lead.length === 0 || n.lead.some((l) => l.trim() === "")) {
    throw new Error("the About box needs the build's lead lines, and they are empty");
  }
  return {
    heading: need("the build's name", n.product),
    lead: [...n.lead],
    source: n.source,
    boxes: [
      {
        heading: need("the heading of the build's license", n.licenseHeading),
        text: need("the build's license text", n.licenseText),
      },
      { heading: OWN_HEADING, text: license },
      {
        heading: NOTICES_HEADING,
        text: `${need("the preloaded files' notices", n.bundleNotices)}\n\n${thirdParty}`,
      },
    ],
    build,
  };
}
