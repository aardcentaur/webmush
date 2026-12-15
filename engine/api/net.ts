// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The decoder between the wire and the core: telnet, MCCP compression, ANSI
// colour codes and line assembly, as MUSHclient does them. Types only; the
// implementation is engine/net/decoder.ts (`createDecoder`), the default
// colour tables are engine/net/colours.ts (`defaultColourTables`).
//
// The decoder is a pure, synchronous state machine. The core hands it every
// chunk the wire delivers (`feed`) and it calls the core back, in stream
// order, from inside that call: lines, telnet negotiation, subnegotiations,
// go-ahead, the bytes to send back to the MUD. It does not own the
// connection, keeps no timers and knows nothing of triggers or plugins; where
// MUSHclient would ask its plugins something in the middle of the byte stream
// (`telnetRequest`) the decoder asks the core and waits for the answer.
//
// Chunk boundaries mean nothing: the same bytes in any chunking give the same
// calls, except `lineOpen` (reported once at the end of each `feed`) and
// `packet` (called once per piece of plain or inflated data).
//
// Text is bytes and stays bytes: the decoder never turns MUD output into
// characters. Colours are resolved to red-green-blue numbers here, through
// the tables in the settings, so nothing downstream sees a colour index.
//
// MXP is not supported. The decoder answers the MUD's offer of MXP as
// MUSHclient does when the world's "use MXP" option is "never": `IAC WILL MXP`
// gets `IAC DONT MXP`, `IAC DO MXP` gets `IAC WONT MXP`, an MXP subnegotiation
// is ignored, `ESC [ n z` (MXP's line modes) is swallowed, and `<` and `&`
// are plain text. Pueblo's start tag is plain text too.

import type { Bytes, Rgb } from "../../protocol/envelope.ts";
import type { Run } from "../../protocol/lines.ts";

/**
 * The world's colours, as MUSHclient's world configuration holds them. Every
 * entry is an `Rgb` (`0x00BBGGRR`).
 */
export interface ColourTables {
  /** ANSI colours 0 to 7 (black, red, green, yellow, blue, magenta, cyan, white) when not bold. 8 entries. */
  readonly normal: readonly Rgb[];
  /** The same eight when bold. 8 entries. */
  readonly bold: readonly Rgb[];
  /** Custom colours 1 to 16, text. 16 entries. */
  readonly customText: readonly Rgb[];
  /** Custom colours 1 to 16, background. 16 entries. */
  readonly customBack: readonly Rgb[];
  /** The 256-colour table used by `ESC[38;5;n m` and `ESC[48;5;n m`. 256 entries. */
  readonly xterm: readonly Rgb[];
}

/** The world options the decoder obeys. Names in brackets are MUSHclient's option names. */
export interface DecoderSettings {
  /**
   * [convert_ga_to_newline] `IAC GA` and `IAC EOR` also end the open line, as
   * a line feed would. Also decides the answer to `IAC WILL EOR` (agreed only
   * when on). MUSHclient's default: off.
   */
  readonly convertGaToNewline: boolean;
  /**
   * [carriage_return_clears_line] A carriage return not followed by a line
   * feed empties the open line. MUSHclient's default: off (carriage returns
   * are ignored).
   */
  readonly carriageReturnClearsLine: boolean;
  /**
   * [utf_8] The world's output is UTF-8. Changes the CHARSET answer, the
   * terminal-type bits, and holds back incomplete UTF-8 sequences, rewriting
   * a byte that is not valid UTF-8 as the UTF-8 for the Windows-1252
   * character it would be (MUSHclient converts it from the Windows code page;
   * the decoder assumes Windows-1252). Default: off.
   */
  readonly utf8: boolean;
  /** [naws] Agree to send the window size when the MUD asks (`IAC DO NAWS`). Default: off. */
  readonly naws: boolean;
  /** [no_echo_off] Refuse the MUD's request to turn local echo off (`IAC WILL ECHO`). Default: off. */
  readonly noEchoOff: boolean;
  /** [disable_compression] Refuse MCCP. Default: off. */
  readonly disableCompression: boolean;
  /** [terminal_identification] The first terminal-type answer; at most 20 bytes are sent. Default: `mushclient`. */
  readonly terminalIdentification: Bytes;
  /**
   * [wrap_column] The width MUSHclient sends in its window-size answer
   * (it sends the wrap column, not the window width). Default 80.
   */
  readonly wrapColumn: number;
  /** The height in lines sent in the window-size answer (MUSHclient measures its output window). */
  readonly windowRows: number;
  /** The connection to the MUD is encrypted (sets the SSL bit of the terminal-type answer). */
  readonly tls: boolean;
  /** [alternative_inverse] Bold inverse text uses the bold colour as background. Default: off. */
  readonly alternativeInverse: boolean;
  /** [custom_16_is_default_colour] "Default" colours and reset use custom colour 16. Default: off. */
  readonly custom16IsDefaultColour: boolean;
  /** The world's colours. */
  readonly colours: ColourTables;
  /**
   * What a tab byte (9) becomes. `"pass"`: it stays in the line as a 9, for
   * the core to expand, as MUSHclient does, to the next multiple of 8 counted
   * from the start of the wrapped screen line (which only the core knows).
   * `"expand"`: the decoder replaces it with spaces to the next multiple of 8
   * counted from the start of the whole line; right only for lines shorter
   * than the wrap column. Absent means `"expand"`.
   */
  readonly tabs?: "expand" | "pass";
}

