/**
 * Reversible cold/hot session archiver for dsh-perf-guard.
 *
 * SAFETY CONTRACT:
 *  1. NEVER deletes session data — only moves directories between:
 *     `$DSH_HOME/sessions/<workspace>/<sessionId>`
 *     and
 *     `$DSH_HOME/sessions-archive/<workspace>/<sessionId>`
 *  2. Path traversal guard: workspace and sessionId must be single safe segments,
 *     and resolved paths must stay strictly inside sessions/ or sessions-archive/.
 *  3. Active-session guard: refuses to archive any session modified within
 *     `activeGuardMinutes` (default 10 min) or listed in `exemptSessions`.
 *  4. Refuses to overwrite if the destination directory already exists.
 */

import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { SAFE_SEGMENT_RE, decodeWorkspaceLabel, isReservedName, readSessionMeta, readSessionTitle, scanSessions, storageBlock } from "./scanner.js";
import { STORAGE_SUBDIR } from "./config-store.js";

export const ARCHIVE_DIRNAME = "sessions-archive";
export const ARCHIVE_INDEX_FILENAME = "archive-index.json";
export const DEFAULT_ACTIVE_GUARD_MINUTES = 10;

const SAFE_SEGMENT = SAFE_SEGMENT_RE;

export function isSafeSegment(seg) {
  return (
    typeof seg === "string" &&
    seg.length > 0 &&
    seg.length <= 200 &&
    !isReservedName(seg) &&
    !seg.endsWith(".") &&
    SAFE_SEGMENT.test(seg)
  );
}

