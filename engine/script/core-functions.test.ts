// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The logging family, speedwalks, the echo flag, the world's id, SendPkt,
// and the chat and UDP functions WebMUSH cannot offer, called from Lua on the
// real VM and core, against MUSHclient's source (methods_logging.cpp,
// methods_speedwalks.cpp, methods_commands.cpp, methods_info.cpp,
// methods_chat.cpp, methods_udp.cpp and lua_methods.cpp).

import assert from "node:assert/strict";
import { test } from "node:test";
import { StandInLogWriter } from "../core/testing.test.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "cccccccccccccccccccccccc";

async function world(connect = false) {
  const writer = new StandInLogWriter([]);
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, script: "x = 1" }),
    },
    worldFile: "worlds\\w.mcl",
    connect,
    setup: { logWriter: writer },
  });
  return { w, writer };
}

test("OpenLog, WriteLog, FlushLog, IsLogOpen, CloseLog from a script", async () => {
  const { w, writer } = await world();
  assert.deepEqual(w.lua(null, `return IsLogOpen (), WriteLog ("x"), CloseLog (), FlushLog ()`), [
    false,
    30014,
    30014,
    30014,
  ]);
  assert.deepEqual(
    w.lua(null, `return OpenLog ("", false)`),
    [30013],
    "no name, no automatic name",
  );
  assert.deepEqual(w.lua(null, `return OpenLog ("bad:x")`), [30013]);
  assert.deepEqual(w.lua(null, `return OpenLog ("logs\\\\a.txt"), IsLogOpen ()`), [0, true]);
  assert.deepEqual(w.lua(null, `return OpenLog ("b.txt")`), [30015]);
  // WriteLog joins its arguments as Note does.
  assert.deepEqual(w.lua(P, `return WriteLog ("a", 1, "b"), FlushLog (), CloseLog ()`), [0, 0, 0]);
  assert.equal(writer.files.get("logs\\a.txt"), "a1b\n");
  // Append is optional and false by default; true keeps what was there.
  w.lua(null, `OpenLog ("logs\\\\a.txt", true) WriteLog ("c") CloseLog ()`);
  assert.equal(writer.files.get("logs\\a.txt"), "a1b\nc\n");
});

test("GetLog and SetLog pairs read and set the world's log options; Set with no argument is true", async () => {
  const { w } = await world();
  assert.deepEqual(w.lua(null, `return GetLogInput (), GetLogNotes (), GetLogOutput ()`), [
    false,
    false,
    true,
  ]);
  w.lua(P, `SetLogInput () SetLogNotes (true) SetLogOutput (false)`);
  assert.deepEqual(
    w.lua(
      null,
      `return GetOption ("log_input"), GetOption ("log_notes"), GetOption ("log_output")`,
    ),
    [1, 1, 0],
  );
  assert.deepEqual(w.lua(null, `return GetLogInput (), GetLogNotes (), GetLogOutput ()`), [
    true,
    true,
    false,
  ]);
});

test("a note is logged when notes are logged and a log is open", async () => {
  const { w, writer } = await world();
  w.lua(null, `SetLogNotes () OpenLog ("n.txt") Note ("hello") ColourNote ("red", "", "there")`);
  assert.equal(writer.files.get("n.txt"), "hello\nthere\n");
});

test("EvaluateSpeedwalk with MUSHclient's error strings", async () => {
  const { w } = await world();
  const ev = (s: string) => w.lua(null, `return EvaluateSpeedwalk (${JSON.stringify(s)})`)[0];
  assert.equal(ev("3n 2e"), "north\r\nnorth\r\nnorth\r\neast\r\neast\r\n");
  assert.equal(ev("{go} o (ne/sw) 2u"), "open ne\r\nup\r\nup\r\n");
  assert.equal(ev(""), "");
  assert.equal(ev("100n"), "*Speed walk counter exceeds 99");
  assert.equal(ev("3"), "*Speed walk counter not followed by an action");
  assert.equal(ev("3{x}"), "*Speed walk counter may not be followed by a comment");
  assert.equal(ev("{abc"), "*Comment code of '{' not terminated by a '}'");
  assert.equal(ev("2cn"), "*Action code of C, O, L or K must not follow a speed walk count (1-99)");
  assert.equal(ev("c"), "*Action code of C, O, L or K must be followed by a direction");
  assert.equal(ev("(ne"), "*Action code of '(' not terminated by a ')'");
  // The source puts a second asterisk in this one message.
  assert.equal(
    ev("x"),
    "**Invalid direction 'x' in speed walk, must be N, S, E, W, U, D, F, or (something)",
  );
});

