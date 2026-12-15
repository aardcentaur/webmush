// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `Metaphone (Word, Length)` and `utils.metaphone (word, length)`: the two
// keys of Lawrence Philips' Double Metaphone ("The Double Metaphone Search
// Algorithm", C/C++ Users Journal, June 2000), the primary key and the
// alternative key for words whose sound has a second likely reading.
//
// What the two functions return is MUSHclient's (methods_spellchecker.cpp and
// lua_utils.cpp): the word ends at its first zero byte; the key length is 4
// when not given; `Metaphone` returns one string, the primary key followed by
// a comma and the alternative key when there is one; `utils.metaphone`
// returns the primary key and the alternative key, or nil in its place.
//
// The encoding is written from the rules Philips published, in this file's
// own structure. Agreement with MUSHclient's implementation on every word has
// not been checked. Where the rules say nothing, this file chooses:
//   - letters are upper-cased in ASCII only; of the other bytes, only the
//     Latin-1 capitals C cedilla (S) and N tilde (N) are encoded, and all
//     others are passed over;
//   - a word is padded with spaces beyond its end, so a space inside the word
//     counts as an end of word where a rule looks for one;
//   - a key length below 1 gives empty keys and no alternative;
//   - there is an alternative key whenever a rule gave a different sound for
//     it, even if the two keys end up the same.

import type { ByteString } from "../../api/model.ts";
import { cString } from "../../core/text.ts";
import { done, lstr, num, type Registry, str, toLong, toShort } from "./common.ts";

const C_CEDILLA = "\xc7";
const N_TILDE = "\xd1";

/** The two keys being built for one word. */
class Encoder {
  primary = "";
  secondary = "";
  /** Whether any rule gave the secondary key a sound of its own. */
  alternative = false;
  /** Read position in the word. */
  at = 0;
  readonly w: string;
  readonly last: number;
  readonly slavoGermanic: boolean;

  constructor(word: string) {
    this.w = word;
    this.last = word.length - 1;
    this.slavoGermanic = /W|K|CZ|WITZ/.test(word);
  }

  /** The letter at `i` (a space before the start or past the end). */
  ch(i: number): string {
    return i >= 0 && i < this.w.length ? this.w[i]! : " ";
  }

  /** Whether the text at `i` is any of `options` (all of one length). */
  is(i: number, ...options: string[]): boolean {
    if (i < 0) return false;
    const n = options[0]?.length ?? 0;
    let s = this.w.slice(i, i + n);
    while (s.length < n) s += " ";
    return options.includes(s);
  }

  vowel(i: number): boolean {
    return "AEIOUY".includes(this.ch(i)) && i >= 0 && i < this.w.length;
  }

  /** Adds a sound to both keys, or `alt` to the secondary key instead. */
  add(main: string, alt?: string): void {
    this.primary += main;
    if (alt === undefined) this.secondary += main;
    else {
      this.secondary += alt;
      this.alternative = true;
    }
  }

  /** Moves past this letter, and the next as well when it is `twin`. */
  skipDouble(twin: string): void {
    this.at += this.ch(this.at + 1) === twin ? 2 : 1;
  }

  /** Germanic names spelt with VAN, VON or SCH at the start. */
  germanicStart(): boolean {
    return this.is(0, "VAN ", "VON ") || this.is(0, "SCH");
  }

