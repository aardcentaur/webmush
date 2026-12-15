// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Finds the module specifiers in a JavaScript or TypeScript source with
// TypeScript's own parser. Used by the dependency-direction lint and by the
// build, which rewrites relative `.ts` specifiers to `.js`.
//
//   import ... from "x"        kind "static"  (typeOnly for `import type`)
//   import "x"                 kind "static"
//   export ... from "x"        kind "static"  (typeOnly for `export type`)
//   import("x").T              kind "static", typeOnly (a type, erased)
//   import("x")                kind "dynamic"
//   import(expression)         kind "dynamic", specifier null (cannot be checked)
//   new URL("x", import.meta.url)   kind "url"  (worker and asset URLs)
//
// Each result carries the offsets of the specifier's text inside its quotes,
// so a caller can replace it in place.

import ts from "typescript";

/**
 * @typedef {{ specifier: string | null, kind: "static" | "dynamic" | "url",
 *   typeOnly: boolean, start: number, end: number }} ModuleRef
 *   start/end delimit the specifier text inside its quotes (or the whole
 *   argument when specifier is null).
 */

/** @param {ts.Node} n */
const isImportMetaUrl = (n) =>
  ts.isPropertyAccessExpression(n) &&
  n.name.text === "url" &&
  ts.isMetaProperty(n.expression) &&
  n.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
  n.expression.name.text === "meta";

/**
 * @param {string} src
 * @returns {ModuleRef[]}
 */
export function scanImports(src) {
  const file = ts.createSourceFile(
    "source.ts",
    src,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  /** @type {ModuleRef[]} */
  const refs = [];
  /**
   * @param {ts.StringLiteral} lit
   * @param {ModuleRef["kind"]} kind
   * @param {boolean} typeOnly
   */
  const add = (lit, kind, typeOnly) =>
    refs.push({
      specifier: lit.text,
      kind,
      typeOnly,
      start: lit.getStart(file) + 1,
      end: lit.end - 1,
    });

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier, "static", node.importClause?.isTypeOnly ?? false);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      add(node.moduleSpecifier, "static", node.isTypeOnly);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      add(node.argument.literal, "static", true);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) add(arg, "dynamic", false);
      else if (arg) {
        refs.push({
          specifier: null,
          kind: "dynamic",
          typeOnly: false,
          start: arg.getStart(file),
          end: arg.end,
        });
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments !== undefined &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isImportMetaUrl(node.arguments[1])
    ) {
      add(node.arguments[0], "url", false);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
  return refs;
}