// Decode DSH disk names for host calls only, never for filesystem operations.
const hostId = id => id.replace(/~([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
const keyOf = s => process.platform === "linux" ? s : s.toLowerCase();

function protectionCheck(options) {
  const sessions = new Set((options.exemptSessions ?? []).map(keyOf));
  const workspaces = new Set((options.exemptWorkspaces ?? []).map(keyOf));
  return async ({ sessionId, workspace }) => {
    const id = hostId(sessionId);
    if (sessions.has(keyOf(sessionId)) || sessions.has(keyOf(id))) return "exempt";
    if (workspaces.has(keyOf(workspace))) return "workspace-exempt";
    try {
      const pins = options.workspaceRegistry?.pinnedSessionIds;
      if (Array.isArray(pins) && pins.some(pin => keyOf(String(pin)) === keyOf(id))) return "pinned";
      if (options.getActivity) {
        if (!Array.isArray(pins)) return "host-unverified";
        const activity = await options.getActivity(id);
        if (!Array.isArray(activity)) return "host-unverified";
        if (activity.length) return "host-active";
      }
      return null;
    } catch {
      return "host-unverified";
    }
  };
}

function isInsideRoot(rootDir, targetPath) {
  const normRoot = path.resolve(rootDir).toLowerCase() + path.sep;
  const normTarget = path.resolve(targetPath).toLowerCase();
  return normTarget.startsWith(normRoot);
}

export function archiveIndexPath(home) {
  return path.join(home, STORAGE_SUBDIR, ARCHIVE_INDEX_FILENAME);
}

export async function readArchiveIndex(home) {
  try {
    const text = await readFile(archiveIndexPath(home), "utf8");
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {}
  return { version: 1, entries: [] };
}

async function writeArchiveIndex(home, indexDoc) {
  const file = archiveIndexPath(home);
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(tmp, file, `${JSON.stringify(indexDoc, null, 2)}\n`);
}

import { writeFile } from "node:fs/promises";
async function writeFileAtomic(tmp, target, content) {
  await writeFile(tmp, content, "utf8");
  await rename(tmp, target);
}

async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function moveDirectorySafe(src, dst) {
  await mkdir(path.dirname(dst), { recursive: true });
  try {
    await rename(src, dst);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      await cp(src, dst, { recursive: true, errorOnExist: true, force: false });
      await rm(src, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
}

async function moveFileSafe(src, dst) {
  await mkdir(path.dirname(dst), { recursive: true });
  try {
    await rename(src, dst);
  } catch (err) {
    if (err && err.code === "EXDEV") {
      await cp(src, dst, { errorOnExist: true, force: false });
      await rm(src, { force: true });
    } else {
      throw err;
    }
  }
}

function projCacheLivePath(home, sessionId) {
  return path.join(home, "storages", "session_projcache", "sessions", `${sessionId}.json`);
}

function projCacheArchivePath(home, sessionId) {
  return path.join(home, ARCHIVE_DIRNAME, "_projcache", `${sessionId}.json`);
}

async function archiveProjCacheIfPresent(home, sessionId) {
  const src = projCacheLivePath(home, sessionId);
  const dst = projCacheArchivePath(home, sessionId);
  if (!(await pathExists(src))) return false;
  if (await pathExists(dst)) return false;
  try {
    await moveFileSafe(src, dst);
    return true;
  } catch {
    return false;
  }
}

async function restoreProjCacheIfPresent(home, sessionId) {
  const src = projCacheArchivePath(home, sessionId);
  const dst = projCacheLivePath(home, sessionId);
  if (!(await pathExists(src))) return false;
  if (await pathExists(dst)) return false;
  try {
    await moveFileSafe(src, dst);
    return true;
  } catch {
    return false;
  }
}

/**
 * Use DSH's official `workspaceRegistry` service (when running inside Host)
 * to cleanly detach a session from sidebar workspace lists & official archive list
 * so no ghost entries remain in `workspace.json` or live memory.
 */
async function detachFromWorkspaceRegistry(workspaceRegistry, sessionId) {
  const result = { originWorkspaceId: null, wasOfficialArchived: false, detachedFromSidebar: false, removedFromOfficialArchive: false };
  if (!workspaceRegistry) return result;
  try {
    const workspaces = typeof workspaceRegistry.list === "function" ? workspaceRegistry.list() : [];
    for (const ws of workspaces) {
      if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
        if (!result.originWorkspaceId) result.originWorkspaceId = String(ws.id);
        if (typeof ws.detachSession === "function") {
          await ws.detachSession(sessionId);
          result.detachedFromSidebar = true;
        }
      }
    }
    const archived = Array.isArray(workspaceRegistry.archivedSessionIds) ? workspaceRegistry.archivedSessionIds : [];
    if (archived.includes(sessionId)) {
      result.wasOfficialArchived = true;
      if (typeof workspaceRegistry.unarchiveSession === "function") {
        await workspaceRegistry.unarchiveSession(sessionId);
        result.removedFromOfficialArchive = true;
      }
    }
  } catch {}
  return result;
}

// DSH 0.4 filters sessionIds by its live header index. resolveBySession
// also sees durable ownership before the restored log has been indexed.
// null means unassigned, undefined means we cannot verify ownership.
function currentOwnerId(registry, sessionId) {
  if (typeof registry?.resolveBySession === "function") {
    const owner = registry.resolveBySession(sessionId);
    return owner == null ? null : owner.id;
  }
  const workspaces = registry?.list?.();
  if (!Array.isArray(workspaces)) return undefined;
  for (const ws of workspaces) {
    const ids = ws?.sessionIds;
    if (!Array.isArray(ids)) return undefined;
    if (ids.includes(sessionId)) return ws.id;
  }
  return null;
}

async function attachToOriginalWorkspace(registry, entry) {
  try {
    const owner = currentOwnerId(registry, entry.sessionId);
    if (owner != null && owner !== entry.originWorkspaceId) return "conflict";
    if (!entry.originWorkspaceId) return "unassigned";
    if (typeof registry?.get !== "function") return "unavailable";
    const ws = registry.get(entry.originWorkspaceId);
    if (!ws) return "missing";
    if (typeof ws.attachSession !== "function") return "unavailable";
    await ws.attachSession(entry.sessionId);
    return "attached";
  } catch (err) {
    return err?.code === "WORKSPACE_SESSION_OWNED" || err?.name === "WorkspaceSessionOwnedError"
      ? "conflict" : "failed";
  }
}

async function restoreOfficialArchive(registry, entry, workspaceStatus) {
  if (!entry.wasOfficialArchived) return "not-requested";
  if (workspaceStatus === "conflict" || workspaceStatus === "failed") return "skipped";
  try {
    if (typeof registry?.archiveSession !== "function") return "unavailable";
    // Recheck after the asynchronous attach, including when undoing a failed
    // cold move. DSH archiveSession can unpin a newly pinned session.
    const owner = currentOwnerId(registry, entry.sessionId);
    const pins = registry.pinnedSessionIds;
    if (owner === undefined || !Array.isArray(pins)) return "unavailable";
    if (owner !== null && owner !== entry.originWorkspaceId) return "skipped";
    if (pins.includes(entry.sessionId)) return "pinned";
    await registry.archiveSession(entry.sessionId);
    return "restored";
  } catch {
    return "failed";
  }
}

async function attachToWorkspaceRegistry(registry, entry) {
  const workspaceStatus = await attachToOriginalWorkspace(registry, entry);
  const officialArchiveStatus = await restoreOfficialArchive(registry, entry, workspaceStatus);
  return { workspaceStatus, officialArchiveStatus };
}

/**
 * Dry-run preview of sessions matching archive rules.
 */
export async function previewArchive(home, options = {}, nowMs = Date.now()) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { ok: false, reason: "home-unavailable", matchedCount: 0, selectedCount: 0, totalMB: 0, skipped: { active: 0, exempt: 0, subagent: 0, invalidSegment: 0 }, items: [], previewSample: [] };
  }
  const block = await storageBlock(home);
  if (block) return { ok: false, reason: block, items: [], selectedCount: 0, matchedCount: 0, totalMB: 0 };
  const minAgeDays = Math.max(0, Number(options.minAgeDays ?? 30) || 0);
  const minSizeMB = Math.max(0, Number(options.minSizeMB ?? 0) || 0);
  const workspaceFilter = typeof options.workspace === "string" ? options.workspace.trim() : "";
  const includeSubagents = Boolean(options.includeSubagents);
  const activeGuardMinutes = Math.max(1, Number(options.activeGuardMinutes ?? DEFAULT_ACTIVE_GUARD_MINUTES) || DEFAULT_ACTIVE_GUARD_MINUTES);
  const checkProtection = protectionCheck(options);
  const maxItems = Math.max(1, Math.min(5000, Number(options.limit ?? 2000) || 2000));

  const scan = await scanSessions(home, nowMs);
  const activeCutoffMs = nowMs - activeGuardMinutes * 60_000;

  const rawCandidates = [];
  const skipped = { active: 0, exempt: 0, subagent: 0, invalidSegment: 0,
    pinned: 0, "workspace-exempt": 0, "host-active": 0, "host-unverified": 0 };

  for (const it of scan.items) {
    if (workspaceFilter && it.workspace !== workspaceFilter) continue;
    if (!isSafeSegment(it.workspace) || !isSafeSegment(it.sessionId)) {
      skipped.invalidSegment++;
      continue;
    }
    if (it.mtimeMs > activeCutoffMs) {
      skipped.active++;
      continue;
    }
    if (it.ageDays < minAgeDays) continue;
    if (it.mb < minSizeMB) continue;
    const reason = await checkProtection(it);
    if (reason) { skipped[reason]++; continue; }
    rawCandidates.push(it);
  }

  rawCandidates.sort((a, b) => b.ageDays - a.ageDays || b.bytes - a.bytes);

  const META_CONCURRENCY = 16;
  const enriched = [];
  for (let i = 0; i < rawCandidates.length; i += META_CONCURRENCY) {
    const batch = rawCandidates.slice(i, i + META_CONCURRENCY);
    const metas = await Promise.all(batch.map((it) => readSessionMeta(home, it.sessionId)));
    for (let j = 0; j < batch.length; j++) {
      const it = batch[j];
      const meta = metas[j];
      if (!includeSubagents && meta.isSubagent) {
        skipped.subagent++;
        continue;
      }
      enriched.push({
        ...it,
        title: meta.title,
        isSubagent: meta.isSubagent,
        subagentLabel: meta.subagentLabel,
        workspaceLabel: decodeWorkspaceLabel(it.workspace, meta.cwd)
      });
    }
  }

  const selected = enriched.slice(0, maxItems);
  const totalBytes = selected.reduce((s, x) => s + x.bytes, 0);
  const previewSample = selected.slice(0, 200);

  return {
    ok: true,
    includeSubagents,
    matchedCount: enriched.length,
    selectedCount: selected.length,
    totalMB: +(totalBytes / 1_048_576).toFixed(1),
    skipped,
    items: selected,
    previewSample
  };
}

// Appending to an existing log need not change the directory timestamp.
// Refuse uncertain reads; never detach a session based on a partial scan.
async function checkActivity(src, expected, cutoff) {
  try {
    const dir = await lstat(src);
    if (!dir.isDirectory()) return { reason: "activity-unverified" };
    let latest = 0;
    let bytes = 0;
    for (const child of await readdir(src, { withFileTypes: true })) {
      if (child.isSymbolicLink()) return { reason: "activity-unverified" };
      if (!child.isFile()) continue;
      const file = await lstat(path.join(src, child.name));
      if (!file.isFile()) return { reason: "activity-unverified" };
      latest = Math.max(latest, file.mtimeMs);
      bytes += file.size;
    }
    if (Math.max(dir.mtimeMs, latest) > cutoff) return { reason: "active-session-guard" };
    const mtimeMs = Math.round(latest || dir.mtimeMs);
    if ((expected.mtimeMs != null && expected.mtimeMs !== mtimeMs) ||
        (expected.bytes != null && expected.bytes !== bytes)) return { reason: "preview-stale" };
    return { mtimeMs, bytes };
  } catch {
    return { reason: "activity-unverified" };
  }
}

/** Execute reversible move from sessions/ to sessions-archive/. */
export async function runArchive(home, items, options = {}, nowMs = Date.now()) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { ok: false, reason: "home-unavailable", moved: 0, failed: [] };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, reason: "no-items", moved: 0, failed: [] };
  }
  const activeGuardMinutes = Math.max(1, Number(options.activeGuardMinutes ?? DEFAULT_ACTIVE_GUARD_MINUTES) || DEFAULT_ACTIVE_GUARD_MINUTES);
  const activeCutoffMs = nowMs - activeGuardMinutes * 60_000;
  const block = await storageBlock(home);
  if (block) return { ok: false, reason: block, movedCount: 0, moved: [], failed: [] };
  const checkProtection = protectionCheck(options);

  const sessionsRoot = path.join(home, "sessions");
  const archiveRoot = path.join(home, ARCHIVE_DIRNAME);
  const index = await readArchiveIndex(home);
  const existingKeys = new Set(index.entries.map((e) => `${e.workspace}/${e.sessionId}`));

  const moved = [];
  const failed = [];

  for (const raw of items) {
    const workspace = raw?.workspace;
    const sessionId = raw?.sessionId;
    if (!isSafeSegment(workspace) || !isSafeSegment(sessionId)) {
      failed.push({ workspace, sessionId, reason: "invalid-segment" });
      continue;
    }
    const protection = await checkProtection(raw);
    if (protection) {
      failed.push({ workspace, sessionId, reason: protection });
      continue;
    }
    const src = path.join(sessionsRoot, workspace, sessionId);
    const dst = path.join(archiveRoot, workspace, sessionId);
    if (!isInsideRoot(sessionsRoot, src) || !isInsideRoot(archiveRoot, dst)) {
      failed.push({ workspace, sessionId, reason: "path-escape" });
      continue;
    }
    if (!(await pathExists(src))) {
      failed.push({ workspace, sessionId, reason: "not-found" });
      continue;
    }
    if (await pathExists(dst)) {
      failed.push({ workspace, sessionId, reason: "already-archived" });
      continue;
    }

    try {
      const title = (typeof raw.title === "string" && raw.title.trim())
        ? raw.title.trim().slice(0, 80)
        : await readSessionTitle(home, sessionId);
      const check = await checkActivity(src, raw, activeCutoffMs);
      if (check.reason) {
        failed.push({ workspace, sessionId, reason: check.reason });
        continue;
      }
      const id = hostId(sessionId);
      const wsMeta = await detachFromWorkspaceRegistry(options.workspaceRegistry, id);
      try {
        if (options.workspaceRegistry) {
          const guard = await checkProtection(raw);
          if (guard) throw Object.assign(new Error(guard), { code: guard });
          const finalCheck = await checkActivity(src, check, activeCutoffMs);
          if (finalCheck.reason) throw Object.assign(new Error(finalCheck.reason), { code: finalCheck.reason });
        }
        await moveDirectorySafe(src, dst);
      } catch (err) {
        if (wsMeta.detachedFromSidebar || wsMeta.removedFromOfficialArchive) {
          const rollback = await attachToWorkspaceRegistry(options.workspaceRegistry, { ...wsMeta, sessionId: id });
          if ((wsMeta.detachedFromSidebar && rollback.workspaceStatus !== "attached") ||
              (wsMeta.removedFromOfficialArchive && rollback.officialArchiveStatus !== "restored")) {
            failed.push({ workspace, sessionId, reason: "registry-restore-failed" });
            continue;
          }
        }
        throw err;
      }
      const projCacheMoved = await archiveProjCacheIfPresent(home, sessionId);
      const key = `${workspace}/${sessionId}`;
      const entry = {
        workspace,
        sessionId,
        title,
        projCacheArchived: projCacheMoved,
        originWorkspaceId: wsMeta.originWorkspaceId,
        wasOfficialArchived: wsMeta.wasOfficialArchived,
        bytes: check.bytes,
        mb: +(check.bytes / 1_048_576).toFixed(2),
        originalMtimeMs: check.mtimeMs,
        archivedAt: new Date(nowMs).toISOString()
      };
      if (!existingKeys.has(key)) {
        index.entries.push(entry);
        existingKeys.add(key);
      }
      moved.push(entry);
    } catch (err) {
      failed.push({ workspace, sessionId, reason: err?.code || "move-failed" });
    }
  }

  if (moved.length > 0) {
    await writeArchiveIndex(home, index);
  }

  const reasonCounts = new Map();
  for (const f of failed) {
    const r = String(f?.reason || "unknown");
    reasonCounts.set(r, (reasonCounts.get(r) || 0) + 1);
  }
  const failedSummary = Array.from(reasonCounts.entries()).map(([reason, count]) => ({ reason, count }));

  return {
    ok: true,
    movedCount: moved.length,
    failedCount: failed.length,
    failedSummary,
    moved,
    failed
  };
}