  encode(length: number): void {
    const w = this.w;
    if (this.is(0, "GN", "KN", "PN", "WR", "PS")) this.at = 1;
    if (this.ch(0) === "X") {
      this.add("S"); // Xavier
      this.at = 1;
    }
    while ((this.primary.length < length || this.secondary.length < length) && this.at < w.length) {
      const letter = w[this.at]!;
      switch (letter) {
        case "A":
        case "E":
        case "I":
        case "O":
        case "U":
        case "Y":
          if (this.at === 0) this.add("A");
          this.at++;
          break;
        case "B":
          this.add("P");
          this.skipDouble("B");
          break;
        case C_CEDILLA:
          this.add("S");
          this.at++;
          break;
        case "C":
          this.c();
          break;
        case "D":
          this.d();
          break;
        case "F":
          this.add("F");
          this.skipDouble("F");
          break;
        case "G":
          this.g();
          break;
        case "H":
          // Sounded only between a vowel (or the start) and a vowel.
          if ((this.at === 0 || this.vowel(this.at - 1)) && this.vowel(this.at + 1)) {
            this.add("H");
            this.at += 2;
          } else this.at++;
          break;
        case "J":
          this.j();
          break;
        case "K":
          this.add("K");
          this.skipDouble("K");
          break;
        case "L":
          this.l();
          break;
        case "M":
          this.add("M");
          // a silent B after M: dumb, thumb, plumber
          if (
            (this.is(this.at - 1, "UMB") &&
              (this.at + 1 === this.last || this.is(this.at + 2, "ER"))) ||
            this.ch(this.at + 1) === "M"
          ) {
            this.at += 2;
          } else this.at++;
          break;
        case "N":
          this.add("N");
          this.skipDouble("N");
          break;
        case N_TILDE:
          this.add("N");
          this.at++;
          break;
        case "P":
          if (this.ch(this.at + 1) === "H") {
            this.add("F");
            this.at += 2;
          } else {
            this.add("P");
            this.at += "PB".includes(this.ch(this.at + 1)) ? 2 : 1;
          }
          break;
        case "Q":
          this.add("K");
          this.skipDouble("Q");
          break;
        case "R":
          // French endings: Rogier sounds no R in the primary key.
          if (
            this.at === this.last &&
            !this.slavoGermanic &&
            this.is(this.at - 2, "IE") &&
            !this.is(this.at - 4, "ME", "MA")
          ) {
            this.add("", "R");
          } else this.add("R");
          this.skipDouble("R");
          break;
        case "S":
          this.s();
          break;
        case "T":
          this.t();
          break;
        case "V":
          this.add("F");
          this.skipDouble("V");
          break;
        case "W":
          this.wLetter();
          break;
        case "X":
          // French endings are silent: Breaux.
          if (
            !(
              this.at === this.last &&
              (this.is(this.at - 3, "IAU", "EAU") || this.is(this.at - 2, "AU", "OU"))
            )
          ) {
            this.add("KS");
          }
          this.at += "CX".includes(this.ch(this.at + 1)) ? 2 : 1;
          break;
        case "Z":
          if (this.ch(this.at + 1) === "H") {
            this.add("J"); // Chinese pinyin: Zhao
            this.at += 2;
          } else {
            if (
              this.is(this.at + 1, "ZO", "ZI", "ZA") ||
              (this.slavoGermanic && this.at > 0 && this.ch(this.at - 1) !== "T")
            ) {
              this.add("S", "TS");
            } else this.add("S");
            this.skipDouble("Z");
          }
          break;
        default:
          this.at++;
      }
    }
  }

