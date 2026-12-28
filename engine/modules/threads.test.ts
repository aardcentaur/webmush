// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `llthreads2` on real threads: the README's examples, each method's results
// and failures, what crosses and what does not, errors, `interrupt`,
// timeouts, parallelism, ending with the owner's state, what a thread's
// state holds, and the cap. A page plays the browser's part
// (thread-testing.test.ts): each thread is a `node:worker_threads` worker
// running the real thread runtime on a VM of its own.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { STOP_SIGNAL } from "../../protocol/stop.ts";
import { blockCells, endThread, THREAD_BLOCK, THREAD_STATE } from "../../protocol/thread.ts";
import {
  INSTALL,
  pluginXml,
  type TestWorld,
  testWorld,
  worldXml,
} from "../script/world-testing.test.ts";
import { err, ok, str } from "../storage/support.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { type ThreadPage, type ThreadPageOptions, withThreads } from "./thread-testing.test.ts";

/** A world whose threads run in real workers. */
async function inWorld(
  body: (w: TestWorld, page: ThreadPage) => Promise<void> | void,
  options: ThreadPageOptions & {
    files?: Record<string, string>;
    worldFile?: string;
    /** Threads' file calls are answered from the world's store. */
    fileAccess?: boolean;
  } = {},
): Promise<void> {
  await withThreads(
    async (page) => {
      const w = await testWorld({
        setup: { modules: PRODUCTION_MODULES, threads: page.manager },
        ...(options.files === undefined ? {} : { files: options.files }),
        ...(options.worldFile === undefined ? {} : { worldFile: options.worldFile }),
      });
      if (options.fileAccess === true) page.serveFrom(w.storage);
      await body(w, page);
    },
    options.cap === undefined ? {} : { cap: options.cap },
  );
}

/** Waits until `ready` is true, polling the event loop (workers report there). */
async function until(ready: () => boolean, what: string, ms = 10000): Promise<void> {
  const end = performance.now() + ms;
  while (!ready()) {
    if (performance.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const SLEEP = (seconds: number): string => `require("socket.core").sleep(${seconds})`;

// ------------------------------------------------------------ the README

test("README: an attached thread is started, joined and gives the code's values", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local thread = require "llthreads2".new("return 1, 'two', ...", 3)
         assert(thread:start() == thread)
         return thread:join()`,
      ),
      [true, 1, "two", 3],
    );
  });
});

test("README: wait while the thread is alive, then join", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local thread = require "llthreads2".new([[
           require("socket.core").sleep(0.2)
           return 1
         ]])
         thread:start()
         local polls = 0
         while thread:alive() do polls = polls + 1 end
         local ok, ret = thread:join()
         return polls > 0, ok, ret, select("#", thread:join())`,
      ),
      [true, true, 1, 2],
    );
  });
});

test("README: start(false, false) and start(true, true) join to true, 0", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local llthreads = require "llthreads2"
         local code = [[ require("socket.core").sleep(0.1) return "lost" ]]
         local a = llthreads.new(code):start(false, false)
         local b = llthreads.new(code):start(true, true)
         local flags = { a:detached(), a:joinable(), b:detached(), b:joinable() }
         local r = { a:join() }
         local s = { b:join() }
         return tostring(flags[1]) .. tostring(flags[2]) .. tostring(flags[3]) .. tostring(flags[4]),
           #r, r[1], r[2], #s, s[1], s[2], select("#", a:join())`,
      ),
      ["falsefalsetruetrue", 2, true, 0, 2, true, 0, 2],
    );
    // a joined thread cannot be joined again
    assert.deepEqual(
      w.lua(
        null,
        `local a = require("llthreads2").new("return 1"):start(false, false)
         a:join()
         return a:join()`,
      ),
      [null, "Can't join a thread that has already been joined."],
    );
  });
});

test("README: a detached thread that is not joinable cannot be joined or asked about", async () => {
  await inWorld(async (w, page) => {
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new([[ return 1 ]]):start(true)
         local a, am = th:join()
         local b, bm = th:alive()
         return th:started(), th:detached(), th:joinable(), a, am, b, bm`,
      ),
      [
        true,
        true,
        false,
        null,
        "Can't join a thread that has been detached.",
        null,
        "Can't join a thread that has been detached.",
      ],
    );
    // it runs to its end, and its worker ends by itself
    await until(() => page.running() === 0, "the detached thread's worker to end");
    assert.deepEqual(page.ends, []);
  });
});

// ------------------------------------------------------------ methods and join

test("methods: the failures, in the words of llthreads2", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 1")
         local f1, m1 = th:join()
         local f2, m2 = th:alive()
         local s1 = th:started()
         th:start()
         local t, m3 = th:start()
         local ok, one = th:join()
         local j2, m4 = th:join()
         local a2, m5 = th:alive()
         return s1, f1, m1, f2, m2, t, m3, ok, one, j2, m4, a2, m5, th:started(), th:joinable(), th:detached()`,
      ),
      [
        false,
        null,
        "Can't join a thread that hasn't be started.",
        null,
        "Can't join a thread that hasn't be started.",
        null,
        "Thread already started.",
        true,
        1,
        null,
        "Can't join a thread that has already been joined.",
        null,
        "Can't join a thread that has already been joined.",
        true,
        true,
        false,
      ],
    );
  });
});

