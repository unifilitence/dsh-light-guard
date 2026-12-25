import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const clientSource = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

function makeToolResultBlocks(blocks, seq = 1, name = "bash") {
  return {
    type: "event",
    event: {
      type: "tool/result",
      seq,
      data: { name, message: { role: "tool", content: blocks } }
    }
  };
}

function setup(config = {}, followFn) {
  const store = new Map([["dsh.lightGuard.config.v1", JSON.stringify(config)]]);
  let loadedExports = null;
  class SessionEventStream {
    constructor(sessionId) { this.address = { sessionId }; }
    async *follow(req) {
      const frames = followFn(req, this);
      for (const f of frames) yield f;
    }
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loadedExports = factory((id) => {
            if (id === "react") {
              return {
                createElement: (type, props, ...children) => ({ type, props, children }),
                useState: (init) => [typeof init === "function" ? init() : init, () => {}],
                useEffect: () => {}
              };
            }
            return { SessionEventStream };
          });
        }
      },
      dispatchEvent: () => {}
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); }
    },
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, value: config, rules: [] }) })
  };
  vm.runInNewContext(clientSource, sandbox);
  return {
    SessionEventStream,
    loadedExports,
    snapshot: () => sandbox.__DSH_PERF_GUARD_SNAPSHOT__()
  };
}

test("head-tail elision preserves tail build errors across single and multi-block v4 results while keeping media", async () => {
  const header = "npm run build\nStarting compiler...\n";
  const middle = "Compiling module...\n".repeat(1200);
  const tailErr = "\nERROR: Build failed\nsrc/main.ts:138: TypeError: Cannot read properties of undefined\n";
  const media = { type: "image", url: "data:image/png;base64,AAA" };
  const record = makeToolResultBlocks([
    { type: "text", text: header + middle },
    media,
    { type: "text", text: tailErr }
  ], 10);

  const env = setup({ streamGuardEnabled: true, expUltraLeanEnabled: true }, () => [
    { type: "opened", cursor: 10, page: { records: [record], hasMore: false } }
  ]);
  const s = new env.SessionEventStream("s-build");
  const frames = [];
  for await (const f of s.follow({ maxMessages: 100 })) frames.push(f);

  const outBlocks = frames[0].page.records[0].event.data.message.content;
  assert.equal(outBlocks[1], media, "non-text media block must stay intact");
  assert.ok(outBlocks[0].text.startsWith("npm run build\nStarting compiler..."), "head 25% must preserve start");
  assert.match(outBlocks[0].text, /已折叠 \d+ 字符（仅影响前端显示，保留开头 25% 与结尾 75%）/);
  assert.ok(outBlocks[2].text.includes("ERROR: Build failed"), "tail 75% must preserve build failure");
  assert.ok(outBlocks[2].text.includes("src/main.ts:138: TypeError"), "tail 75% must preserve stack location");
});

test("experimental repeat log folding collapses repetitive plain logs before truncation and stays off by default", async () => {
  const log = "Booting dev server...\n" + "Waiting for server...\n".repeat(600) + "Server ready on :3000\n";
  const record = makeToolResultBlocks([{ type: "text", text: log }], 1);

  // 1. Default OFF: no repeat folding
  const envOff = setup({ streamGuardEnabled: true, adaptiveGuardEnabled: false, maxToolResultChars: 50000 }, () => [
    { type: "opened", cursor: 1, page: { records: [record], hasMore: false } }
  ]);
  const sOff = new envOff.SessionEventStream("s-off");
  const fOff = [];
  for await (const f of sOff.follow({ maxMessages: 100 })) fOff.push(f);
  assert.equal(fOff[0].page.records[0].event.data.message.content[0].text, log);
  assert.equal(envOff.snapshot().streamState.repeatLogsFolded, 0);

  // 2. Experimental ON: collapses 600 repeated lines into one line, avoiding head-tail truncation altogether
  const envOn = setup({
    streamGuardEnabled: true,
    expUltraLeanEnabled: true,
    expRepeatLogFoldEnabled: true
  }, () => [
    { type: "opened", cursor: 1, page: { records: [record], hasMore: false } }
  ]);
  const sOn = new envOn.SessionEventStream("s-on");
  const fOn = [];
  for await (const f of sOn.follow({ maxMessages: 100 })) fOn.push(f);
  const foldedText = fOn[0].page.records[0].event.data.message.content[0].text;
  assert.ok(foldedText.includes("Waiting for server...  × 600"));
  assert.ok(foldedText.includes("Server ready on :3000"));
  assert.doesNotMatch(foldedText, /已折叠 \d+ 字符/, "folded log fits under 4096 budget without truncation");
  assert.equal(envOn.snapshot().streamState.repeatLogsFolded, 1);

  // 3. Windows CRLF log must strip trailing \r before appending "  × N"
  const crlfLog = "Boot\r\n" + "Polling...\r\n".repeat(300) + "Done\r\n";
  const envCrlf = setup({ streamGuardEnabled: true, expUltraLeanEnabled: true, expRepeatLogFoldEnabled: true }, () => [
    { type: "opened", cursor: 2, page: { records: [makeToolResultBlocks([{ type: "text", text: crlfLog }], 2)], hasMore: false } }
  ]);
  const sCrlf = new envCrlf.SessionEventStream("s-crlf");
  const fCrlf = [];
  for await (const f of sCrlf.follow({ maxMessages: 100 })) fCrlf.push(f);
  const crlfOut = fCrlf[0].page.records[0].event.data.message.content[0].text;
  assert.ok(crlfOut.includes("Polling...  × 300"), "CRLF lines must fold cleanly without embedded CR");
  assert.equal(crlfOut.includes("\r  ×"), false, "must never place CR before × count");
});

