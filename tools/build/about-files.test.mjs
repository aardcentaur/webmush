// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ABOUT_MODULE,
  buildFacts,
  COPIED,
  VERSION_VARIABLE,
  writeAboutFiles,
  writeAboutModule,
} from "./about-files.mjs";

test("build.json holds the product, the package's version or null, and the time, nothing else", () => {
  const now = new Date(Date.UTC(2026, 11, 9, 12, 30, 0));
  assert.deepEqual(buildFacts({ name: "x", version: "1.2.3" }, now), {
    product: "WebMUSH",
    version: "1.2.3",
    built: "2026-12-09T12:30:00.000Z",
  });
  assert.equal(buildFacts({ name: "x" }, now).version, null);
  assert.equal(buildFacts(null, now).version, null);
  assert.deepEqual(Object.keys(buildFacts({}, now)).sort(), ["built", "product", "version"]);
});

test("a version the build is told replaces the package's; an empty one changes nothing", () => {
  const now = new Date(0);
  assert.equal(buildFacts({ version: "1.2.3" }, now, "0a1b2c3").version, "0a1b2c3");
  assert.equal(buildFacts(null, now, "0a1b2c3").version, "0a1b2c3");
  assert.equal(buildFacts({ version: "1.2.3" }, now, "").version, "1.2.3");
  assert.equal(buildFacts({ version: "1.2.3" }, now, undefined).version, "1.2.3");
  assert.equal(buildFacts(null, now, "").version, null);
});

test("WEBMUSH_BUILD_VERSION reaches build.json and the About box's version line", async () => {
  assert.equal(VERSION_VARIABLE, "WEBMUSH_BUILD_VERSION");
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-about-version-"));
  const before = process.env[VERSION_VARIABLE];
  try {
    const root = path.join(dir, "root");
    mkdirSync(root);
    writeFileSync(path.join(root, "LICENSE"), "MIT text\n");
    writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), "notices\n");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "m" }));
    const told = path.join(dir, "told");
    const plain = path.join(dir, "plain");
    mkdirSync(told);
    mkdirSync(plain);
    process.env[VERSION_VARIABLE] = "0a1b2c3";
    assert.deepEqual(writeAboutFiles(root, told, new Date(0)).errors, []);
    delete process.env[VERSION_VARIABLE];
    assert.deepEqual(writeAboutFiles(root, plain, new Date(0)).errors, []);
    const facts = (d) => JSON.parse(readFileSync(path.join(d, "build.json"), "utf8"));
    assert.equal(facts(told).version, "0a1b2c3");
    assert.equal(facts(plain).version, null);
    assert.match(JSON.stringify(await importAbout(told, "told")), /Version 0a1b2c3, built /);
    assert.match(
      JSON.stringify(await importAbout(plain, "plain")),
      /Development build \(no version number\)/,
    );
  } finally {
    if (before === undefined) delete process.env[VERSION_VARIABLE];
    else process.env[VERSION_VARIABLE] = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the license and notices are copied unchanged beside build.json", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-about-"));
  try {
    const root = path.join(dir, "root");
    const out = path.join(dir, "out");
    mkdirSync(root);
    mkdirSync(out);
    writeFileSync(path.join(root, "LICENSE"), "MIT text\n");
    writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), "notices\n");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "m" }));
    const r = writeAboutFiles(root, out, new Date(0));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.written, [...COPIED, "build.json", ABOUT_MODULE]);
    assert.equal(readFileSync(path.join(out, "LICENSE"), "utf8"), "MIT text\n");
    assert.equal(readFileSync(path.join(out, "THIRD_PARTY_NOTICES.txt"), "utf8"), "notices\n");
    const facts = JSON.parse(readFileSync(path.join(out, "build.json"), "utf8"));
    assert.deepEqual(facts, {
      product: "WebMUSH",
      version: null,
      built: "1970-01-01T00:00:00.000Z",
    });
    // a missing file is reported, not skipped silently, and an empty one stops the build
    writeFileSync(path.join(root, "LICENSE"), "  \n");
    assert.deepEqual(writeAboutFiles(root, out, new Date(0)).errors, [
      "the About box needs WebMUSH's LICENSE, and it is empty",
    ]);
    rmSync(path.join(root, "LICENSE"));
    assert.deepEqual(writeAboutFiles(root, out, new Date(0)).errors, [
      "LICENSE is missing from the repository root",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the repository has both files the build copies", () => {
  const root = path.resolve(import.meta.dirname, "..", "..");
  for (const f of COPIED) assert.ok(readFileSync(path.join(root, f), "utf8").length > 0, f);
});