test("join: a timeout, then the result; a zero timeout checks without waiting", async () => {
  await inWorld((w) => {
    const [pending, message, zero, zeroMessage, took, ok, value] = w.lua(
      null,
      `local th = require "llthreads2".new([[ ${SLEEP(0.6)} return "late" ]]):start()
       local t0 = os.clock()
       local a, am = th:join(50)
       local b, bm = th:join(0)
       local waited = utils.timer()
       local ok, v = th:join(20000)
       return a, am, b, bm, utils.timer() - waited, ok, v`,
    );
    assert.equal(pending, null);
    assert.equal(message, "timeout");
    assert.equal(zero, null);
    assert.equal(zeroMessage, "timeout");
    assert.ok((took as number) > 0.05, `the join went on for ${String(took)} s`);
    assert.equal(ok, true);
    assert.equal(value, "late");
  });
});

test("join: a negative timeout waits for ever; a text number is a number; other text is refused", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 7"):start()
         return th:join(-1)`,
      ),
      [true, 7],
    );
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 7"):start()
         return th:join("5000")`,
      ),
      [true, 7],
    );
    const method = w.lua(
      null,
      `local th = require "llthreads2".new("return 7"):start()
       return pcall(function () local r = th:join("soon") return r end)`,
    );
    // a method call: luaL_argerror counts the arguments without self
    assert.match(String(method[1]), /bad argument #1 to 'join' \(number expected, got string\)/);
    const field = w.lua(
      null,
      `local th = require "llthreads2".new("return 7"):start()
       return pcall(function () local r = th.join(th, {}) return r end)`,
    );
    assert.match(String(field[1]), /bad argument #2 to 'join' \(number expected, got table\)/);
  });
});

test("join: an error in the thread gives false and the message with its traceback", async () => {
  await inWorld(async (w, page) => {
    const [ok, message] = w.lua(
      null,
      `local th = require "llthreads2".new("local x = 1\\nerror('boom')"):start()
       return th:join()`,
    );
    assert.equal(ok, false);
    assert.match(
      String(message),
      /^Error from child thread: \[string "local x = 1\.\.\."\]:2: boom\nstack traceback:\n/,
    );
    assert.match(String(message), /\[C\]: in function 'error'/);
    // llthreads2 always passes a child's error to its logger: here the worker's log
    await until(
      () =>
        page.logs.some((l) => l.startsWith("error: Error from thread: ") && l.includes(": boom")),
      "the thread's error in the worker's log",
    );
    // an error that is not a string is reported as a string by the VM
    const [ok2, message2] = w.lua(
      null,
      `return require "llthreads2".new("error({})"):start():join()`,
    );
    assert.equal(ok2, false);
    assert.match(String(message2), /^Error from child thread: \(error object is a table value\)/);
  });
});

test("join: an error in a detached thread is not returned", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(null, `return require "llthreads2".new("error('lost')"):start(true, true):join()`),
      [true, 0],
    );
  });
});

test("the code is compiled when the object is made, and the loader's message is raised", async () => {
  await inWorld((w, page) => {
    const [ok, message] = w.lua(null, `return pcall(require("llthreads2").new, "return +")`);
    assert.equal(ok, false);
    assert.equal(message, `[string "return +"]:1: unexpected symbol near '+'`);
    const bad = w.lua(null, `return pcall(require("llthreads2").new, "\\27Lua garbage")`);
    assert.equal(bad[0], false);
    assert.match(String(bad[1]), /bad header in precompiled chunk/);
    assert.equal(page.starts.length, 0);
    assert.equal(page.manager.count, 0, "no thread object was left behind");
  });
});

// ------------------------------------------------------------ what crosses