  c(): void {
    const i = this.at;
    // Germanic ACH, as in Bacher and Macher, but not in Bachelor-like ACHI, ACHE
    if (
      i > 1 &&
      !this.vowel(i - 2) &&
      this.is(i - 1, "ACH") &&
      this.ch(i + 2) !== "I" &&
      (this.ch(i + 2) !== "E" || this.is(i - 2, "BACHER", "MACHER"))
    ) {
      this.add("K");
      this.at += 2;
      return;
    }
    if (i === 0 && this.is(i, "CAESAR")) {
      this.add("S");
      this.at += 2;
      return;
    }
    if (this.is(i, "CHIA")) {
      // Italian: Chianti
      this.add("K");
      this.at += 2;
      return;
    }
    if (this.is(i, "CH")) {
      this.ch2(i);
      this.at += 2;
      return;
    }
    if (this.is(i, "CZ") && !this.is(i - 2, "WICZ")) {
      // Czerny
      this.add("S", "X");
      this.at += 2;
      return;
    }
    if (this.is(i + 1, "CIA")) {
      // Italian: Focaccia
      this.add("X");
      this.at += 3;
      return;
    }
    // a double C, except in McClellan
    if (this.is(i, "CC") && !(i === 1 && this.ch(0) === "M")) {
      if ("IEH".includes(this.ch(i + 2)) && !this.is(i + 2, "HU")) {
        // Accident, accede, succeed sound KS; Bacci, Bertucci sound X
        if ((i === 1 && this.ch(0) === "A") || this.is(i - 1, "UCCEE", "UCCES")) this.add("KS");
        else this.add("X");
        this.at += 3;
      } else {
        this.add("K");
        this.at += 2;
      }
      return;
    }
    if (this.is(i, "CK", "CG", "CQ")) {
      this.add("K");
      this.at += 2;
      return;
    }
    if (this.is(i, "CI", "CE", "CY")) {
      if (this.is(i, "CIO", "CIE", "CIA"))
        this.add("S", "X"); // Italian against English
      else this.add("S");
      this.at += 2;
      return;
    }
    this.add("K");
    if (this.is(i + 1, " C", " Q", " G"))
      this.at += 3; // Mac Caffrey, Mac Gregor
    else if ("CKQ".includes(this.ch(i + 1)) && !this.is(i + 1, "CE", "CI")) this.at += 2;
    else this.at++;
  }

  /** CH at `i`. */
  ch2(i: number): void {
    if (i > 0 && this.is(i, "CHAE")) {
      // Michael
      this.add("K", "X");
      return;
    }
    // Greek roots at the start: chemistry, chorus, character, but not chore
    if (
      i === 0 &&
      (this.is(i + 1, "HARAC", "HARIS") || this.is(i + 1, "HOR", "HYM", "HIA", "HEM")) &&
      !this.is(0, "CHORE")
    ) {
      this.add("K");
      return;
    }
    if (
      this.germanicStart() ||
      this.is(i - 2, "ORCHES", "ARCHIT", "ORCHID") ||
      "TS".includes(this.ch(i + 2)) ||
      ((i === 0 || "AOUE".includes(this.ch(i - 1))) && "LRNMBHFVW ".includes(this.ch(i + 2)))
    ) {
      this.add("K");
      return;
    }
    if (i === 0) this.add("X");
    else if (this.is(0, "MC"))
      this.add("K"); // McHugh
    else this.add("X", "K");
  }

  d(): void {
    const i = this.at;
    if (this.is(i, "DG")) {
      if ("IEY".includes(this.ch(i + 2))) {
        // edge
        this.add("J");
        this.at += 3;
      } else {
        // Edgar
        this.add("TK");
        this.at += 2;
      }
      return;
    }
    this.add("T");
    this.at += this.is(i, "DT", "DD") ? 2 : 1;
  }

