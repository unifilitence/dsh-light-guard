import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRoutes } from "../lib/index.js";
import { isSafeSegment, previewArchive, runArchive, restoreArchive, syncArchiveCache } from "../lib/archiver.js";
import { configFilePath, writeConfig } from "../lib/config-store.js";
import { scanSessions, storageBlock } from "../lib/scanner.js";

const item = { workspace: "project", sessionId: "test~0020id" };
const rule = { kind: "session", id: item.sessionId, enabled: true };
const group = { kind: "workspace", id: item.workspace, enabled: true };
const old = new Date(Date.now() - 45 * 86400000);

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "guard-protection-"));
  const dir = join(home, "sessions", item.workspace, item.sessionId);
  const file = join(dir, "session.jsonl");
  await mkdir(dir, { recursive: true });
  await writeFile(file, "original");
  await utimes(file, old, old);
  await utimes(dir, old, old);
  const registry = { pinnedSessionIds: [] };
  const routes = new Map();
  registerRoutes({ fetch: { register(def) { routes.set(def.path, def); } } },
    () => home, () => registry, undefined, async () => []);
  async function request(name, data) {
    const path = "/api/dsh-light-guard/" + name;
    const req = new Request("http://localhost" + path, data === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
    });
    const res = await routes.get(path).fetch(req);
    return res.json();
  }
  const archive = (name, data) => request("archive/" + name, data);
  return { home, file, registry, request, archive };
}

test("SQLite and cold segments are never session candidates, including stale previews", async () => {
  const { home, file } = await fixture();
  const preview = await previewArchive(home);
  assert.equal(preview.selectedCount, 1);
  const segments = join(home, "sessions", ".segments");
  const cold = join(segments, "sessions.sqlite.cold");
  await mkdir(cold, { recursive: true });
  await writeFile(join(segments, "sessions.sqlite"), "db");
  await writeFile(join(cold, "cold.zst"), "archive");
  assert.deepEqual((await scanSessions(home)).items.map(it => it.sessionId), [item.sessionId]);
  for (const name of [".segments", ".SEGMENTS", "sessions.sqlite.cold", "sessions.sqlite-wal", "id."]) {
    assert.equal(isSafeSegment(name), false);
  }
  for (const result of [
    await previewArchive(home), await runArchive(home, preview.items),
    await restoreArchive(home, [item]), await syncArchiveCache(home)
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.reason, "sqlite-store");
  }
  assert.equal(await readFile(file, "utf8"), "original");
  assert.equal(await readFile(join(cold, "cold.zst"), "utf8"), "archive");
  const second = await fixture();
  await mkdir(join(second.home, "sessions-archive", ".segments"), { recursive: true });
  assert.equal(await storageBlock(second.home), "sqlite-store");
});

test("protection survives concurrent changes, stale settings, presets and unpinning", async () => {
  const { archive, registry, request, file } = await fixture();
  const preview = await archive("preview", {});
  assert.equal(preview.selectedCount, 1);
  const stale = (await request("config")).value;
  const edits = await Promise.all([archive("protection", rule), archive("protection", group),
    request("config", { value: stale }), request("config", { applyPreset: "light" })]);
  assert.deepEqual(edits.map(r => r.ok), [true, true, true, true]);
  assert.equal((await request("snapshot", { label: "test" })).ok, true);
  assert.equal((await request("config", { value: stale })).value.snapshots.length, 1);
  assert.equal((await request("snapshot", { clear: true })).ok, true);
  assert.deepEqual((await archive("protection")).rules.map(r => r.id), [group.id, rule.id]);
  registry.pinnedSessionIds = ["test id"];
  assert.equal((await archive("preview", {})).skipped.exempt, 1);
  registry.pinnedSessionIds = [];
  assert.equal((await archive("run", preview)).failed[0].reason, "exempt");
  assert.equal((await archive("protection", { ...rule, enabled: false })).ok, true);
  assert.equal((await archive("preview", {})).skipped["workspace-exempt"], 1);
  assert.equal((await archive("run", preview)).failed[0].reason, "workspace-exempt");
  assert.equal((await archive("protection", { ...group, enabled: false })).ok, true);
  assert.equal((await archive("preview", {})).selectedCount, 1);
  assert.equal(await readFile(file, "utf8"), "original");
  for (const invalid of [{ ...rule, enabled: 1 }, { ...group, id: ".segments" }, { ...rule, id: "../" }]) {
    assert.deepEqual(await archive("protection", invalid), { ok: false, reason: "invalid-protection" });
  }
});

