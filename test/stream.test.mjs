import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
const wrap = (type, data) => ({ type: "event", event: { type, seq: 42, data } });
function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function setup(records, config = {}) {
  const page = freeze({ records, hasMore: true });
  const opened = freeze({ type: "opened", cursor: 42, page });
  const live = freeze({ type: "entry", entry: records[0] });
  const notify = freeze({ type: "notification", notification: { revision: 19 } });
  const requests = [];
  class SessionEventStream {
    async readPage(req) { requests.push(req); return page; }
    async *follow(req) { requests.push(req); yield opened; yield notify; yield live; }
  }
  const sandbox = {
    window: { __ModuleLoader__: { load({ factory }) {
      factory(id => id === "react" ? {} : { SessionEventStream });
    } } },
    localStorage: { getItem: () => JSON.stringify(config) }
  };
  vm.runInNewContext(source, sandbox);
  return { stream: new SessionEventStream(), requests, page, opened, notify, live,
    stats: () => sandbox.__DSH_PERF_GUARD_SNAPSHOT__().streamState };
}

test("v4: copy only changed records, budget text across blocks, preserve media and stream order", async () => {
  const media = { type: "image", url: "sample", text: "unchanged" };
  const message = { role: "tool", content: [
    { type: "text", text: "abc" }, media, { type: "text", text: "defg" }, { type: "text", text: "hi" }
  ] };
  const records = [
    wrap("tool/result", { message }),
    wrap("tool/call", { arguments: JSON.stringify({ text: "x".repeat(20000) }), callId: "call" }),
    wrap("request/header", { header: { tools: [{ name: "sample" }], config: { model: "m" } } }),
    wrap("assistant/message", { message }),
    wrap("tool/result", { message: { content: [{ type: "text", text: "exact" }] } })
  ];
  const { stream, requests, notify, stats } = setup(records,
    { maxToolResultChars: 5, maxToolCallArgsChars: 6, maxHeaderToolsChars: 10 });
  const req = { maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } };
  const frames = [];
  for await (const frame of stream.follow(req)) frames.push(frame);
  assert.equal(frames.length, 3);
  assert.equal(requests[0].maxMessages, 100);
  assert.equal(req.maxMessages, 500);
  assert.equal(frames[0].cursor, 42);
  assert.equal(frames[0].page.hasMore, true);
  assert.equal(frames[1], notify);
  const out = frames[0].page.records;
  const content = out[0].event.data.message.content;
  assert.equal(content[0], message.content[0]);
  assert.equal(content[1], media);
  assert.match(content[2].text, /^de\n.*已折叠 4 字符/);
  assert.equal(content[3].text, "");
  assert.equal(message.content[2].text, "defg");
  assert.equal(out[0].event.seq, 42);
  assert.equal(frames[2].entry.event.data.message.content[2].text, content[2].text);
  const preview = JSON.parse(out[1].event.data.arguments);
  assert.match(preview["dsh-light-guard"], /^\{"text\n.*已折叠 20005 字符/);
  assert.equal(JSON.parse(records[1].event.data.arguments).text.length, 20000);
  assert.equal(out[1].event.data.callId, "call");
  assert.equal(out[2].event.data.header.tools.length, 0);
  assert.equal(out[2].event.data.header.toolsDropped, 1);
  assert.equal(out[2].event.data.header.config.model, "m");
  assert.equal(out[3], records[3]);
  assert.equal(out[4], records[4]);
  assert.equal(stats().resultsTrimmed, 2);
  assert.equal(stats().argsTrimmed, 1);
  assert.equal(stats().trimmedChars, 20013);
  assert.equal(stats().toolsCharsDropped, JSON.stringify([{ name: "sample" }]).length);
});

test("readPage: legacy fields, ultra caps, zero limits and disabled mode", async () => {
  const long = "x".repeat(5000);
  const raw = [{ type: "tool/result", output: long }, wrap("tool/result", { message: { content: [{ type: "text", text: long }] } })];
  const req = { maxMessages: 500 };
  const ultra = setup(raw, { expUltraLeanEnabled: true });
  const page = await ultra.stream.readPage(req);
  assert.equal(ultra.requests[0].maxMessages, 40);
  // Head 25% (1024) + fold notice + tail 75% (3072) = 4096 kept chars
  assert.equal(page.records[0].output.indexOf("\n"), 1024);
  assert.match(page.records[0].output, /^x{1024}\n.*已折叠 904 字符.*x{3072}$/s);
  assert.equal(page.records[1].event.data.message.content[0].text.indexOf("\n"), 1024);
  assert.match(page.records[1].event.data.message.content[0].text, /^x{1024}\n.*已折叠 904 字符.*x{3072}$/s);
  assert.equal(ultra.stats().trimmedChars, 1808);
  const zero = setup(raw, { maxToolResultChars: 0 });
  assert.equal(await zero.stream.readPage(req), zero.page);
  const off = setup(raw, { streamGuardEnabled: false, maxToolResultChars: 10 });
  assert.equal(await off.stream.readPage(req), off.page);
  const frames = [];
  for await (const frame of off.stream.follow(req)) frames.push(frame);
  assert.equal(frames[0], off.opened);
  assert.equal(frames[2], off.live);
  assert.equal(off.requests[0], req);
  assert.equal(off.stats().trimmedChars, 0);
  assert.equal(off.stats().clampedRequests, 0);
});