/**
 * A MUD line as the decoder hands it over: its bytes (without the line
 * ending) and its style runs. The core gives it an id, a kind and a time.
 *
 * The runs are MUSHclient's style list for the line: in order, covering the
 * text exactly, never a zero-length run except possibly the last one (a
 * colour change just before the line ending), and an empty line has one
 * zero-length run. `fore` and `back` are the colours as displayed, from
 * MUSHclient's `GetStyleRGB`: for an inverse run they are already swapped,
 * so `STYLE.INVERSE` in `flags` is information, not an instruction to swap
 * again. `flags` is MUSHclient's whole style word (`STYLE`), including the
 * colour-type bits as MUSHclient would hold them (ANSI 0x0000, custom 0x0100,
 * RGB 0x0200). `link` is always null (MUD output carries no links without
 * MXP).
 */
export interface DecodedLine {
  readonly text: Bytes;
  readonly runs: readonly Run[];
}

/**
 * Why a line was finished:
 * - `newline`: a line feed from the MUD;
 * - `go-ahead`: `IAC GA` or `IAC EOR` with `convertGaToNewline` on (treated
 *   exactly as a line feed);
 * - `interrupted`: the core called `endLine` because something of another
 *   kind was written (a note, a command echo). Not a real line ending.
 */
export type LineEnd = "newline" | "go-ahead" | "interrupted";

export type TelnetVerb = "WILL" | "WONT" | "DO" | "DONT";

/**
 * What the decoder asks the core about an option it does not handle itself
 * (MUSHclient's `OnPluginTelnetRequest` types): "WILL" or "DO" ask whether to
 * agree; "SENT_DO" and "SENT_WILL" say that agreement was just sent (their
 * answer is ignored).
 */
export type TelnetRequest = "WILL" | "DO" | "SENT_DO" | "SENT_WILL";

/**
 * A fault that stops the decoder. MUSHclient closes the world for each of
 * them; the decoder ignores all input after one, and the core should close
 * the connection.
 *
 * - `compressed-data`: the compressed stream is corrupt (including a wrong
 *   Adler-32 check value at its end). `message` says what was wrong.
 * - `compression-unavailable`: the MUD started compression although it was
 *   never offered and accepted (MUSHclient: "Cannot process compressed
 *   output. World closed.").
 */
export interface StreamError {
  readonly kind: "compressed-data" | "compression-unavailable";
  readonly message: string;
}

