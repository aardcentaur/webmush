// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's own XML parser (class CXMLparser, xml/xmlparse.cpp), rule for
// rule. It is not a conforming XML parser: it is stricter than XML in some
// places and looser in others, and world and plugin files are written for
// it. Each method below names the CXMLparser method it follows.
//
// Input is bytes; every string here is a byte string (one char per byte), as
// MUSHclient holds text in a CString. Nothing is decoded.

import { GLOBAL_ENTITIES } from "./tables.ts";

/** One char per byte. */
export type ByteString = string;

export const MAX_XML_DOCUMENT_SIZE = 100 * 1024 * 1024;
export const MAX_XML_NAME_LENGTH = 255;

/** An error MUSHclient throws while parsing. `line` is the parser's line
 * (only line feeds count) when it threw. */
export class XmlError extends Error {
  readonly line: number;
  readonly code: string;
  constructor(message: string, line: number, code: string) {
    super(message);
    this.line = line;
    this.code = code;
  }
}

// C's <ctype.h> in the "C" locale. Bytes 0x80 and up reach MUSHclient as
// negative chars, which none of these classes include.
export const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);
export const isAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
export const isDigit = (c: number): boolean => c >= 48 && c <= 57;
export const isAlnum = (c: number): boolean => isAlpha(c) || isDigit(c);
export const isXdigit = (c: number): boolean =>
  isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
const chr = (c: number): string => String.fromCharCode(c);

export interface XmlAttribute {
  readonly name: ByteString;
  readonly value: ByteString;
  /** The line its `=` is on. */
  readonly line: number;
  used: boolean;
}

/** One element: CXMLelement. Attributes keep their order. */
export class XmlElement {
  readonly name: ByteString;
  readonly line: number;
  readonly attributes = new Map<ByteString, XmlAttribute>();
  readonly children: XmlElement[] = [];
  content: ByteString = "";
  empty = false;
  used = false;
  constructor(name: ByteString, line: number) {
    this.name = name;
    this.line = line;
  }
}

/** Bytes to a byte string. */
export function bytesToByteString(bytes: Uint8Array): ByteString {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return s;
}

/** A byte string to bytes (each char's low byte). */
export function byteStringToBytes(s: ByteString): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

const ENTITIES: ReadonlyMap<string, ByteString> = new Map(GLOBAL_ENTITIES);

// Utilities.cpp: getBase64Value, decodeBase64.
function base64Value(c: number): number {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 97 + 26;
  if (c >= 48 && c <= 57) return c - 48 + 52;
  if (c === 43) return 62;
  if (c === 47) return 63;
  return 0;
}

/** decodeBase64: whitespace removed, the length must be a multiple of 4; the
 * result ends at its first zero byte (it is a C string). */
export function decodeBase64(coded: ByteString): ByteString {
  const p = coded.replace(/[ \t\n\r\f\v]/g, "");
  if (p.length % 4 !== 0) {
    throw new XmlError("Not a valid base64 string - incorrect length (not mod 4).", 1, "base64");
  }
  let d = "";
  for (let i = 0; i < p.length; i += 4) {
    const a = base64Value(p.charCodeAt(i));
    const b = base64Value(p.charCodeAt(i + 1));
    const c = base64Value(p.charCodeAt(i + 2));
    const e = base64Value(p.charCodeAt(i + 3));
    d +=
      chr(((a << 2) | (b >> 4)) & 0xff) +
      chr(((b << 4) | (c >> 2)) & 0xff) +
      chr(((c << 6) | e) & 0xff);
  }
  if (p.endsWith("==")) d = d.slice(0, -2);
  else if (p.endsWith("=")) d = d.slice(0, -1);
  const nul = d.indexOf("\0");
  return nul >= 0 ? d.slice(0, nul) : d;
}

/** xml_serialize.cpp, SeeIfBase64: a document made only of base64 characters
 * (and whitespace), a multiple of 4 of them, is decoded first. */
function seeIfBase64(text: ByteString): ByteString {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) break;
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) continue;
    if (isAlnum(c) || c === 43 || c === 47 || c === 61) count++;
    else return text;
  }
  if (count % 4 !== 0) return text;
  const nul = text.indexOf("\0");
  return decodeBase64(nul >= 0 ? text.slice(0, nul) : text);
}

/** UTF-16LE code units to UTF-8 bytes (WideCharToMultiByte, CP_UTF8): an
 * unpaired surrogate becomes U+FFFD. */
