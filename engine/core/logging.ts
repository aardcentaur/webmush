// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The log file, as MUSHclient's document keeps it (methods_logging.cpp, the
// logging parts of doc.cpp and ProcessPreviousLine.cpp, `CheckTimers` in
// timers.cpp): what goes in, with which preamble and postamble, in plain
// text, HTML or HTML in colour, or raw; the file's own preamble and
// postamble; the automatic log file opened at connect and closed at
// disconnect; the flush every two minutes. The bytes go to a `LogWriter`
// (engine/api/log.ts), which opens, appends, flushes and closes by path.

import type { LogFileHandle, LogWriter } from "../api/log.ts";
import type { ByteString } from "../api/model.ts";
import { RESULT } from "./results.ts";

/** What the log needs to know of the world, each read live. */
export interface LogWorld {
  readonly writer: LogWriter;
  /** Milliseconds since 1970. */
  now(): number;
  /** A numeric world option is on. */
  on(name: string): boolean;
  /** A text world option. */
  text(name: string): ByteString;
  /** The colour typed commands are logged in, when HTML is logged in colour (null: unchanged). */
  echoColour(): number | null;
  /** `working_dir`, and the default world and log folders made absolute (`%E`, `%F`, `%L`). */
  readonly folders: LogFolders;
  /** A message box: MUSHclient stops for one; WebMUSH writes it to the output. */
  warn(message: ByteString): void;
  /** The log was opened or closed, by anyone, for any reason; once per change. */
  changed?(): void;
}

/** The folders `FormatTime` substitutes, each ending in a backslash. */
export interface LogFolders {
  readonly program: ByteString;
  readonly worlds: ByteString;
  readonly logs: ByteString;
}

/** One physical line of a logical line, as the log reads it. */
export interface LogPiece {
  readonly text: ByteString;
  readonly hardReturn: boolean;
  readonly styles: readonly {
    readonly length: number;
    readonly fore: number;
    readonly back: number;
    readonly flags: number;
  }[];
}

/** A physical line of the output buffer, as a new log writes the lines already shown. */
export interface BufferedLine extends LogPiece {
  /** The buffer's line flags: 1 a note, 2 a command, 4 a line that was logged. */
  readonly flags: number;
  /** When the line was made, ms since 1970. */
  readonly time: number;
}

/** What the player chose in File > Log Session, as the log opens it. */
export interface LogSessionChoice {
  readonly name: ByteString;
  readonly append: boolean;
  /** How many of the buffer's last lines to write first; 0 for none. */
  readonly lines: number;
  readonly worldName: boolean;
  /** The comment written at the top of the file (`%n` a new line, times substituted). */
  readonly preamble: ByteString;
}

const UNDERLINE = 0x0002;
const LINE_COMMENT = 0x01;
const LINE_USER_INPUT = 0x02;
const LINE_LOG_LINE = 0x04;

/** `FixHTMLString`: `< > & "` as entities. */
export function fixHtml(text: ByteString): ByteString {
  return text.replace(/[<>&"]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;",
  );
}

/** `#RRGGBB` of a Windows colour (`0x00BBGGRR`), as `CFormat ("#%02X%02X%02X")` writes it. */
function hexColour(colour: number): string {
  const h = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
  return `#${h(colour & 0xff)}${h((colour >> 8) & 0xff)}${h((colour >> 16) & 0xff)}`;
}

// ------------------------------------------------------------------ strftime

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function pad(n: number, width: number, drop: boolean, fill = "0"): string {
  return drop ? String(n) : String(n).padStart(width, fill);
}

function dayOfYear(d: Date): number {
  const start = new Date(d.getFullYear(), 0, 1);
  return Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - start.getTime()) / 86400000,
  );
}

/** ISO 8601 week-based year and week number. */
function isoWeek(d: Date): { year: number; week: number } {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return {
    year: t.getUTCFullYear(),
    week: Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7),
  };
}

function zoneName(d: Date): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZoneName: "long" }).formatToParts(d);
    return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

