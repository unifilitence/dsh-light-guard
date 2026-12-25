import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { applyPreset } from "../lib/config-store.js";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
function setup(config = {}, defer = false, globals = {}) {
  let plugin, view = "one", finish, reads = 0;
  const writes = [], styles = new Map(), requests = [];
  const pending = new Promise(resolve => { finish = resolve; });
  const payload = { type: "tool/result", data: { output: "x".repeat(82000) } };
  const page = { records: [payload] };
  class SessionEventStream {
    constructor(id = "one") { this.address = { sessionId: id }; }
    async *follow(req) {
      requests.push(req.maxMessages);
      yield { type: "opened", page };
      yield { type: "entry", entry: payload };
    }
    async readPage(req) {
      requests.push(req.maxMessages);
      if (defer) await pending;
      return page;
    }
  }
  const proto = SessionEventStream.prototype, { follow, readPage } = proto;
  const box = {
    ...globals,
    document: {
      head: { appendChild(el) { styles.set(el.id, el); } },
      getElementById(key) { return styles.get(key); },
      createElement() { return { remove() { styles.delete(this.id); } }; }
    },
    localStorage: {
      getItem(key) { return key === "dsh.lightGuard.config.v1" ? JSON.stringify(config) : null; },
      setItem(key) { writes.push(key); }
    },
    window: { __ModuleLoader__: { load({ factory }) {
      plugin = factory(id => id === "react" ? {} : { SessionEventStream });
    } } }
  };
  const hooked = source.replace("exports.name = PLUGIN_NAME;", `
    globalThis.api = { save: saveCachedConfig, policy: id => resolveEffectivePolicy(id),
      trial: (...args) => changeTrial(...args), get current() { return trial; } };
    exports.name = PLUGIN_NAME;`);
  vm.runInNewContext(hooked, box);
  const apply = () => plugin.apply({ get: name => name === "sessions" ? {
    list: { getSnapshot: () => ({ byId: { [view]: { id: view, retainedBy: { mainView: 1 } } } }) }
  } : null });
  const dispose = apply();
  return { apply, dispose, finish, requests, writes, styles, proto, follow, readPage, page, box,
    api: box.api, stream: new SessionEventStream(), view: id => { view = id; },
    track() { Object.defineProperty(payload.data, "output", { get() { reads++; return "x".repeat(82000); } }); },
    reads: () => reads };
}

test("idle budget: one config read and no polling, frame loop or observer until requested", async () => {
  const calls = [];
  const h = setup({}, false, {
    setInterval() { calls.push("interval"); },
    setTimeout() { calls.push("timeout"); },
    requestAnimationFrame() { calls.push("raf"); },
    PerformanceObserver: class { constructor() { calls.push("observer"); } },
    fetch: async (url, init) => {
      calls.push(init.method + " " + url);
      return { status: 200, json: async () => ({ ok: true, value: {} }) };
    }
  });
  await new Promise(done => setImmediate(done));
  h.dispose();
  assert.deepEqual(calls, ["GET /api/dsh-light-guard/config"]);
});

test("total switch bypasses experimental and saved overrides without inspecting payloads or writing the load cache", async () => {
  const config = applyPreset({ expUltraLeanEnabled: true, sessionPolicies: { one: "ultra" } }, "light");
  assert.equal(config.streamGuardEnabled, false);
  assert.equal(config.sessionPolicies.one, "ultra");
  const h = setup({ ...config, expUltraLeanEnabled: true });
  h.track();
  const it = h.stream.follow({ maxMessages: 500 });
  assert.equal((await it.next()).value.page === h.page, true);
  assert.equal((await it.next()).value.entry === h.page.records[0], true);
  assert.equal(await h.stream.readPage({ maxMessages: 500 }) === h.page, true);
  assert.deepEqual(h.requests, [500, 500]);
  assert.equal(h.reads(), 0);
  assert.deepEqual(h.writes, []);
  assert.equal(h.api.policy("one"), "off");
  assert.equal(applyPreset({ expUltraLeanEnabled: true }, "light").expUltraLeanEnabled, false);
});

test("unload restores owned methods and style, abandons in-flight work, supports reactivation", async () => {
  const h = setup({}, true), req = { maxMessages: 500 };
  const it = h.stream.follow(req);
  await it.next();
  const pending = h.stream.readPage(req);
  const count = h.writes.length;
  h.dispose();
  h.finish();
  assert.equal((await pending) === h.page, true);
  assert.equal((await it.next()).value.entry === h.page.records[0], true);
  assert.equal(h.writes.length, count);
  assert.equal(h.proto.follow, h.follow);
  assert.equal(h.proto.readPage, h.readPage);
  assert.equal(h.styles.size, 0);
  assert.equal(h.box.__DSH_PERF_GUARD__, undefined);
  h.api.save({ cssOffscreenEnabled: true });
  assert.equal(h.styles.size, 0);
  const off = h.apply();
  assert.equal(h.styles.size, 1);
  assert.notEqual(h.proto.follow, h.follow);
  assert.equal((await h.stream.follow(req).next()).value.page === h.page, false);
  off();
  assert.equal(h.proto.follow, h.follow);
});

