/**
 * dsh-perf-guard — Host half (Node).
 *
 * Registers authenticated Fetch routes under `/api/dsh-perf-guard/*` via
 * Cordis `connection.fetch.register`, strictly bound to Cordis disposers.
 *
 * Supports optional, manual hot-reload of this plugin's own business modules
 * (`config-store.js`, `scanner.js`, `archiver.js`) via `POST /api/dsh-perf-guard/reload`
 * without touching Cordis route tables, other plugins, or running any file watchers.
 *
 * ZERO background timers, ZERO polling, ZERO writes to `cordis.patch.yml` or credentials.
 */

import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as initialConfigStore from "./config-store.js";
import * as initialScanner from "./scanner.js";
import * as initialArchiver from "./archiver.js";

export const name = "dsh-light-guard";
export const ROUTE_PREFIX = "/api/dsh-light-guard";

const MAX_BODY_BYTES = 1_000_000;
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(LIB_DIR, "..", "package.json");

async function readDiskVersion() {
  try {
    const raw = await readFile(PKG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === "string" ? parsed.version : "unknown";
  } catch {
    return "unknown";
  }
}

function resolveSafeHomeSubdir(home, relPath) {
  if (typeof relPath !== "string" || relPath.trim().length === 0) return null;
  const cleaned = relPath.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("/") || cleaned.includes("..") || cleaned.includes("\0")) return null;
  const root = path.resolve(home);
  const target = path.resolve(root, cleaned);
  if (target.toLowerCase() !== root.toLowerCase() && !target.toLowerCase().startsWith(root.toLowerCase() + path.sep)) {
    return null;
  }
  return target;
}

function openDirectoryInOS(targetPath) {
  const cmd = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(cmd, [targetPath], { detached: true, stdio: "ignore" });
  // Prevent unhandled ENOENT crash on headless Linux (e.g. Web DSH without xdg-open)
  child.on("error", () => {});
  child.unref();
}

async function readJsonBody(request) {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, reason: "body-too-large" };
  }
  if (bytes.byteLength === 0) return { ok: true, body: {} };
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { ok: true, body: JSON.parse(text || "{}") };
  } catch {
    return { ok: false, status: 400, reason: "invalid-json" };
  }
}