test("repeat log folding strictly skips JSON, indented source code, Python calls, CSV, markdown tables, and non-terminal tools", async () => {
  const jsonPayload = JSON.stringify({ items: Array.from({ length: 120 }, () => ({ ok: true })) }, null, 2);
  const codePayload = "function demo() {\n" + "  const x = compute(1);\n".repeat(120) + "  return x;\n}\n";
  const pythonPayload = "def generate():\n" + "    send_heartbeat()\n".repeat(140);
  const csvPayload = "id,status,region\n" + "1001,ok,us-east\n".repeat(200);
  const tablePayload = "| col1 | col2 |\n|---|---|\n" + "| same | row |\n".repeat(200);
  const readFileRepeat = {
    type: "event",
    event: {
      type: "tool/result",
      seq: 6,
      data: { name: "read_file", message: { role: "tool", content: [{ type: "text", text: "Waiting for server...\n".repeat(200) }] } }
    }
  };
  const bashRepeat = {
    type: "event",
    event: {
      type: "tool/result",
      seq: 7,
      data: { name: "bash", message: { role: "tool", content: [{ type: "text", text: "Waiting for server...\n".repeat(200) }] } }
    }
  };

  const records = [
    makeToolResultBlocks([{ type: "text", text: jsonPayload }], 1),
    makeToolResultBlocks([{ type: "text", text: codePayload }], 2),
    makeToolResultBlocks([{ type: "text", text: pythonPayload }], 3),
    makeToolResultBlocks([{ type: "text", text: csvPayload }], 4),
    makeToolResultBlocks([{ type: "text", text: tablePayload }], 5),
    readFileRepeat,
    bashRepeat
  ];

  const env = setup({
    streamGuardEnabled: true,
    adaptiveGuardEnabled: false,
    maxToolResultChars: 500000,
    expRepeatLogFoldEnabled: true
  }, () => [
    { type: "opened", cursor: 7, page: { records, hasMore: false } }
  ]);
  const s = new env.SessionEventStream("s-guard");
  const frames = [];
  for await (const f of s.follow({ maxMessages: 100 })) frames.push(f);

  assert.equal(frames[0].page.records[0].event.data.message.content[0].text, jsonPayload);
  assert.equal(frames[0].page.records[1].event.data.message.content[0].text, codePayload);
  assert.equal(frames[0].page.records[2].event.data.message.content[0].text, pythonPayload);
  assert.equal(frames[0].page.records[3].event.data.message.content[0].text, csvPayload);
  assert.equal(frames[0].page.records[4].event.data.message.content[0].text, tablePayload);
  assert.equal(frames[0].page.records[5].event.data.message.content[0].text, readFileRepeat.event.data.message.content[0].text);
  assert.ok(frames[0].page.records[6].event.data.message.content[0].text.includes("Waiting for server...  × 200"));
  assert.equal(env.snapshot().streamState.repeatLogsFolded, 1);
});

test("two-column data, unknown tools and terminal-like prefixes stay intact", async () => {
  const plain = "Waiting for server...\n".repeat(200);
  const cases = [
    ["bash", "name,status\n" + "alpha,passed\n".repeat(190)],
    ["pwsh", "name\tstatus\n" + "alpha\tpassed\n".repeat(190)],
    ["shell", plain.slice(0, 22).repeat(60) + "alpha,passed\n".repeat(190)],
    ["show_file", plain], ["exec_query", plain], ["", plain], [null, plain]
  ];
  const records = cases.map(([name, text], i) => makeToolResultBlocks([{ type: "text", text }], i, name));
  const env = setup({ streamGuardEnabled: true, adaptiveGuardEnabled: false, maxToolResultChars: 50000,
    expRepeatLogFoldEnabled: true }, () => [{ type: "opened", cursor: 8, page: { records } }]);
  for await (const frame of new env.SessionEventStream("data").follow({ maxMessages: 100 })) {
    for (let i = 0; i < cases.length; i++) {
      const result = frame.page.records[i].event.data.message.content[0].text;
      if (i === 2) assert.ok(result.endsWith("alpha,passed\n".repeat(190)));
      else assert.equal(result, cases[i][1]);
    }
  }
  assert.equal(env.snapshot().streamState.repeatLogsFolded, 1);
});