test("arguments cross by value: every type, nesting, binary strings, and bytecode as the code", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local code = string.dump(function (...)
           local n, a, b, c, d, e, f, g, h = select("#", ...), ...
           local function show(v)
             if type(v) ~= "table" then return type(v) .. ":" .. tostring(v) end
             local keys = {}
             for k in pairs(v) do keys[#keys + 1] = k end
             table.sort(keys, function (x, y) return tostring(x) < tostring(y) end)
             local out = {}
             for _, k in ipairs(keys) do out[#out + 1] = tostring(k) .. "=" .. show(v[k]) end
             return "{" .. table.concat(out, ",") .. "}"
           end
           return n, show(a), show(b), show(c), show(d), show(e), show(f), #g, g:byte(1, -1)
         end)
         local th = require "llthreads2".new(code, nil, true, 1.5, "text",
           { 10, 20, nil, 40, name = "x", [3.5] = "frac", [true] = false, nested = { { { "deep" } } } },
           1/0, "a\\0b\\255")
         return th:start():join()`,
      ),
      [
        true,
        7,
        "nil:nil",
        "boolean:true",
        "number:1.5",
        "string:text",
        "{1=number:10,2=number:20,3.5=string:frac,4=number:40,name=string:x,nested={1={1={1=string:deep}}},true=boolean:false}",
        "number:inf",
        4,
        97,
        0,
        98,
        255,
      ],
    );
  });
});

test("results cross by value: several, with nils; strings with every byte; nested tables; numbers", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local ok, a, b, c, d, e = require "llthreads2".new([[
           local all = {} for i = 0, 255 do all[#all + 1] = string.char(i) end
           local z = 0
           return nil, 1.25, table.concat(all), { x = { 1, 2, { y = true } }, [10] = "ten" }, -z
         ]]):start():join()
         local same = #c == 256
         for i = 0, 255 do if c:byte(i + 1) ~= i then same = false end end
         return ok, a, b, same, d.x[3].y, d.x[2], d[10], 1 / e < 0, select("#", require "llthreads2".new("return nil, nil"):start():join())`,
      ),
      [true, null, 1.25, true, true, 2, "ten", true, 3],
    );
    assert.deepEqual(
      w.lua(
        null,
        `local _, nan, inf, minf = require "llthreads2".new("return 0/0, 1/0, -1/0"):start():join()
         return nan ~= nan, inf == math.huge, minf == -math.huge`,
      ),
      [true, true, true],
    );
  });
});

test("a table nested 30 levels crosses; 31 raises llthreads2's depth error", async () => {
  await inWorld((w) => {
    const nest = (n: number): string =>
      `local t = {} local r = t for i = 2, ${n} do local c = {} r[1] = c r = c end return t`;
    // a table at level 30 may be empty; at level 31 the first value is refused
    assert.deepEqual(
      w.lua(
        null,
        `local function nest(n) ${nest(30)} end
         local ok, t = require "llthreads2".new("return ...", nest(30)):start():join()
         local depth, v = 0, t while type(v) == "table" and v[1] ~= nil do v = v[1] depth = depth + 1 end
         return ok, depth`,
      ),
      [true, 29],
    );
    const r = w.lua(
      null,
      `local function nest(n) ${nest(31)} end
       return pcall(require("llthreads2").new, "return 1", nest(31))`,
    );
    assert.equal(r[0], false);
    assert.equal(r[1], "Hit maximum copy depth (31 > 30).");
    // 30 levels where the deepest holds a value is level 31: refused
    const full = w.lua(
      null,
      `local t = {} local r = t for i = 2, 30 do local c = {} r[1] = c r = c end r[1] = "leaf"
       return pcall(require("llthreads2").new, "return 1", t)`,
    );
    assert.equal(full[1], "Hit maximum copy depth (31 > 30).");
    // the result of a thread nested that deep fails the thread
    const [ok, message] = w.lua(
      null,
      `return require "llthreads2".new([[ ${nest(40).replace("return t", "return t")} ]]):start():join()`,
    );
    assert.equal(ok, false);
    assert.match(String(message), /Hit maximum copy depth \(31 > 30\)\./);
  });
});

test("what cannot cross: a function, a userdata, a coroutine, a C function, a cycle", async () => {
  await inWorld((w, page) => {
    const refused = (args: string): unknown[] =>
      w.lua(null, `return pcall(require("llthreads2").new, "return 1", ${args})`);
    const unsupported = (n: number): string =>
      `bad argument #${n} to 'new' (function/userdata/thread types un-supported.)`;
    assert.deepEqual(refused("function () end"), [false, unsupported(3)]);
    assert.deepEqual(refused("1, io.stdout"), [false, unsupported(4)]);
    assert.deepEqual(refused("coroutine.create(function () end)"), [false, unsupported(3)]);
    assert.deepEqual(refused("print"), [false, unsupported(3)]);
    assert.deepEqual(refused("'ok', 2, newproxy()"), [false, unsupported(5)]);
    // in a table: the index of the entry on the copy's stack, as llthreads2 words it
    assert.deepEqual(refused("{ f = function () end }"), [false, unsupported(5)]);
    assert.deepEqual(refused("{ { print } }"), [false, unsupported(7)]);
    assert.deepEqual(refused("{ [print] = 1 }"), [false, unsupported(4)]);
    // a table that holds itself
    const cycle = w.lua(
      null,
      `local t = {} t.me = t return pcall(require("llthreads2").new, "return 1", t)`,
    );
    assert.equal(cycle[0], false);
    assert.match(
      String(cycle[1]),
      /^bad argument #\d+ to 'new' \(a table that contains itself cannot be copied\)$/,
    );
    assert.equal(page.starts.length, 0);
    assert.equal(page.manager.count, 0);
  });
});

test("a result that cannot cross fails the thread", async () => {
  await inWorld((w) => {
    const run = (code: string): unknown[] =>
      w.lua(null, `return require "llthreads2".new(${JSON.stringify(code)}):start():join()`);
    assert.deepEqual(run("return function () end"), [
      false,
      "Error from child thread: function/userdata/thread types un-supported. (a result of type function)",
    ]);
    assert.deepEqual(run("return 1, { io.stdout }"), [
      false,
      "Error from child thread: function/userdata/thread types un-supported. (a result of type userdata)",
    ]);
    assert.deepEqual(run("local t = {} t[1] = t return t"), [
      false,
      "Error from child thread: a table that contains itself cannot be copied",
    ]);
  });
});