function utf16leToUtf8(bytes: Uint8Array): ByteString {
  const text = new TextDecoder("utf-16le").decode(bytes);
  return bytesToByteString(new TextEncoder().encode(text));
}

/**
 * The text CXMLparser::BuildStructure parses, from a file's bytes: UTF-16LE
 * with its byte-order mark converted to UTF-8, a UTF-8 byte-order mark
 * skipped, every tab made a space, and a base64 file decoded.
 */
export function prepareBuffer(bytes: Uint8Array, fileName: ByteString): ByteString {
  const length = bytes.length;
  if (length === 0) throw new XmlError(`Zero length XML file "${fileName}"`, 1, "zero-length");
  if (length > MAX_XML_DOCUMENT_SIZE) {
    throw new XmlError(
      `XML file "${fileName}"too large - maximum permitted is ${MAX_XML_DOCUMENT_SIZE} bytes`,
      1,
      "too-large",
    );
  }
  let buf: ByteString;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    const n = Math.floor((length - 2) / 2) * 2;
    buf = utf16leToUtf8(bytes.subarray(2, 2 + n));
  } else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    buf = bytesToByteString(bytes.subarray(3));
  } else {
    buf = bytesToByteString(bytes);
  }
  // Every tab becomes a space, CDATA and scripts included.
  buf = buf.replace(/\t/g, " ");
  return seeIfBase64(buf);
}

/** CXMLparser. */
export class XmlParser {
  private buf: ByteString = "";
  private pos = 0;
  /** m_xmlLine: lines counted by line feeds. */
  line = 1;
  readonly root = new XmlElement("", 1);
  /** The name in `<!DOCTYPE name>`. */
  documentName: ByteString = "";
  /** The document's own entities, from `<!ENTITY>` in its `<!DOCTYPE>`. */
  readonly customEntities = new Map<ByteString, ByteString>();

  private c(i: number): number {
    return i < this.buf.length ? this.buf.charCodeAt(i) : 0;
  }
  private err(msg: string, code: string): XmlError {
    return new XmlError(msg, this.line, code);
  }

  /** CXMLparser::BuildStructure. Throws XmlError. */
  build(bytes: Uint8Array, fileName: ByteString = ""): XmlElement {
    this.buf = prepareBuffer(bytes, fileName);
    this.pos = 0;
    this.processNode(this.root);
    return this.root;
  }

  /** CXMLparser::SkipSpaces */
  private skipSpaces(): void {
    for (;;) {
      const c = this.c(this.pos);
      if (!isSpace(c)) return;
      if (c === 10) this.line++;
      this.pos++;
    }
  }

  /** CXMLparser::SkipComments */
  private skipComments(andSpaces: boolean): void {
    for (;;) {
      if (andSpaces) this.skipSpaces();
      if (!this.buf.startsWith("<!--", this.pos)) return;
      this.pos += 4;
      while (!this.buf.startsWith("-->", this.pos)) {
        if (this.c(this.pos) === 0) {
          throw this.err("Unterminated comment at end of file", "comment-eof");
        }
        if (this.c(this.pos) === 45 && this.c(this.pos + 1) === 45) {
          throw this.err("Invalid '--' inside comment", "comment-dashes");
        }
        if (this.c(this.pos) === 10) this.line++;
        this.pos++;
      }
      this.pos += 3;
    }
  }

  /** CXMLparser::GetName */
  private getName(type: string): ByteString {
    const start = this.pos;
    const c0 = this.c(this.pos);
    if (c0 === 0) throw this.err(`Unexpected end-of-file looking for ${type} name`, "name-eof");
    if (!isAlpha(c0) && c0 !== 95) {
      throw this.err(
        `${type} name must start with letter or underscore, but starts with "${chr(c0)}"`,
        "name-start",
      );
    }
    for (;;) {
      const c = this.c(this.pos);
      if (isAlnum(c) || c === 45 || c === 46 || c === 95) this.pos++;
      else break;
    }
    const len = this.pos - start;
    if (len > MAX_XML_NAME_LENGTH) {
      throw this.err(
        `${type} name is too long (${len} characters)  maximum permitted is ${MAX_XML_NAME_LENGTH} characters`,
        "name-too-long",
      );
    }
    this.skipSpaces();
    return this.buf.slice(start, start + len);
  }