  g(): void {
    const i = this.at;
    const next = this.ch(i + 1);
    if (next === "H") {
      if (i > 0 && !this.vowel(i - 1)) {
        this.add("K");
      } else if (i === 0) {
        this.add(this.ch(i + 2) === "I" ? "J" : "K"); // Ghislane, Ghiradelli; Ghana
      } else if (
        (i > 1 && "BHD".includes(this.ch(i - 2))) ||
        (i > 2 && "BHD".includes(this.ch(i - 3))) ||
        (i > 3 && "BH".includes(this.ch(i - 4)))
      ) {
        // silent: Hugh, bough, broughton
      } else if (i > 2 && this.ch(i - 1) === "U" && "CGLRT".includes(this.ch(i - 3))) {
        this.add("F"); // laugh, McLaughlin, cough, rough, tough
      } else if (this.ch(i - 1) !== "I") {
        this.add("K");
      }
      this.at += 2;
      return;
    }
    if (next === "N") {
      if (i === 1 && this.vowel(0) && !this.slavoGermanic) this.add("KN", "N");
      else if (!this.is(i + 2, "EY") && this.ch(i + 1) !== "Y" && !this.slavoGermanic) {
        this.add("N", "KN"); // not Cagney
      } else this.add("KN");
      this.at += 2;
      return;
    }
    if (this.is(i + 1, "LI") && !this.slavoGermanic) {
      // Tagliaro
      this.add("KL", "L");
      this.at += 2;
      return;
    }
    // GE, GI, GY at the start: Gerhard, Gilbert, Gyorgy
    if (
      i === 0 &&
      (next === "Y" ||
        this.is(i + 1, "ES", "EP", "EB", "EL", "EY", "IB", "IL", "IN", "IE", "EI", "ER"))
    ) {
      this.add("K", "J");
      this.at += 2;
      return;
    }
    // -GER-, -GY-, but not danger, ranger, manger, nor after E, I, nor RGY, OGY
    if (
      (this.is(i + 1, "ER") || next === "Y") &&
      !this.is(0, "DANGER", "RANGER", "MANGER") &&
      !"EI".includes(this.ch(i - 1)) &&
      !this.is(i - 1, "RGY", "OGY")
    ) {
      this.add("K", "J");
      this.at += 2;
      return;
    }
    // Italian: biaggi
    if ("EIY".includes(next) || this.is(i - 1, "AGGI", "OGGI")) {
      if (this.germanicStart() || this.is(i + 1, "ET")) this.add("K");
      else if (this.is(i + 1, "IER ")) this.add("J");
      else this.add("J", "K");
      this.at += 2;
      return;
    }
    this.add("K");
    this.skipDouble("G");
  }

  j(): void {
    const i = this.at;
    // Spanish: Jose, San Jacinto
    if (this.is(i, "JOSE") || this.is(0, "SAN ")) {
      if ((i === 0 && this.ch(i + 4) === " ") || this.is(0, "SAN ")) this.add("H");
      else this.add("J", "H");
      this.at++;
      return;
    }
    if (i === 0 && !this.is(i, "JOSE"))
      this.add("J", "A"); // Yankelovich, Jankelowicz
    else if (this.vowel(i - 1) && !this.slavoGermanic && "AO".includes(this.ch(i + 1))) {
      this.add("J", "H"); // Spanish: bajador
    } else if (i === this.last) this.add("J", "");
    else if (!"LTKSNMBZ".includes(this.ch(i + 1)) && !"SKL".includes(this.ch(i - 1))) {
      this.add("J");
    }
    this.skipDouble("J");
  }

  l(): void {
    const i = this.at;
    if (this.ch(i + 1) === "L") {
      // Spanish: Cabrillo, Gallegos
      if (
        (i === this.w.length - 3 && this.is(i - 1, "ILLO", "ILLA", "ALLE")) ||
        ((this.is(this.last - 1, "AS", "OS") || "AO".includes(this.ch(this.last))) &&
          this.is(i - 1, "ALLE"))
      ) {
        this.add("L", "");
      } else this.add("L");
      this.at += 2;
      return;
    }
    this.add("L");
    this.at++;
  }