test("ReverseSpeedwalk keeps counts, actions, spaces and comments, reversed", async () => {
  const { w } = await world();
  const rv = (s: string) => w.lua(null, `return ReverseSpeedwalk (${JSON.stringify(s)})`)[0];
  assert.equal(rv("3n 2e"), "2w 3s");
  assert.equal(rv("(ne/sw) (NE) (north) (up/down)"), "(down/up) (s) (sw) (sw/ne)");
  assert.equal(rv("on {door} f"), "f {door} os");
  assert.equal(rv("n\ne"), "w\r\ns");
  assert.equal(rv("3 n"), "3s");
  assert.equal(rv("100n"), "*Speed walk counter exceeds 99");
  assert.equal(rv("c f"), "*Action code of C, O, L or K must be followed by a direction");
  assert.equal(
    rv("x"),
    "*Invalid direction 'x' in speed walk, must be N, S, E, W, U, D, F, or (something)",
  );
});

test("RemoveBacktracks drops steps that undo the one before", async () => {
  const { w } = await world();
  const rb = (s: string) => w.lua(null, `return RemoveBacktracks (${JSON.stringify(s)})`)[0];
  assert.equal(rb("n s e"), "e ");
  assert.equal(rb("3n 2s e"), "n e ");
  assert.equal(rb("(ne) (sw)"), "");
  assert.equal(rb("u d d"), "d ");
  assert.equal(rb("(northeast) 4n"), "(northeast) 4n ");
  assert.equal(rb("99n 2n"), "99n 2n ");
  assert.equal(rb(""), "");
  assert.equal(rb("100n"), "*Speed walk counter exceeds 99");
});

test("the speedwalk delay is a C short, stored without a range check", async () => {
  const { w } = await world();
  assert.deepEqual(w.lua(null, `return GetSpeedWalkDelay ()`), [0]);
  assert.deepEqual(w.lua(null, `SetSpeedWalkDelay (500) return GetSpeedWalkDelay ()`), [500]);
  assert.deepEqual(w.lua(null, `SetSpeedWalkDelay (70000) return GetSpeedWalkDelay ()`), [4464]);
  assert.deepEqual(w.lua(null, `SetSpeedWalkDelay (-2.7) return GetSpeedWalkDelay ()`), [-2]);
});

test("GetEchoInput and SetEchoInput are the world's display_my_input; SetEchoInput defaults to true", async () => {
  const { w } = await world();
  assert.deepEqual(w.lua(null, `return GetEchoInput ()`), [true]);
  assert.deepEqual(
    w.lua(null, `SetEchoInput (false) return GetEchoInput (), GetOption ("display_my_input")`),
    [false, 0],
  );
  assert.deepEqual(w.lua(P, `SetEchoInput () return GetEchoInput ()`), [true]);
});

test("GetWorldID is the world's id from its file, for the world and plugins alike", async () => {
  const { w } = await world();
  const id = w.core.model.worldId;
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.deepEqual(w.lua(null, `return GetWorldID ()`), [id]);
  assert.deepEqual(w.lua(P, `return GetWorldID ()`), [id]);
});

test("SendPkt: 30002 when not connected, before its argument is looked at; raw bytes when connected", async () => {
  const closed = await world(false);
  assert.deepEqual(closed.w.lua(null, `return SendPkt ({})`), [30002]);
  const { w } = await world(true);
  w.trace.length = 0;
  assert.deepEqual(w.lua(null, `return SendPkt ("a\\0\\255b")`), [0]);
  assert.deepEqual(w.lua(null, `return SendPkt (12)`), [0]);
  assert.deepEqual(
    w.trace.filter((t) => t.startsWith("mud")),
    ['mud "a\\u0000ÿb"', 'mud "12"'],
  );
  assert.throws(
    () => w.lua(null, `return SendPkt ({})`),
    /bad argument #1 to 'SendPkt' \(string expected, got table\)/,
  );
});

