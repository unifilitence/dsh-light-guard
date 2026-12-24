/**
 * On-demand read-only scanner for DSH_HOME sessions, storages, and heavy assets.
 *
 * Strictly READ-ONLY: never creates, modifies, renames, or deletes any file.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const DAY_MS = 86_400_000;
const MB = 1_048_576;

/**
 * Matches DSH's official `encodeSegment()` output (`@deepseek-ai/dsh-session-persistence-jsonl`):
 * literal `[A-Za-z0-9._-]` plus `~XXXX` hex escapes for spaces, CJK, and special code units.
 */
export const SAFE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

// A storage root or its sidecars must never be interpreted as one session.
export function isReservedName(name) {
  return name.startsWith(".") || /^sessions\.sqlite(?:[.-]|$)/i.test(name);
}

export async function storageBlock(home) {
  for (const root of ["sessions", "sessions-archive"]) {
    try {
      const names = await readdir(path.join(home, root));
      if (names.some(name => /^(?:\.segments|sessions\.sqlite(?:[.-].*)?)$/i.test(name))) {
        return "sqlite-store";
      }
    } catch (error) {
      if (error.code !== "ENOENT") return "storage-unverified";
    }
  }
  return null;
}

/**
 * Decode a DSH-encoded workspace directory name (e.g. `--D-DeepSeek~0020Works-chat~4F1A~8BDD--`)
 * into a human-readable label. Prefers an explicit `cwd` when available from projection cache.
 */
export function decodeWorkspaceLabel(encodedWorkspace, cwd = "") {
  if (typeof cwd === "string" && cwd.trim().length > 0) {
    return cwd.trim();
  }
  if (typeof encodedWorkspace !== "string" || !encodedWorkspace) return "";
  if (encodedWorkspace === "_no-cwd") return "_no-cwd（无工作区）";
  const decoded = encodedWorkspace.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) && code >= 32 ? String.fromCharCode(code) : `~${hex}`;
  });
  return decoded.replace(/^--+|--+$/g, "") || encodedWorkspace;
}

/**
 * Best-effort read of a session's metadata (title, subagent identity, cwd) from DSH's projection caches
 * (`storages/session_projcache/sessions/` then `sessions-archive/_projcache/` then archive manager cache).
 * Strictly read-only.
 */
export async function readSessionMeta(home, sessionId) {
  const empty = { title: "", isSubagent: false, subagentLabel: "", cwd: "" };
  if (typeof home !== "string" || !home || typeof sessionId !== "string" || !sessionId || !SAFE_SEGMENT_RE.test(sessionId) || sessionId === "." || sessionId === "..") {
    return empty;
  }
  const candidates = [
    path.join(home, "storages", "session_projcache", "sessions", `${sessionId}.json`),
    path.join(home, "sessions-archive", "_projcache", `${sessionId}.json`),
    path.join(home, "storages", "session_projcache_archive_manager", "sessions", `${sessionId}.json`)
  ];
  for (const cacheFile of candidates) {
    try {
      const raw = await readFile(cacheFile, "utf8");
      const doc = JSON.parse(raw);
      const rows = doc?.record?.rows;
      if (!rows || typeof rows !== "object") continue;

      const rawTitle = rows?.title?.val || rows?.titleInput?.val?.first?.text || "";
      const title = typeof rawTitle === "string" ? rawTitle.trim().replace(/\s+/g, " ").slice(0, 80) : "";

      const subVal = rows?.subagent?.val;
      const isSubagent = Boolean(
        subVal &&
        typeof subVal === "object" &&
        (subVal.identity || subVal.parentSessionId || subVal.origin === "subagent" || Number(subVal.delegationDepth) > 0)
      );
      const rawSubLabel = subVal?.identity?.label || subVal?.label || "";
      const subagentLabel = typeof rawSubLabel === "string" ? rawSubLabel.trim().replace(/\s+/g, " ").slice(0, 80) : "";

      const rawCwd =
        (typeof rows?.workingDirectory?.val === "string" ? rows.workingDirectory.val : rows?.workingDirectory?.val?.cwd) ||
        (typeof rows?.workingDirectoryHost?.val === "string" ? rows.workingDirectoryHost.val : rows?.workingDirectoryHost?.val?.cwd) ||
        "";
      const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";

      return { title: title || subagentLabel, isSubagent, subagentLabel, cwd };
    } catch {}
  }
  return empty;
}