/**
 * List & search archived sessions offline (without touching DSH sidebar).
 * Enriches returned entries with readable titles from `session_projcache` when missing.
 */
export async function listArchive(home, query = "", requestedPage = 1) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { ok: false, reason: "home-unavailable", totalCount: 0, matchedCount: 0, totalMB: 0, entries: [] };
  }
  const index = await readArchiveIndex(home);
  const needle = String(query || "").trim().toLowerCase();

  // If searching, enrich titles on the fly for entries missing title (capped to keep fast)
  let pool = index.entries;
  if (needle) {
    const matched = [];
    for (const e of pool) {
      let title = e.title || "";
      if (!title) title = await readSessionTitle(home, e.sessionId);
      const hit =
        e.sessionId.toLowerCase().includes(needle) ||
        e.workspace.toLowerCase().includes(needle) ||
        title.toLowerCase().includes(needle) ||
        (e.archivedAt || "").toLowerCase().includes(needle);
      if (hit) matched.push(title && !e.title ? { ...e, title } : e);
    }
    pool = matched;
  }

  const totalBytes = pool.reduce((s, e) => s + (Number(e.bytes) || 0), 0);
  const pageSize = 50;
  const pageCount = Math.max(1, Math.ceil(pool.length / pageSize));
  const page = Math.min(pageCount, Math.max(1, Math.floor(Number(requestedPage)) || 1));
  const end = pool.length - (page - 1) * pageSize;
  const pageRaw = pool.slice(Math.max(0, end - pageSize), end).reverse();
  const entries = await Promise.all(
    pageRaw.map(async (e) => {
      if (e.title) return e;
      const t = await readSessionTitle(home, e.sessionId);
      return t ? { ...e, title: t } : e;
    })
  );

  return {
    ok: true,
    totalCount: index.entries.length,
    matchedCount: pool.length,
    page, pageCount, pageSize,
    totalMB: +(totalBytes / 1_048_576).toFixed(1),
    entries
  };
}

