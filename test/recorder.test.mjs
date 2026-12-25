import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = (await readFile(new URL("../lib/client.js", import.meta.url), "utf8"))
  .replace("exports.name = PLUGIN_NAME;", `
    globalThis.rec = {
      start: startRecording, stop: stopRecording, clear: clearRecording, panel: observePanel,
      activity: recordActivity, context: contextAt, report: () => recordingReport(result),
      sample: comparisonSample, reason: comparisonReason,
      get active() { return recording; }, get result() { return result; }
    };
    exports.name = PLUGIN_NAME;`);
const loaf = "long-animation-frame";
const task = "longtask";
const secret = "private-TEST-credential";
const frame = (at, ms = 240, blocked = 62) => ({
  entryType: loaf, startTime: 500 + at, duration: ms, blockingDuration: blocked,
  scripts: [{ sourceURL: "file:///private/" + secret + "?key=" + secret, invoker: secret, duration: 19 }]
});
function harness(types = [loaf, task]) {
  let time = 500, plugin, main = secret, retainCalls = 0;
  const observers = [], timers = new Set(), subscriptions = new Set(), listeners = new Map();
  const events = {
    addEventListener(k, fn) { if (!listeners.has(k)) listeners.set(k, new Set()); listeners.get(k).add(fn); },
    removeEventListener(k, fn) { listeners.get(k).delete(fn); }
  };
  function fire(k) { listeners.get(k)?.forEach(fn => fn()); }
  class Observer {
    static supportedEntryTypes = types;
    static fail = [];
    pending = [];
    constructor(fn) { this.fn = fn; observers.push(this); }
    observe({ type, buffered }) {
      this.type = type;
      this.buffered = buffered;
      if (Observer.fail.includes(type)) throw Error("unsupported");
    }
    send(...entries) { this.fn({ getEntries: () => entries }, this); }
    takeRecords() { return this.pending.splice(0); }
    disconnect() { this.closed = true; }
  }
  class SessionEventStream {
    constructor(sessionId, frames) { this.address = { sessionId }; this.frames = frames; }
    async *follow() { try { yield* this.frames; } finally { this.done = true; } }
    async readPage() { return this.frames[0].page; }
  }
  const sandbox = {
    window: { ...events, __ModuleLoader__: { load({ factory }) {
      plugin = factory(id => id === "react" ? {} : { SessionEventStream });
    } } },
    performance: { now: () => time, memory: { usedJSHeapSize: 123 * 1048576 } },
    PerformanceObserver: Observer, setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); }
  };
  vm.runInNewContext(source, sandbox);
  sandbox.document = { ...events, hidden: false };
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: main ? { [main]: { id: main, displayTitle: secret, retainedBy: { mainView: 1 } } } : {} }),
      subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn); }
    },
    retainInfo() { retainCalls++; }, retain() { retainCalls++; }
  };
  const dispose = plugin.apply({ get: k => k === "sessions" ? sessions : null, slots: { inject() {} } });
  return { rec: sandbox.rec, dispose, observers, Observer, timers, subscriptions, SessionEventStream,
    summary: sandbox.__DSH_PERF_GUARD__.loaf, now(ms) { time = ms + 500; },
    hide(flag) { sandbox.document.hidden = flag; fire("visibilitychange"); },
    view(id) { main = id; subscriptions.forEach(fn => fn()); }, exit() { fire("pagehide"); },
    clean() {
      assert.equal(retainCalls, 0);
      assert.equal(subscriptions.size, 0);
      assert.equal(timers.size, 0);
      assert.equal(observers.filter(o => !o.closed).length, 0);
      for (const ls of listeners.values()) assert.equal(ls.size, 0);
    }
  };
}
function check(actual, status, reason) { assert.deepEqual({ ...actual }, { status, reason }); }