/**
 * Best-effort read of a session's human-readable title (delegates to readSessionMeta).
 */
export async function readSessionTitle(home, sessionId) {
  const meta = await readSessionMeta(home, sessionId);
  return meta.title;
}

async function safeReaddir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function safeStat(filePath) {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

async function measureTree(rootDir, maxEntries = 200_000, statConcurrency = 32) {
  let files = 0;
  let bytes = 0;
  let latestMtimeMs = 0;
  let truncated = false;
  const stack = [rootDir];

  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = await safeReaddir(cur);
    const filePaths = [];
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        files++;
        if (files > maxEntries) {
          truncated = true;
          break;
        }
        filePaths.push(full);
      }
    }
    for (let i = 0; i < filePaths.length; i += statConcurrency) {
      const batch = filePaths.slice(i, i + statConcurrency);
      const stats = await Promise.all(batch.map((p) => safeStat(p)));
      for (const st of stats) {
        if (st) {
          bytes += st.size;
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
        }
      }
    }
    if (truncated) {
      return { files, bytes, latestMtimeMs, truncated };
    }
  }
  return { files, bytes, latestMtimeMs, truncated };
}

/**
 * Scan `$DSH_HOME/sessions/<workspace>/<sessionId>` (read-only).
 */
export async function scanSessions(home, nowMs = Date.now()) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return {
      totalCount: 0,
      totalBytes: 0,
      totalMB: 0,
      buckets: {
        recent7d: { count: 0, mb: 0 },
        between7And30d: { count: 0, mb: 0 },
        olderThan30d: { count: 0, mb: 0 }
      },
      topHeavy: [],
      items: []
    };
  }
  const sessionsRoot = path.join(home, "sessions");
  const workspaces = await safeReaddir(sessionsRoot);
  const items = [];

  for (const ws of workspaces) {
    if (!ws.isDirectory() || isReservedName(ws.name)) continue;
    const wsPath = path.join(sessionsRoot, ws.name);
    const sessions = await safeReaddir(wsPath);
    for (const sess of sessions) {
      if (!sess.isDirectory() || isReservedName(sess.name)) continue;
      const sessPath = path.join(wsPath, sess.name);
      const children = await safeReaddir(sessPath);
      let bytes = 0;
      let mtimeMs = 0;
      let fileCount = 0;
      for (const ch of children) {
        if (!ch.isFile()) continue;
        const st = await safeStat(path.join(sessPath, ch.name));
        if (st) {
          fileCount++;
          bytes += st.size;
          if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
        }
      }
      if (fileCount === 0) {
        const stDir = await safeStat(sessPath);
        mtimeMs = stDir ? stDir.mtimeMs : 0;
      }
      const ageDays = mtimeMs > 0 ? Math.max(0, (nowMs - mtimeMs) / DAY_MS) : 0;
      items.push({
        workspace: ws.name,
        sessionId: sess.name,
        bytes,
        mb: +(bytes / MB).toFixed(2),
        fileCount,
        mtimeMs: Math.round(mtimeMs),
        ageDays: +ageDays.toFixed(1)
      });
    }
  }

  let totalBytes = 0;
  const buckets = {
    olderThan30d: { count: 0, bytes: 0 },
    olderThan14d: { count: 0, bytes: 0 },
    olderThan7d: { count: 0, bytes: 0 },
    recent7d: { count: 0, bytes: 0 },
    sizeGe10MB: { count: 0, bytes: 0 },
    sizeGe5MB: { count: 0, bytes: 0 },
    sizeGe1MB: { count: 0, bytes: 0 }
  };

  for (const it of items) {
    totalBytes += it.bytes;
    if (it.ageDays > 30) { buckets.olderThan30d.count++; buckets.olderThan30d.bytes += it.bytes; }
    if (it.ageDays > 14) { buckets.olderThan14d.count++; buckets.olderThan14d.bytes += it.bytes; }
    if (it.ageDays > 7)  { buckets.olderThan7d.count++;  buckets.olderThan7d.bytes += it.bytes; }
    else                 { buckets.recent7d.count++;     buckets.recent7d.bytes += it.bytes; }
    if (it.bytes >= 10 * MB) { buckets.sizeGe10MB.count++; buckets.sizeGe10MB.bytes += it.bytes; }
    if (it.bytes >= 5 * MB)  { buckets.sizeGe5MB.count++;  buckets.sizeGe5MB.bytes += it.bytes; }
    if (it.bytes >= 1 * MB)  { buckets.sizeGe1MB.count++;  buckets.sizeGe1MB.bytes += it.bytes; }
  }

  const formatBucket = (b) => ({ count: b.count, mb: +(b.bytes / MB).toFixed(1) });
  const topLargest = await Promise.all(
    [...items]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 15)
      .map(async (it) => ({ ...it, title: await readSessionTitle(home, it.sessionId) }))
  );

  return {
    totalCount: items.length,
    totalMB: +(totalBytes / MB).toFixed(1),
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, formatBucket(v)])),
    topLargest,
    items
  };
}