// DSH rejects duplicate JSONL ids across projects. Read directory names only,
// once per restore request, including sessions absent from the sidebar.
async function liveSessionIds(root) {
  const ids = new Set();
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return ids;
    throw err;
  }
  for (const project of projects) {
    // Match DSH listProjectDirs: hidden backup projects are still indexed.
    if (!project.isDirectory() || project.name.startsWith(".dsh-mkdir-")) continue;
    for (const name of await readdir(path.join(root, project.name))) ids.add(keyOf(hostId(name)));
  }
  return ids;
}

/**
 * Restore archived sessions back to `$DSH_HOME/sessions/<workspace>/<sessionId>`,
 * restoring both `session_projcache` and official `workspaceRegistry` attachment.
 */
export async function restoreArchive(home, items, options = {}) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { ok: false, reason: "home-unavailable", restoredCount: 0, failed: [] };
  }
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, reason: "no-items", restoredCount: 0, failed: [] };
  }
  const block = await storageBlock(home);
  if (block) return { ok: false, reason: block, restoredCount: 0, failed: [] };
  const sessionsRoot = path.join(home, "sessions");
  const archiveRoot = path.join(home, ARCHIVE_DIRNAME);
  const index = await readArchiveIndex(home);
  const indexMap = new Map(index.entries.map((e) => [`${e.workspace}/${e.sessionId}`, e]));

  const restored = [];
  const failed = [];
  const restoredKeys = new Set();
  let liveIds;

  for (const raw of items) {
    const workspace = raw?.workspace;
    const sessionId = raw?.sessionId;
    if (!isSafeSegment(workspace) || !isSafeSegment(sessionId)) {
      failed.push({ workspace, sessionId, reason: "invalid-segment" });
      continue;
    }
    const src = path.join(archiveRoot, workspace, sessionId);
    const dst = path.join(sessionsRoot, workspace, sessionId);
    if (!isInsideRoot(archiveRoot, src) || !isInsideRoot(sessionsRoot, dst)) {
      failed.push({ workspace, sessionId, reason: "path-escape" });
      continue;
    }
    if (!(await pathExists(src))) {
      failed.push({ workspace, sessionId, reason: "archive-not-found" });
      continue;
    }
    if (await pathExists(dst)) {
      failed.push({ workspace, sessionId, reason: "destination-exists" });
      continue;
    }
    if (!liveIds) {
      try {
        liveIds = await liveSessionIds(sessionsRoot);
      } catch {
        failed.push({ workspace, sessionId, reason: "storage-unverified" });
        continue;
      }
    }
    const liveId = keyOf(hostId(sessionId));
    if (liveIds.has(liveId)) {
      failed.push({ workspace, sessionId, reason: "session-already-live" });
      continue;
    }
    try {
      await moveDirectorySafe(src, dst);
      liveIds.add(liveId);
      const cacheRestored = await restoreProjCacheIfPresent(home, sessionId);
      const indexed = indexMap.get(`${workspace}/${sessionId}`) || { workspace, sessionId };
      const placement = await attachToWorkspaceRegistry(options.workspaceRegistry, { ...indexed, sessionId: hostId(sessionId) });
      // restoredCount counts files returned to live storage. Never move them a
      // second time or leave a stale cold entry if sidebar placement failed.
      restoredKeys.add(`${workspace}/${sessionId}`);
      restored.push({ workspace, sessionId, ...placement,
        cacheStatus: cacheRestored ? "restored" : indexed.projCacheArchived ? "not-restored" : "not-required" });
    } catch (err) {
      failed.push({ workspace, sessionId, reason: err?.code || "restore-failed" });
    }
  }

  if (restoredKeys.size > 0) {
    index.entries = index.entries.filter((e) => !restoredKeys.has(`${e.workspace}/${e.sessionId}`));
    await writeArchiveIndex(home, index);
  }

  return {
    ok: true,
    restoredCount: restored.length,
    failedCount: failed.length,
    restored,
    failed
  };
}

