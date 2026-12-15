// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Between the XML loader's description (engine/api/loader.ts: the file's
// attribute names) and the core's model (engine/api/model.ts: MUSHclient's
// fields). Most names are the same; where MUSHclient packs several file
// attributes into one field the packing is MUSHclient's own:
//
// - a trigger's style and colour conditions are `iMatch`
//   (`match_style`): text colour << 4, back colour << 8, then bold 0x0001,
//   italic 0x0004, inverse 0x0008, match text colour 0x0080, match back
//   colour 0x0800, match bold 0x1000, match underline 0x2000, match italic
//   0x4000, match inverse 0x8000 (xml_load_world.cpp, Load_One_Trigger_XML);
// - the styles a trigger sets are `iStyle` (`new_style`): make bold 0x0001,
//   make underline 0x0002, make italic 0x0004;
// - a timer's `hour`, `minute` and `second` are its time of day when
//   `at_time` is set and its interval otherwise.

import type {
  AliasDescription,
  PluginDescription,
  TimerDescription,
  TriggerDescription,
  VariableDescription,
  WorldDescription,
} from "../api/loader.ts";
import type {
  AliasFields,
  ByteString,
  OwnerModel,
  PluginHeader,
  TimerFields,
  TriggerFields,
  WorldModel,
} from "../api/model.ts";

const HILITE = 0x0001;
const UNDERLINE = 0x0002;
const BLINK = 0x0004;
const INVERSE = 0x0008;
const MATCH_TEXT = 0x0080;
const MATCH_BACK = 0x0800;
const MATCH_HILITE = 0x1000;
const MATCH_UNDERLINE = 0x2000;
const MATCH_BLINK = 0x4000;
const MATCH_INVERSE = 0x8000;

/** `iMatch` from a trigger's attributes, in the loader's order. */
export function matchStyleOf(t: TriggerDescription): number {
  let m = 0;
  m = (m & ~0x0f0) | (t.text_colour << 4);
  m = (m & ~0xf00) | (t.back_colour << 8);
  if (t.bold) m |= HILITE;
  if (t.match_back_colour) m |= MATCH_BACK;
  if (t.match_bold) m |= MATCH_HILITE;
  if (t.match_inverse) m |= MATCH_INVERSE;
  if (t.match_italic) m |= MATCH_BLINK;
  if (t.match_text_colour) m |= MATCH_TEXT;
  if (t.match_underline) m |= MATCH_UNDERLINE;
  if (t.inverse) m |= INVERSE;
  if (t.italic) m |= BLINK;
  return m & 0xffff;
}

/** `iStyle` from a trigger's attributes. */
export function newStyleOf(t: TriggerDescription): number {
  return (
    (t.make_bold ? HILITE : 0) | (t.make_italic ? BLINK : 0) | (t.make_underline ? UNDERLINE : 0)
  );
}

export function triggerFields(t: TriggerDescription): TriggerFields {
  return {
    name: t.name,
    match: t.match,
    send: t.send,
    script: t.script,
    group: t.group,
    variable: t.variable,
    sound: t.sound,
    enabled: t.enabled,
    expand_variables: t.expand_variables,
    ignore_case: t.ignore_case,
    keep_evaluating: t.keep_evaluating,
    multi_line: t.multi_line,
    omit_from_log: t.omit_from_log,
    omit_from_output: t.omit_from_output,
    regexp: t.regexp,
    repeat: t.repeat,
    sound_if_inactive: t.sound_if_inactive,
    lowercase_wildcard: t.lowercase_wildcard,
    temporary: t.temporary,
    one_shot: t.one_shot,
    clipboard_arg: t.clipboard_arg,
    colour_change_type: t.colour_change_type,
    custom_colour: t.custom_colour,
    lines_to_match: t.lines_to_match,
    match_style: matchStyleOf(t),
    new_style: newStyleOf(t),
    other_text_colour: t.other_text_colour,
    other_back_colour: t.other_back_colour,
    send_to: t.send_to,
    sequence: t.sequence,
    user: t.user,
  };
}