/** What the decoder calls on the core. Every call happens inside `feed`, `endLine` or `windowSize`, in stream order. */
export interface DecoderEvents {
  /**
   * The open line (text with no line ending yet, such as a prompt) has
   * changed. Called at most once per `feed`, at its end, with the line as it
   * stands; also with an empty line when a line that was reported non-empty
   * was cleared by a carriage return. The same line keeps growing until
   * `lineFinished`.
   */
  lineOpen(line: DecodedLine): void;
  /** A line is complete. */
  lineFinished(line: DecodedLine, end: LineEnd): void;
  /**
   * `IAC GA` (`kind` "GA") or `IAC EOR` ("EOR") arrived: MUSHclient's
   * `OnPlugin_IAC_GA` moment. Called before the line is finished when
   * `convertGaToNewline` is on.
   */
  goAhead(kind: "GA" | "EOR"): void;
  /** The MUD sent `IAC <verb> <option>`. Called before any reply is sent. */
  negotiation(verb: TelnetVerb, option: number): void;
  /**
   * Ask about an option the decoder does not handle itself (GMCP is one). For
   * "WILL" and "DO", return true to agree (`DO` or `WILL` is sent) or false
   * to refuse (`DONT` or `WONT`). For "SENT_DO" and "SENT_WILL" the result
   * is ignored.
   */
  telnetRequest(option: number, request: TelnetRequest): boolean;
  /**
   * A complete subnegotiation, `IAC SB <option> <data> IAC SE`, with doubled
   * `IAC` bytes undone. Called for every option except those the decoder
   * answers itself (terminal type 24, CHARSET 42, MCCP 85 and 86, MXP 91).
   * For option 102 MUSHclient calls `OnPluginTelnetOption` (with the data cut
   * at its first zero byte) and then `OnPluginTelnetSubnegotiation`; that is
   * the core's to do. Any byte after `IAC` other than `IAC` ends the
   * subnegotiation, as in MUSHclient.
   */
  subnegotiation(option: number, data: Bytes): void;
  /**
   * Optional: every completed subnegotiation's data, whatever the option
   * (those the decoder answers itself too, MCCP 2's empty one among them;
   * not MCCP 1's `IAC SB 85 WILL SE`, which is not one), before it is acted
   * on: MUSHclient keeps the last as `GetInfo (75)`.
   */
  subnegotiationData?(option: number, data: Bytes): void;
  /** Bytes to send to the MUD: telnet replies. Send them as they are, in order. */
  send(bytes: Bytes): void;
  /**
   * The MUD asked to turn local echo off (`on` false, after `IAC WILL ECHO`)
   * or back on (`on` true, after `IAC WONT ECHO`). Not called when
   * `noEchoOff` is set.
   */
  echo(on: boolean): void;
  /** A bell character (7) arrived. It is not added to the line. */
  bell(): void;
  /** Compressed data starts with the next byte (MCCP `version` 1 or 2). */
  compressionStarted(version: 1 | 2): void;
  /** The compressed stream ended cleanly; plain data follows. */
  compressionEnded(): void;
  /** A fault; nothing more will be decoded. */
  streamError(error: StreamError): void;
  /**
   * Optional: MUSHclient's `OnPluginPacketReceived` moment. Called with each
   * piece of data after decompression and before telnet and ANSI processing.
   * Return replacement bytes (an empty array discards the piece) or
   * undefined to leave it. If compression starts inside a piece, the rest of
   * the piece (as returned) is the start of the compressed data.
   */
  packet?(bytes: Bytes): Bytes | undefined;
}

/** Counts MUSHclient reports through its world information. */
export interface DecoderStats {
  /** The MCCP version last started (0 for none). */
  readonly mccpVersion: 0 | 1 | 2;
  /** Compressed bytes received. */
  readonly compressedBytes: number;
  /** Bytes those inflated to. */
  readonly inflatedBytes: number;
  /**
   * Milliseconds spent inflating, by the high-resolution clock
   * (`m_iCompressionTimeTaken`): the inflater's own time, without the time
   * spent handling what it gave.
   */
  readonly inflateMs: number;
}

/** One decoder per connection. */
export interface Decoder {
  /** Bytes from the wire, in order. Ignored after a `streamError`. */
  feed(bytes: Bytes): void;
  /**
   * Something of another kind (a note, a command echo) is being written: a
   * non-empty open line is finished now with `lineFinished(line,
   * "interrupted")`. An empty open line is not reported; the next MUD text
   * starts a fresh line with the current colours. May be called from inside
   * any event.
   */
  endLine(): void;
  /**
   * Sends the window size (`IAC SB NAWS`) if the MUD asked for it and
   * `naws` agreed; otherwise does nothing.
   */
  windowSize(columns: number, rows: number): void;
  /**
   * Changes settings; takes effect from the next byte. Any setting may change
   * while connected: the open line, its colours so far, the telnet state and
   * decompression all carry on. A changed `wrapColumn` or `windowRows` sends
   * the window size at once (as `windowSize` would) if the MUD asked for it,
   * as MUSHclient does when either changes; the core need not call
   * `windowSize` for that change as well.
   */
  configure(changes: Partial<DecoderSettings>): void;
  /**
   * The style of text that follows goes back to the default, as ANSI code 0
   * does (MUSHclient's `InterpretANSIcode (0)`, which `Reset` calls). The
   * open line keeps the text it has; the telnet state is untouched.
   */
  resetStyle?(): void;
  readonly settings: DecoderSettings;
  /** Whether data is being decompressed now. */
  readonly compressing: boolean;
  /** Whether a `streamError` has stopped the decoder. */
  readonly failed: boolean;
  readonly stats: DecoderStats;
}

/** How a decoder is made: `createDecoder` in engine/net/decoder.ts has this type. */
export type CreateDecoder = (settings: DecoderSettings, events: DecoderEvents) => Decoder;