test("recorder: repeated panels share one observer and deadline, manual drain, replacement and unload", () => {
  const h = harness(), r = h.rec;
  h.clean();
  check(r.stop(), "idle", "already-stopped");
  check(r.start(30), "recording", "started");
  h.now(1200);
  check(r.start(120), "recording", "already-running");
  assert.equal(r.active.end, 30500);
  for (let i = 0; i < 20; i++) check(r.panel(() => {})(), "recording", "panel-hidden");
  assert.equal(h.observers.length, 1);
  assert.equal(h.timers.size, 1);
  assert.equal(h.subscriptions.size, 1);
  const obs = h.observers[0], oldTimer = [...h.timers][0];
  assert.equal(obs.type, loaf);
  assert.equal(obs.buffered, false);
  obs.pending.push(frame(24));
  check(r.stop(), "ready", "manual");
  const original = r.result;
  assert.equal(original.frames, 1);
  assert.equal(original.blocked, 62);
  assert.equal(original.totalMs, 240);
  assert.equal(h.summary().topScripts[0].name, "脚本 #1");
  assert.equal(h.summary().topScripts[0].ms, 19);
  assert.match(r.report(), /总阻塞 62 ms/);
  assert.doesNotMatch(JSON.stringify([r.result, r.report(), h.summary()]), /private|file:|sourceURL|invoker/);
  assert.doesNotMatch(r.report(), /脚本|123 MB|T\d\d:/);
  check(r.stop(), "ready", "already-stopped");
  check(r.start(30), "ready", "replace-cancelled");
  h.Observer.fail = [loaf, task];
  check(r.start(30, true), "unsupported", "observer-unavailable");
  assert.equal(r.result, original);
  h.Observer.fail = [];
  check(r.start(120, true), "recording", "started");
  h.now(3000);
  obs.send(frame(1300));
  oldTimer();
  assert.equal(r.active.frames, 0);
  h.dispose();
  assert.equal(r.active, null);
  assert.equal(r.result, null);
  h.clean();
});

test("recorder: unsupported and registration fallback never invent long frames or blocking", () => {
  const h = harness([]), r = h.rec;
  h.Observer.supportedEntryTypes = undefined;
  check(r.start(30), "unsupported", "observer-unavailable");
  assert.equal(h.observers.length, 0);
  assert.equal(h.summary().supported, false);
  assert.equal(r.report(), "");
  h.Observer.supportedEntryTypes = [loaf, task];
  h.Observer.fail = [loaf];
  r.start(30);
  assert.equal(h.observers[0].closed, true);
  assert.equal(h.summary().supported, true);
  h.now(2500);
  h.observers[1].send(frame(100), { ...frame(1000), entryType: task });
  r.stop();
  assert.equal(r.result.mode, task);
  assert.equal(r.result.frames, 1);
  assert.equal(r.result.bars[1].ms, 240);
  assert.equal(r.result.blocked, null);
  assert.equal(h.summary().topScripts.length, 0);
  assert.doesNotMatch(r.report(), /阻塞|脚本|长帧/);
  check(r.clear(), "idle", "cleared");
  h.clean();
});

test("recorder: delayed deadline, interval boundaries, hidden periods and missing blockingDuration", () => {
  const h = harness(), r = h.rec;
  r.start(120);
  h.now(4000); h.hide(true);
  h.now(8000); h.hide(false);
  h.now(9000); h.hide(true);
  h.now(140000);
  h.observers[0].send(frame(-1), frame(0), frame(3900, 500), frame(4000), frame(8000, 70, NaN),
    frame(10000, 0), frame(119700), frame(120000), frame(120500));
  assert.equal(r.active, null);
  const a = r.result;
  assert.equal(a.reason, "deadline");
  assert.equal(a.elapsed, 120000);
  assert.equal(a.hiddenMs, 115000);
  assert.equal(a.foreground, 2);
  assert.equal(a.frames, 5);
  assert.equal(a.bars[0].ms, 500);
  assert.equal(a.bars[29].back, true);
  assert.equal(a.peaks[0].at, 0);
  assert.equal(a.blocked, null);
  assert.doesNotMatch(r.report(), /阻塞/);
  h.exit();
  assert.equal(r.result, null);
  h.clean();
});