export function aliasFields(a: AliasDescription): AliasFields {
  return {
    name: a.name,
    match: a.match,
    send: a.send,
    script: a.script,
    group: a.group,
    variable: a.variable,
    enabled: a.enabled,
    expand_variables: a.expand_variables,
    ignore_case: a.ignore_case,
    omit_from_log: a.omit_from_log,
    omit_from_command_history: a.omit_from_command_history,
    omit_from_output: a.omit_from_output,
    regexp: a.regexp,
    menu: a.menu,
    keep_evaluating: a.keep_evaluating,
    echo_alias: a.echo_alias,
    temporary: a.temporary,
    one_shot: a.one_shot,
    send_to: a.send_to,
    sequence: a.sequence,
    user: a.user,
  };
}

export function timerFields(t: TimerDescription): TimerFields {
  return {
    name: t.name,
    send: t.send,
    script: t.script,
    group: t.group,
    variable: t.variable,
    enabled: t.enabled,
    at_time: t.at_time,
    one_shot: t.one_shot,
    omit_from_output: t.omit_from_output,
    omit_from_log: t.omit_from_log,
    active_closed: t.active_closed,
    temporary: t.temporary,
    at_hour: t.at_time ? t.hour : 0,
    at_minute: t.at_time ? t.minute : 0,
    at_second: t.at_time ? t.second : 0,
    every_hour: t.at_time ? 0 : t.hour,
    every_minute: t.at_time ? 0 : t.minute,
    every_second: t.at_time ? 0 : t.second,
    offset_hour: t.offset_hour,
    offset_minute: t.offset_minute,
    offset_second: t.offset_second,
    send_to: t.send_to,
    user: t.user,
  };
}

export function describeTrigger(f: TriggerFields, included: boolean): TriggerDescription {
  const m = f.match_style;
  return {
    name: f.name,
    match: f.match,
    send: f.send,
    group: f.group,
    variable: f.variable,
    script: f.script,
    sound: f.sound,
    enabled: f.enabled,
    expand_variables: f.expand_variables,
    ignore_case: f.ignore_case,
    keep_evaluating: f.keep_evaluating,
    multi_line: f.multi_line,
    omit_from_log: f.omit_from_log,
    omit_from_output: f.omit_from_output,
    regexp: f.regexp,
    repeat: f.repeat,
    sound_if_inactive: f.sound_if_inactive,
    lowercase_wildcard: f.lowercase_wildcard,
    temporary: f.temporary,
    one_shot: f.one_shot,
    make_bold: (f.new_style & HILITE) !== 0,
    make_italic: (f.new_style & BLINK) !== 0,
    make_underline: (f.new_style & UNDERLINE) !== 0,
    bold: (m & HILITE) !== 0,
    inverse: (m & INVERSE) !== 0,
    italic: (m & BLINK) !== 0,
    match_back_colour: (m & MATCH_BACK) !== 0,
    match_bold: (m & MATCH_HILITE) !== 0,
    match_inverse: (m & MATCH_INVERSE) !== 0,
    match_italic: (m & MATCH_BLINK) !== 0,
    match_text_colour: (m & MATCH_TEXT) !== 0,
    match_underline: (m & MATCH_UNDERLINE) !== 0,
    clipboard_arg: f.clipboard_arg,
    custom_colour: f.custom_colour,
    lines_to_match: f.lines_to_match,
    colour_change_type: f.colour_change_type,
    send_to: f.send_to,
    sequence: f.sequence,
    user: f.user,
    text_colour: (m >> 4) & 0x0f,
    back_colour: (m >> 8) & 0x0f,
    other_text_colour: f.other_text_colour,
    other_back_colour: f.other_back_colour,
    included,
  };
}

