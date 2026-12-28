import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, utimes, stat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PRESETS, applyPreset, readConfig, resolveDshHome, sanitizeConfig, writeConfig } from "../lib/config-store.js";
import { decodeWorkspaceLabel, readSessionMeta, runFullScan, scanProfileEnvironment, scanSessions, scanStorages } from "../lib/scanner.js";
import { archiveIndexPath, isSafeSegment, listArchive, previewArchive, restoreArchive, runArchive, syncArchiveCache } from "../lib/archiver.js";
import { apply, registerRoutes } from "../lib/index.js";

async function makeTempHome() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-light-guard-test-"));
  await mkdir(path.join(dir, "sessions", "--WS--", "session-old-1"), { recursive: true });
  await mkdir(path.join(dir, "sessions", "--WS--", "session-active-1"), { recursive: true });
  await mkdir(path.join(dir, "storages", "heavy-plugin"), { recursive: true });

  const oldFile = path.join(dir, "sessions", "--WS--", "session-old-1", "session.v4.jsonl.zstd");
  await writeFile(oldFile, "x".repeat(4096));
  const past = new Date(Date.now() - 45 * 86_400_000);
  await utimes(oldFile, past, past);
  await utimes(path.join(dir, "sessions", "--WS--", "session-old-1"), past, past);

  const activeFile = path.join(dir, "sessions", "--WS--", "session-active-1", "session.v4.jsonl.zstd");
  await writeFile(activeFile, "y".repeat(2048));

  await writeFile(path.join(dir, "storages", "heavy-plugin", "a.json"), "{}");
  await mkdir(path.join(dir, "storages", "session_projcache", "sessions"), { recursive: true });
  await writeFile(
    path.join(dir, "storages", "session_projcache", "sessions", "session-old-1.json"),
    JSON.stringify({ version: 7, record: { rows: { title: { val: "旧项目排查对话" } } } })
  );
  return dir;
}

