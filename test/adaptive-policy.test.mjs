import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { MAX_SESSION_POLICIES, configFilePath, readConfig, writeConfig } from "../lib/config-store.js";
import { registerRoutes } from "../lib/index.js";

const clientSource = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

function makeToolResult(text, seq = 1) {
  return {
    type: "event",
    event: {
      type: "tool/result",
      seq,
      data: { message: { role: "tool", content: [{ type: "text", text }] } }
    }
  };
}

function makeAssistantMsg(text, seq = 1) {
  return {
    type: "event",
    event: {
      type: "assistant/message",
      seq,
      data: { message: { role: "assistant", content: [{ type: "text", text }] } }
    }
  };
}

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    _store: store
  };
}

function setupClient(config = {}, options = {}) {
  const localStorage = createMemoryStorage({
    "dsh.lightGuard.config.v1": JSON.stringify(config)
  });
  const sessionStorage = createMemoryStorage();
  const requests = [];
  const fetchCalls = [];
  let loadedExports = null;

  class SessionEventStream {
    constructor(sessionId) {
      if (sessionId !== undefined) this.address = { sessionId };
    }
    async readPage(req, throughSeq) {
      requests.push({ op: "readPage", req, throughSeq, sessionId: this.address?.sessionId });
      return options.readPage ? options.readPage(req, throughSeq, this) : { records: [], hasMore: false };
    }
    async *follow(req) {
      requests.push({ op: "follow", req, sessionId: this.address?.sessionId });
      const frames = options.follow ? options.follow(req, this) : [];
      for (const frame of frames) yield frame;
    }
  }

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load({ factory }) {
          loadedExports = factory((id) => {
            if (id === "react") return { createElement: (type, props, ...children) => ({ type, props, children: children.flat() }),
              useState: (v) => [typeof v === "function" ? v() : v, () => {}], useEffect: () => {} };
            return { SessionEventStream };
          });
        }
      },
      dispatchEvent: () => {}
    },
    localStorage,
    sessionStorage,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (options.fetch) return options.fetch(url, init);
      return { status: 200, json: async () => ({ ok: true, value: config, policies: {} }) };
    },
    Event: class Event { constructor(type) { this.type = type; } }
  };
  vm.runInNewContext(clientSource, sandbox);
  return {
    SessionEventStream,
    requests,
    fetchCalls,
    localStorage,
    sessionStorage,
    loadedExports,
    snapshot: () => sandbox.__DSH_PERF_GUARD_SNAPSHOT__()
  };
}