export function describeAlias(f: AliasFields, included: boolean): AliasDescription {
  return {
    name: f.name,
    match: f.match,
    send: f.send,
    group: f.group,
    variable: f.variable,
    script: f.script,
    enabled: f.enabled,
    echo_alias: f.echo_alias,
    expand_variables: f.expand_variables,
    ignore_case: f.ignore_case,
    keep_evaluating: f.keep_evaluating,
    menu: f.menu,
    omit_from_command_history: f.omit_from_command_history,
    omit_from_log: f.omit_from_log,
    omit_from_output: f.omit_from_output,
    one_shot: f.one_shot,
    regexp: f.regexp,
    temporary: f.temporary,
    send_to: f.send_to,
    sequence: f.sequence,
    user: f.user,
    included,
  };
}

export function describeTimer(f: TimerFields, included: boolean): TimerDescription {
  return {
    name: f.name,
    send: f.send,
    group: f.group,
    variable: f.variable,
    script: f.script,
    enabled: f.enabled,
    at_time: f.at_time,
    one_shot: f.one_shot,
    active_closed: f.active_closed,
    omit_from_output: f.omit_from_output,
    omit_from_log: f.omit_from_log,
    temporary: f.temporary,
    hour: f.at_time ? f.at_hour : f.every_hour,
    minute: f.at_time ? f.at_minute : f.every_minute,
    second: f.at_time ? f.at_second : f.every_second,
    offset_hour: f.offset_hour,
    offset_minute: f.offset_minute,
    offset_second: f.offset_second,
    send_to: f.send_to,
    user: f.user,
    included,
  };
}

/** The core's header for a plugin the loader read. */
export function pluginHeader(p: PluginDescription): PluginHeader {
  const h = p.header;
  return {
    id: h.id,
    name: h.name,
    author: h.author,
    purpose: h.purpose,
    description: h.description,
    version: h.version,
    requires: h.requires,
    date_written: h.date_written,
    date_modified: h.date_modified,
    sequence: h.sequence,
    save_state: h.save_state,
    source: h.source,
  };
}

/** Internal names of items that came from included files: not written back to the world file. */
export interface IncludedItems {
  readonly triggers: Set<string>;
  readonly aliases: Set<string>;
  readonly timers: Set<string>;
}

export function noneIncluded(): IncludedItems {
  return { triggers: new Set(), aliases: new Set(), timers: new Set() };
}

/**
 * Puts a description's items and variables into an owner. Items the loader
 * already accepted are added as they are; the internal names of included
 * ones are recorded in `included`.
 */
export function fillOwner(
  owner: OwnerModel,
  items: {
    readonly triggers: readonly TriggerDescription[];
    readonly aliases: readonly AliasDescription[];
    readonly timers: readonly TimerDescription[];
    readonly variables: readonly VariableDescription[];
  },
  included: IncludedItems,
): void {
  for (const t of items.triggers) {
    const r = owner.triggers.add(triggerFields(t), { replace: true });
    if (r.code === 0 && t.included) included.triggers.add(r.internalName);
  }
  for (const a of items.aliases) {
    const r = owner.aliases.add(aliasFields(a), { replace: true });
    if (r.code === 0 && a.included) included.aliases.add(r.internalName);
  }
  for (const t of items.timers) {
    const r = owner.timers.add(timerFields(t), { replace: true });
    if (r.code === 0 && t.included) included.timers.add(r.internalName);
  }
  for (const v of items.variables) owner.variables.set(v.name, v.contents);
}