test("the chat system answers as MUSHclient does with no chat connections", async () => {
  const { w } = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return ChatCall ("1.2.3.4"), ChatAcceptCalls (), ChatEverybody ("hi", false),
        ChatID (1, "hi", false), ChatPersonal ("Bob", "hi", false), ChatGroup ("g", "hi", false),
        ChatDisconnectAll (), ChatGetID ("Bob"), GetChatList (), GetChatInfo (1, 1),
        GetChatOption (1, "ignore"), SetChatOption (1, "ignore", "y"), ChatNameChange ("me"),
        ChatPasteEverybody ()`,
    ),
    [30042, 30042, 30044, 30048, 30045, 30044, 0, 0, null, null, null, 30048, 0, 30050],
  );
  assert.deepEqual(
    w.lua(null, `return select ("#", ChatNote (1, "x")), select ("#", ChatStopAcceptingCalls ())`),
    [0, 0],
  );
});

test("UDP: no sockets; GetUdpPort gives the first port of a valid range", async () => {
  const { w } = await world();
  assert.deepEqual(
    w.lua(
      P,
      `return UdpSend ("1.2.3.4", 4000, "x"), UdpListen ("0.0.0.0", 4000, "f"), UdpPortList ()`,
    ),
    [10047, 30046, null],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return GetUdpPort (4000, 4010), GetUdpPort (4000, 4000), GetUdpPort (0, 5), GetUdpPort (5, 70000), GetUdpPort (9, 3)`,
    ),
    [4000, 0, 0, 0, 0],
  );
});

test("GetInfo 51, 227 and 302: the log file's name, the connect phase, the log's last flush", async () => {
  const { w } = await world();
  const started = Math.floor(w.clock.now() / 1000);
  assert.deepEqual(w.lua(null, `return GetInfo (51), GetInfo (227), GetInfo (302)`), [
    "",
    0,
    started,
  ]);
  w.lua(null, `OpenLog ("x.txt") CloseLog ()`);
  assert.deepEqual(w.lua(null, `return GetInfo (51)`), ["x.txt"], "kept after it is closed");
  w.core.submit({ kind: "connect" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return GetInfo (227)`), [3]);
  w.core.submit({ kind: "connected" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return GetInfo (227)`), [9]);
});

test("the rex library answers no match when PCRE stops at its match or recursion limit, as lrexlib does", async () => {
  // lrexlib's match, exec and gmatch treat every negative result of
  // pcre_exec as no match. The same pattern and subject through the
  // module's regular-expression service show which limit was hit.
  const { w } = await world();
  const host = w.host();
  assert.ok(host !== null);
  const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const cases = [
    { pattern: "(a+)+$", subject: "a".repeat(28) + "b", code: -8 },
    { pattern: "(?:a|b)*c", subject: "a".repeat(300000), code: -21 },
  ];
  for (const { pattern, subject, code } of cases) {
    const compiled = host.regex.compile(bytesOf(pattern), 0);
    assert.equal(compiled.kind, "ok");
    if (compiled.kind !== "ok") continue;
    const result = host.regex.exec(compiled.regex, bytesOf(subject), 0, 0);
    assert.equal(result.kind, "error");
    if (result.kind === "error") assert.equal(result.code, code);
    host.regex.free(compiled.regex);
    assert.deepEqual(
      w.lua(
        null,
        `local re = rex.new (${JSON.stringify(pattern)})
         local s = ${
           subject.length > 100 ? `string.rep ("a", ${subject.length})` : JSON.stringify(subject)
         }
         return select ("#", re:match (s)), select ("#", re:exec (s)), re:gmatch (s, function () end)`,
      ),
      [0, 0, 0],
    );
  }
});

/** A world with one plugin, for the functions of world-state.ts. */
async function stateWorld(pluginScript = "x = 1") {
  return await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, script: pluginScript }),
    },
    worldFile: "worlds\\w.mcl",
  });
}