test("a result and an argument larger than the block's data area cross, the result in pieces", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local ok, big, list = require "llthreads2".new([[
           local arg = ...
           local t = {}
           for i = 1, 20000 do t[i] = "item " .. i end
           return string.rep("ab", 150000) .. #arg, t
         ]], string.rep("z", 300000)):start():join()
         return ok, #big, big:sub(1, 4), big:sub(-6), #list, list[1], list[20000]`,
      ),
      [true, 300006, "abab", "300000", 20000, "item 1", "item 20000"],
    );
  });
});

// ------------------------------------------------------------ interrupt

test("interrupt ends a thread that loops, with llthreads2's error", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local llthreads = require "llthreads2"
         local th = llthreads.new("while true do end"):start()
         th:interrupt()
         local ok, err = th:join()
         return ok, err, llthreads.interrupted_error`,
      ),
      [
        false,
        "Error from child thread: llthreads2: thread was interrupted",
        "llthreads2: thread was interrupted",
      ],
    );
  });
});

test("interrupt(true) ends a thread that catches the error and goes on; interrupt before start ends it at once", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new([[
           while true do pcall(function () while true do end end) end
         ]]):start()
         th:interrupt(true)
         return th:join()`,
      ),
      [false, "Error from child thread: llthreads2: thread was interrupted"],
    );
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 'ran'")
         th:interrupt()
         return th:start():join()`,
      ),
      [false, "Error from child thread: llthreads2: thread was interrupted"],
    );
    // a thread that is not running anything, joined, detached: nothing to interrupt, and no error
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 1"):start()
         th:join()
         th:interrupt()
         local d = require "llthreads2".new("return 1"):start(true)
         d:interrupt(true)
         return th:started(), d:detached()`,
      ),
      [true, true],
    );
  });
});