/**
 * The C library's `strftime` as Windows' (with the English United States
 * locale MUSHclient's `setlocale (LC_ALL, "")` gives an English Windows), on
 * the local time of `ms`. `#` drops leading zeros (and gives the long date
 * for `%#c` and `%#x`); `E` and `O` are accepted and ignored. A conversion
 * Windows' library does not know makes it fail, and the result is empty, as
 * `FormatTime` gives when `strftime` returns nothing; so does a result
 * longer than the room `FormatTime` gives it (the format's length plus 1000).
 */
export function strftime(ms: number, format: ByteString): ByteString {
  const d = new Date(ms);
  let out = "";
  for (let i = 0; i < format.length; i++) {
    const ch = format[i];
    if (ch !== "%") {
      out += ch;
      continue;
    }
    i++;
    let alt = false;
    if (format[i] === "#") {
      alt = true;
      i++;
    } else if (format[i] === "E" || format[i] === "O") i++;
    const conv = format[i];
    if (conv === undefined) return "";
    const piece = convert(d, conv, alt);
    if (piece === null) return "";
    out += piece;
  }
  return out.length >= format.length + 1000 ? "" : out;
}

function convert(d: Date, conv: string, alt: boolean): string | null {
  const hours = d.getHours();
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  const year = d.getFullYear();
  switch (conv) {
    case "a":
      return DAYS[d.getDay()]?.slice(0, 3) ?? "";
    case "A":
      return DAYS[d.getDay()] ?? "";
    case "b":
    case "h":
      return MONTHS[d.getMonth()]?.slice(0, 3) ?? "";
    case "B":
      return MONTHS[d.getMonth()] ?? "";
    case "c":
      return alt
        ? `${convert(d, "x", true)} ${convert(d, "X", false)}`
        : `${convert(d, "x", false)} ${convert(d, "X", false)}`;
    case "C":
      return pad(Math.floor(year / 100), 2, alt);
    case "d":
      return pad(d.getDate(), 2, alt);
    case "D":
      return `${pad(d.getMonth() + 1, 2, false)}/${pad(d.getDate(), 2, false)}/${pad(
        year % 100,
        2,
        false,
      )}`;
    case "e":
      return pad(d.getDate(), 2, alt, " ");
    case "F":
      return `${pad(year, 4, false)}-${pad(d.getMonth() + 1, 2, false)}-${pad(
        d.getDate(),
        2,
        false,
      )}`;
    case "g":
      return pad(isoWeek(d).year % 100, 2, alt);
    case "G":
      return String(isoWeek(d).year);
    case "H":
      return pad(hours, 2, alt);
    case "I":
      return pad(hour12, 2, alt);
    case "j":
      return pad(dayOfYear(d) + 1, 3, alt);
    case "m":
      return pad(d.getMonth() + 1, 2, alt);
    case "M":
      return pad(d.getMinutes(), 2, alt);
    case "n":
      return "\n";
    case "p":
      return hours < 12 ? "AM" : "PM";
    case "r":
      return `${pad(hour12, 2, false)}:${pad(d.getMinutes(), 2, false)}:${pad(
        d.getSeconds(),
        2,
        false,
      )} ${hours < 12 ? "AM" : "PM"}`;
    case "R":
      return `${pad(hours, 2, false)}:${pad(d.getMinutes(), 2, false)}`;
    case "S":
      return pad(d.getSeconds(), 2, alt);
    case "t":
      return "\t";
    case "T":
      return `${pad(hours, 2, false)}:${pad(d.getMinutes(), 2, false)}:${pad(
        d.getSeconds(),
        2,
        false,
      )}`;
    case "u":
      return String(d.getDay() === 0 ? 7 : d.getDay());
    case "U":
      return pad(Math.floor((dayOfYear(d) + 7 - d.getDay()) / 7), 2, alt);
    case "V":
      return pad(isoWeek(d).week, 2, alt);
    case "w":
      return pad(d.getDay(), 1, alt);
    case "W":
      return pad(Math.floor((dayOfYear(d) + 7 - ((d.getDay() + 6) % 7)) / 7), 2, alt);
    case "x":
      // The locale's short date (M/d/yyyy), or with `#` its long date.
      return alt
        ? `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${year}`
        : `${d.getMonth() + 1}/${d.getDate()}/${year}`;
    case "X":
      // The locale's time (h:mm:ss tt).
      return `${hour12}:${pad(d.getMinutes(), 2, false)}:${pad(d.getSeconds(), 2, false)} ${
        hours < 12 ? "AM" : "PM"
      }`;
    case "y":
      return pad(year % 100, 2, alt);
    case "Y":
      return pad(year, 4, alt);
    case "z": {
      const offset = -d.getTimezoneOffset();
      const abs = Math.abs(offset);
      return `${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60), 2, false)}${pad(
        abs % 60,
        2,
        false,
      )}`;
    }
    case "Z":
      return zoneName(d);
    case "%":
      return "%";
    default:
      return null;
  }
}