test("host /session-policy: exact validation, persistence, limit, and stale config isolation", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dsh-policy-test-"));
  try {
    const routes = new Map();
    const dispose = registerRoutes({
      fetch: { register(def) { routes.set(def.path, def); return () => routes.delete(def.path); } }
    }, () => home);

    const policyRoute = routes.get("/api/dsh-light-guard/session-policy");
    const cfgRoute = routes.get("/api/dsh-light-guard/config");
    assert.ok(policyRoute, "session-policy route must be registered");

    // Negative paths: invalid mode & path traversal sessionId
    const badMode = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "sess-1", mode: "turbo" })
    }));
    assert.equal(badMode.status, 400);
    assert.equal((await badMode.json()).reason, "invalid-policy");

    const badId = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "../evil", mode: "ultra" })
    }));
    assert.equal(badId.status, 400);
    assert.equal((await badId.json()).reason, "invalid-policy");

    const protoId = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "__proto__", mode: "ultra" })
    }));
    assert.equal(protoId.status, 400);
    assert.equal((await protoId.json()).reason, "invalid-policy");

    // Set ultra policy
    const setRes = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "sess-heavy", mode: "ultra" })
    }));
    assert.equal(setRes.status, 200);
    const setJson = await setRes.json();
    assert.equal(setJson.ok, true);
    assert.deepEqual(setJson.policies, { "sess-heavy": "ultra" });

    // Stale PUT /config with empty sessionPolicies must NOT erase dedicated policies
    const stalePut = await cfgRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/config", {
      method: "PUT",
      body: JSON.stringify({ value: { maxMessages: 90, sessionPolicies: {} } })
    }));
    assert.equal(stalePut.status, 200);
    const afterPut = await readConfig(home);
    assert.equal(afterPut.ok, true);
    assert.deepEqual(afterPut.value.sessionPolicies, { "sess-heavy": "ultra" });

    // Inherit removes entry
    const delRes = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "sess-heavy", mode: "inherit" })
    }));
    assert.equal(delRes.status, 200);
    assert.deepEqual((await delRes.json()).policies, {});

    // Window A previewed an inherited session. Window B saves its own
    // preference first. The stale batch must not overwrite that preference.
    const setPolicy = async (sessionId, mode) => {
      const res = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
        method: "POST", body: JSON.stringify({ sessionId, mode })
      }));
      assert.equal(res.status, 200);
      return res.json();
    };
    for (const mode of ["full", "auto", "ultra"]) {
      await setPolicy("sess-heavy", mode);
      const skipped = await setPolicy("sess-heavy", "ultra-if-inherited");
      assert.deepEqual(skipped, { ok: true, sessionId: "sess-heavy", mode, skipped: "explicit-policy",
        policies: { "sess-heavy": mode } });
      assert.deepEqual((await readConfig(home)).value.sessionPolicies, { "sess-heavy": mode });
    }
    await setPolicy("sess-heavy", "inherit");
    assert.deepEqual(await setPolicy("sess-heavy", "ultra-if-inherited"), {
      ok: true, sessionId: "sess-heavy", mode: "ultra", policies: { "sess-heavy": "ultra" }
    });

    // Policy limit (500) enforcement: updating existing key succeeds; new key (including Object.prototype names like toString) fails
    const fullMap = {};
    for (let i = 0; i < MAX_SESSION_POLICIES; i++) fullMap[`s-${i}`] = "auto";
    await writeConfig(home, { sessionPolicies: fullMap });
    const updateExisting = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "s-0", mode: "ultra" })
    }));
    assert.equal(updateExisting.status, 200);
    assert.equal((await updateExisting.json()).policies["s-0"], "ultra");

    const overLimit = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "toString", mode: "full" })
    }));
    assert.equal(overLimit.status, 400);
    assert.equal((await overLimit.json()).reason, "policy-limit");

    // Non-object JSON (null) and damaged sessionPolicies return exact invalid-config & 503 config-unavailable
    const file = configFilePath(home);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "null", "utf8");
    const nullCfg = await readConfig(home);
    assert.equal(nullCfg.ok, false);
    assert.equal(nullCfg.reason, "invalid-config");

    await writeFile(file, JSON.stringify({ sessionPolicies: { ok: "invalid-mode" } }), "utf8");
    const broken = await readConfig(home);
    assert.equal(broken.ok, false);
    assert.equal(broken.reason, "invalid-config");
    const brokenPost = await policyRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/session-policy", {
      method: "POST",
      body: JSON.stringify({ sessionId: "s-1", mode: "auto" })
    }));
    assert.equal(brokenPost.status, 503);
    assert.equal((await brokenPost.json()).reason, "config-unavailable");

    dispose();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("adaptive two-stage slimming: light session untouched, heavy/extreme tightens next window, cursor alone does not misclassify", async () => {
  const lightRecords = [makeAssistantMsg("hello world", 1), makeToolResult("short output", 2)];
  const heavyRecords = Array.from({ length: 30 }, (_, i) => makeToolResult("x".repeat(20000), i + 1));

  const env = setupClient({ streamGuardEnabled: true, adaptiveGuardEnabled: true, maxMessages: 100 }, {
    follow(_req, stream) {
      const sid = stream.address?.sessionId;
      if (sid === "s-light-high-cursor") {
        // High cursor (1500) with lightweight page must stay light
        return [{ type: "opened", cursor: 1500, page: { records: lightRecords, hasMore: true } }];
      }
      return [{ type: "opened", cursor: 300, page: { records: heavyRecords, hasMore: true } }];
    }
  });

  // 1. High cursor but light content -> stays light, zero trimming
  const sLight = new env.SessionEventStream("s-light-high-cursor");
  const frames1 = [];
  for await (const f of sLight.follow({ maxMessages: 200 })) frames1.push(f);
  assert.equal(env.requests[0].req.maxMessages, 100, "first open uses default safe window");
  assert.equal(frames1[0].page.records[1].event.data.message.content[0].text, "short output");
  assert.equal(env.snapshot().sessionLoadCache["s-light-high-cursor"].tier, "light");

  // Reopen light session -> retain the configured cap
  for await (const _ of sLight.follow({ maxMessages: 200 })) {}
  assert.equal(env.requests[1].req.maxMessages, 100, "cached light session respects configured cap");

  // 2. Heavy tool-dense session -> classifies as heavy, trims to 16384, next open clamps to 60
  const sHeavy = new env.SessionEventStream("s-heavy");
  const frames2 = [];
  for await (const f of sHeavy.follow({ maxMessages: 200 })) frames2.push(f);
  const trimmedText = frames2[0].page.records[0].event.data.message.content[0].text;
  assert.match(trimmedText, /^x{4096}\n.*已折叠 3616 字符.*x{12288}$/s);
  assert.equal(env.snapshot().sessionLoadCache["s-heavy"].tier, "heavy");

  // Reopen heavy session -> clamps request to 60
  for await (const _ of sHeavy.follow({ maxMessages: 200 })) {}
  assert.equal(env.requests[3].req.maxMessages, 60, "cached heavy session clamps next open to 60");
});