test("later wrappers and a replacement stylesheet survive unload, captured old guard stays passive", async () => {
  const h = setup();
  const captured = h.proto.follow;
  const next = function (...args) { return captured.apply(this, args); };
  h.proto.follow = next;
  const replacement = { remove() { throw Error("foreign"); } };
  h.styles.set("dsh-light-guard-style", replacement);
  h.api.save({ cssOffscreenEnabled: true });
  assert.equal(replacement.textContent, undefined);
  h.dispose();
  assert.equal(h.proto.follow, next);
  assert.equal(h.styles.get("dsh-light-guard-style"), replacement);
  const req = { maxMessages: 500 };
  assert.equal((await h.stream.follow(req).next()).value.page === h.page, true);
  assert.deepEqual(h.requests, [500]);
});

test("memory diagnosis distinguishes unavailable evidence from readings below the thresholds", () => {
  const diagnose = vm.runInNewContext("(" + source.slice(source.indexOf("function diagnoseMemory("),
    source.indexOf("function doCopySummaryForAI(")).trim() + ")");
  const data = { domNodes: 2000, jsHeapUsedMB: null };
  assert.equal(diagnose(data, null).badge, "内存读数不足");
  assert.equal(diagnose(data, { rssMB: 240 }).badge, "仅有后端读数");
  assert.equal(diagnose({ ...data, jsHeapUsedMB: 150 }, null).badge, "仅有前端读数");
  assert.equal(diagnose({ ...data, domNodes: 8000 }, null).badge, "页面元素较多");
  assert.equal(diagnose({ ...data, jsHeapUsedMB: 300 }, null).badge, "前端堆偏高");
  assert.equal(diagnose({ ...data, jsHeapUsedMB: 150 }, { rssMB: 200 }).badge, "均未达到提醒阈值");
});

test("trial stays in one window, restores saved policy and ignores stale views", async () => {
  const h = setup({ sessionPolicies: { one: "auto", two: "full" } });
  assert.equal(h.api.trial("one", "bad"), "invalid-mode");
  h.view("two");
  assert.equal(h.api.trial("one", "ultra"), "stale-view");
  assert.equal(h.api.trial("two", "ultra"), "protected");
  h.view("one");
  assert.equal(h.api.trial("one", "ultra"), "started");
  assert.equal(h.api.trial("one", "auto"), "already-active");
  assert.equal(h.api.policy("one"), "ultra");
  assert.equal(h.api.policy("two"), "full");
  assert.deepEqual(h.writes, []);
  const it = h.stream.follow({ maxMessages: 500 });
  await it.next();
  assert.deepEqual(h.requests, [40]);
  h.view("two");
  assert.equal(h.api.trial("two", "restore"), "stale-trial");
  assert.equal(h.api.trial("one", "restore"), "restored");
  assert.equal(h.api.policy("one"), "auto");
  const output = (await it.next()).value.entry.data.output;
  assert.ok(output.length > 16000);
  assert.equal(h.writes.includes("dsh.lightGuard.config.v1"), false);
  h.view("one");
  assert.equal(h.api.trial("one", "ultra"), "started");
  h.api.save({ sessionPolicies: { one: "full" } });
  assert.equal(h.api.current, null);
  assert.equal(h.api.policy("one"), "full");
  assert.equal(h.api.trial("one", "restore"), "stale-trial");
});

test("turning off while a page is in flight disables trimming, ends trial and skips observation", async () => {
  const h = setup({}, true);
  assert.equal(h.api.trial("one", "ultra"), "started");
  const pending = h.stream.readPage({ maxMessages: 500 });
  h.track();
  h.api.save({ streamGuardEnabled: false });
  h.finish();
  assert.equal(await pending === h.page, true);
  assert.equal(h.reads(), 0);
  assert.equal(h.api.current, null);
  assert.equal(h.api.trial("one", "ultra"), "disabled");
  assert.equal(h.api.policy("one"), "off");
  h.api.save({ streamGuardEnabled: true });
  assert.equal(h.api.policy("one"), "auto");
  h.dispose();
  assert.equal(h.api.trial("one", "ultra"), "unavailable");
});

test("late config reads cannot reactivate the switch after disable, dispose or reapply", async () => {
  const requests = [];
  const h = setup({}, false, { fetch: () => new Promise(resolve => requests.push(resolve)) });
  assert.equal(requests.length, 1);
  h.dispose();
  const off = h.apply();
  assert.equal(requests.length, 2);
  h.api.save({ streamGuardEnabled: false });
  for (const resolve of requests) {
    resolve({ status: 200, json: async () => ({ ok: true, value: { streamGuardEnabled: true } }) });
    await new Promise(done => setImmediate(done));
    assert.equal(h.api.policy("one"), "off");
  }
  assert.deepEqual(h.writes, ["dsh.lightGuard.config.v1"]);
  h.dispose();
  assert.notEqual(h.proto.follow, h.follow);
  off();
  assert.equal(h.proto.follow, h.follow);
});

test("consuming a full-once reservation while disabled prevents misleading trial until fresh open", async () => {
  const h = setup({ streamGuardEnabled: false }, false, {
    sessionStorage: { getItem() { return '["one"]'; }, setItem() {} }
  });
  const req = { maxMessages: 500 };
  const it = h.stream.follow(req);
  await it.next();
  h.api.save({ streamGuardEnabled: true });
  assert.equal(h.api.trial("one", "ultra"), "protected");
  assert.equal((await it.next()).value.entry === h.page.records[0], true);
  assert.equal(await h.stream.readPage(req) === h.page, true);
  h.api.save({ streamGuardEnabled: false });
  await h.stream.follow(req).next();
  h.api.save({ streamGuardEnabled: true });
  assert.equal(h.api.trial("one", "ultra"), "started");
});