test("v4 unnamed results match one terminal call in the same stream only", async () => {
  const text = "Waiting for server...\n".repeat(200);
  const call = { type: "event", event: { type: "tool/call", data: { name: "bash", callId: "id" } } };
  const result = makeToolResultBlocks([{ type: "text", text }], 2, null);
  result.event.data.message.toolCallId = "id";
  const env = setup({ streamGuardEnabled: true, expRepeatLogFoldEnabled: true }, (_, stream) => [
    { type: "opened", cursor: 1, page: { records: stream.address.sessionId === "A" ? [call] : [] } },
    { type: "entry", entry: result }, { type: "entry", entry: result }
  ]);
  const a = new env.SessionEventStream("A").follow({ maxMessages: 100 });
  const b = new env.SessionEventStream("B").follow({ maxMessages: 100 });
  const nextText = async stream => (await stream.next()).value.entry.event.data.message.content[0].text;
  await a.next();
  await b.next();
  assert.equal(await nextText(b), text);
  assert.equal(await nextText(a), "Waiting for server...  × 200\n");
  assert.equal(await nextText(a), text);
  assert.equal(result.event.data.message.content[0].text, text);
});

test("sessions load panel renders sessions tab via getSnapshot(), unsubscribes on leave, and never bulk-calls retainInfo", async () => {
  let retainInfoCalls = 0;
  let listSnapCalls = 0;
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  let capturedPanel = null;
  const cleanups = [];

  const byId = {};
  for (let i = 0; i < 50; i++) {
    byId[`sess-${i}`] = {
      id: `sess-${i}`,
      displayTitle: `Session ${i}`,
      running: i === 0,
      retainedBy: i < 5 ? { recentViews: 1 } : {},
      updatedAt: Date.now() - i * 1000
    };
  }

  const store = new Map([["dsh.lightGuard.config.v1", JSON.stringify({ streamGuardEnabled: true })]]);
  let loadedExports = null;
  class SessionEventStream {}
  let stateIndex = 0;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loadedExports = factory((id) => {
            if (id === "react") {
              return {
                createElement: (type, props, ...children) => ({ type, props, children }),
                useState: (init) => {
                  const idx = stateIndex++;
                  // First useState in SettingsPanel is activeTab -> force "sessions" to execute the full tab render
                  const val = idx === 0 ? "sessions" : (typeof init === "function" ? init() : init);
                  return [val, () => {}];
                },
                useEffect: (fn) => {
                  const cleanup = fn();
                  if (typeof cleanup === "function") cleanups.push(cleanup);
                }
              };
            }
            return { SessionEventStream };
          });
        }
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {}
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); }
    },
    fetch: async () => ({ status: 200, json: async () => ({ ok: true, value: { streamGuardEnabled: true }, rules: [] }) })
  };
  vm.runInNewContext(clientSource, sandbox);

  const dispose = loadedExports.apply({
    get(name) {
      if (name === "sessions") {
        return {
          list: {
            getSnapshot() { listSnapCalls++; return { ids: Object.keys(byId), byId }; },
            subscribe() { subscribeCalls++; return () => { unsubscribeCalls++; }; }
          },
          retainInfo() {
            retainInfoCalls++;
            return { getSnapshot: () => ({ referenceCount: 1, connectionCount: 1, retainedBy: { recentViews: 1 } }) };
          }
        };
      }
      if (name === "slots") {
        return {
          inject(_name, cb) { cb(); return () => {}; },
          register(def, comp) {
            if (def.name === "settings.section") capturedPanel = comp;
            return () => {};
          }
        };
      }
      return undefined;
    },
    inject: () => () => {}
  });

  assert.equal(typeof capturedPanel, "function");
  const tree = capturedPanel();
  assert.ok(tree, "sessions tab must render cleanly");
  assert.ok(listSnapCalls >= 1, "panel must read sessions.list.getSnapshot()");
  assert.equal(subscribeCalls, 1, "sessions tab effect must subscribe to sessions.list");
  assert.equal(retainInfoCalls, 0, "rendering 50-session leaderboard must NEVER bulk-call retainInfo(id)");

  // Simulate leaving the sessions tab / unmounting panel
  for (const fn of cleanups) fn();
  assert.equal(unsubscribeCalls, 1, "leaving sessions tab must unsubscribe cleanly");
  dispose();
});

test("official cache tuning guide uses cordis.patch.yml with valid - id: ui-workspace YAML", async () => {
  assert.match(clientSource, /cordis\.patch\.yml/);
  assert.match(clientSource, /- id: ui-workspace\\n  config:\\n    recentViewLimit: 3/);
  assert.doesNotMatch(clientSource, /@deepseek-ai\/dsh-client-ui-workspace:\\n  recentViewLimit/);
});