  /** CXMLparser::GetValue: quoted, on one line, no control bytes, no "]]>". */
  private getValue(type: string, name: string): ByteString {
    this.skipSpaces();
    const q = this.c(this.pos);
    if (q === 0) {
      throw this.err(
        `Unexpected end-of-file looking for value of ${type} named ${name}`,
        "value-eof",
      );
    }
    if (q !== 39 && q !== 34) {
      if (q === 62) throw this.err(`Value for ${type} not supplied`, "value-missing");
      if (this.buf.startsWith("<!--", this.pos)) {
        throw this.err("Comment not valid here", "comment-misplaced");
      }
      throw this.err(
        `Value for ${type} named '${name}' not supplied (in quotes)`,
        "value-unquoted",
      );
    }
    this.pos++;
    const start = this.pos;
    while (this.c(this.pos) !== q) {
      const c = this.c(this.pos);
      if (c === 10 || c === 13 || c === 0) {
        throw this.err(
          `Value for ${type} named '${name}' not terminated (no closing quote)`,
          "value-unterminated",
        );
      }
      if (this.buf.startsWith("]]>", this.pos)) {
        throw this.err(
          `Value for ${type} named '${name}' may not contain CDATA terminator: ']]>'`,
          "value-cdata-end",
        );
      }
      if (c < 32) {
        throw this.err(
          `Non-printable character, code ${c}, not permitted for value for ${type} named '${name}'`,
          "value-nonprintable",
        );
      }
      this.pos++;
    }
    const value = this.buf.slice(start, this.pos);
    this.pos++;
    this.skipSpaces();
    return value;
  }

  /** CXMLparser::ProcessNode */
  private processNode(parent: XmlElement): void {
    const nodeStart = this.pos;
    while (this.c(this.pos)) {
      this.skipComments(true);
      if (this.c(this.pos) === 0) break;

      if (this.c(this.pos) !== 60) {
        const c = this.c(this.pos);
        if (parent.name === "") {
          throw this.err(
            `Expected '<', got "${chr(c)}" (content not permitted here)`,
            "root-content",
          );
        }
        if (c === 10) this.line++;
        if (this.buf.startsWith("]]>", this.pos)) {
          throw this.err("CDATA terminator ']]>' invalid", "cdata-end-in-content");
        }
        if (c < 32 && c !== 10 && c !== 13) {
          throw this.err(`Non-printable character, code ${c}, not permitted`, "nonprintable");
        }
        this.pos++;
        continue;
      }

      this.pos++; // the <
      let prefix = "";
      const p = this.c(this.pos);
      if (p === 33 || p === 63 || p === 47) {
        prefix = chr(p);
        this.pos++;
      }

      if (prefix === "!" && this.buf.startsWith("[CDATA[", this.pos)) {
        if (parent.name === "") throw this.err("<![CDATA[ invalid at root level", "cdata-at-root");
        this.pos += 7;
        while (!this.buf.startsWith("]]>", this.pos)) {
          const c = this.c(this.pos);
          if (c === 0) {
            throw this.err("Unexpected end-of-file inside [CDATA[ definition", "cdata-eof");
          }
          if (c < 32 && c !== 10 && c !== 13) {
            throw this.err(`Non-printable character, code ${c}, not permitted`, "nonprintable");
          }
          if (c === 10) this.line++;
          this.pos++;
        }
        this.pos += 3;
        continue;
      }

      const elementLine = this.line;
      const name = this.getName("Element");

      if (prefix === "/" && this.c(this.pos) !== 62) {
        if (this.c(this.pos) === 0) {
          throw this.err(`Unexpected end-of-file after '</${name}'`, "close-eof");
        }
        throw this.err(`Surplus characters after '</${name}'`, "close-surplus");
      }

      if (prefix === "/") {
        if (name !== parent.name) {
          if (parent.name === "") {
            throw this.err(
              `Unexpected closing tag </${name}> - no corresponding opening tag`,
              "close-unexpected",
            );
          }
          throw this.err(
            `Elements terminated out of sequence, expected </${parent.name}>, got </${name}>`,
            "close-mismatch",
          );
        }
        this.assembleContent(parent, nodeStart);
        this.pos++;
        return;
      }

      if (prefix === "!") {
        this.processDeclaration(name);
      } else {
        const el = new XmlElement(prefix + name, elementLine);
        parent.children.push(el);
        this.processAttributes(el);
        if (!el.empty) this.processNode(el);
      }
    }
    if (parent.name !== "") {
      throw this.err(`Unexpected end-of-file while looking for </${parent.name}>`, "element-eof");
    }
  }

