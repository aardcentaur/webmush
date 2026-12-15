// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which platform's keys the page uses: a Mac's (Command, Option and the
// Mac's own symbols) or MUSHclient's own, which Windows and Linux share.
// Decided once, the first time it is asked, from what the browser reports:
// `navigator.userAgentData.platform` where the browser has it, otherwise
// `navigator.platform`. An iPad asking for desktop pages reports itself as a
// Mac and counts as one; an iPad or iPhone that says what it is counts as
// one too, since its keyboards have the same Command and Option keys.

/** "mac" for a Mac's keys, "other" for MUSHclient's (Windows and Linux). */
export type Platform = "mac" | "other";

/** What a browser reports of its platform. */
export interface PlatformFacts {
  /** `navigator.userAgentData.platform` ("macOS", "Windows", ...), where the browser has it. */
  readonly uaPlatform?: string | undefined;
  /** `navigator.platform` ("MacIntel", "Win32", "Linux x86_64", "iPad", ...). */
  readonly platform?: string | undefined;
}

/** The platform for what a browser reports. */
export function platformOf(facts: PlatformFacts): Platform {
  const ua = facts.uaPlatform ?? "";
  const name = ua !== "" ? ua : (facts.platform ?? "");
  return /^(mac|iphone|ipad|ipod|ios$)/i.test(name) ? "mac" : "other";
}

/** A platform named in a page's address ("mac", or "windows", "linux", "other"), or null. */
export function platformNamed(name: string | null): Platform | null {
  switch (name?.toLowerCase()) {
    case "mac":
      return "mac";
    case "other":
    case "windows":
    case "linux":
      return "other";
    default:
      return null;
  }
}

let decided: Platform | null = null;

/** The page's platform, decided once from the browser, or as `forcePlatform` set it before. */
export function pagePlatform(): Platform {
  if (decided === null) {
    const nav = (
      globalThis as {
        navigator?: { userAgentData?: { platform?: string }; platform?: string };
      }
    ).navigator;
    decided = platformOf({ uaPlatform: nav?.userAgentData?.platform, platform: nav?.platform });
  }
  return decided;
}

/**
 * Sets the page's platform instead of asking the browser: for the
 * development pages, which read it from their address, so both platforms'
 * keys can be seen in one browser. Called before anything asks.
 */
export function forcePlatform(p: Platform): void {
  decided = p;
}