test("interrupt(false) clears a request the thread has not seen", async () => {
  await inWorld(async (w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local th = require "llthreads2".new("return 'finished'")
         th:interrupt(true)
         th:interrupt(false)
         return th:start():join()`,
      ),
      [true, "finished"],
    );
  });
});

// ------------------------------------------------------------ time and parallelism

test("a thread sleeps while the engine's own Lua keeps running", async () => {
  await inWorld((w) => {
    const [ok, begin, finish, within, total] = w.lua(
      null,
      `local socket = require "socket.core"
       local th = require "llthreads2".new([[
         local socket = require "socket.core"
         local a = socket.gettime()
         socket.sleep(0.4)
         return a, socket.gettime()
       ]]):start()
       -- this loop is the engine's own Lua: it samples the clock the whole time the thread runs
       local samples = {}
       local t0 = socket.gettime()
       while th:alive() do samples[#samples + 1] = socket.gettime() end
       local total = socket.gettime() - t0
       local ok, a, b = th:join()
       local within = 0
       for _, s in ipairs(samples) do if s >= a and s <= b then within = within + 1 end end
       return ok, a, b, within, total`,
    ) as [boolean, number, number, number, number];
    assert.equal(ok, true);
    assert.ok(finish - begin >= 0.4, `the thread slept ${finish - begin} s`);
    // the sleeping thread did not stop this Lua: it sampled the clock thousands of times meanwhile
    assert.ok(within > 1000, `${within} samples while the thread slept`);
    assert.ok(total >= 0.4, `the loop ran ${total} s`);
  });
});

test("two threads sleeping at once take the time of one", async () => {
  await inWorld((w) => {
    const [seconds] = w.lua(
      null,
      `local code = [[ require("socket.core").sleep(0.5) return 1 ]]
       local a = require "llthreads2".new(code):start()
       local b = require "llthreads2".new(code):start()
       -- both workers are up before the clock starts
       a:join() local t = utils.timer() b:join()
       return utils.timer() - t`,
    ) as number[];
    assert.ok(seconds! < 0.45, `the second join took ${seconds} s`);
  });
});

// ------------------------------------------------------------ ending

const PLUGIN_ID = "0123456789abcdef01234567";
/** A world with one plugin, so that a second Lua state (the plugin's) exists to run code in. */
const PLUGIN_WORLD = {
  files: {
    "worlds\\threads.mcl": worldXml({ plugins: ["t.xml"] }),
    "worlds\\plugins\\t.xml": pluginXml({ name: "T", id: PLUGIN_ID, script: "" }),
  },
  worldFile: "worlds\\threads.mcl",
};

/** Whether a thread's block says it is running its code. */
const running = (m: { block: SharedArrayBuffer }): boolean =>
  Atomics.load(blockCells(m.block), THREAD_BLOCK.STATE) === THREAD_STATE.RUNNING;
const interruptCell = (m: { block: SharedArrayBuffer }): number =>
  Atomics.load(blockCells(m.block), THREAD_BLOCK.INTERRUPT);

test("closing the owner's state interrupts and ends its threads, and only its threads", async () => {
  await inWorld(async (w, page) => {
    w.lua(
      PLUGIN_ID,
      `local llthreads = require "llthreads2"
         plugin_thread = llthreads.new("while true do end"):start()
         plugin_detached = llthreads.new("while true do end"):start(true)
         plugin_unstarted = llthreads.new("return 1")`,
    );
    w.lua(null, `world_thread = require("llthreads2").new("while true do end"):start()`);
    assert.equal(page.starts.length, 3);
    const mine = page.starts.filter((m) => m.owner === PLUGIN_ID);
    const world = page.starts.filter((m) => m.owner === "world");
    assert.equal(mine.length, 2);
    assert.equal(world.length, 1);
    await until(() => page.starts.every(running), "three threads running their code");
    w.scripts.closeState(PLUGIN_ID);
    assert.deepEqual(page.ends.sort(), mine.map((m) => m.id).sort());
    for (const m of mine) {
      const stop = new Int32Array(m.stop);
      assert.notEqual(Atomics.load(stop, STOP_SIGNAL.REQUEST), 0, "the stop was written");
      assert.notEqual(interruptCell(m), 0);
    }
    assert.equal(Atomics.load(new Int32Array(world[0]!.stop), STOP_SIGNAL.REQUEST), 0);
    assert.equal(interruptCell(world[0]!), 0);
    await until(() => page.running() === 1, "the plugin's workers to end");
    // the world's thread is untouched, and goes on to be ended with the world's state
    assert.equal(w.lua(null, `return world_thread:alive()`)[0], true);
    w.scripts.closeState(null);
    assert.equal(page.ends.length, 3);
    await until(() => page.running() === 0, "every worker to end");
  }, PLUGIN_WORLD);
});

test("replacing the VM ends every thread", async () => {
  await inWorld(async (w, page) => {
    w.lua(null, `t1 = require("llthreads2").new("while true do end"):start()`);
    w.lua(PLUGIN_ID, `t2 = require("llthreads2").new("while true do end"):start()`);
    await until(() => page.running() === 2, "two workers");
    w.scripts.attach(null);
    assert.equal(page.ends.length, 2);
    await until(() => page.running() === 0, "every worker to end");
    assert.equal(page.manager.count, 0);
  }, PLUGIN_WORLD);
});

test("a thread object that is collected ends an attached thread and lets a detached one run", async () => {
  await inWorld(async (w, page) => {
    w.lua(
      null,
      `local llthreads = require "llthreads2"
       llthreads.new("while true do end"):start()
       llthreads.new("require('socket.core').sleep(0.3) return 1"):start(true)
       llthreads.new("return 1")`,
    );
    w.lua(null, `collectgarbage() collectgarbage()`);
    assert.equal(page.starts.length, 2);
    assert.deepEqual(page.ends, [page.starts[0]!.id], "the attached thread's worker was ended");
    assert.notEqual(interruptCell(page.starts[0]!), 0);
    assert.equal(interruptCell(page.starts[1]!), 0, "the detached thread was left alone");
    await until(() => page.running() === 0, "the detached thread to finish by itself");
    assert.equal(page.manager.count, 0);
  });
});

test("a worker the page marks ended gives join a failure, and a thread that is not running is not alive", async () => {
  await inWorld((w, page) => {
    w.lua(null, `th = require("llthreads2").new("while true do end"):start()`);
    assert.deepEqual(w.lua(null, `return th:alive(), th:join(0)`), [true, null, "timeout"]);
    const m = page.starts[0]!;
    endThread(
      m.block,
      m.wake,
      new TextEncoder().encode("the thread's worker failed: out of memory"),
    );
    assert.deepEqual(w.lua(null, `return th:alive()`), [false]);
    assert.deepEqual(w.lua(null, `return th:join()`), [
      false,
      "Error from child thread: the thread's worker failed: out of memory",
    ]);
  });
});

test("the page stopping the engine's run ends a join, as it ends a dialog", async () => {
  await inWorld(async (w, page) => {
    const host = w.host()!;
    const signal = host.stopSignal;
    assert.ok(signal, "the host has a stop signal");
    const stopper = new Worker(
      `const { workerData } = require("node:worker_threads");
       const i32 = new Int32Array(workerData);
       setTimeout(() => { Atomics.store(i32, 2, 0); Atomics.store(i32, 1, Atomics.load(i32, 0)); }, 300);`,
      { eval: true, workerData: signal },
    );
    await new Promise((r) => setTimeout(r, 50));
    const t0 = performance.now();
    const r = w.core.runAs(null, () =>
      w.scripts.run(
        null,
        `th = require("llthreads2").new("require('socket.core').sleep(8)"):start() th:join()`,
        "=test",
      ),
    );
    const took = performance.now() - t0;
    await stopper.terminate();
    assert.equal(r.kind, "stopped");
    assert.ok(took < 4000, `the join went on for ${took} ms`);
    // the thread was not ended by the stop: it belongs to the state, which is still open
    assert.deepEqual(page.ends, []);
  });
});

// ------------------------------------------------------------ the thread's state

test("a thread's state is stock Lua with the DLLs an install ships, and nothing of MUSHclient's", async () => {
  await inWorld((w) => {
    const [ok, report] = w.lua(
      null,
      `return require "llthreads2".new([[
         local names = { "world", "utils", "lpeg", "bit", "rex", "bc", "sqlite3", "check", "Note",
           "GetInfo", "jit", "ffi", "WindowCreate", "error_code", "__llthreads2_start" }
         local present = {}
         for _, n in ipairs(names) do if _G[n] ~= nil then present[#present + 1] = n end end
         local std = {}
         for _, n in ipairs({ "string", "table", "math", "io", "os", "debug", "package", "coroutine", "print", "require" }) do
           std[#std + 1] = n .. "=" .. type(_G[n])
         end
         local pre = {} for k in pairs(package.preload) do pre[#pre + 1] = k end table.sort(pre)
         return table.concat(present, ","), table.concat(std, " "), table.concat(pre, " "), _VERSION, #package.loaders
       ]]):start():join()`,
    ) as [boolean, string];
    assert.equal(ok, true);
    void report;
    assert.deepEqual(
      w.lua(
        null,
        `local ok, present, std, pre, version, loaders = require "llthreads2".new([[
           local names = { "world", "utils", "lpeg", "bit", "rex", "bc", "sqlite3", "check", "Note",
             "GetInfo", "jit", "ffi", "WindowCreate", "error_code", "__llthreads2_start" }
           local present = {}
           for _, n in ipairs(names) do if _G[n] ~= nil then present[#present + 1] = n end end
           local std = {}
           for _, n in ipairs({ "string", "table", "math", "io", "os", "debug", "package", "coroutine", "print", "require" }) do
             std[#std + 1] = n .. "=" .. type(_G[n])
           end
           local pre = {} for k in pairs(package.preload) do pre[#pre + 1] = k end table.sort(pre)
           return table.concat(present, ","), table.concat(std, " "), table.concat(pre, " "), _VERSION, #package.loaders
         ]]):start():join()
         return ok, present, std, pre, version, loaders`,
      ),
      [
        true,
        "",
        "string=table table=table math=table io=table os=table debug=table package=table coroutine=table print=function require=function",
        "llthreads2 mime.core openssl socket.core socket.http ssl.https",
        "Lua 5.1",
        4,
      ],
    );
  });
});

test("a thread reads, writes, lists, renames and removes files in the engine's store", async () => {
  await inWorld(
    (w) => {
      const r = w.lua(
        null,
        `return require "llthreads2".new([[
           local out = {}
           local f = assert(io.open("made.txt", "w"))
           f:write("one\\n", "two\\n")
           f:close()
           for line in io.lines("made.txt") do out[#out + 1] = line end
           f = assert(io.open("C:\\\\MUSHclient\\\\made.txt", "a"))
           f:write("three\\n")
           out[#out + 1] = f:seek("cur")
           f:close()
           f = assert(io.open("made.txt", "rb"))
           out[#out + 1] = #f:read("*a")
           out[#out + 1] = f:seek("set", 4)
           out[#out + 1] = f:read(3)
           f:close()
           out[#out + 1] = tostring(os.rename("made.txt", "moved.txt"))
           out[#out + 1] = io.open("made.txt") == nil
           local t = assert(io.tmpfile())
           t:write("scratch")
           t:seek("set")
           out[#out + 1] = t:read("*a")
           t:close()
           out[#out + 1] = require("greet").hello()
           out[#out + 1] = select(2, io.open("C:\\\\MUSHclient\\\\none\\\\x.txt"))
           local big = ("x"):rep(200000)
           f = assert(io.open("big.bin", "wb"))
           f:write(big)
           f:close()
           f = assert(io.open("big.bin", "rb"))
           out[#out + 1] = f:read("*a") == big
           f:close()
           out[#out + 1] = tostring(os.remove("big.bin"))
           return unpack(out)
         ]]):start():join()`,
      );
      assert.deepEqual(r, [
        true,
        "one",
        "two",
        17,
        17,
        4,
        "\ntw",
        "true",
        true,
        "scratch",
        "hi",
        "C:\\MUSHclient\\none\\x.txt: No such file or directory",
        true,
        "true",
      ]);
      assert.equal(str(ok(w.storage.readFile(`${INSTALL}moved.txt`))), "one\r\ntwo\r\nthree\r\n");
      assert.equal(err(w.storage.stat(`${INSTALL}big.bin`)).errno, 2);
    },
    {
      fileAccess: true,
      files: { "lua\\greet.lua": "return { hello = function() return 'hi' end }" },
    },
  );
});

test("a thread's file calls are answered while the engine is idle, and while its script polls alive", async () => {
  await inWorld(
    async (w) => {
      w.lua(
        null,
        `idle = require "llthreads2".new([[
           local f = assert(io.open("idle.txt", "w"))
           f:write("written while the engine was idle")
           f:close()
           return true
         ]])
         idle:start()`,
      );
      await until(
        () => (w.storage.stat(`${INSTALL}idle.txt`) as { size?: number }).size === 33,
        "the thread's file",
      );
      assert.deepEqual(w.lua(null, "return idle:join()"), [true, true]);

      assert.deepEqual(
        w.lua(
          null,
          `local t = require "llthreads2".new([[
             local f = assert(io.open("polled.txt", "w"))
             f:write("polled")
             f:close()
             return 6
           ]])
           t:start()
           while t:alive() do end
           return t:join()`,
        ),
        [true, 6],
      );
      assert.equal(str(ok(w.storage.readFile(`${INSTALL}polled.txt`))), "polled");
    },
    { fileAccess: true },
  );
});

test("the files a thread left open are closed when it ends, however it ends", async () => {
  await inWorld(
    async (w) => {
      assert.deepEqual(
        w.lua(
          null,
          `return require "llthreads2".new([[
             held = assert(io.open("left.txt", "w"))
             held:write("x")
             return 1
           ]]):start():join()`,
        ),
        [true, 1],
      );
      assert.equal(w.storage.remove(`${INSTALL}left.txt`), undefined);

      w.lua(
        null,
        `stuck = require "llthreads2".new([[
           held = assert(io.open("stuck.txt", "w"))
           held:write("x")
           held:flush()
           while true do end
         ]])
         stuck:start()`,
      );
      await until(
        () => (w.storage.stat(`${INSTALL}stuck.txt`) as { size?: number }).size === 1,
        "the looping thread's file",
      );
      assert.equal(err(w.storage.remove(`${INSTALL}stuck.txt`)).errno, 13);
      w.lua(null, "stuck:interrupt()");
      assert.equal(w.lua(null, "return (stuck:join())")[0], false);
      assert.equal(w.storage.remove(`${INSTALL}stuck.txt`), undefined);
    },
    { fileAccess: true },
  );
});

test("what a thread wrote to a file it never closed is saved when the thread ends", async () => {
  await inWorld(
    async (w) => {
      const saved = (name: string): string => str(ok(w.storage.readFile(`${INSTALL}${name}`)));
      const left = (name: string, rest: string): string =>
        `require "llthreads2".new([[
           held = assert(io.open("${name}", "w"))
           held:write("${name} kept")
           ${rest}
         ]])`;

      assert.deepEqual(w.lua(null, `return ${left("joined.txt", "return 1")}:start():join()`), [
        true,
        1,
      ]);
      assert.equal(saved("joined.txt"), "joined.txt kept");

      const failed = w.lua(null, `return ${left("failed.txt", "error('no')")}:start():join()`);
      assert.equal(failed[0], false);
      assert.equal(saved("failed.txt"), "failed.txt kept");

      w.lua(null, `looping = ${left("looping.txt", "while true do end")} looping:start()`);
      await until(
        () => (w.storage.stat(`${INSTALL}looping.txt`) as { kind?: string }).kind === "file",
        "the looping thread's file",
      );
      w.lua(null, "looping:interrupt()");
      assert.equal(w.lua(null, "return (looping:join())")[0], false);
      assert.equal(saved("looping.txt"), "looping.txt kept");
    },
    { fileAccess: true },
  );
});

test("a detached thread's files are saved and closed when it ends, with nobody asking about it", async () => {
  await inWorld(
    async (w, page) => {
      w.lua(
        null,
        `detached = require "llthreads2".new([[
           held = assert(io.open("detached.txt", "w"))
           held:write("kept")
         ]])
         detached:start(true)`,
      );
      await until(() => page.starts.length === 1 && page.running() === 0, "the thread's end");
      assert.equal(str(ok(w.storage.readFile(`${INSTALL}detached.txt`))), "kept");
      assert.equal(w.storage.remove(`${INSTALL}detached.txt`), undefined);
    },
    { fileAccess: true },
  );
});

test("in a thread, file calls fail with Input/output error and a Lua file is a module that is not found", async () => {
  await inWorld((w) => {
    const [ok, ...r] = w.lua(
      null,
      `return require "llthreads2".new([[
         local a, am, an = io.open("C:\\\\MUSHclient\\\\lua\\\\socket.lua", "r")
         local b, bm = loadfile("C:\\\\MUSHclient\\\\lua\\\\ltn12.lua")
         local c, cm = pcall(dofile, "x.lua")
         local d, dm, dn = os.remove("anything")
         local e, em = io.open("new.txt", "w")
         local f, fm = pcall(require, "ltn12")
         local g, gm = pcall(require, "no.such.module")
         local h, hm = pcall(require, "llthreads2")
         local i, im = pcall(io.lines, "x")
         return a, am, an, b, bm, c, cm, d, dm, dn, e, em, f, fm, g, h, hm, i, im
       ]]):start():join()`,
    ) as [boolean, ...unknown[]];
    assert.equal(ok, true);
    assert.equal(r[0], null);
    assert.equal(r[1], "C:\\MUSHclient\\lua\\socket.lua: Input/output error");
    assert.equal(r[2], 5);
    assert.equal(r[3], null);
    assert.match(String(r[4]), /Input\/output error|cannot open/);
    assert.equal(r[5], false);
    assert.equal(r[7], null);
    assert.match(String(r[8]), /Input\/output error/);
    assert.equal(r[9], 5);
    assert.equal(r[10], null);
    assert.match(String(r[11]), /^new\.txt: Input\/output error$/);
    // require "ltn12": not found, listing the paths tried, as MUSHclient's does without the file
    assert.equal(r[12], false);
    assert.match(
      String(r[13]),
      /^module 'ltn12' not found:\n\tno field package\.preload\['ltn12'\]\n\tno file '/,
    );
    assert.equal(r[14], false);
    // llthreads2 in a thread: nested threads are not built
    assert.equal(r[15], false);
    assert.match(String(r[16]), /llthreads2 is not implemented in WebMUSH yet/);
    assert.equal(r[17], false);
    assert.match(String(r[18]), /Input\/output error/);
  });
});

test("in a thread, socket.core and mime.core work, and print goes to the worker's log", async () => {
  await inWorld(async (w, page) => {
    assert.deepEqual(
      w.lua(
        null,
        `return require "llthreads2".new([[
           print("hello", 1, nil)
           local s = require "socket.core"
           local m = require "mime.core"
           local t0 = s.gettime()
           s.sleep(0.05)
           return s._VERSION, s.gettime() - t0 >= 0.04, (m.b64("webmush")), select(2, s.tcp())
         ]]):start():join()`,
      ),
      [true, "LuaSocket 3.1.0", true, "d2VibXVzaA==", "network is unreachable"],
    );
    await until(
      () => page.logs.some((l) => /^info: thread \d+: hello\t1\tnil$/.test(l)),
      "the thread's print in the worker's log",
    );
    // and a thread's print is not in the engine's output
    assert.deepEqual(
      w.lines().filter((l) => l.includes("hello")),
      [],
    );
  });
});

test("the thread object: a userdata that shares one metatable, with the original's methods", async () => {
  await inWorld((w) => {
    assert.deepEqual(
      w.lua(
        null,
        `local llthreads = require "llthreads2"
         local a, b = llthreads.new("return 1"), llthreads.new("return 2")
         local mt = getmetatable(a)
         local names = {}
         for k in pairs(mt) do names[#names + 1] = k end table.sort(names)
         local ok, e = pcall(a.start, 5)
         local ok2, e2 = pcall(function () return a.join({}) end)
         return type(a), tostring(a):match("^userdata: ") ~= nil, getmetatable(b) == mt, mt.__index == mt,
           table.concat(names, " "), ok, e, ok2, e2, a:started()`,
      ),
      [
        "userdata",
        true,
        true,
        true,
        "__gc __index alive detached interrupt join joinable start started",
        false,
        "bad argument #1 to 'start' (thread expected)",
        false,
        "bad argument #1 to 'join' (thread expected)",
        false,
      ],
    );
  });
});

// ------------------------------------------------------------ the cap

test("threads beyond the page's cap wait in order, are alive, and run when a place is free", async () => {
  await inWorld(
    async (w, page) => {
      w.lua(
        null,
        `local code = [[ require("socket.core").sleep(0.25) return ... ]]
         local llthreads = require "llthreads2"
         ths = {}
         for i = 1, 4 do ths[i] = llthreads.new(code, i):start() end`,
      );
      assert.equal(page.running(), 2, "two run, two wait");
      assert.deepEqual(
        w.lua(null, `return ths[1]:alive(), ths[2]:alive(), ths[3]:alive(), ths[4]:alive()`),
        [true, true, true, true],
      );
      assert.deepEqual(
        w.lua(
          null,
          `local t = {} for i = 1, 4 do t[i] = select(2, ths[i]:join()) end return table.concat(t, ",")`,
        ),
        ["1,2,3,4"],
      );
      await until(() => page.running() === 0, "every worker to end");
    },
    { cap: 2 },
  );
});

// ------------------------------------------------------------ a plugin's thread

test("a plugin's thread runs, and the plugin's own state is the owner", async () => {
  await inWorld(
    async (w, page) => {
      const lines = w.lines();
      assert.ok(lines.includes("result 42 plugin"), JSON.stringify(lines));
      assert.equal(page.starts.length, 1);
      assert.equal(page.starts[0]!.owner, PLUGIN_ID);
      w.type("x");
    },
    {
      files: {
        "worlds\\threads.mcl": worldXml({ plugins: ["t.xml"] }),
        "worlds\\plugins\\t.xml": pluginXml({
          name: "T",
          id: PLUGIN_ID,
          script: `local th = require("llthreads2").new("return 40 + 2, ...", "plugin")
                   th:start()
                   Note("result " .. table.concat({ select(2, th:join()) }, " "))`,
        }),
      },
      worldFile: "worlds\\threads.mcl",
    },
  );
  void INSTALL;
});