test("custom colour names and colours, with SetCustomColourName's codes", async () => {
  const w = await stateWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return GetCustomColourName (1), GetCustomColourName (16), GetCustomColourName (17)`,
    ),
    ["Custom1", "Custom16", ""],
  );
  assert.deepEqual(
    w.lua(
      null,
      `return SetCustomColourName (0, "x"), SetCustomColourName (17, "x"),
        SetCustomColourName (2, ""), SetCustomColourName (2, string.rep ("n", 31)),
        SetCustomColourName (2, "Danger"), GetCustomColourName (2)`,
    ),
    [30026, 30026, 30003, 30008, 0, "Danger"],
  );
  w.lua(
    P,
    `SetCustomColourText (3, 0x12345678) SetCustomColourBackground (3, 255) SetCustomColourText (0, 1)`,
  );
  assert.deepEqual(
    w.lua(null, `return GetCustomColourText (3), GetCustomColourBackground (3)`),
    [0x345678, 255],
  );
});

test("custom entities, and XML entities as the world file's parser reads them", async () => {
  const w = await stateWorld();
  assert.deepEqual(w.lua(null, `return GetEntity ("hp"), GetInfo (226)`), ["", 0]);
  w.lua(P, `SetEntity ("hp", "100") SetEntity ("mana", "50")`);
  assert.deepEqual(w.lua(null, `return GetEntity ("hp"), GetInfo (226)`), ["100", 2]);
  w.lua(null, `SetEntity ("hp") SetEntity ("mana", "")`);
  assert.deepEqual(w.lua(null, `return GetEntity ("hp"), GetInfo (226)`), ["", 0]);
  assert.deepEqual(
    w.lua(
      null,
      `return GetXMLEntity ("lt"), GetXMLEntity ("#65"), GetXMLEntity ("#x41"), GetXMLEntity ("#9"),
        GetXMLEntity ("#7"), GetXMLEntity ("#x141"), GetXMLEntity ("#1a"), GetXMLEntity ("nosuch"),
        GetXMLEntity ("nbsp")`,
    ),
    ["<", "A", "A", "\t", "", "", "", "", "\xa0"],
  );
});

test("tracing: the flag, TraceOut's note, and the first plugin with OnPluginTrace taking it instead", async () => {
  const w = await stateWorld();
  assert.deepEqual(w.lua(null, `return GetTrace (), GetInfo (109)`), [false, false]);
  w.lua(null, `TraceOut ("not shown")`);
  w.lua(null, `SetTrace () TraceOut ("a", 1)`);
  assert.deepEqual(w.lua(null, `return GetTrace (), GetInfo (109)`), [true, true]);
  assert.ok(w.lines().includes("TRACE: a1"));
  assert.ok(!w.lines().some((l) => l.includes("not shown")));
  const t = await stateWorld(
    `seen = {} function OnPluginTrace (m) table.insert (seen, m) TraceOut ("inner") end`,
  );
  t.lua(null, `SetTrace (true) TraceOut ("hello")`);
  assert.deepEqual(t.lua(P, `return #seen, seen [1]`), [1, "hello"]);
  assert.ok(
    !t.lines().some((l) => l.includes("TRACE:")),
    "taken by the plugin; its own trace is not traced",
  );
  assert.deepEqual(t.lua(null, `return GetTrace ()`), [true]);
});

test("Bookmark marks a line of the output buffer, as GetLineInfo reads it", async () => {
  const w = await stateWorld();
  w.lua(null, `Note ("one") Note ("two")`);
  const n = w.core.buffer.count();
  w.lua(null, `Bookmark (${n - 1}) Bookmark (0) Bookmark (100000)`);
  assert.deepEqual(
    w.lua(
      null,
      `return GetLineInfo (${n - 1}, 7), GetLineInfo (${n}, 7), GetLineInfo (${n - 1}).bookmark`,
    ),
    [true, false, true],
  );
  w.lua(null, `Bookmark (${n - 1}, false)`);
  assert.deepEqual(w.lua(null, `return GetLineInfo (${n - 1}, 7)`), [false]);
});

test("GetNotes and SetNotes are the world's notes, line breaks kept; GetScriptTime counts; ResetIP returns nothing", async () => {
  const w = await stateWorld();
  w.lua(P, `SetNotes ("line one\\r\\nline two")`);
  assert.deepEqual(w.lua(null, `return GetNotes (), GetInfo (8)`), [
    "line one\r\nline two",
    "line one\r\nline two",
  ]);
  const [t] = w.lua(null, `local x = 0 for i = 1, 200000 do x = x + i end return GetScriptTime ()`);
  assert.equal(typeof t, "number");
  assert.ok((t as number) > 0);
  assert.deepEqual(w.lua(null, `return select ("#", ResetIP ())`), [0]);
});

test("GetCurrentValue, GetDefaultValue and GetLoadedValue", async () => {
  const w = await stateWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return GetDefaultValue ("wrap_column"), GetDefaultValue (" Player "), GetDefaultValue ("nonsense")`,
    ),
    [80, "", null],
  );
  w.lua(null, `SetOption ("wrap_column", 100) SetAlphaOption ("player", "Bob")`);
  assert.deepEqual(
    w.lua(
      null,
      `return GetCurrentValue ("wrap_column"), GetCurrentValue ("player"), GetLoadedValue ("wrap_column"), GetLoadedValue ("player")`,
    ),
    [100, "Bob", 80, ""],
  );
  const specs = w.core.model.options.numericSpecs;
  const hidden = specs.find((o) => (o.flags & 0x100000) !== 0);
  if (hidden !== undefined) {
    assert.deepEqual(
      w.lua(P, `return GetCurrentValue ("${hidden.name}"), GetDefaultValue ("${hidden.name}")`),
      [null, null],
    );
  }
});

test("host lookups fail as MUSHclient's do when no lookup can be made", async () => {
  const w = await stateWorld();
  assert.deepEqual(
    w.lua(null, `return GetHostAddress ("example.org"), GetHostName ("127.0.0.1")`),
    [null, ""],
  );
});