test("recorder: stream paging, cached switches, other sessions, privacy and cancellation", async () => {
  const h = harness(), r = h.rec;
  const entry = { type: "tool/result", data: { message: { content: [{ type: "text", text: secret.repeat(7000) }] } } };
  const opened = { type: "opened", page: { records: [entry] } };
  const tool = { type: "entry", entry };
  const stream = new h.SessionEventStream(secret, [opened, tool, tool]);
  r.start(30);
  h.now(200);
  const follow = stream.follow({});
  h.now(250);
  assert.equal((await follow.next()).value.type, "opened");
  assert.equal(r.active.marks.at(-1).wait, 50);
  assert.equal(r.active.marks.at(-1).tier, "extreme");
  assert.equal(r.active.marks.at(-1).chars, secret.length * 7000);
  await stream.readPage({});
  assert.equal(r.active.marks.at(-1).kind, "page");
  h.now(260);
  assert.equal((await follow.next()).value.type, "entry");
  h.now(2000);
  h.view("another");
  await follow.next();
  await follow.return();
  assert.equal(stream.done, true);
  h.now(3200);
  h.observers[0].send(frame(205), frame(2010, 99));
  r.stop();
  const a = r.result;
  assert.equal(a.marks.filter(m => m.kind === "switch").length, 1);
  assert.equal(a.marks.filter(m => m.kind === "open").length, 1);
  assert.equal(a.marks.at(-2).scope, "other");
  assert.match(r.context(a, a.peaks[0]).advice, /极致流畅/);
  assert.match(r.context(a, a.peaks[1]).advice, /原因未确定/);
  assert.match(r.report(), /其他会话 · 工具结果到达/);
  assert.doesNotMatch(JSON.stringify([r.report(), r.result, h.summary()]), /private|another|credential/);
  check(r.clear(true), "idle", "disposed");
  h.clean();
});

test("recorder: tool bursts require two nearby foreground samples and a matching main view", () => {
  const h = harness(), r = h.rec;
  r.start(30);
  const tool = { event: { type: "tool/result" } };
  h.now(1000);
  r.activity("tool", secret, tool);
  r.activity("tool", secret, tool);
  h.now(1200);
  h.view("new");
  h.now(1250);
  r.activity("tool", secret, tool);
  h.now(1800);
  h.observers[0].send(frame(1020, 80));
  assert.match(r.context(r.active, r.active.peaks[0]).advice, /原因未确定/);
  h.observers[0].send(frame(1220, 70));
  assert.match(r.context(r.active, r.active.peaks[0]).advice, /工具结果集中/);
  assert.match(r.context(r.active, r.active.peaks[1]).advice, /原因未确定/);
  h.view("");
  r.activity("tool", secret, tool);
  assert.equal(r.active.marks.at(-1).scope, "unknown");
  r.clear();
  h.clean();
});

test("recorder: only background events, empty coverage, and observer errors never imply smoothness", () => {
  const h = harness(), r = h.rec;
  h.hide(true);
  r.start(30);
  h.now(2000);
  const obs = h.observers[0];
  obs.send(frame(10), frame(800));
  obs.fn({ getEntries() { throw new Error(secret); } }, obs);
  r.stop();
  assert.equal(r.result.hiddenMs, 2000);
  assert.equal(r.result.frames, 2);
  assert.equal(r.result.foreground, 0);
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.blocked, null);
  assert.doesNotMatch(r.report(), /private|流畅|总阻塞/);
  r.clear();
  h.clean();
});

test("recorder: no samples, deadline without delivery, queued callbacks and page exit", () => {
  const h = harness(), r = h.rec;
  r.start(30);
  h.now(31000);
  [...h.timers][0]();
  assert.equal(r.result.reason, "deadline");
  assert.equal(r.result.frames, 0);
  assert.equal(r.result.peaks.length, 0);
  assert.doesNotMatch(r.report(), /总阻塞|流畅/);
  r.start(30, true);
  h.exit();
  assert.equal(r.active, null);
  assert.equal(r.result, null);
  h.clean();
});