/** The About module written into `out`, imported as the page imports it. */
async function importAbout(out, tag) {
  const url = pathToFileURL(path.join(out, ABOUT_MODULE));
  return (await import(`${url.href}?${tag}`)).ABOUT_TEXT;
}

test("the plain build's About module holds the repository's LICENSE and notices word for word", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-about-module-"));
  try {
    const root = path.resolve(import.meta.dirname, "..", "..");
    const r = writeAboutFiles(root, dir, new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
    assert.deepEqual(r.errors, []);
    const about = await importAbout(dir, "plain");
    assert.equal(about.heading, "WebMUSH");
    assert.deepEqual(about.lead, ["WebMUSH's own source code is under the MIT license."]);
    assert.equal(about.source, null);
    assert.deepEqual(
      about.boxes.map((b) => b.heading),
      ["WebMUSH's license", "Third-party copyright and license notices"],
    );
    const file = (f) => readFileSync(path.join(root, f), "utf8").replace(/\s+$/, "");
    assert.equal(about.boxes[0].text, file("LICENSE"));
    assert.equal(about.boxes[1].text, file("THIRD_PARTY_NOTICES.txt"));
    assert.match(about.build, /, built 2026-01-02 03:04 UTC\.$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a named build's About module: its lead, the source line, then its license, WebMUSH's, the notices", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-about-named-"));
  try {
    writeFileSync(path.join(dir, "LICENSE"), "MIT text\n");
    writeFileSync(path.join(dir, "THIRD_PARTY_NOTICES.txt"), "third-party notices\n");
    writeFileSync(path.join(dir, "build.json"), JSON.stringify({ version: null, built: null }));
    const named = {
      product: "Invented Edition",
      lead: ["Invented Edition is licensed under X.", "Based on Y.", "Own.", "No warranty."],
      source: "https://example.org/webmush-source",
      licenseHeading: "X",
      licenseText: "the license text\n",
      bundleNotices: "the bundle's notices\n",
    };
    writeAboutModule(dir, named);
    const about = await importAbout(dir, "named");
    assert.deepEqual(about, {
      heading: "Invented Edition",
      lead: named.lead,
      source: "https://example.org/webmush-source",
      boxes: [
        { heading: "X", text: "the license text" },
        { heading: "WebMUSH's license", text: "MIT text" },
        {
          heading: "Third-party copyright and license notices",
          text: "the bundle's notices\n\nthird-party notices",
        },
      ],
      build: "Development build (no version number).",
    });
    assert.throws(
      () => writeAboutModule(dir, { ...named, licenseText: "" }),
      /needs the build's license text, and it is empty/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a preloaded build's About module: WebMUSH, its lead, WebMUSH's license, the notices then its own", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-about-preloaded-"));
  try {
    writeFileSync(path.join(dir, "LICENSE"), "MIT text\n");
    writeFileSync(path.join(dir, "THIRD_PARTY_NOTICES.txt"), "third-party notices\n");
    writeFileSync(path.join(dir, "build.json"), JSON.stringify({ version: null, built: null }));
    const preloaded = { lead: ["An invented lead."], notices: "the preloaded notices\n" };
    writeAboutModule(dir, undefined, preloaded);
    const about = await importAbout(dir, "preloaded");
    assert.deepEqual(about, {
      heading: "WebMUSH",
      lead: ["An invented lead."],
      source: null,
      boxes: [
        { heading: "WebMUSH's license", text: "MIT text" },
        {
          heading: "Third-party copyright and license notices",
          text: "third-party notices\n\nthe preloaded notices",
        },
      ],
      build: "Development build (no version number).",
    });
    assert.throws(
      () => writeAboutModule(dir, undefined, { ...preloaded, notices: " " }),
      /needs the preloaded files' notices/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