/**
 * Scan `$DSH_HOME/storages/*` (read-only) to surface plugin storage bloat.
 */
export async function scanStorages(home) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { totalDirs: 0, totalFiles: 0, totalMB: 0, dirs: [] };
  }
  const root = path.join(home, "storages");
  const entries = (await safeReaddir(root)).filter((ent) => ent.isDirectory());
  const dirs = [];
  const DIR_CONCURRENCY = 4;

  for (let i = 0; i < entries.length; i += DIR_CONCURRENCY) {
    const batch = entries.slice(i, i + DIR_CONCURRENCY);
    const measured = await Promise.all(batch.map(async (ent) => {
      const stats = await measureTree(path.join(root, ent.name));
      const mb = +(stats.bytes / MB).toFixed(2);
      let severity = "ok";
      if (stats.files >= 20_000 || mb >= 100) severity = "critical";
      else if (stats.files >= 5_000 || mb >= 30) severity = "warn";
      return {
        name: ent.name,
        relPath: `storages/${ent.name}`,
        files: stats.files,
        mb,
        latestMtimeMs: Math.round(stats.latestMtimeMs),
        truncated: stats.truncated,
        severity
      };
    }));
    dirs.push(...measured);
  }

  dirs.sort((a, b) => b.files - a.files || b.mb - a.mb);
  return {
    totalDirs: dirs.length,
    totalFiles: dirs.reduce((s, d) => s + d.files, 0),
    totalMB: +(dirs.reduce((s, d) => s + d.mb, 0)).toFixed(1),
    dirs: dirs.slice(0, 20)
  };
}

const KNOWN_HEAVY_BUNDLES = [
  { pattern: /dsh-cua-bundle/i, label: "Computer Use", reason: "常驻系统窗口追踪与辅助进程" },
  { pattern: /office-frame-forwarding/i, label: "Office 原生帧转发", reason: "原生共享纹理与预览管线" },
  { pattern: /dsh-timeline/i, label: "Timeline 时间线", reason: "任务树与会话进度追踪渲染" },
  { pattern: /billion-context/i, label: "billion-context", reason: "长上下文检索与拦截层" },
  { pattern: /dsh-cost-meter/i, label: "dsh-cost-meter", reason: "费用统计与高频落盘存储" },
  { pattern: /modlens/i, label: "modlens", reason: "模型请求透视与日志采样" },
  { pattern: /dsh-im/i, label: "IM 机器人通道", reason: "长连接心跳与媒体消息桥接" },
  { pattern: /dshmarket/i, label: "dshmarket", reason: "扩展市场聚合索引" }
];

/**
 * Read-only inspection of active DSH profile bundles and optional SQLite session storage (DSH 0.3.x).
 */