test("host pin, activity and indeterminate state veto preview and execution", async () => {
  const { home, file, registry } = await fixture();
  const { items } = await previewArchive(home);
  for (const [pins, getActivity, reason] of [
    [["test id"], async () => [], "pinned"],
    [[], async id => id === "test id" ? ["running"] : [], "host-active"],
    [undefined, async () => [], "host-unverified"],
    [[], async () => null, "host-unverified"],
    [[], async () => { throw Error("offline"); }, "host-unverified"]
  ]) {
    registry.pinnedSessionIds = pins;
    const options = { workspaceRegistry: registry, getActivity };
    const p = await previewArchive(home, options);
    assert.equal(p.selectedCount, 0);
    assert.equal(p.skipped[reason], 1);
    const run = await runArchive(home, items, options);
    assert.equal(run.movedCount, 0);
    assert.deepEqual(run.failed, [{ ...item, reason }]);
  }
  assert.equal(await readFile(file, "utf8"), "original");
});

test("new activity during detach restores registry membership and leaves logs in place", async () => {
  const { home, file, registry } = await fixture();
  const calls = [];
  const ws = { id: "w", sessionIds: ["test id"],
    detachSession(id) { calls.push(["detach", id]); },
    attachSession(id) { calls.push(["attach", id]); } };
  registry.list = () => [ws];
  registry.get = id => id === "w" ? ws : undefined;
  const result = await runArchive(home, [item], {
    workspaceRegistry: registry, getActivity: async () => calls.length ? ["running"] : []
  });
  assert.deepEqual(result.failed, [{ ...item, reason: "host-active" }]);
  assert.deepEqual(calls, [["detach", "test id"], ["attach", "test id"]]);
  assert.equal(await readFile(file, "utf8"), "original");
});

test("invalid config cannot reset protections or permit archive writes", async () => {
  const { home, request, archive } = await fixture();
  await writeConfig(home, { exemptSessions: [rule.id] });
  for (const bad of ["{", "null", "[]", '{"exemptSessions":false}', '{"exemptWorkspaces":[null]}']) {
    await writeFile(configFilePath(home), bad);
    for (const route of ["preview", "run", "sync-cache", "protection"]) {
      assert.deepEqual(await archive(route, { items: [item] }), { ok: false, reason: "protection-unavailable" });
    }
    const failure = { ok: false, reason: "protection-unavailable" };
    assert.deepEqual(await request("config", { applyPreset: "heavy" }), failure);
    assert.deepEqual(await request("snapshot", { clear: true }), failure);
    assert.deepEqual(await request("snapshot", { label: "x" }), failure);
    assert.equal((await request("config", { value: {} })).ok, false);
    assert.equal(await readFile(configFilePath(home), "utf8"), bad);
  }
});

test("a transient first-read error cannot erase protection when saving settings or snapshots", async t => {
  const { home, request } = await fixture();
  const file = configFilePath(home);
  await writeConfig(home, { exemptSessions: [rule.id], exemptWorkspaces: [group.id] });
  const originalRead = fs.readFile;
  const original = await originalRead(file, "utf8");
  let busy = false;
  const mock = t.mock.method(fs, "readFile", async (path, ...args) => {
    if (busy && path === file) {
      busy = false;
      throw Object.assign(Error("busy"), { code: "EBUSY" });
    }
    return originalRead(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    for (const [route, body, reason] of [
      ["config", { value: { maxMessages: 50 } }, "read-failed"],
      ["config", { applyPreset: "light" }, "protection-unavailable"],
      ["snapshot", { clear: true }, "protection-unavailable"],
      ["snapshot", { label: "test" }, "protection-unavailable"]
    ]) {
      busy = true;
      assert.deepEqual(await request(route, body), { ok: false, reason });
      assert.equal(busy, false);
      assert.equal(await originalRead(file, "utf8"), original);
    }
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cache sync respects protection, restore remains available for protected sessions", async () => {
  const { home, archive, file } = await fixture();
  assert.equal((await archive("run", { items: [item] })).movedCount, 1);
  const cache = join(home, "storages", "session_projcache", "sessions");
  await mkdir(cache, { recursive: true });
  const target = join(cache, item.sessionId + ".json");
  await writeFile(target, "{}");
  assert.equal((await archive("protection", group)).ok, true);
  assert.equal((await archive("sync-cache", {})).movedCount, 0);
  assert.equal(await readFile(target, "utf8"), "{}");
  assert.equal((await archive("restore", { items: [item] })).restoredCount, 1);
  assert.equal(await readFile(file, "utf8"), "original");
});