/**
 * Reversibly clean up leftover ghost references for already-archived sessions:
 *  1. Moves leftover `storages/session_projcache/sessions/<id>.json` -> `sessions-archive/_projcache/`;
 *  2. Detaches ghost session IDs from DSH's live `workspaceRegistry` (sidebar & archivedSessionIds)
 *     via official API while recording original workspace metadata for 1-click restore.
 */
export async function syncArchiveCache(home, options = {}) {
  if (typeof home !== "string" || !home || !path.isAbsolute(home)) {
    return { ok: false, reason: "home-unavailable", migrated: 0, detachedFromSidebar: 0, removedFromOfficialArchive: 0, skipped: 0 };
  }
  const block = await storageBlock(home);
  if (block) return { ok: false, reason: block, movedCount: 0 };
  const checkProtection = protectionCheck(options);
  const index = await readArchiveIndex(home);
  let movedCount = 0;
  let titlesEnriched = 0;
  let detachedFromSidebar = 0;
  let removedFromOfficialArchive = 0;
  let dirty = false;

  for (const entry of index.entries) {
    if (!isSafeSegment(entry?.sessionId) || !isSafeSegment(entry?.workspace)) continue;
    if (await checkProtection(entry)) continue;
    if (!entry.title) {
      const t = await readSessionTitle(home, entry.sessionId);
      if (t) {
        entry.title = t;
        titlesEnriched++;
        dirty = true;
      }
    }
    const moved = await archiveProjCacheIfPresent(home, entry.sessionId);
    if (moved) {
      entry.projCacheArchived = true;
      movedCount++;
      dirty = true;
    }
    if (options.workspaceRegistry) {
      const wsMeta = await detachFromWorkspaceRegistry(options.workspaceRegistry, hostId(entry.sessionId));
      if (wsMeta.originWorkspaceId && !entry.originWorkspaceId) {
        entry.originWorkspaceId = wsMeta.originWorkspaceId;
        dirty = true;
      }
      if (wsMeta.wasOfficialArchived && !entry.wasOfficialArchived) {
        entry.wasOfficialArchived = true;
        dirty = true;
      }
      if (wsMeta.detachedFromSidebar) detachedFromSidebar++;
      if (wsMeta.removedFromOfficialArchive) removedFromOfficialArchive++;
    }
  }

  if (dirty) {
    await writeArchiveIndex(home, index);
  }

  return {
    ok: true,
    checkedCount: index.entries.length,
    movedCount,
    titlesEnriched,
    detachedFromSidebar,
    removedFromOfficialArchive,
    workspaceRegistryAvailable: !!options.workspaceRegistry
  };
}