test("comparison keeps only an adjacent numeric summary, skips incompatible runs and clears both", () => {
  const h = harness(), r = h.rec;
  r.start(30);
  h.now(2000);
  h.observers[0].send(frame(500));
  r.stop();
  const original = r.result;
  check(r.start(30, false, true), "ready", "replace-cancelled");
  assert.equal(r.result, original);
  check(r.start(30, true, true), "recording", "started");
  const a = r.active.baseline;
  assert.equal(a.peak, 240);
  assert.equal(a.blocked, 62);
  assert.equal(a.elapsed, 2000);
  assert.equal(a.marks, undefined);
  assert.equal(a.scripts, undefined);
  assert.doesNotMatch(JSON.stringify(a), /private|credential/);
  h.now(4000);
  h.observers[1].send(frame(2800, 110, 22));
  r.stop();
  const b = r.sample(r.result);
  assert.equal(r.reason(a, b), "");
  assert.doesNotMatch(r.report(), /240 ms|62 ms|viewKey|private/);
  for (const [patch, expected] of [
    [{ mode: task }, "采样方式不同"], [{ count: 0 }, "有一次未捕获前台样本"],
    [{ hidden: 100 }, "含后台时段"], [{ uncertain: true }, "会话或记录信息不完整"],
    [{ opens: 1 }, "历史加载或翻页次数不同，可能复用了缓存"],
    [{ tools: 2 }, "实时工具结果数量不同"], [{ elapsed: 2700 }, "录制时长相差超过 10%"]
  ]) assert.equal(r.reason(a, { ...b, ...patch }), expected);
  h.view("second-session");
  r.start(30, true, true);
  h.now(6000);
  h.observers[2].send(frame(4900));
  r.stop();
  assert.equal(r.result.baseline.peak, 110);
  assert.equal(r.result.baseline.baseline, undefined);
  assert.equal(r.reason(r.result.baseline, r.sample(r.result)), "主视图或切换顺序不同");
  r.clear();
  assert.equal(r.result, null);
  h.clean();
});

test("matching switch sequences do not compare history waits for different views", () => {
  const h = harness(), r = h.rec;
  const load = { totalChars: 10, tier: "light", toolResultCount: 0 };
  const stats = { resultsTrimmed: 0 };
  r.start(30);
  h.now(1000);
  r.activity("open", secret, null, load, stats, 1500, 500);
  h.view("two");
  h.now(2000);
  h.observers[0].send(frame(1300));
  r.stop();
  h.view(secret);
  r.start(30, true, true);
  h.view("two");
  h.now(3000);
  r.activity("open", "two", null, load, stats, 3500, 3400);
  h.now(4000);
  h.observers[1].send(frame(3300));
  r.stop();
  const a = r.result.baseline, b = r.sample(r.result);
  assert.equal(a.wait, 1000);
  assert.equal(b.wait, 100);
  assert.equal(a.viewKey, b.viewKey);
  assert.equal(r.reason(a, b), "工具或历史事件对应的主视图或顺序不同");
  r.clear();
  h.clean();
});

test("recorder: 10,000 observations stay bounded and incomplete context never recommends a policy", t => {
  const h = harness(), r = h.rec, timings = [];
  r.start(120);
  const obs = h.observers[0];
  for (let i = 0; i < 10000; i++) {
    h.now(500 + i * 10);
    const e = frame(i * 10, 80 + i % 170);
    e.scripts[0].sourceURL += i;
    const before = performance.now();
    obs.send(e);
    r.activity("tool", secret, { type: "tool/result" });
    timings.push(performance.now() - before);
  }
  r.stop();
  const a = r.result;
  assert.equal(a.frames, 10000);
  assert.equal(a.bars.length, 30);
  assert.equal(a.seconds.length, 120);
  assert.equal(a.seconds.reduce((acc, x) => acc + x.tool, 0), 10000);
  assert.equal(a.peaks.length, 64);
  assert.equal(a.peaks[0].ms, 249);
  assert.equal(a.marks.length, 128);
  assert.equal(a.truncated, true);
  assert.equal(a.scripts.length, 33);
  assert.equal(r.context(a, a.peaks[0]).near.length, 0);
  assert.doesNotMatch(r.report(), /工具结果到达/);
  t.diagnostic("observer + context P95 " + timings.sort((a,b) => a-b)[9499].toFixed(4) + " ms");
  r.clear();
  h.clean();
});