  /**
   * CXMLparser::AssembleContent: an element's text with nested elements left
   * out, CR dropped and LF made CR LF, CDATA taken literally. Two faults of
   * the original are kept: inside any "<...", comments included, a quoted
   * run is skipped whole (so an apostrophe in a comment hides text up to the
   * next one), and a ">" inside a comment ends the "tag" early.
   */
  private assembleContent(node: XmlElement, nodeStart: number): void {
    const b = this.buf;
    let pi = nodeStart;
    const pl = this.pos;
    let out = "";
    let depth = 0;
    let inside = false;
    const at = (i: number): number => (i < b.length ? b.charCodeAt(i) : 0);
    while (pi < pl) {
      if (inside && (at(pi) === 39 || at(pi) === 34)) {
        const q = at(pi);
        pi++;
        while (pi < pl && at(pi) !== q) pi++;
        pi++;
        continue;
      }
      if (b.startsWith("<![CDATA[", pi)) {
        pi += 9;
        if (inside) {
          throw this.err("Unexpected '<![CDATA[' inside element definition", "cdata-in-tag");
        }
        while (pi < pl && !b.startsWith("]]>", pi)) {
          const c = at(pi);
          if (depth === 0 && c !== 13) {
            if (c === 10) out += "\r";
            // An ampersand in CDATA is literal: protected from entity replacement.
            out += c === 38 ? "\x01" : b[pi];
          }
          pi++;
        }
        pi += 3;
        continue;
      }
      const c = at(pi);
      if (c === 60) {
        inside = true;
        if (at(pi + 1) === 47) {
          depth--;
          if (depth < 0) depth = 0;
        } else if (at(pi + 1) !== 33 && at(pi + 1) !== 63) depth++;
      }
      if (depth === 0 && !inside && c !== 13) {
        if (c === 10) out += "\r";
        out += b[pi];
      }
      if (inside && c === 47 && at(pi + 1) === 62) {
        depth--;
        if (depth < 0) depth = 0;
      } else if (c === 62) {
        inside = false;
      }
      pi++;
    }
    node.content = this.replaceEntities(out).split("\x01").join("&");
  }

  /** CXMLparser::ProcessAttributes */
  private processAttributes(node: XmlElement): void {
    while (this.c(this.pos) !== 62) {
      if (this.c(this.pos) === 47 && this.c(this.pos + 1) === 62) {
        node.empty = true;
        this.pos++;
        break;
      }
      if (this.c(this.pos) === 63 && this.c(this.pos + 1) === 62 && node.name[0] === "?") {
        node.empty = true;
        this.pos++;
        break;
      }
      if (this.c(this.pos) === 0) {
        throw this.err(
          `Unexpected end-of-file inside element definition for ${node.name}`,
          "tag-eof",
        );
      }
      const name = this.getName("Attribute");
      if (node.attributes.has(name)) {
        throw this.err(`Duplicate attribute name '${name}'`, "attr-duplicate");
      }
      this.skipSpaces();
      if (this.c(this.pos) !== 61) {
        throw this.err(`Attribute name '${name}' not followed by '='`, "attr-no-equals");
      }
      this.pos++;
      const line = this.line;
      const raw = this.getValue("attribute", name);
      node.attributes.set(name, { name, value: this.replaceEntities(raw), line, used: false });
    }
    this.pos++;
  }

  /** CXMLparser::ProcessDeclaration: only DOCTYPE. */
  private processDeclaration(decl: ByteString): void {
    if (decl === "DOCTYPE") this.processDoctype();
    else throw this.err(`Unrecognised declaration: <!${decl} ...>`, "declaration-unknown");
  }

  /** CXMLparser::ProcessDoctype */
  private processDoctype(): void {
    this.documentName = this.getName("Root document");
    if (isAlpha(this.c(this.pos))) {
      const ext = this.getName("External ID");
      if (ext === "SYSTEM") this.getValue("SYSTEM", "DTD name");
      else if (ext === "PUBLIC") {
        this.getValue("PUBLIC", "Public ID");
        this.getValue("PUBLIC", "DTD name");
      } else {
        throw this.err(
          `Unsupported declaration "${ext}" inside <!DOCTYPE ...>`,
          "doctype-unsupported",
        );
      }
    }
    if (this.c(this.pos) === 91) this.processDTD();
    if (this.c(this.pos) !== 62) {
      if (this.c(this.pos) === 0) {
        throw this.err("Unexpected end-of-file inside <!DOCTYPE> declaration", "doctype-eof");
      }
      throw this.err("Unsupported declaration inside <!DOCTYPE ...>", "doctype-unsupported");
    }
    this.pos++;
  }