test("per-session policy precedence, missing address fallback, full-once across readPage, and live entry switching", async () => {
  const bigText = "z".repeat(20000);
  const page = { records: [makeToolResult(bigText, 1)], hasMore: true };

  const env = setupClient({
    streamGuardEnabled: true,
    adaptiveGuardEnabled: true,
    maxMessages: 100,
    sessionPolicies: { "s-full": "full", "s-ultra": "ultra" }
  }, {
    follow(_req, stream) {
      const sid = stream.address?.sessionId;
      if (sid === "s-live") {
        return [
          { type: "opened", cursor: 10, page },
          { type: "entry", entry: makeToolResult(bigText, 11) }
        ];
      }
      return [{ type: "opened", cursor: 10, page }];
    },
    readPage() { return page; }
  });

  // 1. Explicit full bypasses clamping and trimming
  const sFull = new env.SessionEventStream("s-full");
  const fullFrames = [];
  for await (const f of sFull.follow({ maxMessages: 300 })) fullFrames.push(f);
  assert.equal(env.requests[0].req.maxMessages, 300);
  assert.equal(fullFrames[0].page.records[0].event.data.message.content[0].text, bigText);

  // 2. Explicit ultra clamps to 40 and trims to 4096
  const sUltra = new env.SessionEventStream("s-ultra");
  const ultraFrames = [];
  for await (const f of sUltra.follow({ maxMessages: 300 })) ultraFrames.push(f);
  assert.equal(env.requests[1].req.maxMessages, 40);
  assert.match(ultraFrames[0].page.records[0].event.data.message.content[0].text, /^z{1024}\n.*已折叠 15904 字符.*z{3072}$/s);

  // 3. Missing address.sessionId falls back safely without writing empty cache key
  const sAnon = new env.SessionEventStream(undefined);
  for await (const _ of sAnon.follow({ maxMessages: 300 })) {}
  assert.equal("" in env.snapshot().sessionLoadCache, false);

  // 4. Context menu native registration, full-once consumption across readPage, and live entry switch
  const registered = [];
  const notices = [];
  const fakeContextMenus = {
    register(contrib) {
      registered.push(contrib);
      return () => { contrib._disposed = true; };
    },
    notify(text, ok) { notices.push({ text, ok }); }
  };
  const disposePlugin = env.loadedExports.apply({
    get: () => undefined,
    inject: (deps, cb) => {
      if (deps.includes("contextMenus")) return cb({ contextMenus: fakeContextMenus });
      return () => {};
    }
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].target, "session");

  // Schedule full-once on s-ultra via native submenu
  const menuItems = registered[0].resolve({ sessionId: "s-ultra", displayTitle: "Ultra" });
  assert.equal(menuItems.length, 1);
  assert.equal(menuItems[0].children.length, 5);
  const fullOnceAction = menuItems[0].children.find((c) => c.id === "full-once");
  fullOnceAction.run();
  assert.equal(env.snapshot().oneTimeFullSessions.includes("s-ultra"), true);
  const abandoned = sUltra.follow({ maxMessages: 250 });
  await abandoned.return();
  assert.deepEqual([...env.snapshot().oneTimeFullSessions], ["s-ultra"]);

  // Open s-ultra: consumes full-once, stays full on opened AND subsequent readPage
  const sUltraOnce = new env.SessionEventStream("s-ultra");
  const onceFrames = [];
  for await (const f of sUltraOnce.follow({ maxMessages: 250 })) onceFrames.push(f);
  assert.equal(onceFrames[0].page.records[0].event.data.message.content[0].text, bigText);
  assert.equal(env.snapshot().oneTimeFullSessions.includes("s-ultra"), false, "one-time flag must be consumed on open");

  const olderPage = await sUltraOnce.readPage({ maxMessages: 250 }, 5);
  assert.equal(olderPage.records[0].event.data.message.content[0].text, bigText, "readPage on same opened stream must stay full");

  // Next fresh open reverts to ultra
  const sUltraAgain = new env.SessionEventStream("s-ultra");
  const againFrames = [];
  for await (const f of sUltraAgain.follow({ maxMessages: 250 })) againFrames.push(f);
  assert.match(againFrames[0].page.records[0].event.data.message.content[0].text, /^z{1024}\n.*z{3072}$/s);

  // 5. Live entry reflects policy switched mid-stream via menu callback
  const livePolicies = {};
  const liveEnv = setupClient({
    streamGuardEnabled: true,
    adaptiveGuardEnabled: true,
    maxMessages: 100,
    sessionPolicies: {}
  }, {
    follow() {
      return [
        { type: "opened", cursor: 10, page: { records: [makeAssistantMsg("hi", 1)], hasMore: false } },
        { type: "entry", entry: makeToolResult(bigText, 11) }
      ];
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init?.body || "{}");
      if (body.sessionId && body.mode) {
        if (body.mode === "inherit") delete livePolicies[body.sessionId];
        else livePolicies[body.sessionId] = body.mode;
      }
      return { status: 200, json: async () => ({ ok: true, policies: { ...livePolicies } }) };
    }
  });
  const liveRegistered = [];
  const liveNotices = [];
  const disposeLive = liveEnv.loadedExports.apply({
    get: () => undefined,
    inject: (deps, cb) => deps.includes("contextMenus")
      ? cb({ contextMenus: { register: (c) => { liveRegistered.push(c); return () => {}; }, notify: (text, ok) => liveNotices.push({ text, ok }) } })
      : () => {}
  });
  const sLive = new liveEnv.SessionEventStream("s-live");
  const liveIter = sLive.follow({ maxMessages: 100 })[Symbol.asyncIterator]();
  const firstFrame = await liveIter.next();
  assert.equal(firstFrame.value.type, "opened");
  // Switch s-live to ultra mid-stream via native context menu
  const liveMenu = liveRegistered[0].resolve({ sessionId: "s-live", displayTitle: "Live" });
  const setUltra = liveMenu[0].children.find((c) => c.id === "mode-ultra");
  await setUltra.run();
  assert.ok(liveNotices.some((n) => n.ok && n.text.includes("极致流畅")));
  // Next live entry on the same open stream must immediately apply ultra (4096)
  const secondFrame = await liveIter.next();
  assert.equal(secondFrame.value.type, "entry");
  assert.match(secondFrame.value.entry.event.data.message.content[0].text, /^z{1024}\n.*已折叠 15904 字符.*z{3072}$/s);
  disposeLive();

  disposePlugin();
  assert.equal(registered[0]._disposed, true);

  // 6. Legacy host without contextMenus + ForkScope.dispose() compatibility
  let forkDisposed = false;
  const disposeLegacy = env.loadedExports.apply({
    get: () => undefined,
    inject: () => ({ dispose() { forkDisposed = true; } })
  });
  assert.doesNotThrow(() => disposeLegacy());
  assert.equal(forkDisposed, true);
});