test("config-store: sanitizeConfig clamps invariants and persists atomically", async () => {
  const home = await makeTempHome();
  try {
    const clean = sanitizeConfig({ preset: "heavy", maxMessages: 30, minMessages: 100, expGpuLiteEnabled: true, expStreamCoalesceMs: 9999 });
    assert.equal(clean.maxMessages, 30);
    assert.equal(clean.minMessages, 30, "minMessages must never exceed maxMessages");
    assert.equal(clean.expGpuLiteEnabled, true);
    assert.equal(clean.expUltraLeanEnabled, false);
    assert.equal(Object.hasOwn(clean, "expStreamCoalesceMs"), false, "ignore retired coalescing setting in old profiles");

    const light = applyPreset(clean, "light");
    assert.equal(light.preset, "light");
    assert.equal(light.streamGuardEnabled, false);
    assert.equal(light.expGpuLiteEnabled, true, "switching presets must preserve user experimental flags");

    const saved = await writeConfig(home, light);
    assert.equal(saved.ok, true);
    // Partial write must preserve existing flags
    await writeConfig(home, { maxMessages: 80 });
    const loaded = await readConfig(home);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.value.preset, "light");
    assert.equal(loaded.value.maxMessages, 80);
    assert.equal(loaded.value.expGpuLiteEnabled, true, "partial config write must not wipe existing user settings");
    assert.equal(PRESETS.heavy.streamGuardEnabled, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scanner: read-only scan classifies sessions and storages accurately", async () => {
  const home = await makeTempHome();
  try {
    const sess = await scanSessions(home);
    assert.equal(sess.totalCount, 2);
    assert.equal(sess.buckets.olderThan30d.count, 1);
    assert.equal(sess.buckets.recent7d.count, 1);

    const stor = await scanStorages(home);
    assert.equal(stor.totalDirs, 2);
    assert.ok(stor.dirs.some((d) => d.name === "heavy-plugin"));

    const full = await runFullScan(home);
    assert.equal(full.sessions.totalCount, 2);
    assert.ok(full.durationMs >= 0);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("archiver: path guard, active-session guard, reversible archive and restore", async () => {
  const home = await makeTempHome();
  try {
    // Negative path: traversal rejected
    assert.equal(isSafeSegment("../evil"), false);
    assert.equal(isSafeSegment("a/b"), false);
    assert.equal(isSafeSegment("session-old-1"), true);

    const badMove = await runArchive(home, [{ workspace: "..", sessionId: "session-old-1" }]);
    assert.equal(badMove.movedCount, 0);
    assert.equal(badMove.failed[0].reason, "invalid-segment");

    // Negative path: active session refused even if explicitly requested
    const activeMove = await runArchive(home, [{ workspace: "--WS--", sessionId: "session-active-1" }]);
    assert.equal(activeMove.movedCount, 0);
    assert.equal(activeMove.failed[0].reason, "active-session-guard");

    // Preview matches only old session
    const preview = await previewArchive(home, { minAgeDays: 30 });
    assert.equal(preview.ok, true);
    assert.equal(preview.selectedCount, 1);
    assert.equal(preview.items[0].sessionId, "session-old-1");
    assert.equal(preview.skipped.active, 1);

    // Execute archive with fake official workspaceRegistry (detach on archive, re-attach on restore)
    const wsSessions = ["session-old-1", "session-active-1"];
    const officialArchived = [];
    const fakeWs = {
      id: "ws-main",
      get sessionIds() { return wsSessions; },
      async detachSession(id) { const i = wsSessions.indexOf(id); if (i >= 0) wsSessions.splice(i, 1); },
      async attachSession(id) { if (!wsSessions.includes(id)) wsSessions.push(id); }
    };
    const fakeWsReg = {
      list: () => [fakeWs],
      get: (id) => (id === "ws-main" ? fakeWs : undefined),
      get archivedSessionIds() { return officialArchived; },
      async archiveSession(id) { if (!officialArchived.includes(id)) officialArchived.push(id); },
      async unarchiveSession(id) { const i = officialArchived.indexOf(id); if (i >= 0) officialArchived.splice(i, 1); }
    };

    const archived = await runArchive(home, preview.items, { workspaceRegistry: fakeWsReg });
    assert.equal(archived.ok, true);
    assert.equal(archived.movedCount, 1);
    assert.equal(wsSessions.includes("session-old-1"), false, "session must be detached from sidebar workspace on archive");
    await assert.rejects(() => stat(path.join(home, "sessions", "--WS--", "session-old-1")));
    await assert.rejects(() => stat(path.join(home, "storages", "session_projcache", "sessions", "session-old-1.json")));
    const stArch = await stat(path.join(home, "sessions-archive", "--WS--", "session-old-1"));
    assert.equal(stArch.isDirectory(), true);
    const stProjArch = await stat(path.join(home, "sessions-archive", "_projcache", "session-old-1.json"));
    assert.equal(stProjArch.isFile(), true);

    // Search archive offline by human-readable title
    const listed = await listArchive(home, "旧项目排查");
    assert.equal(listed.matchedCount, 1);
    assert.equal(listed.entries[0].sessionId, "session-old-1");
    assert.equal(listed.entries[0].title, "旧项目排查对话");

    // Restore back to sessions/ + projcache + original workspace
    const restored = await restoreArchive(home, [{ workspace: "--WS--", sessionId: "session-old-1" }], { workspaceRegistry: fakeWsReg });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredCount, 1);
    assert.deepEqual(restored.restored[0], {
      workspace: "--WS--", sessionId: "session-old-1", workspaceStatus: "attached",
      officialArchiveStatus: "not-requested", cacheStatus: "restored"
    });
    assert.equal(wsSessions.includes("session-old-1"), true, "session must be re-attached to original workspace on restore");
    const stBack = await stat(path.join(home, "sessions", "--WS--", "session-old-1"));
    assert.equal(stBack.isDirectory(), true);
    const stProjBack = await stat(path.join(home, "storages", "session_projcache", "sessions", "session-old-1.json"));
    assert.equal(stProjBack.isFile(), true);
    const listedAfter = await listArchive(home, "");
    assert.equal(listedAfter.totalCount, 0);

    // syncArchiveCache should cleanly handle already-synced index
    const syncRes = await syncArchiveCache(home);
    assert.equal(syncRes.ok, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

for (const status of ["missing", "conflict", "unavailable", "failed"]) {
  test("restore: file is readable and cold index cleared when workspace is " + status, async (t) => {
    const home = await makeTempHome();
    t.after(() => rm(home, { recursive: true, force: true }));
    const item = { workspace: "--WS--", sessionId: "session-old-1" };
    const ws = { id: "original", sessionIds: [item.sessionId], detachSession() { this.sessionIds = []; } };
    const registry = {
      list: () => [ws], archivedSessionIds: [item.sessionId],
      unarchiveSession() { this.archivedSessionIds = []; }
    };
    const archived = await runArchive(home, [item], { workspaceRegistry: registry });
    assert.equal(archived.movedCount, 1);
    assert.equal(archived.moved[0].originWorkspaceId, "original");
    const calls = [];
    const target = {
      list: () => [], pinnedSessionIds: [],
      get(id) {
        calls.push(["get", id]);
        if (status === "missing") return undefined;
        return { attachSession(sid) {
          calls.push(["attach", sid]);
          throw Object.assign(new Error("private host details"), {
            code: status === "conflict" ? "WORKSPACE_SESSION_OWNED" : "EIO"
          });
        } };
      },
      archiveSession(sid) { calls.push(["archive", sid]); }
    };
    const options = status === "unavailable" ? {} : { workspaceRegistry: target };
    const result = await restoreArchive(home, [item], options);
    assert.deepEqual(calls, status === "unavailable" ? [] : status === "missing"
      ? [["get", "original"], ["archive", item.sessionId]]
      : [["get", "original"], ["attach", item.sessionId]]);
    assert.deepEqual(result, {
      ok: true, restoredCount: 1, failedCount: 0, failed: [],
      restored: [{ ...item, workspaceStatus: status, cacheStatus: "restored",
        officialArchiveStatus: status === "missing" ? "restored" : status === "unavailable" ? "unavailable" : "skipped" }]
    });
    assert.equal(await readFile(path.join(home, "sessions", item.workspace, item.sessionId, "session.v4.jsonl.zstd"), "utf8"), "x".repeat(4096));
    assert.equal((await listArchive(home)).totalCount, 0);
    const again = await restoreArchive(home, [item], options);
    assert.equal(again.restoredCount, 0);
    assert.deepEqual(again.failed, [{ ...item, reason: "archive-not-found" }]);
  });
}

test("restore: preserve another workspace's session even without a usable original workspace", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const entries = [
    { workspace: "--WS--", sessionId: "lost", originWorkspaceId: "gone", wasOfficialArchived: true },
    { workspace: "--WS--", sessionId: "legacy", wasOfficialArchived: true }
  ];
  for (const item of entries) {
    await mkdir(path.join(home, "sessions-archive", item.workspace, item.sessionId), { recursive: true });
  }
  await mkdir(path.dirname(archiveIndexPath(home)), { recursive: true });
  await writeFile(archiveIndexPath(home), JSON.stringify({ version: 1, entries }));
  const calls = [];
  const other = { id: "other", sessionIds: [] };
  const registry = {
    list: () => [other], resolveBySession: id => { calls.push(id); return other; },
    get() { calls.push("get"); }, pinnedSessionIds: [],
    archiveSession() { calls.push("archive"); }
  };
  const result = await restoreArchive(home, entries, { workspaceRegistry: registry });
  assert.deepEqual(calls, ["lost", "legacy"]);
  assert.deepEqual(result.restored, entries.map(({ workspace, sessionId }) => ({
    workspace, sessionId, workspaceStatus: "conflict", officialArchiveStatus: "skipped", cacheStatus: "not-required"
  })));
});

for (const project of ["--OTHER--", ".backup"]) {
  test(`restore: duplicate live id in ${project} preserves both logs, cache and cold index`, async (t) => {
    const home = await makeTempHome();
    t.after(() => rm(home, { recursive: true, force: true }));
    const item = { workspace: "--WS--", sessionId: "session-old-1" };
    assert.equal((await runArchive(home, [item])).movedCount, 1);
    const other = path.join(home, "sessions", project, item.sessionId);
    await mkdir(other, { recursive: true });
    const log = "session.v4.jsonl.zstd";
    await writeFile(path.join(other, log), "live");
    const index = await readFile(archiveIndexPath(home));
    let calls = 0;
    const result = await restoreArchive(home, [item], { workspaceRegistry: { list() { calls++; return []; } } });
    assert.deepEqual(result, { ok: true, restoredCount: 0, restored: [], failedCount: 1,
      failed: [{ ...item, reason: "session-already-live" }] });
    assert.equal(calls, 0);
    assert.deepEqual(await readFile(archiveIndexPath(home)), index);
    assert.equal(await readFile(path.join(other, log), "utf8"), "live");
    assert.equal(await readFile(path.join(home, "sessions-archive", item.workspace, item.sessionId, log), "utf8"), "x".repeat(4096));
    assert.ok((await stat(path.join(home, "sessions-archive", "_projcache", item.sessionId + ".json"))).isFile());
    await assert.rejects(stat(path.join(home, "sessions", item.workspace, item.sessionId)), { code: "ENOENT" });
  });
}

test("archive rollback: never rearchive a session pinned during detach", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const item = { workspace: "--WS--", sessionId: "session-old-1" };
  const calls = [];
  const ws = {
    id: "original", sessionIds: [item.sessionId],
    detachSession(id) { calls.push("detach"); this.sessionIds = []; registry.pinnedSessionIds.push(id); },
    attachSession(id) { calls.push("attach"); this.sessionIds.push(id); }
  };
  const registry = {
    list: () => [ws], get: () => ws, pinnedSessionIds: [], archivedSessionIds: [item.sessionId],
    unarchiveSession() { calls.push("unarchive"); this.archivedSessionIds = []; },
    archiveSession() { calls.push("archive"); this.pinnedSessionIds = []; }
  };
  const result = await runArchive(home, [item], { workspaceRegistry: registry });
  assert.deepEqual(result.failed, [{ ...item, reason: "registry-restore-failed" }]);
  assert.deepEqual(calls, ["detach", "unarchive", "attach"]);
  assert.deepEqual(registry.pinnedSessionIds, [item.sessionId]);
  assert.deepEqual(ws.sessionIds, [item.sessionId]);
  assert.equal(await readFile(path.join(home, "sessions", item.workspace, item.sessionId, "session.v4.jsonl.zstd"), "utf8"), "x".repeat(4096));
});

test("archive: appending to an existing log invalidates a preview even with an old directory timestamp", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { items } = await previewArchive(home);
  const [{ workspace, sessionId, mtimeMs }] = items;
  const dir = path.join(home, "sessions", workspace, sessionId);
  const file = path.join(dir, "session.v4.jsonl.zstd");
  const old = new Date(mtimeMs);
  await writeFile(file, "new data", { flag: "a" });
  await utimes(dir, old, old);
  let detaches = 0;
  const registry = { list: () => [{ sessionIds: [sessionId], detachSession() { detaches++; } }] };
  const active = await runArchive(home, items, { workspaceRegistry: registry });
  assert.equal(active.movedCount, 0);
  assert.deepEqual(active.failed, [{ workspace, sessionId, reason: "active-session-guard" }]);
  await utimes(file, old, old);
  const stale = await runArchive(home, items, { workspaceRegistry: registry });
  assert.equal(stale.movedCount, 0);
  assert.deepEqual(stale.failed, [{ workspace, sessionId, reason: "preview-stale" }]);
  assert.equal(detaches, 0);
  assert.equal((await listArchive(home)).totalCount, 0);
  assert.equal((await stat(file)).size, 4104);
});

test("archive: a write during workspace detach cancels the move and restores membership", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { items } = await previewArchive(home);
  const [{ workspace, sessionId }] = items;
  const file = path.join(home, "sessions", workspace, sessionId, "session.v4.jsonl.zstd");
  const ws = {
    id: "project", sessionIds: [sessionId],
    async detachSession() { this.sessionIds = []; await writeFile(file, "live", { flag: "a" }); },
    async attachSession(id) { this.sessionIds.push(id); }
  };
  const registry = { list: () => [ws], get: (id) => id === ws.id ? ws : null };
  const result = await runArchive(home, items, { workspaceRegistry: registry });
  assert.equal(result.movedCount, 0);
  assert.deepEqual(result.failed, [{ workspace, sessionId, reason: "active-session-guard" }]);
  assert.deepEqual(ws.sessionIds, [sessionId]);
  assert.equal((await stat(file)).size, 4100);
});

test("archive list: paging across 260 matches includes every entry once, newest first", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const entries = Array.from({ length: 260 }, (_, n) => ({
    workspace: "ws", sessionId: "s" + n, title: n % 2 ? "odd" : "even", bytes: 50
  }));
  await mkdir(path.dirname(archiveIndexPath(home)), { recursive: true });
  await writeFile(archiveIndexPath(home), JSON.stringify({ version: 1, entries }));
  const ids = [];
  for (let page = 1; page <= 6; page++) {
    const result = await listArchive(home, "", page);
    assert.equal(result.page, page);
    assert.equal(result.pageCount, 6);
    assert.equal(result.entries.length, page === 6 ? 10 : 50);
    ids.push(...result.entries.map(e => e.sessionId));
  }
  assert.deepEqual(ids, entries.map(e => e.sessionId).reverse());
  const routes = new Map();
  const dispose = registerRoutes({ fetch: { register(def) { routes.set(def.path, def); } } }, () => home);
  t.after(dispose);
  const route = routes.get("/api/dsh-light-guard/archive/list");
  const result = await (await route.fetch(new Request("http://localhost/api/dsh-light-guard/archive/list?q=odd&page=99"))).json();
  assert.equal(result.page, 3);
  assert.equal(result.matchedCount, 130);
  assert.equal(result.entries.length, 30);
  assert.equal(result.entries.at(-1).sessionId, "s1");
  assert.equal((await listArchive(home, "missing", -1)).page, 1);
});

test("archive routes serialize run, sync and restore across tabs without blocking reads", async (t) => {
  const home = await makeTempHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const { items } = await previewArchive(home);
  const { workspace, sessionId } = items[0];
  const calls = [];
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const ws = {
    id: "w", sessionIds: [sessionId],
    async detachSession() { this.sessionIds = []; entered(); await resume; },
    async attachSession(id) { this.sessionIds.push(id); }
  };
  const routes = new Map();
  const dispose = registerRoutes({ fetch: { register(def) { routes.set(def.path, def); } } },
    () => home, () => ({ list: () => [ws], get: () => ws }));
  t.after(dispose);
  async function send(action) {
    const url = "/api/dsh-light-guard/archive/" + action;
    const request = new Request("http://localhost" + url, action === "list" ? {} : { method: "POST", body: JSON.stringify({ items }) });
    const res = await routes.get(url).fetch(request);
    calls.push(action);
    return res.json();
  }
  const move = send("run");
  await started;
  const sync = send("sync-cache");
  const restore = send("restore");
  const read = await send("list");
  release();
  assert.equal(read.totalCount, 0);
  assert.equal((await move).movedCount, 1);
  assert.equal((await sync).ok, true);
  assert.equal((await restore).restoredCount, 1);
  assert.deepEqual(calls, ["list", "run", "sync-cache", "restore"]);
  assert.equal((await listArchive(home)).totalCount, 0);
  assert.equal((await stat(path.join(home, "sessions", workspace, sessionId))).isDirectory(), true);
});

test("host routes: registerRoutes binds and disposes all 12 endpoints cleanly", async () => {
  const home = await makeTempHome();
  try {
    const routes = new Map();
    const fakeConn = {
      fetch: {
        register(def) {
          routes.set(def.path, def);
          return () => routes.delete(def.path);
        }
      }
    };
    const dispose = registerRoutes(fakeConn, () => home);
    assert.equal(routes.size, 12);

    const cfgRoute = routes.get("/api/dsh-light-guard/config");
    const r1 = await cfgRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/config", { method: "GET" }));
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.value.preset, "heavy");

    const scanRoute = routes.get("/api/dsh-light-guard/scan");
    const r2 = await scanRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/scan", { method: "GET" }));
    const j2 = await r2.json();
    assert.equal(j2.ok, true);
    assert.equal(j2.report.sessions.totalCount, 2);
    assert.equal(typeof j2.report.hostMemory.rssMB, "number");
    assert.ok(j2.report.hostMemory.rssMB > 0);
    assert.equal(typeof j2.report.hostMemory.heapUsedMB, "number");
    assert.equal(typeof j2.report.hostMemory.uptimeHours, "number");

    // Negative path: open-folder rejects path traversal outside $DSH_HOME
    const openRoute = routes.get("/api/dsh-light-guard/open-folder");
    const badOpen = await openRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/open-folder", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ relPath: "../../Windows", dryRun: true })
    }));
    assert.equal(badOpen.status, 400);
    const okOpen = await openRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/open-folder", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ relPath: "storages/heavy-plugin", dryRun: true })
    }));
    assert.equal(okOpen.status, 200);

    // Snapshot recorder
    const snapRoute = routes.get("/api/dsh-light-guard/snapshot");
    const rSnap = await snapRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/snapshot", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "基线快照", domNodes: 1200, longTasks: 2, maxLtMs: 120 })
    }));
    const jSnap = await rSnap.json();
    assert.equal(jSnap.ok, true);
    assert.equal(jSnap.snapshots.length, 1);
    assert.equal(jSnap.snapshots[0].label, "基线快照");

    // Experimental hot-reload endpoint
    const reloadRoute = routes.get("/api/dsh-light-guard/reload");
    const rReload = await reloadRoute.fetch(new Request("http://127.0.0.1/api/dsh-light-guard/reload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    }));
    const jReload = await rReload.json();
    assert.equal(jReload.ok, true);
    assert.equal(jReload.reloadCount, 1);
    assert.ok(typeof jReload.hostVersion === "string" && jReload.hostVersion.length > 0);

    dispose();
    assert.equal(routes.size, 0, "all registered routes must be cleaned up on dispose");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("client bundle: parses as classic script and guards duplicate registration", async () => {
  const clientSrc = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  // 1. Must parse cleanly as a classic browser script (catches stray TS annotations / syntax bugs)
  const fn = new Function("window", clientSrc);

  // 2. Calling twice against a loader that throws on duplicate registration must NOT throw
  const seen = new Set();
  const fakeWindow = {
    __ModuleLoader__: {
      load(entry) {
        if (seen.has(entry.id)) {
          throw new Error(`client-modules: duplicate factory registration for "${entry.id}" (bundle executed twice without invalidate?)`);
        }
        seen.add(entry.id);
      }
    }
  };
  fn(fakeWindow);
  assert.equal(seen.has("dsh-light-guard"), true);
  assert.doesNotThrow(() => fn(fakeWindow));
});

test("resolveDshHome: env, baseDir, ~/.dsh fallback, and empty-home guards", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "dsh-home-fallback-"));
  try {
    // 1. Explicit DSH_HOME env wins
    const customEnv = path.join(tmpRoot, "env-dsh");
    assert.equal(resolveDshHome({ DSH_HOME: customEnv }, { homedir: tmpRoot }), path.resolve(customEnv));

    // 2. Host baseDir under <DSH_HOME>/profiles/desktop infers <DSH_HOME>
    const customInstall = path.join(tmpRoot, "custom-dsh");
    const profileDir = path.join(customInstall, "profiles", "desktop");
    await mkdir(profileDir, { recursive: true });
    assert.equal(resolveDshHome({}, { baseDir: profileDir, homedir: tmpRoot }), path.resolve(customInstall));

    // 3. Negative path: non-existent ~/.dsh returns empty string
    const emptyUser = path.join(tmpRoot, "no-dsh-user");
    await mkdir(emptyUser, { recursive: true });
    assert.equal(resolveDshHome({}, { homedir: emptyUser }), "");

    // 4. Default ~/.dsh fallback when directory exists (macOS Dock/Finder launch)
    const macUser = path.join(tmpRoot, "mac-user");
    const defaultDsh = path.join(macUser, ".dsh");
    await mkdir(path.join(defaultDsh, "profiles"), { recursive: true });
    assert.equal(resolveDshHome({}, { homedir: macUser }), defaultDsh);

    // 5. Direct-call empty/relative home guards in scanner & archiver
    const sRes = await scanSessions("");
    assert.equal(sRes.totalCount, 0);
    const stRes = await scanStorages("relative/path");
    assert.equal(stRes.totalFiles, 0);
    const pRes = await previewArchive("");
    assert.equal(pRes.ok, false);
    assert.equal(pRes.reason, "home-unavailable");
    const lRes = await listArchive("");
    assert.equal(lRes.ok, false);
    assert.equal(lRes.reason, "home-unavailable");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("apply(ctx): registers all 12 routes under strict Cordis Proxy without throwing on un-injected baseDir", async () => {
  const routes = new Map();
  const fakeConnection = {
    fetch: {
      register(def) {
        routes.set(def.path, def);
        return () => routes.delete(def.path);
      }
    }
  };
  const warnings = [];
  const strictProxy = (allowedKeys, backing) => new Proxy(backing, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && !allowedKeys.has(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(target, prop, receiver);
    }
  });

  const baseCtx = {
    get(serviceName) {
      if (serviceName === "logger") return { warn: (...a) => warnings.push(a.join(" ")) };
      return undefined;
    },
    inject(deps, cb) {
      const scopeBacking = { connection: fakeConnection };
      const scope = strictProxy(new Set(deps), scopeBacking);
      cb(scope);
    }
  };
  const ctx = strictProxy(new Set(["inject", "get"]), baseCtx);

  assert.doesNotThrow(() => apply(ctx));
  assert.equal(warnings.length, 0, `unexpected warnings: ${warnings.join("; ")}`);
  assert.equal(routes.size, 12, "all 12 host routes must register under strict Cordis Proxy");
});

test("manifest: package.json supports DSH 0.3.x / 0.4.x, Cordis 4.2.x / 4.3.x, and matches client VERSION", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const clientSrc = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

  assert.match(pkg.engines?.dsh || "", /0\.3\.0-alpha\.1/, "engines.dsh must cover 0.3.0 pre-releases");
  assert.match(pkg.engines?.dsh || "", /<0\.4\.0-0/, "engines.dsh must preserve 0.3.x range");
  assert.match(pkg.engines?.dsh || "", /0\.4\.0-alpha\.1/, "engines.dsh must cover 0.4.0 pre-releases");
  assert.match(pkg.engines?.dsh || "", /<0\.5\.0-0/, "engines.dsh upper bound must allow 0.4.x");
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/cordis"], "^4.0.0", "cordis peerDependency must cover 4.0.x, 4.2.x, and 4.3.x");

  const verMatch = clientSrc.match(/var\s+VERSION\s*=\s*"([^"]+)"/);
  assert.ok(verMatch, "client.js must declare var VERSION");
  assert.equal(verMatch[1], pkg.version, "client.js VERSION must match package.json version");
  assert.match(clientSrc, /\[data-chat-turn\]:not\(\[hidden\]\)/, "client.js must target DSH 0.3.x [data-chat-turn] nodes for CSS offscreen rendering");
  assert.match(clientSrc, /\[data-step-process\]:not\(\[hidden\]\)/, "client.js must target DSH 0.3.x [data-step-process] nodes");
  assert.match(clientSrc, /role:\s*"progressbar"/, "client.js must render progressbar during long operations");
});