  /** CXMLparser::ProcessDTD: only <!ENTITY> declarations. */
  private processDTD(): void {
    this.pos++;
    this.skipComments(true);
    while (this.c(this.pos) !== 93) {
      if (this.c(this.pos) === 0) {
        throw this.err("Unexpected end-of-file inside DTD declaration", "dtd-eof");
      }
      if (this.c(this.pos) !== 60 || this.c(this.pos + 1) !== 33) {
        throw this.err(`Expected '<!', got ${chr(this.c(this.pos))}`, "dtd-syntax");
      }
      this.pos += 2;
      const name = this.getName("DTD Declaration");
      if (name === "ENTITY") this.processEntity();
      else throw this.err(`Unsupported declaration <!${name} ...>`, "dtd-unsupported");
    }
    this.pos++;
    this.skipComments(true);
  }

  /** CXMLparser::ProcessEntity: `<!ENTITY name "value">` only. A later
   * declaration of the same name replaces an earlier one. */
  private processEntity(): void {
    const name = this.getName("entity");
    if (name.slice(0, 3).toUpperCase() === "XML") {
      throw this.err('Names starting with "XML" are reserved', "entity-reserved");
    }
    const raw = this.getValue("entity", name);
    this.customEntities.set(name, this.replaceEntities(raw));
    if (this.c(this.pos) !== 62) {
      throw this.err(`Expected '>', got ${chr(this.c(this.pos))}`, "entity-syntax");
    }
    this.pos++;
    this.skipComments(true);
  }

  /** CXMLparser::ReplaceEntities */
  private replaceEntities(src: ByteString): ByteString {
    if (src.indexOf("&") === -1) return src;
    let out = "";
    let start = 0;
    for (let p = 0; p < src.length; p++) {
      if (src.charCodeAt(p) !== 38) continue;
      out += src.slice(start, p);
      p++;
      const ent = p;
      if (src.charCodeAt(p) === 35) p++;
      for (;;) {
        const c = p < src.length ? src.charCodeAt(p) : 0;
        if (isAlnum(c) || c === 45 || c === 46 || c === 95) p++;
        else break;
      }
      if ((p < src.length ? src.charCodeAt(p) : 0) !== 59) {
        throw this.err(
          `No closing ";" in XML entity argument "&${src.slice(ent, p)}"`,
          "entity-unterminated",
        );
      }
      out += this.getEntity(src.slice(ent, p));
      start = p + 1;
    }
    return out + src.slice(start);
  }

  /**
   * CXMLparser::Get_XML_Entity: a numeric entity gives one byte, and only
   * 9 or 32..255 (decimal, or `&#x` with lower-case x and at most two hex
   * digits after leading zeros); a named one is looked up in the built-in
   * table first, then in the document's own declarations.
   */
  private getEntity(name: ByteString): ByteString {
    if (name[0] === "#") {
      let r = 0;
      if (name[1] === "x") {
        for (let i = 2; i < name.length; i++) {
          const c = name.charCodeAt(i);
          if (!isXdigit(c)) {
            throw this.err(`Invalid hex number in XML entity: &${name};`, "entity-bad-number");
          }
          let d = chr(c).toUpperCase().charCodeAt(0);
          if (d >= 65) d -= 7;
          if (r & 0xf0) {
            throw this.err(
              `Invalid hex number in XML entity: &${name}; - maximum of 2 hex digits`,
              "entity-bad-number",
            );
          }
          r = (r << 4) + d - 48;
        }
      } else {
        for (let i = 1; i < name.length; i++) {
          const c = name.charCodeAt(i);
          if (!isDigit(c)) {
            throw this.err(`Invalid number in XML entity: &${name};`, "entity-bad-number");
          }
          r = (Math.imul(r, 10) + (c - 48)) | 0;
        }
      }
      if (r !== 9 && (r < 32 || r > 255)) {
        throw this.err(`Disallowed number in XML entity: &${name};`, "entity-disallowed");
      }
      return chr(r);
    }
    const global = ENTITIES.get(name);
    if (global !== undefined) return global;
    const own = this.customEntities.get(name);
    if (own !== undefined) return own;
    throw this.err(`Unknown XML entity: &${name};`, "entity-unknown");
  }
}

/** Parses bytes; throws XmlError. */
export function parseXml(bytes: Uint8Array, fileName: ByteString = ""): XmlParser {
  const parser = new XmlParser();
  parser.build(bytes, fileName);
  return parser;
}