/** A world's options, items and variables into the model. */
export function applyWorld(world: WorldModel, d: WorldDescription, included: IncludedItems): void {
  const o = world.options;
  for (const spec of o.numericSpecs) {
    const v = d.numericOptions[spec.name];
    if (v !== undefined) o.setNumber(spec.name, v);
  }
  for (const spec of o.alphaSpecs) {
    if (spec.name === "id") continue; // the world's id is the core's, from the same file
    const v = d.alphaOptions[spec.name];
    if (v !== undefined) o.setAlpha(spec.name, v);
  }
  const text = world.customText as number[];
  const back = world.customBack as number[];
  const names = world.customNames as ByteString[];
  for (const c of d.colours.custom) {
    const i = c.seq - 1;
    if (i < 0 || i >= 16) continue;
    if (c.text !== undefined) text[i] = c.text;
    if (c.back !== undefined) back[i] = c.back;
    if (c.name !== undefined) names[i] = c.name;
  }
  // The ANSI colours (`<ansi>`'s `<normal>` and `<bold>`); an entry left to
  // its default keeps MUSHclient's colour.
  const ansi = [
    [d.colours.normal, world.ansiNormal],
    [d.colours.bold, world.ansiBold],
  ] as const;
  for (const [entries, table] of ansi) {
    for (const c of entries) {
      const i = c.seq - 1;
      if (i >= 0 && i < 8 && c.rgb !== undefined) (table as number[])[i] = c.rgb;
    }
  }
  fillOwner(world, d, included);
}

/** The variables of an owner, by name, for a description. */
export function describeVariables(owner: OwnerModel): VariableDescription[] {
  return owner.variables.names().map((name) => ({
    name,
    contents: owner.variables.get(name) ?? "",
  }));
}

/**
 * The world's colours as a description to save. Every colour is written,
 * as `Save_Colours_XML` writes all eight normal, eight bold and sixteen
 * custom colours whatever the file held.
 */
export function describeColours(
  world: Pick<WorldModel, "ansiNormal" | "ansiBold" | "customText" | "customBack" | "customNames">,
): WorldDescription["colours"] {
  const custom = world.customText.map((t, i) => ({
    seq: i + 1,
    text: t,
    back: world.customBack[i] ?? 0,
    name: world.customNames[i] ?? "",
  }));
  const normal = world.ansiNormal.map((rgb, i) => ({ seq: i + 1, rgb }));
  const bold = world.ansiBold.map((rgb, i) => ({ seq: i + 1, rgb }));
  return { normal, bold, custom };
}

/**
 * The world as a description to save: options, items and variables from
 * the model; what the model does not hold (macros, keypad, printing,
 * includes) from the description it was loaded from.
 */
export function describeWorld(
  world: WorldModel,
  base: WorldDescription,
  included: IncludedItems,
): WorldDescription {
  const o = world.options;
  const numericOptions: Record<string, number> = { ...base.numericOptions };
  for (const spec of o.numericSpecs) {
    const v = o.getNumber(spec.name);
    if (v !== null) numericOptions[spec.name] = v;
  }
  const alphaOptions: Record<string, string> = { ...base.alphaOptions };
  for (const spec of o.alphaSpecs) {
    const v = o.getAlpha(spec.name);
    if (v !== null) alphaOptions[spec.name] = v;
  }
  alphaOptions["id"] = world.worldId;
  return {
    ...base,
    numericOptions,
    alphaOptions,
    triggers: world.triggers
      .ordered()
      .map((t) => describeTrigger(t.fields, included.triggers.has(t.internalName))),
    aliases: world.aliases
      .ordered()
      .map((a) => describeAlias(a.fields, included.aliases.has(a.internalName))),
    timers: world.timers
      .ordered()
      .map((t) => describeTimer(t.fields, included.timers.has(t.internalName))),
    variables: describeVariables(world),
    colours: describeColours(world),
    plugins: world.plugins.map((p) => p.header.source),
  };
}

/** A description for a world that has no file yet: everything MUSHclient's defaults. */
export function emptyWorldDescription(): WorldDescription {
  return {
    numericOptions: {},
    alphaOptions: {},
    triggers: [],
    aliases: [],
    timers: [],
    variables: [],
    macros: [],
    keypad: [],
    colours: { normal: [], bold: [], custom: [] },
    printing: { normal: [], bold: [] },
    includes: [],
    plugins: [],
  };
}