test("cached light sessions respect both a low user cap and a smaller host request", async () => {
  const env = setupClient({ streamGuardEnabled: true, adaptiveGuardEnabled: true, maxMessages: 19 }, {
    follow() { return [{ type: "opened", cursor: 1, page: { records: [makeAssistantMsg("ok")] } }]; }
  });
  const stream = new env.SessionEventStream("small");
  for (const maxMessages of [500, 500, 12]) {
    for await (const _ of stream.follow({ maxMessages })) {}
  }
  await stream.readPage({ maxMessages: 500, beforeSeq: 4 }, 7);
  assert.deepEqual(env.requests.map(r => r.req.maxMessages), [19, 19, 12, 19]);
});

test("advice uses the single main view, never the last background open or a stale click", async () => {
  const env = setupClient({ streamGuardEnabled: true, adaptiveGuardEnabled: true }, {
    follow(_req, stream) {
      const record = stream.address.sessionId === "short" ? makeAssistantMsg("ok") : makeToolResult("a".repeat(150000));
      return [{ type: "opened", cursor: 2, page: { records: [record] } }];
    }
  });
  let panel;
  let visible = ["short"];
  const slots = {
    inject(_name, fn) { fn(); },
    register(def, component) { if (def.name === "settings.section") panel = component; }
  };
  const sessions = { list: { getSnapshot() {
    if (visible === null) throw Error("session service unavailable");
    return { byId: Object.fromEntries(["short", "long", "other"].map(id =>
      [id, { id, retainedBy: { mainView: Number(visible.includes(id)) } }])) };
  } } };
  const dispose = env.loadedExports.apply({ get: name => ({ slots, sessions })[name] });
  function action(node) {
    if (node?.type === "button" && node.children.includes("对此会话启用极致流畅")) return node.props.onClick;
    return node?.children?.map(action).find(Boolean);
  }
  for (const id of ["short", "long", "other"]) {
    for await (const _ of new env.SessionEventStream(id).follow({ maxMessages: 500 })) {}
  }
  const writes = () => env.fetchCalls.filter(call => call.url.endsWith("/session-policy")).map(call => JSON.parse(call.init.body));
  for (visible of [["short"], [], null, ["long", "other"]]) assert.equal(action(panel()), undefined);
  visible = ["long"];
  const stale = action(panel());
  assert.equal(typeof stale, "function");
  visible = ["other"];
  stale();
  assert.deepEqual(writes(), []);
  visible = ["long"];
  action(panel())();
  assert.deepEqual(writes(), [{ sessionId: "long", mode: "ultra" }]);
  dispose();
});

test("sessionLoadCache enforces LRU cap of 200 entries in localStorage only", async () => {
  const page = { records: [makeAssistantMsg("ok", 1)], hasMore: false };
  const env = setupClient({ streamGuardEnabled: true, adaptiveGuardEnabled: true }, {
    follow() { return [{ type: "opened", cursor: 1, page }]; }
  });
  for (let i = 0; i < 215; i++) {
    const s = new env.SessionEventStream(`sess-${i}`);
    for await (const _ of s.follow({ maxMessages: 100 })) {}
  }
  const keys = Object.keys(env.snapshot().sessionLoadCache);
  assert.equal(keys.length, 200);
  const rawConfig = JSON.parse(env.localStorage.getItem("dsh.lightGuard.config.v1"));
  assert.equal("sessionLoadCache" in rawConfig, false, "load cache must never leak into config payload");
});
