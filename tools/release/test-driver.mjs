// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Runs `main` of release.mjs or service.mjs for a test, with a context the
// command line cannot give (the tree whose tools it uses, the platform, the
// os-release text):
//
//   node tools/release/test-driver.mjs <script> <argv as JSON> <context as JSON>

import { pathToFileURL } from "node:url";

const [script, argv, ctx] = process.argv.slice(2);
const m = await import(pathToFileURL(script).href);
process.exit(await m.main(JSON.parse(argv), JSON.parse(ctx)));
