// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The About box's texts, as the build fixes them: the plain build's and a
// named build's, in order, and a missing text stopping the build.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aboutText,
  NOTICES_HEADING,
  OWN_HEADING,
  OWN_LICENSE,
  parseBuild,
  versionLine,
} from "./about.ts";

test("the version line: the version when there is one, and the build's time", () => {
  assert.deepEqual(
    parseBuild({ product: "WebMUSH", version: "1.2.0", built: "2026-12-09T10:20:30.000Z" }),
    {
      version: "1.2.0",
      built: "2026-12-09T10:20:30.000Z",
    },
  );
  assert.equal(
    versionLine({ version: "1.2.0", built: "2026-12-09T10:20:30.000Z" }),
    "Version 1.2.0, built 2026-12-09 10:20 UTC.",
  );
  assert.equal(
    versionLine(parseBuild({ version: null, built: "2026-12-09T10:20:30.000Z" })),
    "Development build (no version number), built 2026-12-09 10:20 UTC.",
  );
  assert.equal(versionLine(parseBuild(null)), "Development build (no version number).");
});

const FACTS = { version: "1.2.0", built: "2026-12-09T10:20:30.000Z" };

test("the plain build: WebMUSH, the MIT sentence, WebMUSH's license, the notices, the build line", () => {
  const about = aboutText({ facts: FACTS, license: "MIT text\n", thirdParty: "notices\n\n" });
  assert.deepEqual(about, {
    heading: "WebMUSH",
    lead: ["WebMUSH's own source code is under the MIT license."],
    source: null,
    boxes: [
      { heading: "WebMUSH's license", text: "MIT text" },
      { heading: "Third-party copyright and license notices", text: "notices" },
    ],
    build: "Version 1.2.0, built 2026-12-09 10:20 UTC.",
  });
  assert.ok(!JSON.stringify(about.lead).includes("General Public License"));
  assert.equal(OWN_LICENSE, about.lead[0]);
});

const NAMED = {
  product: "Invented Edition",
  lead: [
    "Invented Edition is licensed under an invented license, version 3.",
    "Based on an invented stock, Copyright Nobody, and an invented package, Copyright 2002 " +
      "Nobody Else.",
    "WebMUSH's own source code is under the MIT license.",
    "This program comes with no warranty. You may redistribute it under the terms of an " +
      "invented license, version 3, reproduced below.",
  ],
  source: "https://example.org/webmush-source",
  licenseHeading: "invented license, version 3",
  licenseText: "THE INVENTED LICENSE\n",
  bundleNotices: "the preloaded files' notices\n",
};

test("a named build: its name, its lead in order, its source, then its license, WebMUSH's, the notices", () => {
  const about = aboutText({
    facts: FACTS,
    license: "MIT text\n",
    thirdParty: "notices\n",
    named: NAMED,
  });
  assert.deepEqual(about, {
    heading: "Invented Edition",
    lead: NAMED.lead,
    source: "https://example.org/webmush-source",
    boxes: [
      { heading: "invented license, version 3", text: "THE INVENTED LICENSE" },
      { heading: OWN_HEADING, text: "MIT text" },
      { heading: NOTICES_HEADING, text: "the preloaded files' notices\n\nnotices" },
    ],
    build: "Version 1.2.0, built 2026-12-09 10:20 UTC.",
  });
  const none = aboutText({
    facts: FACTS,
    license: "MIT text",
    thirdParty: "notices",
    named: { ...NAMED, source: null },
  });
  assert.equal(none.source, null);
});

test("a missing text stops the build instead of reaching the page", () => {
  const ok = { facts: FACTS, license: "MIT", thirdParty: "notices" };
  assert.throws(() => aboutText({ ...ok, license: " \n" }), /needs WebMUSH's LICENSE/);
  assert.throws(() => aboutText({ ...ok, thirdParty: "" }), /needs THIRD_PARTY_NOTICES\.txt/);
  assert.throws(
    () => aboutText({ ...ok, named: { ...NAMED, licenseText: "" } }),
    /needs the build's license text/,
  );
  assert.throws(
    () => aboutText({ ...ok, named: { ...NAMED, bundleNotices: "\n" } }),
    /needs the preloaded files' notices/,
  );
  assert.throws(() => aboutText({ ...ok, named: { ...NAMED, lead: [] } }), /lead lines/);
});

const PRELOADED = {
  lead: ["An invented lead, one paragraph."],
  notices: "FILES PRELOADED\n\nthe preloaded files' notices\n",
};

test("a preloaded build: WebMUSH, its lead, WebMUSH's license, the notices then its own, the build line", () => {
  const about = aboutText({
    facts: FACTS,
    license: "MIT text\n",
    thirdParty: "notices\n",
    preloaded: PRELOADED,
  });
  assert.deepEqual(about, {
    heading: "WebMUSH",
    lead: ["An invented lead, one paragraph."],
    source: null,
    boxes: [
      { heading: OWN_HEADING, text: "MIT text" },
      {
        heading: NOTICES_HEADING,
        text: "notices\n\nFILES PRELOADED\n\nthe preloaded files' notices",
      },
    ],
    build: "Version 1.2.0, built 2026-12-09 10:20 UTC.",
  });
});

test("a preloaded build refuses a named one beside it, an empty lead and empty notices", () => {
  const ok = { facts: FACTS, license: "MIT", thirdParty: "notices" };
  assert.throws(
    () => aboutText({ ...ok, named: NAMED, preloaded: PRELOADED }),
    /a named build or a preloaded one, not both/,
  );
  assert.throws(() => aboutText({ ...ok, preloaded: { ...PRELOADED, lead: [] } }), /lead lines/);
  assert.throws(() => aboutText({ ...ok, preloaded: { ...PRELOADED, lead: [" "] } }), /lead lines/);
  assert.throws(
    () => aboutText({ ...ok, preloaded: { ...PRELOADED, notices: "\n" } }),
    /needs the preloaded files' notices/,
  );
});