  s(): void {
    const i = this.at;
    if (this.is(i - 1, "ISL", "YSL")) {
      // island, isle, carlisle, carlysle
      this.at++;
      return;
    }
    if (i === 0 && this.is(i, "SUGAR")) {
      this.add("X", "S");
      this.at++;
      return;
    }
    if (this.is(i, "SH")) {
      // Germanic: Rothenheim, Hoek, Holmes, Holz
      this.add(this.is(i + 1, "HEIM", "HOEK", "HOLM", "HOLZ") ? "S" : "X");
      this.at += 2;
      return;
    }
    if (this.is(i, "SIO", "SIA") || this.is(i, "SIAN")) {
      // Italian and Armenian
      if (this.slavoGermanic) this.add("S");
      else this.add("S", "X");
      this.at += 3;
      return;
    }
    // Smith against Schmidt, Snider against Schneider; and SZ
    if ((i === 0 && "MNLW".includes(this.ch(i + 1))) || this.ch(i + 1) === "Z") {
      this.add("S", "X");
      this.skipDouble("Z");
      return;
    }
    if (this.is(i, "SC")) {
      const after = this.ch(i + 2);
      if (after === "H") {
        if (this.is(i + 3, "OO", "ER", "EN", "UY", "ED", "EM")) {
          // Dutch: school, schenker
          if (this.is(i + 3, "ER", "EN")) this.add("X", "SK");
          else this.add("SK");
        } else if (i === 0 && !this.vowel(3) && this.ch(3) !== "W") this.add("X", "S");
        else this.add("X");
      } else if ("IEY".includes(after)) this.add("S");
      else this.add("SK");
      this.at += 3;
      return;
    }
    // French: resnais, artois
    if (i === this.last && this.is(i - 2, "AI", "OI")) this.add("", "S");
    else this.add("S");
    this.at += "SZ".includes(this.ch(i + 1)) ? 2 : 1;
  }

  t(): void {
    const i = this.at;
    if (this.is(i, "TION")) {
      this.add("X");
      this.at += 3;
      return;
    }
    if (this.is(i, "TIA", "TCH")) {
      this.add("X");
      this.at += 3;
      return;
    }
    if (this.is(i, "TH") || this.is(i, "TTH")) {
      // Thomas, Thames; and Germanic names
      if (this.is(i + 2, "OM", "AM") || this.germanicStart()) this.add("T");
      else this.add("0", "T");
      this.at += 2;
      return;
    }
    this.add("T");
    this.at += "TD".includes(this.ch(i + 1)) ? 2 : 1;
  }

  wLetter(): void {
    const i = this.at;
    if (this.is(i, "WR")) {
      this.add("R");
      this.at += 2;
      return;
    }
    // Wasserman sounded as V in German, as W in English: both keys start A
    if (i === 0 && (this.vowel(i + 1) || this.is(i, "WH"))) {
      if (this.vowel(i + 1)) this.add("A", "F");
      else this.add("A");
    }
    // Arnow, Filipowski, Tsjachowski, Schwarz: a W that may be sounded as F
    if (
      (i === this.last && this.vowel(i - 1)) ||
      this.is(i - 1, "EWSKI", "EWSKY", "OWSKI", "OWSKY") ||
      this.is(0, "SCH")
    ) {
      this.add("", "F");
      this.at++;
      return;
    }
    if (this.is(i, "WICZ", "WITZ")) {
      // Polish: Filipowicz
      this.add("TS", "FX");
      this.at += 4;
      return;
    }
    this.at++;
  }
}

/** The Double Metaphone keys of `word`, each at most `length` letters. */
export function doubleMetaphone(
  word: ByteString,
  length = 4,
): { primary: ByteString; secondary: ByteString | null } {
  if (length < 1 || word.length === 0) return { primary: "", secondary: null };
  const upper = word.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
  const e = new Encoder(upper);
  e.encode(length);
  const primary = e.primary.slice(0, length);
  const secondary = e.secondary.slice(0, length);
  return { primary, secondary: e.alternative ? secondary : null };
}

export const METAPHONE_FUNCTIONS: Registry = {
  // A BSTR: the primary key, then a comma and the alternative key when there
  // is one that is not empty.
  "world.Metaphone": done((_c, a) => {
    const { primary, secondary } = doubleMetaphone(cString(str(a[0])), toShort(num(a[1])));
    return lstr(secondary ? `${primary},${secondary}` : primary);
  }),
  // The primary key, and the alternative key or nil when there is none or it
  // is empty.
  "utils.metaphone": done((_c, a) => {
    const { primary, secondary } = doubleMetaphone(cString(str(a[0])), toLong(num(a[1])));
    return [lstr(primary), secondary ? lstr(secondary) : null];
  }),
};