export async function scanProfileEnvironment(home) {
  const empty = {
    profileName: null,
    totalBundles: 0,
    heavyBundles: [],
    sqliteSessionStoreDetected: false,
    sqliteSignals: []
  };
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) return empty;

  let profileName = null;
  let bundles = [];
  for (const name of ["desktop", "web"]) {
    const pkgPath = path.join(home, "profiles", name, "package.json");
    try {
      const raw = await readFile(pkgPath, "utf8");
      const pkg = JSON.parse(raw);
      const list = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
      profileName = name;
      bundles = list.filter((x) => typeof x === "string");
      break;
    } catch {}
  }

  const heavyBundles = [];
  for (const b of bundles) {
    for (const rule of KNOWN_HEAVY_BUNDLES) {
      if (rule.pattern.test(b)) {
        heavyBundles.push({ id: b, label: rule.label, reason: rule.reason });
        break;
      }
    }
  }

  const sqliteSignals = [];
  const archiveBlock = await storageBlock(home);
  if (archiveBlock === "sqlite-store") sqliteSignals.push("检测到 .segments 或 sessions.sqlite 存储目录");
  if (bundles.some((b) => /session-persistence-sqlite|session-store-sqlite/i.test(b))) {
    sqliteSignals.push("profile bundle 含 SQLite 会话存储");
  }
  for (const rel of ["sessions", "storages"]) {
    const entries = await safeReaddir(path.join(home, rel));
    for (const ent of entries) {
      if (/session.*\.(sqlite|sqlite3|db)$/i.test(ent.name)) {
        sqliteSignals.push(`${rel}/${ent.name}`);
      }
    }
  }

  return {
    profileName,
    totalBundles: bundles.length,
    heavyBundles,
    archiveBlock,
    sqliteSessionStoreDetected: sqliteSignals.length > 0,
    sqliteSignals
  };
}

/**
 * Scan heavy top-level folders (attachments, backups, legacy .runtime.bak-*) read-only.
 */
export async function scanHeavyAssets(home) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) return [];
  const entries = await safeReaddir(home);
  const targets = entries.filter(
    (e) => e.isDirectory() && /^(attachments|backups|cache|\.runtime\.bak-|\.runtime\.failed-|\.runtime\.canary-)/i.test(e.name)
  );
  const list = [];
  for (const ent of targets) {
    const full = path.join(home, ent.name);
    const stats = await measureTree(full, 50_000);
    const mb = +(stats.bytes / MB).toFixed(1);
    if (mb >= 10 || stats.files >= 1000) {
      list.push({ name: ent.name, relPath: ent.name, fullPath: full, files: stats.files, mb, truncated: stats.truncated });
    }
  }
  list.sort((a, b) => b.mb - a.mb);
  return list;
}

/**
 * Run a full on-demand read-only health check.
 */
export async function runFullScan(home, nowMs = Date.now()) {
  const t0 = Date.now();
  const [sessionsRaw, storages, heavyAssets, environment] = await Promise.all([
    scanSessions(home, nowMs),
    scanStorages(home),
    scanHeavyAssets(home),
    scanProfileEnvironment(home)
  ]);

  const warnings = [];
  if (sessionsRaw.totalCount >= 500) {
    warnings.push({
      level: sessionsRaw.totalCount >= 1500 ? "critical" : "warn",
      code: "TOO_MANY_SESSIONS",
      message: `sessions/ 中已有 ${sessionsRaw.totalCount} 个会话（其中 30 天前 ${sessionsRaw.buckets.olderThan30d.count} 个），建议冷归档历史会话以减轻侧边栏渲染压力。`
    });
  }
  for (const d of storages.dirs) {
    if (d.severity !== "ok") {
      warnings.push({
        level: d.severity,
        code: "STORAGE_BLOAT",
        target: d.name,
        message: `storages/${d.name} 当前含 ${d.files.toLocaleString()} 个文件（${d.mb} MB）。仅作只读观测提示，请勿直接删除，如需整理请参考对应插件说明。`
      });
    }
  }
  if (environment.sqliteSessionStoreDetected) {
    warnings.push({
      level: "warn",
      code: "SQLITE_SESSION_STORE",
      message: `检测到 SQLite 会话存储（${environment.sqliteSignals.join(", ")}）。DSH 0.3.x SQLite 模式自带闲置会话归档与按需压缩，建议优先使用官方归档，避免与目录冷归档混用。`
    });
  }

  return {
    scannedAt: new Date(nowMs).toISOString(),
    durationMs: Date.now() - t0,
    home,
    sessions: {
      totalCount: sessionsRaw.totalCount,
      totalMB: sessionsRaw.totalMB,
      buckets: sessionsRaw.buckets,
      topLargest: sessionsRaw.topLargest
    },
    storages,
    heavyAssets,
    environment,
    warnings
  };
}