export function registerRoutes(
  connection,
  getHome = () => initialConfigStore.resolveDshHome(),
  getWorkspaceRegistry = () => undefined,
  logWarn = (...args) => { try { console.warn(...args); } catch {} },
  getActivity
) {
  if (!connection?.fetch || typeof connection.fetch.register !== "function") {
    logWarn("[dsh-light-guard] connection.fetch.register 不可用，跳过宿主路由注册。");
    return () => {};
  }

  // Mutable delegate container for safe, manual hot-reload of our own modules only
  const mods = {
    configStore: initialConfigStore,
    scanner: initialScanner,
    archiver: initialArchiver
  };
  let hostVersion = "unknown";
  let reloadCount = 0;
  let lastReloadAt = null;
  readDiskVersion().then((v) => { hostVersion = v; }).catch(() => {});

  const disposers = [];
  // Protection edits and archive operations must observe a single order, even
  // when stale settings panels save unrelated fields in another tab.
  let writes = Promise.resolve();
  const writeRoutes = new Set(["config", "session-policy", "snapshot", "archive/protection", "archive/run", "archive/restore", "archive/sync-cache"]);
  const reg = (subpath, methods, handler) => {
    const d = connection.fetch.register({
      path: `${ROUTE_PREFIX}/${subpath}`,
      methods,
      requestBody: "buffered",
      fetch: async (request) => {
        try {
          const home = getHome();
          if (!home || !path.isAbsolute(home)) {
            return Response.json({ ok: false, reason: "home-unavailable" }, { status: 503 });
          }
          if (request.method === "GET" || !writeRoutes.has(subpath)) return await handler(request, home);
          const result = writes.then(() => handler(request, home));
          writes = result.then(() => {}, () => {});
          return await result;
        } catch (err) {
          return Response.json(
            { ok: false, reason: "handler-failed", detail: String(err?.message || err) },
            { status: 500 }
          );
        }
      }
    });
    if (typeof d === "function") disposers.push(d);
  };

  // 1. Config & Presets (also reports hostVersion vs diskVersion)
  reg("config", ["GET", "PUT", "POST"], async (request, home) => {
    const diskVersion = await readDiskVersion();
    if (hostVersion === "unknown") hostVersion = diskVersion;
    if (request.method === "GET") {
      const res = await mods.configStore.readConfig(home);
      return Response.json({
        ok: res.ok,
        value: res.value,
        presets: mods.configStore.PRESETS,
        hostUptimeSec: Math.round(process.uptime()),
        hostVersion,
        diskVersion,
        reloadCount,
        lastReloadAt
      });
    }
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    let next = parsed.body?.value ?? parsed.body;
    if (parsed.body?.applyPreset && typeof parsed.body.applyPreset === "string") {
      const current = await mods.configStore.readConfig(home);
      if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" }, { status: 503 });
      next = mods.configStore.applyPreset(current.value, parsed.body.applyPreset);
    }
    // Only the dedicated endpoints own these lists/maps. Merge other settings with
    // the last successful on-disk read, never with a stale panel's copy.
    const { exemptSessions, exemptWorkspaces, sessionPolicies, snapshots, ...settings } = next ?? {};
    const saved = await mods.configStore.writeConfig(home, settings);
    return Response.json(
      saved.ok ? { ok: true, value: saved.value } : { ok: false, reason: saved.reason },
      { status: saved.ok ? 200 : 503 }
    );
  });

  // 1b. Per-session performance policy (dedicated serialized endpoint)
  reg("session-policy", ["GET", "POST"], async (request, home) => {
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "config-unavailable" }, { status: 503 });
    const policies = { ...(current.value.sessionPolicies || {}) };
    if (request.method === "GET") {
      return Response.json({ ok: true, policies });
    }
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const { sessionId, mode: requested } = parsed.body ?? {};
    // A dedicated operation fails closed on older hosts. Test the condition
    // inside the same serialized write as ordinary policy edits.
    const conditional = requested === "ultra-if-inherited";
    const mode = conditional ? "ultra" : requested;
    const validKey = mods.configStore.isValidSessionPolicyKey(sessionId);
    const validMode = mode === "inherit" || mods.configStore.isValidSessionPolicyMode(mode);
    if (!validKey || !validMode) {
      return Response.json({ ok: false, reason: "invalid-policy" }, { status: 400 });
    }
    if (conditional && Object.hasOwn(policies, sessionId)) {
      return Response.json({ ok: true, sessionId, mode: policies[sessionId], skipped: "explicit-policy", policies });
    }
    if (mode === "inherit") {
      delete policies[sessionId];
    } else {
      if (!Object.hasOwn(policies, sessionId) && Object.keys(policies).length >= mods.configStore.MAX_SESSION_POLICIES) {
        return Response.json({ ok: false, reason: "policy-limit" }, { status: 400 });
      }
      policies[sessionId] = mode;
    }
    const saved = await mods.configStore.writeConfig(home, { sessionPolicies: policies });
    return Response.json(
      saved.ok
        ? { ok: true, sessionId, mode, policies: saved.value.sessionPolicies }
        : { ok: false, reason: saved.reason },
      { status: saved.ok ? 200 : 503 }
    );
  });

  // 2. On-demand read-only scan (includes one-shot Node process.memoryUsage() attribution)
  reg("scan", ["GET"], async (_request, home) => {
    const report = await mods.scanner.runFullScan(home);
    const mem = process.memoryUsage();
    const toMB = (b) => Math.round((Number(b || 0) / 1048576) * 10) / 10;
    report.hostMemory = {
      rssMB: toMB(mem.rss),
      heapUsedMB: toMB(mem.heapUsed),
      heapTotalMB: toMB(mem.heapTotal),
      externalMB: toMB(mem.external),
      uptimeHours: Math.round((process.uptime() / 3600) * 10) / 10
    };
    return Response.json({ ok: true, report });
  });

  // 3. Archive list / search
  reg("archive/list", ["GET"], async (request, home) => {
    const params = new URL(request.url, "http://127.0.0.1").searchParams;
    const res = await mods.archiver.listArchive(home, params.get("q") || "", params.get("page"));
    return Response.json(res);
  });

  reg("archive/protection", ["GET", "POST"], async (request, home) => {
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" }, { status: 503 });
    const cfg = current.value;
    if (request.method === "GET") {
      const rules = [
        ...cfg.exemptWorkspaces.map(id => ({ kind: "workspace", id, label: mods.scanner.decodeWorkspaceLabel(id) })),
        ...cfg.exemptSessions.map(id => ({ kind: "session", id }))
      ];
      if (new URL(request.url).searchParams.has("labels")) {
        const sessions = rules.filter(r => r.kind === "session");
        for (let i = 0; i < sessions.length; i += 16) {
          await Promise.all(sessions.slice(i, i + 16).map(async r => { r.label = await mods.scanner.readSessionTitle(home, r.id); }));
        }
      }
      return Response.json({ ok: true, rules, archiveBlock: await mods.scanner.storageBlock(home) });
    }
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const { kind, id, enabled } = parsed.body ?? {};
    const field = kind === "session" ? "exemptSessions" : kind === "workspace" ? "exemptWorkspaces" : null;
    if (!field || typeof enabled !== "boolean" || typeof id !== "string" ||
        (enabled ? !mods.archiver.isSafeSegment(id) : !cfg[field].includes(id))) {
      return Response.json({ ok: false, reason: "invalid-protection" }, { status: 400 });
    }
    const ids = new Set(cfg[field]);
    if (enabled) ids.add(id);
    else ids.delete(id);
    if (enabled && ids.size > 500) return Response.json({ ok: false, reason: "protection-limit" }, { status: 400 });
    const saved = await mods.configStore.writeConfig(home, { [field]: [...ids] });
    return Response.json({ ok: saved.ok, reason: saved.reason }, { status: saved.ok ? 200 : 503 });
  });

  function guards(cfg) {
    return { exemptSessions: cfg.exemptSessions, exemptWorkspaces: cfg.exemptWorkspaces,
      workspaceRegistry: getWorkspaceRegistry(), getActivity };
  }

  // 4. Archive preview (dry-run)
  reg("archive/preview", ["POST"], async (request, home) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" });
    const cfg = current.value;
    const res = await mods.archiver.previewArchive(home, {
      minAgeDays: parsed.body?.minAgeDays ?? cfg.archiveMinAgeDays,
      minSizeMB: parsed.body?.minSizeMB ?? cfg.archiveMinSizeMB,
      workspace: parsed.body?.workspace ?? "",
      includeSubagents: Boolean(parsed.body?.includeSubagents),
      ...guards(cfg),
      limit: parsed.body?.limit ?? 2000
    });
    return Response.json(res);
  });

  // 5. Archive execute (reversible move + official workspaceRegistry detach)
  reg("archive/run", ["POST"], async (request, home) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" });
    const res = await mods.archiver.runArchive(home, parsed.body?.items, guards(current.value));
    return Response.json(res, { status: res.ok ? 200 : 400 });
  });

  // 6. Archive restore (move back to sessions/ + projcache + official workspaceRegistry attach)
  reg("archive/restore", ["POST"], async (request, home) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const res = await mods.archiver.restoreArchive(home, parsed.body?.items, {
      workspaceRegistry: getWorkspaceRegistry()
    });
    return Response.json(res, { status: res.ok ? 200 : 400 });
  });

  // 6b. Reversibly clean ghost projcache + detach ghost IDs from official workspaceRegistry
  reg("archive/sync-cache", ["POST"], async (_request, home) => {
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" });
    const res = await mods.archiver.syncArchiveCache(home, guards(current.value));
    return Response.json(res);
  });

  // 7. Open a directory strictly inside $DSH_HOME in OS file manager (read-only helper)
  reg("open-folder", ["POST"], async (request, home) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const target = resolveSafeHomeSubdir(home, parsed.body?.relPath);
    if (!target) return Response.json({ ok: false, reason: "invalid-path" }, { status: 400 });
    const st = await stat(target).catch(() => null);
    if (!st || !st.isDirectory()) {
      return Response.json({ ok: false, reason: "not-a-directory" }, { status: 404 });
    }
    if (parsed.body?.dryRun !== true) {
      openDirectoryInOS(target);
    }
    return Response.json({ ok: true, target });
  });

  // 8. Plugin before/after performance snapshot recorder
  reg("snapshot", ["POST"], async (request, home) => {
    const parsed = await readJsonBody(request);
    if (!parsed.ok) return Response.json({ ok: false, reason: parsed.reason }, { status: parsed.status });
    const current = await mods.configStore.readConfig(home);
    if (!current.ok) return Response.json({ ok: false, reason: "protection-unavailable" }, { status: 503 });
    if (parsed.body?.clear === true) {
      const saved = await mods.configStore.writeConfig(home, { snapshots: [] });
      return Response.json(saved.ok ? { ok: true, snapshots: saved.value.snapshots } : { ok: false, reason: saved.reason });
    }
    const report = await mods.scanner.runFullScan(home);
    const label = typeof parsed.body?.label === "string" && parsed.body.label.trim()
      ? parsed.body.label.trim().slice(0, 60)
      : "性能快照";
    const snap = {
      at: new Date().toISOString(),
      label,
      domNodes: Number(parsed.body?.domNodes) || 0,
      longTasks: Number(parsed.body?.longTasks) || 0,
      maxLtMs: Number(parsed.body?.maxLtMs) || 0,
      sessionsCount: report.sessions.totalCount,
      sessionsMB: report.sessions.totalMB,
      storageFiles: report.storages.totalFiles,
      storageMB: report.storages.totalMB,
      hostUptimeMin: Math.round(process.uptime() / 60)
    };
    const nextSnaps = [...current.value.snapshots, snap].slice(-20);
    const saved = await mods.configStore.writeConfig(home, { snapshots: nextSnaps });
    return Response.json(
      saved.ok ? { ok: true, snapshot: snap, snapshots: saved.value.snapshots } : { ok: false, reason: saved.reason },
      { status: saved.ok ? 200 : 503 }
    );
  });

  // 9. Experimental manual hot-reload of this plugin's own business modules (atomic swap, fail-safe)
  reg("reload", ["POST"], async () => {
    const bust = `?t=${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    try {
      const [nextConfigStore, nextScanner, nextArchiver] = await Promise.all([
        import(pathToFileURL(path.join(LIB_DIR, "config-store.js")).href + bust),
        import(pathToFileURL(path.join(LIB_DIR, "scanner.js")).href + bust),
        import(pathToFileURL(path.join(LIB_DIR, "archiver.js")).href + bust)
      ]);
      if (
        typeof nextConfigStore?.readConfig !== "function" ||
        typeof nextScanner?.runFullScan !== "function" ||
        typeof nextArchiver?.previewArchive !== "function"
      ) {
        return Response.json({ ok: false, reason: "invalid-module-exports" }, { status: 500 });
      }
      mods.configStore = nextConfigStore;
      mods.scanner = nextScanner;
      mods.archiver = nextArchiver;
      hostVersion = await readDiskVersion();
      reloadCount += 1;
      lastReloadAt = new Date().toISOString();
      return Response.json({ ok: true, hostVersion, diskVersion: hostVersion, reloadCount, lastReloadAt });
    } catch (err) {
      return Response.json(
        { ok: false, reason: "reload-failed", detail: String(err?.message || err) },
        { status: 500 }
      );
    }
  });

  return () => {
    for (const d of disposers.splice(0)) {
      try { d(); } catch {}
    }
  };
}

export function apply(ctx) {
  if (!ctx || typeof ctx.inject !== "function") return;
  let disposeRoutes = null;

  const logWarn = (...args) => {
    try {
      const logger = typeof ctx.get === "function" ? ctx.get("logger", false) : undefined;
      if (logger && typeof logger.warn === "function") {
        logger.warn(...args);
        return;
      }
    } catch {}
    try { console.warn(...args); } catch {}
  };

  const resolveOptionalService = (serviceName) => {
    try {
      if (typeof ctx.get === "function") {
        return ctx.get(serviceName, false);
      }
    } catch {}
    return undefined;
  };

  const resolveWorkspaceRegistry = () => resolveOptionalService("workspaceRegistry");

  ctx.inject(["connection"], (scope) => {
    try {
      const rawBaseDir = resolveOptionalService("baseDir");
      const hostBaseDir = typeof rawBaseDir === "string" ? rawBaseDir : "";
      disposeRoutes = registerRoutes(
        scope.connection,
        () => initialConfigStore.resolveDshHome(process.env, { baseDir: hostBaseDir }),
        resolveWorkspaceRegistry,
        logWarn,
        sessionId => ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([]))
      );
    } catch (err) {
      logWarn("[dsh-light-guard] 路由注册失败，宿主接口不可用:", err);
    }
    return () => {
      if (typeof disposeRoutes === "function") {
        try { disposeRoutes(); } catch {}
        disposeRoutes = null;
      }
    };
  });
}