test("scanProfileEnvironment: detects heavy bundles, SQLite session store, and guards invalid paths", async () => {
  const emptyRes = await scanProfileEnvironment("");
  assert.equal(emptyRes.totalBundles, 0);
  assert.equal(emptyRes.sqliteSessionStoreDetected, false);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "dsh-env-scan-"));
  try {
    await mkdir(path.join(tmpRoot, "profiles", "desktop"), { recursive: true });
    await mkdir(path.join(tmpRoot, "sessions"), { recursive: true });
    await writeFile(
      path.join(tmpRoot, "profiles", "desktop", "package.json"),
      JSON.stringify({
        dsh: {
          profile: {
            bundles: [
              "@deepseek-ai/dsh-base",
              "@deepseek-ai/dsh-cua-bundle",
              "billion-context",
              "@deepseek-ai/dsh-session-persistence-sqlite"
            ]
          }
        }
      })
    );
    await writeFile(path.join(tmpRoot, "sessions", "sessions.sqlite"), "placeholder");

    const env = await scanProfileEnvironment(tmpRoot);
    assert.equal(env.profileName, "desktop");
    assert.equal(env.totalBundles, 4);
    assert.equal(env.heavyBundles.length, 2);
    assert.equal(env.sqliteSessionStoreDetected, true);
    assert.ok(env.sqliteSignals.length >= 2);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("archiver #4 & #5: supports ~-encoded workspace segments, decodes labels, filters subagents, and returns failedSummary", async () => {
  // 1. Segment codec & safety boundaries
  assert.equal(isSafeSegment("--D-DeepSeek~0020Works--"), true);
  assert.equal(isSafeSegment("--D-DeepSeek~0020Works-chat~4F1A~8BDD~5BFC~5165--"), true);
  assert.equal(isSafeSegment("../escape~0020"), false);
  assert.equal(isSafeSegment("a/b~0020"), false);
  assert.equal(isSafeSegment("a\\b~0020"), false);
  assert.equal(isSafeSegment("C:drive"), false);
  assert.equal(isSafeSegment("."), false);
  assert.equal(isSafeSegment(".."), false);
  assert.equal(decodeWorkspaceLabel("--D-DeepSeek~0020Works-chat~4F1A~8BDD~5BFC~5165--"), "D-DeepSeek Works-chat会话导入");
  assert.equal(decodeWorkspaceLabel("--ignored--", "D:\\DeepSeek Works"), "D:\\DeepSeek Works");

  // 2. End-to-end preflight + subagent filter + ~ workspace archive & restore + failedSummary
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "dsh-tilde-subagent-"));
  try {
    const ws = "--D-DeepSeek~0020Works-chat~4F1A~8BDD~5BFC~5165--";
    const mainDir = path.join(tmpRoot, "sessions", ws, "sess-main-1");
    const subDir = path.join(tmpRoot, "sessions", ws, "sess-sub-1");
    const cacheDir = path.join(tmpRoot, "storages", "session_projcache", "sessions");
    await mkdir(mainDir, { recursive: true });
    await mkdir(subDir, { recursive: true });
    await mkdir(cacheDir, { recursive: true });

    const past = new Date(Date.now() - 40 * 86_400_000);
    for (const [dir, id] of [[mainDir, "sess-main-1"], [subDir, "sess-sub-1"]]) {
      const f = path.join(dir, "session.v4.jsonl.zstd");
      await writeFile(f, "z".repeat(4096));
      await utimes(f, past, past);
      await utimes(dir, past, past);
    }

    await writeFile(
      path.join(cacheDir, "sess-main-1.json"),
      JSON.stringify({ record: { rows: { title: { val: "普通主会话" }, workingDirectory: { val: "D:\\DeepSeek Works\\chat会话导入" } } } })
    );
    await writeFile(
      path.join(cacheDir, "sess-sub-1.json"),
      JSON.stringify({ record: { rows: { subagent: { val: { identity: { mode: "continuable", label: "子代理巡检" } } } } } })
    );

    const metaMain = await readSessionMeta(tmpRoot, "sess-main-1");
    assert.equal(metaMain.isSubagent, false);
    assert.equal(metaMain.title, "普通主会话");
    const metaSub = await readSessionMeta(tmpRoot, "sess-sub-1");
    assert.equal(metaSub.isSubagent, true);
    assert.equal(metaSub.title, "子代理巡检");

    // Default preview excludes subagents and records skipped.subagent
    const prevDefault = await previewArchive(tmpRoot, { minAgeDays: 30, minSizeMB: 0 });
    assert.equal(prevDefault.ok, true);
    assert.equal(prevDefault.selectedCount, 1);
    assert.equal(prevDefault.items[0].sessionId, "sess-main-1");
    assert.equal(prevDefault.items[0].workspaceLabel, "D:\\DeepSeek Works\\chat会话导入");
    assert.equal(prevDefault.skipped.subagent, 1);

    // includeSubagents: true includes both and marks isSubagent accurately
    const prevWithSub = await previewArchive(tmpRoot, { minAgeDays: 30, minSizeMB: 0, includeSubagents: true });
    assert.equal(prevWithSub.selectedCount, 2);
    const subItem = prevWithSub.items.find((x) => x.sessionId === "sess-sub-1");
    assert.equal(subItem.isSubagent, true);

    // runArchive succeeds on ~ workspace and aggregates failedSummary for invalid/missing items
    const runRes = await runArchive(tmpRoot, [
      { workspace: ws, sessionId: "sess-main-1" },
      { workspace: "../bad", sessionId: "evil" }
    ]);
    assert.equal(runRes.ok, true);
    assert.equal(runRes.movedCount, 1);
    assert.equal(runRes.failedCount, 1);
    assert.deepEqual(runRes.failedSummary, [{ reason: "invalid-segment", count: 1 }]);

    // Restore works cleanly on ~ workspace
    const restRes = await restoreArchive(tmpRoot, [{ workspace: ws, sessionId: "sess-main-1" }]);
    assert.equal(restRes.ok, true);
    assert.equal(restRes.restoredCount, 1);
    assert.equal(restRes.restored[0].workspaceStatus, "unassigned");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("client #6: cold archive, restore, and sync-cache trigger ctx.sessions.refresh() with fallback hint", async () => {
  const clientSrc = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

  function mountClient({ sessionsSvc, previewItems, delayedPreview, restoreItem }) {
    const states = [];
    let cursor = 0;
    const effects = [];
    const fakeReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity) };
      },
      useState(init) {
        const idx = cursor++;
        if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
        const setter = (val) => {
          states[idx] = typeof val === "function" ? val(states[idx]) : val;
        };
        return [states[idx], setter];
      },
      useEffect(fn) {
        effects.push(fn);
      }
    };

    const fetchCalls = [];
    const fakeFetch = async (url, opts = {}) => {
      fetchCalls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      const respond = (obj) => ({ json: async () => obj });
      if (url.endsWith("/config")) return respond({ ok: true, value: { archiveMinAgeDays: 30, archiveMinSizeMB: 0 }, hostVersion: "0.10.1", diskVersion: "0.10.1" });
      if (url.endsWith("/scan")) return respond({ ok: true, report: { durationMs: 1, warnings: [], sessions: { totalCount: 1, totalMB: 1, buckets: { olderThan30d: { count: 0, mb: 0 } } }, storages: { totalFiles: 0, totalMB: 0, dirs: [] } } });
      if (url.includes("/archive/list")) return respond({ ok: true, totalCount: 1, matchedCount: 1, totalMB: 1.5, entries: [{ workspace: "ws1", sessionId: "sess-archived-1", title: "旧会话", mb: 1.5 }] });
      if (url.endsWith("/archive/preview")) {
        if (delayedPreview) return respond(await delayedPreview(JSON.parse(opts.body).includeSubagents));
        const items = previewItems ?? [{ workspace: "ws1", workspaceLabel: "ws1", sessionId: "sess-old-1", title: "待归档会话", isSubagent: false, ageDays: 45, mb: 2.1 }];
        return respond({ ok: true, selectedCount: items.length, items, skipped: { subagent: 0, active: 0 } });
      }
      if (url.endsWith("/archive/run")) return respond({ ok: true, movedCount: 1, failedCount: 0, failedSummary: [] });
      if (url.endsWith("/archive/restore")) return respond({ ok: true, restoredCount: 1, failed: [], restored: restoreItem ? [restoreItem] : undefined });
      if (url.endsWith("/archive/sync-cache")) return respond({ ok: true, detachedFromSidebar: 1, removedFromOfficialArchive: 0, movedCount: 0 });
      return respond({ ok: false });
    };

    let RegisteredPanel = null;
    const fakeSlots = {
      inject(_name, cb) { cb(); },
      register(_meta, comp) { RegisteredPanel = comp; return () => {}; }
    };
    const fakeCtx = {
      get(name, _optional) {
        if (name === "slots") return fakeSlots;
        if (name === "sessions") return sessionsSvc;
        return undefined;
      }
    };

    let factoryFn = null;
    const fakeWindow = {
      location: { protocol: "http:" },
      __ModuleLoader__: {
        load(entry) { factoryFn = entry.factory; }
      }
    };

    const runner = new Function("window", "fetch", clientSrc);
    runner(fakeWindow, fakeFetch);
    const mod = factoryFn((id) => {
      if (id === "react") return fakeReact;
      throw new Error("missing optional module " + id);
    });
    mod.apply(fakeCtx);
    assert.equal(typeof RegisteredPanel, "function");

    const render = () => {
      cursor = 0;
      return RegisteredPanel();
    };
    const flush = () => new Promise((r) => setTimeout(r, 10));
    const textOf = (node) => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(textOf).join("");
      if (typeof node === "object") return textOf(node.children);
      return "";
    };
    const findButtons = (node, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) { node.forEach((n) => findButtons(n, out)); return out; }
      if (node.type === "button") out.push(node);
      if (node.children) findButtons(node.children, out);
      return out;
    };
    const clickButton = async (labelPrefix) => {
      const tree = render();
      const btn = findButtons(tree).find((b) => textOf(b).includes(labelPrefix));
      assert.ok(btn, `button containing "${labelPrefix}" not found`);
      btn.props.onClick();
      await flush();
    };

    // Mount and run initial effects
    render();
    effects.forEach((fn) => fn());
    const toggleSubagents = (checked) => {
      function find(node) {
        if (node?.type === "label" && textOf(node).includes("包含子代理会话")) return node.children[0];
        return node?.children?.map(find).find(Boolean);
      }
      find(render()).props.onChange({ target: { checked } });
    };
    return { render, flush, clickButton, textOf, fetchCalls, toggleSubagents };
  }

  // 1. Positive path: sessions.refresh() is called after archive/run, archive/restore, and archive/sync-cache
  let refreshCount = 0;
  const ui = mountClient({
    sessionsSvc: { refresh: async () => { refreshCount += 1; } }
  });
  await ui.flush();
  assert.equal(ui.fetchCalls.filter(call => call.url.includes("/archive/list")).length, 0);
  await ui.clickButton("冷归档库");
  assert.equal(ui.fetchCalls.filter(call => call.url.includes("/archive/list")).length, 1);
  await ui.clickButton("预览归档清单");
  await ui.clickButton("确认归档已选");
  assert.equal(refreshCount, 1, "archive/run must trigger sessions.refresh()");

  await ui.clickButton("还原");
  assert.equal(refreshCount, 2, "archive/restore must trigger sessions.refresh()");

  await ui.clickButton("归位侧栏幽灵缓存");
  assert.equal(refreshCount, 3, "archive/sync-cache must trigger sessions.refresh()");

  // 2. Negative path: when sessions service is unavailable or refresh rejects, never throws and shows soft-reload hint
  const uiFallback = mountClient({
    sessionsSvc: { refresh: async () => { throw new Error("refresh-unsupported"); } }
  });
  await uiFallback.flush();
  await uiFallback.clickButton("冷归档库");
  await uiFallback.clickButton("还原");
  const msgText = uiFallback.textOf(uiFallback.render());
  assert.ok(msgText.includes("软刷新前端界面"), "fallback receipt must guide user to soft-reload when sessions.refresh() fails");
  assert.ok(msgText.includes("未能确认原工作区归属"), "older hosts do not confirm attachment");

  for (const [restoreItem, expected, absent] of [
    [{ workspaceStatus: "attached" }, "已回到原工作区。", "未分组"],
    [{ workspaceStatus: "attached", officialArchiveStatus: "pinned" }, "保留了会话置顶，未重新归档。", "未分组"],
    [{ workspaceStatus: "missing" }, "原工作区已不存在。请刷新侧栏后在「未分组」中查找。", "已回到原工作区"],
    [{ workspaceStatus: "conflict" }, "此会话已属于其他工作区，请在所属工作区查找。", "未分组"],
    [{ workspaceStatus: "failed" }, "未能确认原工作区归属。请刷新侧栏后在「未分组」中查找。", "已回到原工作区"],
    [{ workspaceStatus: "unavailable" }, "DSH 工作区服务不可用。请刷新侧栏后在「未分组」中查找。", "已回到原工作区"],
    [{ workspaceStatus: "missing", officialArchiveStatus: "restored" }, "请在 DSH 官方归档中查看。", "未分组"],
    [{ workspaceStatus: "attached", cacheStatus: "not-restored" }, "未还原归档中的元数据缓存。", "已成对还原"]
  ]) {
    const panel = mountClient({ sessionsSvc: { refresh: async () => {} }, restoreItem });
    await panel.flush();
    await panel.clickButton("冷归档库");
    await panel.clickButton("还原");
    const receipt = panel.textOf(panel.render());
    assert.ok(receipt.includes("会话「旧会话」的文件已还原。"));
    assert.ok(receipt.includes(expected), expected);
    assert.equal(receipt.includes(absent), false);
  }

  const many = Array.from({ length: 260 }, (_, i) => ({
    workspace: "ws", sessionId: "id-" + i, title: "Item-" + i, ageDays: 60, mb: 1,
    isSubagent: i === 3, bytes: 1048576, mtimeMs: 10000
  }));
  const paged = mountClient({ previewItems: many });
  await paged.flush();
  await paged.clickButton("冷归档库");
  await paged.clickButton("预览归档清单");
  const visible = () => paged.textOf(paged.render());
  assert.match(visible(), /已选 49 \/ 共 260 条（本页 49，其他页 0）/);
  assert.doesNotMatch(visible(), /Item-259/);
  await paged.clickButton("全选所有页");
  assert.match(visible(), /本页 50，其他页 210/);
  await paged.clickButton("取消全选");
  for (let i = 0; i < 5; i++) await paged.clickButton("下一页");
  assert.match(visible(), /Item-259/);
  await paged.clickButton("全选本页");
  await paged.clickButton("上一页");
  assert.match(visible(), /本页 0，其他页 10/);
  await paged.clickButton("确认归档已选");
  const sent = paged.fetchCalls.find(c => c.url.endsWith("/archive/run")).body.items;
  assert.deepEqual(sent, many.slice(250).map(({ workspace, sessionId, mtimeMs, bytes }) => ({ workspace, sessionId, mtimeMs, bytes })));

  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const race = mountClient({ delayedPreview: include => include ? pending :
    { ok: true, items: [many[0]], selectedCount: 1 } });
  await race.flush();
  await race.clickButton("冷归档库");
  race.toggleSubagents(true);
  race.toggleSubagents(false);
  await race.flush();
  release({ ok: true, items: [many[0], many[3]], selectedCount: 2 });
  await race.flush();
  assert.match(race.textOf(race.render()), /已选 1 \/ 共 1 条/);
  assert.doesNotMatch(race.textOf(race.render()), /Item-3/);
});