/**
 * The name the save dialog gives back for what was typed: ".txt" added when
 * the file's name has no extension (Windows' default extension).
 */
export function withDefaultExtension(name: ByteString): ByteString {
  const file = name.slice(Math.max(name.lastIndexOf("\\"), name.lastIndexOf("/")) + 1);
  return file === "" || file.includes(".") ? name : `${name}.txt`;
}

// ------------------------------------------------------------------ the log

export class WorldLog {
  readonly #world: LogWorld;
  /** `m_logfile`. */
  #file: LogFileHandle | null = null;
  /** `m_logfile_name`. */
  #name: ByteString = "";
  /** `m_LastFlushTime`. */
  #lastFlush: number;

  constructor(world: LogWorld) {
    this.#world = world;
    this.#lastFlush = world.now();
  }

  /** Sets `m_logfile`, telling the world when the log has opened or closed. */
  #setFile(file: LogFileHandle | null): void {
    const was = this.#file !== null;
    this.#file = file;
    if (was !== (file !== null)) this.#world.changed?.();
  }

  /** `m_logfile != NULL`. */
  get isOpen(): boolean {
    return this.#file !== null;
  }

  /** The file's name as it was opened (`m_logfile_name`). */
  get name(): ByteString {
    return this.#name;
  }

  /**
   * `GetInfo (231)`: the open log file's position (its size, as everything
   * is written at its end), 0 with no log open; null when the writer cannot
   * tell.
   */
  get position(): number | null {
    const file = this.#file;
    if (file === null) return 0;
    return this.#world.writer.position?.(file) ?? null;
  }

  /** When the log was last closed and opened again to flush it (`m_LastFlushTime`), ms since 1970. */
  get lastFlush(): number {
    return this.#lastFlush;
  }

  /** `m_bLogRaw`. */
  get #raw(): boolean {
    return this.#world.on("log_raw");
  }

  /** `m_bLogHTML`. */
  get #html(): boolean {
    return this.#world.on("log_html");
  }

  /**
   * `FormatTime`: `%E` the program's folder, `%N` the world's name, `%P` the
   * player's, `%F` and `%L` the default world and log folders (each with
   * `%` doubled, and made HTML-safe when the log is HTML), then `strftime`.
   */
  formatTime(ms: number, format: ByteString, fixHtml_: boolean): ByteString {
    const w = this.#world;
    const sub = (s: ByteString) => (fixHtml_ ? fixHtml(s) : s).split("%").join("%%");
    const text = format
      .split("%E")
      .join(sub(w.folders.program))
      .split("%N")
      .join(sub(w.text("name")))
      .split("%P")
      .join(sub(w.text("player")))
      .split("%F")
      .join(sub(w.folders.worlds))
      .split("%L")
      .join(sub(w.folders.logs));
    return strftime(ms, text);
  }

  /**
   * `WriteToLog`: a write that fails closes the file, without its
   * postamble, and tells the player.
   */
  #write(text: ByteString): void {
    const file = this.#file;
    if (file === null || text.length === 0) return;
    if (!this.#world.writer.write(file, text)) {
      this.#setFile(null);
      this.#world.writer.close(file);
      this.#world.warn(`An error occurred writing to log file "${this.#name}"`);
    }
  }

  /** `fopen` twice, as MUSHclient does, so that the file is in the folder at once. */
  #fopen(name: ByteString, append: boolean): LogFileHandle | null {
    const writer = this.#world.writer;
    const first = writer.open(name, append);
    if (first === null) return null;
    writer.close(first);
    return writer.open(name, append);
  }

  /**
   * `OpenLog`: no name takes the automatic log file's name, with its time
   * substitutions. Nothing else is written: the file's preamble is written
   * only when the log opens at connect.
   */
  open(name: ByteString, append: boolean): number {
    if (this.#file !== null) return RESULT.LOG_FILE_ALREADY_OPEN;
    this.#name = name;
    if (this.#name === "") {
      this.#name = this.formatTime(
        this.#world.now(),
        this.#world.text("auto_log_file_name"),
        false,
      );
    }
    if (this.#name === "") return RESULT.COULD_NOT_OPEN_FILE;
    this.#setFile(this.#fopen(this.#name, append));
    return this.#file === null ? RESULT.COULD_NOT_OPEN_FILE : RESULT.OK;
  }

  /**
   * File > Log Session, once the player has answered its dialog
   * (`OnFileLogsession`): the file opened ("a+" or "w", twice, as `OpenLog`
   * opens it); then, unless the log is raw, the comment, the world's name
   * if asked, and the chosen number of the buffer's last lines (counted back
   * from the newest, which is still being written), each logical
   * line with the preamble and postamble of its kind, in plain text, HTML or
   * HTML in colour as the options say. The times in the comment and the
   * heading are the first line's already shown, or now when none is written.
   * Lines of MUD output count only if they were logged as they came;
   * notes and commands count as `log_notes` and `log_input` say now.
   */
  session(choice: LogSessionChoice, buffer: readonly BufferedLine[]): number {
    if (this.#file !== null) return RESULT.LOG_FILE_ALREADY_OPEN;
    this.#name = choice.name;
    this.#setFile(choice.name === "" ? null : this.#fopen(choice.name, choice.append));
    if (this.#file === null) return RESULT.COULD_NOT_OPEN_FILE;
    if (this.#raw) return RESULT.OK;
    const w = this.#world;
    // Counted back from the newest line (the one still being written), so
    // asking for n lines writes n + 1 unless that reaches the first.
    let start = buffer.length;
    if (choice.lines > 0) start = Math.max(0, buffer.length - 1 - choice.lines);
    const first = buffer[start];
    const when = first === undefined ? w.now() : first.time;
    this.#filePreamble(choice.preamble, when);
    if (choice.worldName) this.#worldName(when, choice.append);
    const colour = this.#html && w.on("log_in_colour");
    let newLine = true;
    for (let i = start; i < buffer.length; i++) {
      const line = buffer[i];
      if (line === undefined) break;
      const logged =
        (line.flags & (LINE_LOG_LINE | LINE_COMMENT | LINE_USER_INPUT)) !== 0 &&
        !((line.flags & LINE_USER_INPUT) !== 0 && !w.on("log_input")) &&
        !((line.flags & LINE_COMMENT) !== 0 && !w.on("log_notes"));
      if (logged) {
        const kind =
          (line.flags & LINE_USER_INPUT) !== 0
            ? "input"
            : (line.flags & LINE_COMMENT) !== 0
              ? "notes"
              : "output";
        if (newLine) this.#write(this.#amble(`log_line_preamble_${kind}`, line.time));
        if (colour) {
          let col = 0;
          for (const style of line.styles) {
            if (style.length <= 0) continue;
            const underline = (style.flags & UNDERLINE) !== 0;
            this.#write(`<font color="${hexColour(style.fore)}">`);
            if (underline) this.#write("<u>");
            this.#write(fixHtml(line.text.slice(col, col + style.length)));
            if (underline) this.#write("</u>");
            col += style.length;
            this.#write("</font>");
          }
          this.#write("\n");
        } else if (this.#html) this.#write(fixHtml(line.text));
        else this.#write(line.text);
        if (line.hardReturn) {
          this.#write(this.#amble(`log_line_postamble_${kind}`, line.time));
          // A line in colour has had its new line already.
          if (!colour) this.#write("\n");
        }
      }
      newLine = line.hardReturn;
    }
    if (this.#file !== null) w.writer.flush(this.#file);
    return RESULT.OK;
  }

  /**
   * The file name File > Log Session suggests: the automatic log file's
   * name through the time format, or else "<world name> log" (without the
   * characters a Windows file name cannot hold) in the log folder; with
   * ".txt" added as the save dialog adds it.
   */
  suggestedName(): ByteString {
    const w = this.#world;
    const auto = w.text("auto_log_file_name");
    if (auto !== "") return withDefaultExtension(this.formatTime(w.now(), auto, false));
    const name = w.text("name").replace(/[<>"|?:#%;/\\]/g, "");
    return withDefaultExtension(`${w.folders.logs}${name} log`);
  }

  /** `CloseLog`: the file's postamble (`%n` a new line, times substituted), unless raw. */
  close(): number {
    if (this.#file === null) return RESULT.LOG_FILE_NOT_OPEN;
    const postamble = this.#world.text("log_file_postamble");
    if (postamble !== "" && !this.#raw) {
      let text = postamble.split("%n").join("\n");
      text = this.formatTime(this.#world.now(), text, this.#html);
      text = text.split("\r\n").join("\n");
      this.#write(text);
      this.#write("\n");
    }
    const file = this.#file;
    if (file !== null) {
      this.#setFile(null);
      this.#world.writer.close(file);
    }
    return RESULT.OK;
  }

  /**
   * `WriteLog`: the message and a new line. MUSHclient means to add the new
   * line only when there is none, but compares the last two characters with
   * the one-character "\n", so it adds one to everything but "\n" itself. A
   * write that fails is reported and the file stays open.
   */
  writeLog(message: ByteString): number {
    const file = this.#file;
    if (file === null) return RESULT.LOG_FILE_NOT_OPEN;
    const text = message.slice(-2) !== "\n" ? message + "\n" : message;
    return this.#world.writer.write(file, text) ? RESULT.OK : RESULT.LOG_FILE_BAD_WRITE;
  }

  /** `FlushLog`. */
  flush(): number {
    if (this.#file === null) return RESULT.LOG_FILE_NOT_OPEN;
    this.#world.writer.flush(this.#file);
    return RESULT.OK;
  }

  /**
   * `CheckTimers`: every two minutes an open log is closed and opened again
   * for appending, so what was written is on the disk. If it cannot be
   * opened again the log is simply gone.
   */
  checkFlush(): void {
    if (this.#file === null) return;
    const now = this.#world.now();
    if ((now - this.#lastFlush) / 1000 > 120) {
      this.#lastFlush = now;
      this.#world.writer.close(this.#file);
      // Closed and opened again in one step: the world hears only of a log lost.
      const again = this.#world.writer.open(this.#name, true);
      if (again === null) this.#setFile(null);
      else this.#file = again;
    }
  }

  /** `ReceiveMsg`: decompressed bytes from the MUD, before any plugin sees them, when the log is raw. */
  raw(bytes: ByteString): void {
    if (this.#file !== null && this.#raw) this.#write(bytes);
  }

  /** A line's preamble or postamble: `%n` a new line, times substituted if a `%` is left. */
  #amble(option: string, ms: number): ByteString {
    let text = this.#world.text(option).split("%n").join("\n");
    if (text.includes("%")) text = this.formatTime(ms, text, this.#html);
    return text;
  }

  /**
   * A logical line of MUD output or a note, after its triggers matched
   * (`ProcessPreviousLine`): preamble, the text (plain, HTML, or HTML in
   * colour from its styles), postamble.
   */
  line(kind: "output" | "notes", pieces: readonly LogPiece[], text: ByteString, ms: number): void {
    if (this.#file === null || this.#raw) return;
    const preamble = this.#amble(`log_line_preamble_${kind}`, ms);
    const postamble = this.#amble(`log_line_postamble_${kind}`, ms);
    const colour = this.#html && this.#world.on("log_in_colour");
    this.#write(preamble);
    if (colour) this.#colourLine(pieces);
    else if (this.#html) this.#write(fixHtml(text));
    else this.#write(text);
    this.#write(postamble);
    if (!colour) this.#write("\n");
  }

  /**
   * `LogLineInHTMLcolour`: each style in a `<font>` of its colour, a `<span>`
   * when the background is not black, `<u>` for underline; a new line after
   * every physical line.
   */
  #colourLine(pieces: readonly LogPiece[]): void {
    let prev: number | null = null;
    let inSpan = false;
    let lastFore = 0;
    let lastBack = 0;
    for (const piece of pieces) {
      let col = 0;
      for (const style of piece.styles) {
        if (style.length <= 0) continue;
        const fore = style.fore;
        const back = style.back;
        if (fore !== lastFore || back !== lastBack) {
          if (inSpan) {
            this.#write("</span>");
            inSpan = false;
          }
          if (prev !== null) this.#write("</font>");
          this.#write(`<font color="${hexColour(fore)}">`);
          prev = fore;
          if (back !== 0) {
            this.#write(`<span style="color: ${hexColour(fore)}; background: ${hexColour(back)}">`);
            inSpan = true;
          }
          lastFore = fore;
          lastBack = back;
        }
        if ((style.flags & UNDERLINE) !== 0) this.#write("<u>");
        this.#write(fixHtml(piece.text.slice(col, col + style.length)));
        if ((style.flags & UNDERLINE) !== 0) this.#write("</u>");
        col += style.length;
      }
      this.#write("\n");
      if (piece.hardReturn) break;
    }
    if (inSpan) this.#write("</span>");
    if (prev !== null) this.#write("</font>");
  }

  /**
   * `LogCommand`: a command sent or typed, when input is logged: its trailing
   * line ending dropped, its preamble and postamble, in HTML in the echo
   * colour when asked.
   */
  command(text: ByteString): void {
    if (this.#file === null || !this.#world.on("log_input") || this.#raw) return;
    let message = text.endsWith("\r\n") ? text.slice(0, -2) : text;
    message = message.split("\r\n").join("\n");
    const now = this.#world.now();
    const preamble = this.#amble("log_line_preamble_input", now);
    const postamble = this.#amble("log_line_postamble_input", now);
    this.#write(preamble);
    const colour = this.#html && this.#world.on("log_in_colour") ? this.#world.echoColour() : null;
    if (this.#html) {
      message = fixHtml(message);
      if (colour !== null) this.#write(`<font color="${hexColour(colour)}">`);
    }
    this.#write(message);
    if (colour !== null) this.#write("</font>");
    this.#write(postamble);
    this.#write("\n");
  }

  /** Send-to "log file": the text and a new line, nothing else. */
  sendTo(text: ByteString): void {
    if (this.#file === null || this.#raw) return;
    this.#write(text);
    this.#write("\n");
  }

  /**
   * `ConnectionEstablished`: the automatic log, if the world names one, is
   * opened for appending, then its preamble and, if wanted, the world's name
   * and the time over a line of hyphens. An open log already open is not an
   * error here, so the preamble is written into it again.
   */
  autoOpen(): void {
    const w = this.#world;
    const auto = w.text("auto_log_file_name");
    if (auto === "") return;
    const now = w.now();
    const name = this.formatTime(now, auto, this.#html);
    if (this.open(name, true) === RESULT.COULD_NOT_OPEN_FILE) {
      w.warn(`Could not open log file "${name}"`);
      return;
    }
    this.#filePreamble(w.text("log_file_preamble"), now);
    if (w.on("write_world_name_to_log")) this.#worldName(now, true);
  }

  /** The file's preamble: `%n` a new line, times substituted, and a new line after it. */
  #filePreamble(preamble: ByteString, ms: number): void {
    if (preamble === "") return;
    let text = preamble.split("%n").join("\n");
    text = this.formatTime(ms, text, this.#html);
    text = text.split("\r\n").join("\n");
    this.#write(text);
    this.#write("\n");
  }

  /**
   * The world's name and the time over a line of hyphens, with a blank line
   * before it when appending to what was there.
   */
  #worldName(ms: number, append: boolean): void {
    const heading = `${this.#world.text("name")} - ${strftime(ms, "%A, %B %d, %Y, %#I:%M %p")}`;
    if (this.#html) {
      if (append) this.#write("<br>\n");
      this.#write(fixHtml(heading));
      this.#write("<br>\n");
    } else {
      if (append) this.#write("\n");
      this.#write(heading);
      this.#write("\n");
    }
    this.#write("-".repeat(heading.length));
    this.#write(this.#html ? "<br><br>" : "\n\n");
  }

  /** `OnClose`: the log is closed if the world opens one automatically. */
  autoClose(): void {
    if (this.#world.text("auto_log_file_name") !== "") this.close();
  }
}
