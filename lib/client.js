/**
 * dsh-light-guard — Browser half (self-contained client bundle).
 *
 * ZERO background polling, ZERO rAF loops, ZERO unsolicited network beacons.
 * Provides:
 *   1. Pure CSS offscreen rendering optimization (`content-visibility: auto`) + optional Hang Mode;
 *   2. Configurable SessionEventStream slimming (auto-yields if `dsh-lag-guard` is already active);
 *   3. "Performance Cockpit" settings section ("性能护航") with SVG health gauge, 2x2 preset cards,
 *      3 segmented tabs, visual storage bars, before/after delta snapshots, and reversible cold archiver.
 */
try {
window.__ModuleLoader__.load({
  id: "dsh-light-guard",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var h = React.createElement;

    var PLUGIN_NAME = "dsh-light-guard";
    var VERSION = "0.16.0";
    var PREVIEW_PAGE_SIZE = 50;
    var API_PREFIX = "dsh-light-guard";
    var LOCAL_CACHE_KEY = "dsh.lightGuard.config.v1";
    var SESSION_LOAD_CACHE_KEY = "dsh.lightGuard.sessionLoad.v1";
    var ONE_TIME_FULL_KEY = "dsh.lightGuard.oneTimeFull.v1";
    var SESSION_LOAD_MAX_ENTRIES = 200;
    var SOFT_RELOAD_KEY = "dsh.lightGuard.softReload.v1";
    var STYLE_ELEMENT_ID = "dsh-light-guard-style";
    var PATCHED_SELF = Symbol.for("dsh-light-guard.stream-patched.v1");
    var PATCHED_LAG_GUARD = Symbol.for("dsh-lag-guard.patched.v1");

    function readRendererMemoryNow() {
      var domNodes = typeof document !== "undefined" ? document.querySelectorAll("*").length : 0;
      var m = typeof performance !== "undefined" && performance.memory ? performance.memory : null;
      return {
        domNodes: domNodes,
        jsHeapUsedMB: m ? Math.round((m.usedJSHeapSize / 1048576) * 10) / 10 : null,
        jsHeapTotalMB: m ? Math.round((m.totalJSHeapSize / 1048576) * 10) / 10 : null,
        jsHeapLimitMB: m ? Math.round((m.jsHeapSizeLimit / 1048576) * 10) / 10 : null
      };
    }

    function readSoftReloadState() {
      try {
        if (typeof localStorage !== "undefined") {
          var raw = localStorage.getItem(SOFT_RELOAD_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") return parsed;
          }
        }
      } catch {}
      return { status: "untested" };
    }

    function writeSoftReloadState(st) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(SOFT_RELOAD_KEY, JSON.stringify(st));
        }
      } catch {}
    }

    // Circuit breaker: settle any pending soft-reload attempt on module boot
    (function settleSoftReloadOnBoot() {
      var st = readSoftReloadState();
      if (st && st.status === "pending" && typeof st.attemptAt === "number") {
        var elapsed = Date.now() - st.attemptAt;
        if (elapsed >= 0 && elapsed <= 20000) {
          // Wait briefly for initial render so afterDom/afterHeap reflect real post-reload state
          var finalize = function () {
            var after = readRendererMemoryNow();
            writeSoftReloadState(Object.assign({}, st, {
              status: "verified",
              afterHeapMB: after.jsHeapUsedMB,
              afterDom: after.domNodes,
              verifiedAt: Date.now()
            }));
          };
          if (typeof setTimeout === "function") setTimeout(finalize, 1200);
          else finalize();
        } else {
          writeSoftReloadState(Object.assign({}, st, {
            status: "failed",
            failedAt: Date.now()
          }));
        }
      }
    })();

    var DEFAULT_CFG = {
      preset: "heavy",
      cssOffscreenEnabled: true,
      streamGuardEnabled: true,
      adaptiveGuardEnabled: true,
      hangModeEnabled: false,
      sessionWarnEnabled: true,
      longUptimeWarnEnabled: true,
      maxMessages: 100,
      minMessages: 20,
      minTurns: 1,
      maxHeaderToolsChars: 120000,
      maxToolResultChars: 49152,
      maxToolCallArgsChars: 16384,
      sessionWarnMB: 5,
      archiveMinAgeDays: 30,
      archiveMinSizeMB: 0,
      expGpuLiteEnabled: false,
      expUltraLeanEnabled: false,
      expRepeatLogFoldEnabled: false,
      expStreamCoalesceMs: 0,
      exemptSessions: [],
      sessionPolicies: {},
      snapshots: []
    };

    var POLICY_LABELS = {
      inherit: "跟随全局",
      auto: "智能优化",
      ultra: "极致流畅",
      full: "完整内容"
    };

    var TIER_RANK = { light: 0, medium: 1, heavy: 2, extreme: 3 };
    var TIER_LABELS = { light: "轻量", medium: "中等", heavy: "偏重", extreme: "超重" };

    var runtimeConfig = loadCachedConfig();
    var sessionLoadCache = loadSessionLoadCache();
    // A trial only overlays the current policy. Restoration discards the overlay,
    // never writing an earlier settings snapshot back to the host.
    var trial = null;
    function trialBlock(id) {
      if (!enabledInstance || streamState.status !== "installed") return "unavailable";
      if (!runtimeConfig.streamGuardEnabled) return "disabled";
      if (!id) return "unknown-view";
      if (getExplicitSessionPolicy(id) === "full" || oneTimeFullSessions.has(id) ||
          (sessionStats.get(id) || {}).policy === "full-once") return "protected";
      return "";
    }

    function changeTrial(id, mode) {
      if (mode === "restore") {
        if (!trial || trial.id !== id) return "stale-trial";
        trial = null;
      } else {
        var reason = trialBlock(id);
        if (reason) return reason;
        if (mode !== "auto" && mode !== "ultra") return "invalid-mode";
        if (id !== mainViewSessionId()) return "stale-view";
        if (trial) return "already-active";
        trial = { id: id, mode: mode, previous: getExplicitSessionPolicy(id) };
      }
      notifyRecorder();
      return mode === "restore" ? "restored" : "started";
    }

    // Opened events also arrive for background sessions. Keep only counters.
    var sessionStats = new Map();
    var oneTimeFullSessions = loadOneTimeFullSessions();
    var streamRuntimeState = typeof WeakMap === "function" ? new WeakMap() : null;

    var streamState = {
      status: "idle", // "installed" | "yielded-to-lag-guard" | "unavailable" | "idle"
      opens: 0,
      records: 0,
      clampedRequests: 0,
      messagesSavedCap: 0,
      toolsCharsDropped: 0,
      resultsTrimmed: 0,
      argsTrimmed: 0,
      repeatLogsFolded: 0,
      trimmedChars: 0,
      lastOpenMs: 0,
      lastSession: null // { sessionId, policy, tier, resultsTrimmed, trimmedChars, totalChars, toolResultCount, cursor, at }
    };

    function loadSessionLoadCache() {
      try {
        if (typeof localStorage !== "undefined") {
          var raw = localStorage.getItem(SESSION_LOAD_CACHE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
          }
        }
      } catch {}
      return {};
    }

    function persistSessionLoadCache() {
      try {
        var keys = Object.keys(sessionLoadCache);
        if (keys.length > SESSION_LOAD_MAX_ENTRIES) {
          keys.sort(function (a, b) {
            return (Number(sessionLoadCache[b] && sessionLoadCache[b].updatedAt) || 0) -
                   (Number(sessionLoadCache[a] && sessionLoadCache[a].updatedAt) || 0);
          });
          var trimmed = {};
          for (var i = 0; i < SESSION_LOAD_MAX_ENTRIES; i++) {
            trimmed[keys[i]] = sessionLoadCache[keys[i]];
          }
          sessionLoadCache = trimmed;
        }
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(SESSION_LOAD_CACHE_KEY, JSON.stringify(sessionLoadCache));
        }
      } catch {}
    }

    function recordSessionLoad(sessionId, load) {
      if (!sessionId || typeof sessionId !== "string") return;
      var prev = Object.prototype.hasOwnProperty.call(sessionLoadCache, sessionId) ? sessionLoadCache[sessionId] : null;
      var entry = {
        tier: load.tier,
        chars: load.totalChars,
        toolResults: load.toolResultCount,
        cursor: load.cursor || 0,
        updatedAt: Date.now()
      };
      if (prev && typeof prev.title === "string" && prev.title) entry.title = prev.title;
      sessionLoadCache[sessionId] = entry;
      persistSessionLoadCache();
    }

    function loadOneTimeFullSessions() {
      var set = new Set();
      try {
        if (typeof sessionStorage !== "undefined") {
          var raw = sessionStorage.getItem(ONE_TIME_FULL_KEY);
          if (raw) {
            var arr = JSON.parse(raw);
            if (Array.isArray(arr)) {
              for (var i = 0; i < arr.length; i++) {
                if (typeof arr[i] === "string" && arr[i]) set.add(arr[i]);
              }
            }
          }
        }
      } catch {}
      return set;
    }

    function persistOneTimeFullSessions() {
      try {
        if (typeof sessionStorage !== "undefined") {
          sessionStorage.setItem(ONE_TIME_FULL_KEY, JSON.stringify(Array.from(oneTimeFullSessions)));
        }
      } catch {}
    }

    function resolveStreamSessionId(stream, request) {
      var candidates = [
        stream && stream.address && stream.address.sessionId,
        request && request.sessionId,
        stream && stream.sessionId
      ];
      for (var i = 0; i < candidates.length; i++) {
        var v = candidates[i];
        if (typeof v === "string" && v.length > 0 && v.length <= 200) return v;
      }
      return "";
    }

    function getExplicitSessionPolicy(sessionId) {
      if (!sessionId) return "inherit";
      var map = runtimeConfig && runtimeConfig.sessionPolicies;
      var val = map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId] : null;
      return (val === "auto" || val === "ultra" || val === "full") ? val : "inherit";
    }

    function getGlobalEffectiveMode() {
      if (!runtimeConfig.streamGuardEnabled) return "off";
      if (runtimeConfig.expUltraLeanEnabled) return "ultra";
      return runtimeConfig.adaptiveGuardEnabled !== false ? "auto" : "static";
    }

    function resolveEffectivePolicy(sessionId, stream) {
      if (!runtimeConfig.streamGuardEnabled) return "off";
      var rt = stream && streamRuntimeState ? streamRuntimeState.get(stream) : null;
      if (rt && rt.fullOnce) return "full-once";
      var explicit = getExplicitSessionPolicy(sessionId);
      if (trial && trial.id === sessionId && explicit !== "full") return trial.mode;
      if (explicit !== "inherit") return explicit;
      return getGlobalEffectiveMode();
    }

    function setSessionPolicyRemote(sessionId, mode) {
      var generation = instanceGeneration;
      return apiPost("session-policy", { sessionId: sessionId, mode: mode }).then(function (res) {
        if (generation !== instanceGeneration) return res;
        if (!res || !res.ok) throw new Error((res && res.reason) || "保存策略失败");
        if (trial && trial.id === sessionId && !res.skipped) trial = null;
        saveCachedConfig({ sessionPolicies: res.policies || {} });
        if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
          window.dispatchEvent(new Event("light-guard-policy"));
        }
        return res;
      });
    }

    function loadCachedConfig() {
      try {
        if (typeof localStorage !== "undefined") {
          var raw = localStorage.getItem(LOCAL_CACHE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object") {
              return Object.assign({}, DEFAULT_CFG, parsed);
            }
          }
        }
      } catch {}
      return Object.assign({}, DEFAULT_CFG);
    }

    function saveCachedConfig(cfg) {
      if (!enabledInstance) return;
      configRevision++;
      // Preserve existing local fields when merging partial/older host payloads
      runtimeConfig = Object.assign({}, DEFAULT_CFG, runtimeConfig, cfg || {});
      if (trial && (!runtimeConfig.streamGuardEnabled || getExplicitSessionPolicy(trial.id) !== trial.previous)) trial = null;
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(runtimeConfig));
        }
      } catch {}
      applyCssOptimization(runtimeConfig);
    }

    function apiUrl(subpath) {
      try {
        return new URL("api/" + API_PREFIX + "/" + subpath, document.baseURI).toString();
      } catch {
        return "/api/" + API_PREFIX + "/" + subpath;
      }
    }

    function apiGet(subpath) {
      return fetch(apiUrl(subpath), {
        method: "GET",
        headers: { "cache-control": "no-store" },
        credentials: "same-origin"
      }).then(function (r) {
        if (r.status === 404) return { ok: false, reason: "宿主接口未注册（404）：若刚安装/升级请重启一次 DSH；若重启后仍出现，请查看 DSH 宿主日志中的 [dsh-light-guard] 警告" };
        return r.json();
      });
    }

    function apiPost(subpath, body, method) {
      return fetch(apiUrl(subpath), {
        method: method || "POST",
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        credentials: "same-origin",
        body: JSON.stringify(body || {})
      }).then(function (r) {
        if (r.status === 404) return { ok: false, reason: "宿主接口未注册（404）：若刚安装/升级请重启一次 DSH；若重启后仍出现，请查看 DSH 宿主日志中的 [dsh-light-guard] 警告" };
        return r.json();
      });
    }

    // ── 1) Pure CSS Offscreen Optimization, Hang Mode & Experimental GPU Lite ─
    var SIDEBAR_ROW_SELECTOR = "[role='treeitem'][class*='sessionRow']";
    var CHAT_TURN_SELECTOR = "[data-chat-turn]:not([hidden]), [data-testid*='turn'], [class*='turnContainer'], [class*='messageItem']";
    var STEP_PROCESS_SELECTOR = "[data-step-process]:not([hidden])";

    function probeCssOffscreenHits() {
      if (typeof document === "undefined") return { sidebar: 0, chat: 0, steps: 0, styleInjected: false };
      var sidebar = 0;
      var chat = 0;
      var steps = 0;
      try { sidebar = document.querySelectorAll(SIDEBAR_ROW_SELECTOR).length; } catch {}
      try { chat = document.querySelectorAll(CHAT_TURN_SELECTOR).length; } catch {}
      try { steps = document.querySelectorAll(STEP_PROCESS_SELECTOR).length; } catch {}
      var styleEl = document.getElementById(STYLE_ELEMENT_ID);
      return { sidebar: sidebar, chat: chat, steps: steps, styleInjected: !!(styleEl && styleEl.textContent) };
    }

    function applyCssOptimization(cfg) {
      if (!enabledInstance || typeof document === "undefined" || !document.head) return;
      var existing = document.getElementById(STYLE_ELEMENT_ID);
      if (existing && existing !== ownedStyle) return;
      if (!cfg.cssOffscreenEnabled && !cfg.hangModeEnabled && !cfg.expGpuLiteEnabled) {
        if (existing && existing === ownedStyle) existing.remove();
        return;
      }
      var rules = [];
      if (cfg.cssOffscreenEnabled) {
        rules.push(
          SIDEBAR_ROW_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 34px; }",
          CHAT_TURN_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 120px; }"
        );
        if (cfg.preset === "heavy" || cfg.expUltraLeanEnabled || (typeof cfg.maxMessages === "number" && cfg.maxMessages <= 120)) {
          rules.push(
            STEP_PROCESS_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 48px; }"
          );
        }
      }
      if (cfg.hangModeEnabled) {
        // Targeted selectors ONLY — never use `*, *::before, *::after` which quadruples Blink style matching cost!
        rules.push(
          "[class*='spinner'], [class*='Spinner'], [class*='pulse'], [class*='Pulse'], [class*='loading'], [class*='Loading'] { animation: none !important; }",
          "[role='main'], main { scroll-behavior: auto !important; }"
        );
      }
      if (cfg.expGpuLiteEnabled) {
        // Targeted code-block height cap only (no global wildcard rules)
        rules.push(
          "pre { max-height: 280px !important; overflow: auto !important; contain: content; }"
        );
      }
      var cssText = rules.join("\n");
      if (!existing) {
        existing = document.createElement("style");
        existing.id = STYLE_ELEMENT_ID;
        ownedStyle = existing;
        document.head.appendChild(existing);
      }
      if (existing.textContent !== cssText) {
        existing.textContent = cssText;
      }
    }

    // ── 2) Configurable & Adaptive Stream Slimming (coexists with dsh-lag-guard) ─
    function clampMinPos(cfgVal, cap, forceWhenZero) {
      var n = Number(cfgVal) || 0;
      if (n <= 0) return forceWhenZero ? cap : 0;
      return Math.min(n, cap);
    }

    function higherTier(a, b) {
      if (!a) return b || "light";
      if (!b) return a;
      return (TIER_RANK[b] || 0) > (TIER_RANK[a] || 0) ? b : a;
    }

    function assessPageLoad(page, cursor) {
      var records = page && Array.isArray(page.records) ? page.records : [];
      var totalChars = 0;
      var toolResultCount = 0;
      var maxSingleToolChars = 0;
      for (var i = 0; i < records.length; i++) {
        var entry = records[i];
        if (!entry || typeof entry !== "object") continue;
        var ev = entry.event || entry;
        if (!ev || typeof ev !== "object") continue;
        var type = typeof ev.type === "string" ? ev.type : "";
        var data = ev.data && typeof ev.data === "object" ? ev.data : ev;
        var isTool = type.indexOf("tool") !== -1;
        if (isTool) {
          var toolChars = 0;
          if (typeof data.output === "string") toolChars += data.output.length;
          if (typeof data.content === "string") toolChars += data.content.length;
          var blocks = data.message && data.message.content;
          if (Array.isArray(blocks)) {
            for (var b = 0; b < blocks.length; b++) {
              if (blocks[b] && blocks[b].type === "text" && typeof blocks[b].text === "string") {
                toolChars += blocks[b].text.length;
              }
            }
          }
          if (toolChars > 0) {
            toolResultCount++;
            totalChars += toolChars;
            if (toolChars > maxSingleToolChars) maxSingleToolChars = toolChars;
          }
          if (typeof data.arguments === "string") totalChars += data.arguments.length;
        } else {
          var msgContent = data.message && data.message.content;
          if (typeof msgContent === "string") {
            totalChars += msgContent.length;
          } else if (Array.isArray(msgContent)) {
            for (var m = 0; m < msgContent.length; m++) {
              if (msgContent[m] && typeof msgContent[m].text === "string") {
                totalChars += msgContent[m].text.length;
              }
            }
          } else if (typeof data.text === "string") {
            totalChars += data.text.length;
          }
        }
      }
      var tier = "light";
      if (totalChars >= 900000 || toolResultCount >= 60 || maxSingleToolChars >= 120000) {
        tier = "extreme";
      } else if (totalChars >= 300000 || toolResultCount >= 25 || maxSingleToolChars >= 49152) {
        tier = "heavy";
      } else if (totalChars >= 80000 || toolResultCount >= 8 || maxSingleToolChars >= 16384) {
        tier = "medium";
      }
      return {
        tier: tier,
        recordCount: records.length,
        totalChars: totalChars,
        toolResultCount: toolResultCount,
        maxSingleToolChars: maxSingleToolChars,
        hasMore: !!(page && page.hasMore),
        cursor: typeof cursor === "number" ? cursor : 0
      };
    }

    function resolveLimitsForPolicy(policy, tier) {
      if (policy === "off" || policy === "full" || policy === "full-once") {
        return { enabled: false, maxHeaderToolsChars: 0, maxToolResultChars: 0, maxToolCallArgsChars: 0 };
      }
      if (policy === "ultra") {
        return {
          enabled: true,
          maxHeaderToolsChars: clampMinPos(runtimeConfig.maxHeaderToolsChars, 60000, true),
          maxToolResultChars: clampMinPos(runtimeConfig.maxToolResultChars, 4096, true),
          maxToolCallArgsChars: clampMinPos(runtimeConfig.maxToolCallArgsChars, 4096, false)
        };
      }
      if (policy === "auto") {
        if (tier === "extreme") {
          return {
            enabled: true,
            maxHeaderToolsChars: clampMinPos(runtimeConfig.maxHeaderToolsChars, 60000, false),
            maxToolResultChars: clampMinPos(runtimeConfig.maxToolResultChars, 4096, false),
            maxToolCallArgsChars: clampMinPos(runtimeConfig.maxToolCallArgsChars, 4096, false)
          };
        }
        if (tier === "heavy") {
          return {
            enabled: true,
            maxHeaderToolsChars: clampMinPos(runtimeConfig.maxHeaderToolsChars, 80000, false),
            maxToolResultChars: clampMinPos(runtimeConfig.maxToolResultChars, 16384, false),
            maxToolCallArgsChars: clampMinPos(runtimeConfig.maxToolCallArgsChars, 8192, false)
          };
        }
        if (tier === "medium") {
          return {
            enabled: true,
            maxHeaderToolsChars: clampMinPos(runtimeConfig.maxHeaderToolsChars, 120000, false),
            maxToolResultChars: clampMinPos(runtimeConfig.maxToolResultChars, 49152, false),
            maxToolCallArgsChars: clampMinPos(runtimeConfig.maxToolCallArgsChars, 16384, false)
          };
        }
        // light: preserve readability (default 49KB never cuts <16KB results; still respects explicit smaller user limits)
        return {
          enabled: true,
          maxHeaderToolsChars: Number(runtimeConfig.maxHeaderToolsChars) || 0,
          maxToolResultChars: Number(runtimeConfig.maxToolResultChars) || 0,
          maxToolCallArgsChars: Number(runtimeConfig.maxToolCallArgsChars) || 0
        };
      }
      // static
      return {
        enabled: true,
        maxHeaderToolsChars: Number(runtimeConfig.maxHeaderToolsChars) || 0,
        maxToolResultChars: Number(runtimeConfig.maxToolResultChars) || 0,
        maxToolCallArgsChars: Number(runtimeConfig.maxToolCallArgsChars) || 0
      };
    }

    function clampRequest(request, sessionId, policy) {
      if (policy === "off" || policy === "full" || policy === "full-once") return request;
      if (request === null || typeof request !== "object") return request;
      var baseMax = Math.max(10, Math.min(500, Math.floor(Number(runtimeConfig.maxMessages) || 120)));
      var max = baseMax;
      if (policy === "ultra") {
        max = Math.min(baseMax, 40);
      } else if (policy === "auto") {
        var cached = sessionId ? sessionLoadCache[sessionId] : null;
        if (cached && cached.tier === "extreme") max = Math.min(baseMax, 40);
        else if (cached && cached.tier === "heavy") max = Math.min(baseMax, 60);
        else if (cached && cached.tier === "medium") max = Math.min(baseMax, 100);
        else if (cached && cached.tier === "light") max = baseMax;
        else max = Math.min(baseMax, 100);
      }
      var wanted = typeof request.maxMessages === "number" ? request.maxMessages : max;
      if (wanted > max) {
        streamState.clampedRequests++;
        streamState.messagesSavedCap += (wanted - max);
      }
      var next = Object.assign({}, request, { maxMessages: Math.min(wanted, max) });
      if (request.turnWindow && typeof request.turnWindow === "object") {
        var minMessages = Math.min(
          Math.max(0, Math.floor(Number(runtimeConfig.minMessages) || 20)),
          next.maxMessages
        );
        var minTurns = Math.max(1, Math.floor(Number(runtimeConfig.minTurns) || 1));
        next.turnWindow = Object.assign({}, request.turnWindow, { minMessages: minMessages, minTurns: minTurns });
      }
      return next;
    }

    function elideText(text, limit) {
      return text.slice(0, limit) + foldNotice(text.length - limit);
    }

    function headTailNotice(hidden) {
      return "\n──────── [dsh-light-guard] 已折叠 " + hidden + " 字符（仅影响前端显示，保留开头 25% 与结尾 75%） ────────\n";
    }

    function elideTextHeadTail(text, limit) {
      if (limit < 64) return elideText(text, limit);
      var headLen = Math.max(16, Math.floor(limit * 0.25));
      var tailLen = limit - headLen;
      var hidden = text.length - limit;
      return text.slice(0, headLen) + headTailNotice(hidden) + text.slice(text.length - tailLen);
    }

    function isLikelyStructuredOrCode(text, lines) {
      var trimmed = text.trimStart ? text.trimStart() : text.replace(/^\s+/, "");
      if (!trimmed) return true;
      var ch0 = trimmed.charAt(0);
      if (ch0 === "{" || ch0 === "[" || ch0 === "<") return true;
      if (text.indexOf("```") !== -1) return true;
      if (/^diff --git /m.test(text) || /^@@ -\d+/m.test(text)) return true;
      if (/^[ \t]*\|.*\|[ \t]*$/m.test(text)) return true;
      // Sample up to 60 non-empty lines to detect indented source code or CSV/TSV
      var sampled = 0, codeLike = 0, commaCols = {}, tabCols = {}, commaRows = 0, tabRows = 0;
      for (var i = 0; i < lines.length && sampled < 60; i++) {
        var ln = lines[i];
        if (!ln || !ln.trim()) continue;
        sampled++;
        var clean = ln.charAt(ln.length - 1) === "\r" ? ln.slice(0, -1) : ln;
        if (/^\s*(?:def\s+\w+\s*\(|class\s+\w+|import\s+\w+|from\s+[\w.]+\s+import\b|function\s+\w+\s*\()/.test(clean)) {
          return true;
        }
        var indented = clean.charAt(0) === "\t" || clean.slice(0, 2) === "  ";
        if (indented && (/[{};=]|=>|\bfunction\b|\bconst\b|\breturn\b|\bdef\b|\bclass\b/.test(clean) || /^\s+[A-Za-z_][\w.]*\s*\([^)]*\)\s*$/.test(clean))) {
          codeLike++;
        }
        var cParts = clean.split(",");
        if (cParts.length >= 2) {
          commaRows++;
          commaCols[cParts.length] = (commaCols[cParts.length] || 0) + 1;
        }
        var tParts = clean.split("\t");
        if (tParts.length >= 2) {
          tabRows++;
          tabCols[tParts.length] = (tabCols[tParts.length] || 0) + 1;
        }
      }
      if (sampled >= 6 && (codeLike / sampled) >= 0.35) return true;
      if (sampled >= 6 && commaRows >= sampled * 0.5) {
        var cKeys = Object.keys(commaCols);
        for (var ci = 0; ci < cKeys.length; ci++) {
          if (commaCols[cKeys[ci]] >= sampled * 0.5) return true;
        }
      }
      if (sampled >= 6 && tabRows >= sampled * 0.5) {
        var tKeys = Object.keys(tabCols);
        for (var ti = 0; ti < tKeys.length; ti++) {
          if (tabCols[tKeys[ti]] >= sampled * 0.5) return true;
        }
      }
      return false;
    }

    // v4 results can carry only a call ID. Match it within this stream/page,
    // never across sessions, and keep no arguments or result text.
    function isTerminalToolEvent(ev, data, pending) {
      var toolName = data.name || data.toolName || data.tool || (data.message && data.message.name) || ev.toolName || ev.name;
      var id = data.callId || (data.message && data.message.toolCallId);
      var terminal = typeof toolName === "string" &&
        /^(bash|sh|zsh|shell|pwsh|powershell|cmd|terminal|exec|run_command|command|execute|run_shell|shell_command|exec_command)$/i.test(toolName.trim());
      if (ev.type === "tool/call" && pending && id) {
        pending.delete(id);
        if (terminal) pending.add(id);
        if (pending.size > 256) pending.delete(pending.values().next().value);
      }
      if (ev.type !== "tool/result") return false;
      var matched = pending && id && pending.delete(id);
      return toolName ? terminal : !!matched;
    }

    // Experimental opt-in: collapse >= 4 identical consecutive non-empty plain terminal log lines.
    function foldRepeatedLogLines(text) {
      if (typeof text !== "string" || text.length < 2048) return null;
      var lines = text.split("\n");
      if (lines.length < 8 || isLikelyStructuredOrCode(text, lines)) return null;
      var out = [];
      var groups = 0;
      var i = 0;
      while (i < lines.length) {
        var rawLine = lines[i];
        var cleanLine = rawLine.length > 0 && rawLine.charAt(rawLine.length - 1) === "\r"
          ? rawLine.slice(0, -1)
          : rawLine;
        var j = i + 1;
        if (cleanLine.length > 0 && cleanLine.length <= 300 && cleanLine.trim().length > 0 &&
            !/[,\t]/.test(cleanLine)) {
          while (j < lines.length) {
            var nextRaw = lines[j];
            var nextClean = nextRaw.length > 0 && nextRaw.charAt(nextRaw.length - 1) === "\r"
              ? nextRaw.slice(0, -1)
              : nextRaw;
            if (nextClean !== cleanLine) break;
            j++;
          }
        }
        var run = j - i;
        if (run >= 4) {
          out.push(cleanLine + "  × " + run);
          groups++;
        } else {
          for (var k = i; k < j; k++) out.push(lines[k]);
        }
        i = j;
      }
      if (groups === 0) return null;
      var next = out.join("\n");
      var saved = text.length - next.length;
      if (saved <= 0) return null;
      return { text: next, groups: groups, saved: saved };
    }

    function measureChars(val) {
      try {
        var s = JSON.stringify(val);
        return s ? s.length : 0;
      } catch {
        return 0;
      }
    }

    function foldNotice(hidden) {
      return "\n… [dsh-light-guard] 已折叠 " + hidden + " 字符（仅影响前端显示，原始日志与模型上下文未改动）";
    }

    // Only change the display copy. The controller can reuse frozen wire records.
    function slimEvent(entry, limits, localStats, pending) {
      if (!entry || typeof entry !== "object") return entry;
      if (limits && !limits.enabled) return entry;
      var ev = entry.event || entry;
      if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return entry;
      var isTool = ev.type.indexOf("tool") !== -1;
      if (!isTool && ev.type !== "request/header") return entry;
      var data = ev.data && typeof ev.data === "object" ? ev.data : ev;
      var next = data;

      var maxTools = limits ? limits.maxHeaderToolsChars : (Number(runtimeConfig.maxHeaderToolsChars) || 0);
      if (maxTools > 0 && ev.type === "request/header" && data.header && Array.isArray(data.header.tools) && data.header.tools.length > 0) {
        var chars = measureChars(data.header.tools);
        if (chars > maxTools) {
          next = Object.assign({}, data, { header: Object.assign({}, data.header, {
            toolsDropped: data.header.tools.length, toolsChars: chars, tools: []
          }) });
          streamState.toolsCharsDropped += chars;
        }
      }

      var maxRes = limits ? limits.maxToolResultChars : (Number(runtimeConfig.maxToolResultChars) || 0);
      var foldLogs = runtimeConfig.expRepeatLogFoldEnabled && isTool && isTerminalToolEvent(ev, data, pending);
      if (isTool && (maxRes > 0 || foldLogs)) {
        for (var field of ["output", "content"]) {
          if (typeof data[field] !== "string") continue;
          var curText = data[field];
          var changedField = false;
          var folded = foldLogs && foldRepeatedLogLines(curText);
          if (folded) {
            curText = folded.text;
            changedField = true;
            streamState.repeatLogsFolded += folded.groups;
            streamState.trimmedChars += folded.saved;
            if (localStats) localStats.trimmedChars += folded.saved;
          }
          if (maxRes > 0 && curText.length > maxRes) {
            var cut = curText.length - maxRes;
            streamState.trimmedChars += cut;
            curText = elideTextHeadTail(curText, maxRes);
            streamState.resultsTrimmed++;
            changedField = true;
            if (localStats) { localStats.resultsTrimmed++; localStats.trimmedChars += cut; }
          }
          if (changedField) {
            if (next === data) next = Object.assign({}, data);
            next[field] = curText;
          }
        }
        // v4 stores tool results as typed blocks. Share one budget across all
        // text blocks (head 25% + tail 75% when maxRes >= 64) and leave images,
        // errors, references and other non-text data intact.
        var blocks = data.message && data.message.content;
        if (ev.type === "tool/result" && Array.isArray(blocks)) {
          var workBlocks = blocks;
          var copied = false;
          if (foldLogs) {
            for (var fi = 0; fi < workBlocks.length; fi++) {
              var fb = workBlocks[fi];
              if (!fb || fb.type !== "text" || typeof fb.text !== "string") continue;
              var bFold = foldRepeatedLogLines(fb.text);
              if (bFold) {
                if (!copied) { workBlocks = workBlocks.slice(); copied = true; }
                workBlocks[fi] = Object.assign({}, fb, { text: bFold.text });
                streamState.repeatLogsFolded += bFold.groups;
                streamState.trimmedChars += bFold.saved;
                if (localStats) localStats.trimmedChars += bFold.saved;
              }
            }
          }
          if (maxRes > 0) {
            var totalTextLen = 0;
            for (var ti = 0; ti < workBlocks.length; ti++) {
              var tb = workBlocks[ti];
              if (tb && tb.type === "text" && typeof tb.text === "string") totalTextLen += tb.text.length;
            }
            if (totalTextLen > maxRes) {
              if (!copied) { workBlocks = workBlocks.slice(); copied = true; }
              var hidden = totalTextLen - maxRes;
              if (maxRes < 64) {
                var remaining = maxRes, firstCut = -1;
                for (var i = 0; i < workBlocks.length; i++) {
                  var block = workBlocks[i];
                  if (!block || block.type !== "text" || typeof block.text !== "string") continue;
                  var take = Math.min(remaining, block.text.length);
                  if (take < block.text.length) {
                    if (firstCut === -1) firstCut = i;
                    workBlocks[i] = Object.assign({}, block, { text: block.text.slice(0, take) });
                  }
                  remaining -= take;
                }
                if (firstCut !== -1) workBlocks[firstCut].text += foldNotice(hidden);
              } else {
                // Head 25% from front + Tail 75% from back across all text blocks
                var headBudget = Math.max(16, Math.floor(maxRes * 0.25));
                var tailBudget = maxRes - headBudget;
                var headKeep = new Array(workBlocks.length).fill(0);
                var tailKeep = new Array(workBlocks.length).fill(0);
                var remH = headBudget;
                for (var hi = 0; hi < workBlocks.length && remH > 0; hi++) {
                  var hb = workBlocks[hi];
                  if (!hb || hb.type !== "text" || typeof hb.text !== "string") continue;
                  var hTake = Math.min(remH, hb.text.length);
                  headKeep[hi] = hTake;
                  remH -= hTake;
                }
                var remT = tailBudget;
                for (var bi = workBlocks.length - 1; bi >= 0 && remT > 0; bi--) {
                  var bb = workBlocks[bi];
                  if (!bb || bb.type !== "text" || typeof bb.text !== "string") continue;
                  var avail = Math.max(0, bb.text.length - headKeep[bi]);
                  var tTake = Math.min(remT, avail);
                  tailKeep[bi] = tTake;
                  remT -= tTake;
                }
                var noticePlaced = false;
                for (var ci = 0; ci < workBlocks.length; ci++) {
                  var cb = workBlocks[ci];
                  if (!cb || cb.type !== "text" || typeof cb.text !== "string") continue;
                  var hK = headKeep[ci], tK = tailKeep[ci], len = cb.text.length;
                  if (hK + tK >= len) continue;
                  var hPart = hK > 0 ? cb.text.slice(0, hK) : "";
                  var tPart = tK > 0 ? cb.text.slice(len - tK) : "";
                  var sep = "";
                  if (!noticePlaced) {
                    sep = headTailNotice(hidden);
                    noticePlaced = true;
                  }
                  workBlocks[ci] = Object.assign({}, cb, { text: hPart + sep + tPart });
                }
              }
              streamState.trimmedChars += hidden;
              streamState.resultsTrimmed++;
              if (localStats) { localStats.resultsTrimmed++; localStats.trimmedChars += hidden; }
            }
          }
          if (copied) {
            next = Object.assign({}, next, { message: Object.assign({}, data.message, { content: workBlocks }) });
          }
        }
      }

      var maxArgs = limits ? limits.maxToolCallArgsChars : (Number(runtimeConfig.maxToolCallArgsChars) || 0);
      if (maxArgs > 0 && isTool && typeof data.arguments === "string" && data.arguments.length > maxArgs) {
        var argsCut = data.arguments.length - maxArgs;
        streamState.trimmedChars += argsCut;
        if (localStats) { localStats.trimmedChars += argsCut; }
        // The v4 UI can JSON.parse tool input. Keep a clearly marked display
        // preview instead of exposing syntactically broken JSON fragments.
        var args = elideText(data.arguments, maxArgs);
        if (ev.type === "tool/call" || /^\s*[\[{]/.test(data.arguments)) {
          args = JSON.stringify({ "dsh-light-guard": args });
        }
        next = Object.assign({}, next, { arguments: args });
        streamState.argsTrimmed++;
      }
      if (next === data) return entry;
      var updated = data === ev ? next : Object.assign({}, ev, { data: next });
      return ev === entry ? updated : Object.assign({}, entry, { event: updated });
    }

    function slimPage(page, limits, localStats, pending) {
      var records = page && page.records;
      if (!Array.isArray(records)) return page;
      streamState.records += records.length;
      if (!limits || !limits.enabled) return page;
      var copy = null;
      if (!pending && runtimeConfig.expRepeatLogFoldEnabled) pending = new Set();
      for (var i = 0; i < records.length; i++) {
        var updated = slimEvent(records[i], limits, localStats, pending);
        if (updated === records[i]) continue;
        if (!copy) copy = records.slice();
        copy[i] = updated;
      }
      return copy ? Object.assign({}, page, { records: copy }) : page;
    }

    // Keep ownership local to one installation. A later wrapper may still call a
    // captured guard after disposal, so detached wrappers must remain pass-through.
    var enabledInstance = true, releaseGuard = null, ownedStyle = null;
    var instanceGeneration = 0, configRevision = 0, configWrite = 0;
    function detachGuard() {
      enabledInstance = false;
      instanceGeneration++;
      configRevision++;
      configWrite++;
      if (releaseGuard) releaseGuard();
      releaseGuard = null;
      if (ownedStyle && typeof document !== "undefined" && document.getElementById(STYLE_ELEMENT_ID) === ownedStyle) {
        ownedStyle.remove();
      }
      ownedStyle = null;
      if (globalThis.__DSH_PERF_GUARD__ === diagnostics) delete globalThis.__DSH_PERF_GUARD__;
      if (globalThis.__DSH_PERF_GUARD_SNAPSHOT__ === snapshot) delete globalThis.__DSH_PERF_GUARD_SNAPSHOT__;
      streamState.status = "idle";
      streamRuntimeState = new WeakMap();
      sessionStats.clear();
      trial = null;
    }

    function installStreamGuard() {
      var controller;
      try {
        controller = require("@deepseek-ai/dsh-api-session-controller");
      } catch {
        streamState.status = "unavailable";
        return false;
      }
      var Stream = controller && controller.SessionEventStream;
      if (typeof Stream !== "function" || !Stream.prototype) {
        streamState.status = "unavailable";
        return false;
      }
      var proto = Stream.prototype;
      if (proto[PATCHED_LAG_GUARD] === true) {
        streamState.status = "yielded-to-lag-guard";
        return false;
      }
      if (proto[PATCHED_SELF] === true) {
        streamState.status = "installed";
        return true;
      }

      var origFollow = proto.follow;
      var origReadPage = proto.readPage;
      var attached = true;
      var hadFollow = Object.prototype.hasOwnProperty.call(proto, "follow");
      var hadPage = Object.prototype.hasOwnProperty.call(proto, "readPage");

      if (typeof origFollow === "function") {
        proto.follow = function perfGuardFollow(request, signal) {
          if (!attached) return origFollow.apply(this, arguments);
          var stream = this;
          var sessionId = resolveStreamSessionId(stream, request);
          var fullOnce = !!sessionId && oneTimeFullSessions.has(sessionId);
          var rt = { sessionId: sessionId, fullOnce: fullOnce, tier: null };
          var terminalCalls = new Set();
          if (streamRuntimeState) streamRuntimeState.set(stream, rt);
          var openPolicy = resolveEffectivePolicy(sessionId, stream);
          var t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
          var source = origFollow.call(stream, clampRequest(request, sessionId, openPolicy), signal);
          return (async function* () {
            for await (var frame of source) {
              if (!attached || (!runtimeConfig.streamGuardEnabled && !recording && (!frame || frame.type !== "opened"))) { yield frame; continue; }
              if (frame && typeof frame === "object") {
                if (frame.type === "opened" && frame.page && typeof frame.page === "object") {
                  var received = recording ? performance.now() : null;
                  // A failed or abandoned follow must not spend the reservation.
                  if (rt.fullOnce) {
                    rt.fullOnce = oneTimeFullSessions.delete(sessionId);
                    if (rt.fullOnce) persistOneTimeFullSessions();
                  }
                  if (!runtimeConfig.streamGuardEnabled && sessionId) {
                    // Remember a consumed one-shot reservation, never scan the disabled page.
                    sessionStats.delete(sessionId);
                    if (rt.fullOnce) {
                      sessionStats.set(sessionId, { sessionId: sessionId, policy: "full-once" });
                      if (sessionStats.size > SESSION_LOAD_MAX_ENTRIES) sessionStats.delete(sessionStats.keys().next().value);
                    }
                  }
                  if (!runtimeConfig.streamGuardEnabled && !recording) { yield frame; continue; }
                  var load = assessPageLoad(frame.page, frame.cursor);
                  rt.tier = load.tier;
                  if (sessionId && runtimeConfig.streamGuardEnabled) recordSessionLoad(sessionId, load);
                  var pagePolicy = resolveEffectivePolicy(sessionId, stream);
                  var pageLimits = resolveLimitsForPolicy(pagePolicy, load.tier);
                  var pageStats = { resultsTrimmed: 0, trimmedChars: 0 };
                  terminalCalls.clear();
                  var page = slimPage(frame.page, pageLimits, pageStats, terminalCalls);
                  if (recording) recordActivity("open", sessionId, null, load, pageStats, received, t0);
                  if (page !== frame.page) frame = Object.assign({}, frame, { page: page });
                  streamState.opens++;
                  var t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
                  streamState.lastOpenMs = +(t1 - t0).toFixed(1);
                  streamState.lastSession = {
                    sessionId: sessionId,
                    policy: pagePolicy,
                    tier: load.tier,
                    resultsTrimmed: pageStats.resultsTrimmed,
                    trimmedChars: pageStats.trimmedChars,
                    totalChars: load.totalChars,
                    toolResultCount: load.toolResultCount,
                    cursor: load.cursor,
                    at: Date.now()
                  };
                  if (sessionId && runtimeConfig.streamGuardEnabled) {
                    sessionStats.delete(sessionId);
                    sessionStats.set(sessionId, streamState.lastSession);
                    if (sessionStats.size > SESSION_LOAD_MAX_ENTRIES) sessionStats.delete(sessionStats.keys().next().value);
                  }
                } else if (frame.type === "entry" && frame.entry !== undefined) {
                  streamState.records++;
                  if (recording) recordActivity("tool", sessionId, frame.entry);
                  var livePolicy = resolveEffectivePolicy(sessionId, stream);
                  var liveTier = rt.tier || (sessionId && sessionLoadCache[sessionId] && sessionLoadCache[sessionId].tier) || "medium";
                  var liveLimits = resolveLimitsForPolicy(livePolicy, liveTier);
                  if (liveLimits.enabled) {
                    var liveStats = { resultsTrimmed: 0, trimmedChars: 0 };
                    var entry = slimEvent(frame.entry, liveLimits, liveStats, terminalCalls);
                    if (entry !== frame.entry) {
                      frame = Object.assign({}, frame, { entry: entry });
                      var stats = sessionStats.get(sessionId);
                      if (stats && streamRuntimeState && streamRuntimeState.get(stream) === rt) {
                        stats.resultsTrimmed += liveStats.resultsTrimmed;
                        stats.trimmedChars += liveStats.trimmedChars;
                        stats.policy = livePolicy;
                      }
                    }
                  }
                }
              }
              yield frame;
            }
          })();
        };
      }

      if (typeof origReadPage === "function") {
        proto.readPage = async function perfGuardReadPage(request, throughSeq, signal) {
          if (!attached || (!runtimeConfig.streamGuardEnabled && !recording)) return origReadPage.apply(this, arguments);
          var stream = this;
          var rt = streamRuntimeState ? streamRuntimeState.get(stream) : null;
          var sessionId = (rt && rt.sessionId) || resolveStreamSessionId(stream, request);
          var policy = resolveEffectivePolicy(sessionId, stream);
          var page = await origReadPage.call(stream, clampRequest(request, sessionId, policy), throughSeq, signal);
          if (!attached || (!runtimeConfig.streamGuardEnabled && !recording)) return page;
          policy = resolveEffectivePolicy(sessionId, stream);
          if (!page || typeof page !== "object") return page;
          var received = recording ? performance.now() : null;
          var load = assessPageLoad(page, throughSeq);
          var effectiveTier = policy === "auto" && rt && rt.tier ? higherTier(rt.tier, load.tier) : load.tier;
          if (rt) rt.tier = effectiveTier;
          if (sessionId && runtimeConfig.streamGuardEnabled) {
            var prev = sessionLoadCache[sessionId];
            if (!prev || (TIER_RANK[effectiveTier] || 0) >= (TIER_RANK[prev.tier] || 0)) {
              recordSessionLoad(sessionId, Object.assign({}, load, { tier: effectiveTier }));
            }
          }
          var limits = resolveLimitsForPolicy(policy, effectiveTier);
          if (!recording) return slimPage(page, limits);
          var pageStats = { resultsTrimmed: 0, trimmedChars: 0 };
          var output = slimPage(page, limits, pageStats);
          recordActivity("page", sessionId, null, load, pageStats, received);
          return output;
        };
      }

      var installedFollow = proto.follow, installedPage = proto.readPage;
      Object.defineProperty(proto, PATCHED_SELF, { value: true, enumerable: false, configurable: true });
      releaseGuard = function () {
        attached = false;
        if (proto.follow === installedFollow && installedFollow !== origFollow) {
          if (hadFollow) proto.follow = origFollow;
          else delete proto.follow;
        }
        if (proto.readPage === installedPage && installedPage !== origReadPage) {
          if (hadPage) proto.readPage = origReadPage;
          else delete proto.readPage;
        }
        delete proto[PATCHED_SELF];
      };
      streamState.status = "installed";
      return true;
    }

    applyCssOptimization(runtimeConfig);
    installStreamGuard();

    // A delayed GET must not undo a local edit, a newer read, or a new installation.
    function readCurrentConfig() {
      var revision = ++configRevision;
      return apiGet("config").then(function (res) {
        return enabledInstance && revision === configRevision ? res : null;
      });
    }
    function refreshConfig() {
      if (typeof fetch !== "function") return;
      try {
        readCurrentConfig().then(function (res) {
          if (res && res.ok && res.value) saveCachedConfig(res.value);
        }).catch(function () {});
      } catch {}
    }
    refreshConfig();

    function topHeavyDom(limit) {
      if (typeof document === "undefined") return [];
      var max = Math.max(1, Math.min(30, Number(limit) || 10));
      var all = document.querySelectorAll("div, section, main, aside, ul, ol, article");
      var list = [];
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var cnt = el.getElementsByTagName("*").length;
        if (cnt >= 50) {
          list.push({
            tag: el.tagName.toLowerCase(),
            id: el.id || "",
            cls: String(el.className || "").slice(0, 60),
            descendants: cnt
          });
        }
      }
      list.sort(function (a, b) { return b.descendants - a.descendants; });
      return list.slice(0, max);
    }

    function snapshot() {
      return {
        version: VERSION,
        config: Object.assign({}, runtimeConfig),
        streamState: Object.assign({}, streamState),
        sessionLoadCache: Object.assign({}, sessionLoadCache),
        oneTimeFullSessions: Array.from(oneTimeFullSessions),
        cssActive: typeof document !== "undefined" && !!document.getElementById(STYLE_ELEMENT_ID)
      };
    }

    // Window-scoped recorder. Only lifecycle changes notify the settings tree.
    // Keep the raw view key in the active closure, never in any sample or report.
    var recording = null, result = null, recorderListeners = new Set();
    var recordingSerial = 0, recorderSupported = true;

    function heapEstimate() {
      try {
        var n = performance.memory.usedJSHeapSize;
        if (Number.isFinite(n) && n >= 0) return Math.round(n / 1048576);
      } catch {}
      return null;
    }

    function recordingSummary() {
      var r = recording || result;
      return {
        running: !!recording, supported: recorderSupported, startedAt: r && r.startedAt, finishedAt: r && r.finishedAt,
        frames: r ? r.frames : 0, totalMs: r ? Math.round(r.totalMs) : 0,
        mode: r && r.mode, serial: r ? r.serial : 0,
        topScripts: r ? r.scripts.map(function (ms, i) {
          return { name: i ? "脚本 #" + i : "未知脚本", ms: Math.round(ms) };
        }).filter(function (s) { return s.ms > 0; }).sort(function (a,b) { return b.ms - a.ms; }).slice(0,6) : []
      };
    }

    function notifyRecorder() {
      var summary = recordingSummary();
      recorderListeners.forEach(function (fn) { try { fn(summary); } catch {} });
    }

    function transition(status, reason) { return { status: status, reason: reason }; }

    function marker(r, kind, at, extra) {
      if (r.marks.length >= 128) { r.contextLost = true; return; }
      r.marks.push(Object.assign({ kind: kind, at: at, hidden: r.hidden, view: r.view }, extra));
    }

    function observePanel(fn) {
      recorderListeners.add(fn);
      if (currentRecording() && recorderListeners.size === 1) marker(recording, "panelOpen", performance.now() - recording.start);
      fn(recordingSummary());
      return function () {
        recorderListeners.delete(fn);
        if (currentRecording() && !recorderListeners.size) {
          marker(recording, "panelClose", performance.now() - recording.start);
          return transition("recording", "panel-hidden");
        }
      };
    }

    function currentRecording() {
      if (recording && performance.now() >= recording.end) stopRecording();
      return recording;
    }

    // Only numerical counters from the existing stream path. Never visit message text.
    function recordActivity(kind, id, entry, load, stats, received, sent) {
      try {
        var r = currentRecording();
        if (!r) return;
        if (kind === "tool" && (!entry || (entry.event || entry).type !== "tool/result")) return;
        var at = (received == null ? performance.now() : received) - r.start;
        if (!(at >= 0 && at < r.limit)) return;
        var slot = r.seconds[Math.floor(at / 1000)];
        slot[kind]++;
        var scope = r.scope(id);
        var extra = { scope: scope };
        if (load) {
          extra.chars = load.totalChars;
          extra.tier = load.tier;
          extra.tools = load.toolResultCount;
          extra.trimmed = stats.resultsTrimmed;
          if (kind === "open") extra.wait = Math.max(0, Math.round(received - sent));
        }
        marker(r, kind, at, extra);
      } catch {} // Diagnostics must never change a stream's yield or failure.
    }

    // Numeric, per-run keys for local ranking. No URLs, names or script objects retained.
    function countScripts(r, scripts) {
      if (!scripts || !scripts.length) { r.unknownFrames++; return; }
      for (var i = 0; i < scripts.length; i++) {
        var script = scripts[i], src = script.sourceURL, ms = script.duration, id = 0;
        if (!Number.isFinite(ms) || ms <= 0) continue;
        if (typeof src === "string" && src.length && src.length <= 2048) {
          var key = r.serial;
          for (var j = 0; j < src.length; j++) key = Math.imul(key ^ src.charCodeAt(j), 16777619);
          id = r.keys.indexOf(key);
          if (id < 0 && r.keys.length <= 32) id = r.keys.push(key) - 1;
          if (id < 0) { r.scriptLimit = true; id = 0; }
        }
        r.scripts[id] = (r.scripts[id] || 0) + ms;
      }
    }

    function collectEntries(r, entries, until) {
      for (var i = 0; i < entries.length; i++) {
        try {
          var e = entries[i], at = e.startTime - r.start, ms = e.duration;
          if (e.entryType !== r.mode || !Number.isFinite(e.startTime) || !(at >= 0 && at < until) ||
              !Number.isFinite(ms) || ms <= 0) continue;
          var back = r.visibilityLost || r.hidden && at + ms > r.hiddenSince ||
            r.hiddenRanges.some(function (x) { return at < x[1] && at + ms > x[0]; });
          var index = Math.floor(at * 30 / r.limit);
          var sample = { at: at, ms: ms, back: back, index: index };
          r.frames++;
          r.totalMs += ms;
          r.longest = Math.max(r.longest, ms);
          if (!r.bars[index] || r.bars[index].ms < ms) r.bars[index] = sample;
          if (!back) {
            r.foreground++;
            var pos = r.peaks.length;
            if (pos < 64 || r.peaks[63].ms < ms) {
              while (pos && r.peaks[pos - 1].ms < ms) pos--;
              r.peaks.splice(pos, 0, sample);
              if (r.peaks.length > 64) r.peaks.pop();
            }
          }
          if (r.mode === "long-animation-frame") {
            var blocked = e.blockingDuration;
            if (!Number.isFinite(blocked) || blocked < 0 || blocked > ms) r.blocked = null;
            else if (r.blocked !== null) r.blocked += blocked;
            countScripts(r, e.scripts);
          }
        } catch { r.incomplete = true; r.blocked = null; }
      }
    }

    function watchRecording(r) {
      var main = "", lastKnown = "", generation = 0;
      function changeView() {
        if (currentRecording() !== r) return;
        var next = mainViewSessionId();
        if (main === next) return;
        main = next;
        r.view = next ? ++generation : 0;
        if (next && next !== lastKnown) noteView(r, next);
        marker(r, next && lastKnown && next !== lastKnown ? "switch" : "view", performance.now() - r.start);
        if (next) lastKnown = next;
      }
      var off = subscribeHostSessionsList(changeView);
      if (typeof off === "function") {
        r.cleanup.push(off);
        changeView();
      }
      r.scope = function (id) { return !main || !id || !off ? "unknown" : main === id ? "main" : "other"; };
      function visibility() {
        if (currentRecording() !== r || r.hidden === !!document.hidden) return;
        var at = performance.now() - r.start;
        r.hidden = !!document.hidden;
        if (r.hidden) r.hiddenSince = at;
        else {
          r.hiddenMs += at - r.hiddenSince;
          if (r.hiddenRanges.length < 64) r.hiddenRanges.push([r.hiddenSince, at]);
          else r.visibilityLost = true;
        }
        marker(r, r.hidden ? "hidden" : "visible", at);
      }
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", visibility);
        r.cleanup.push(function () { document.removeEventListener("visibilitychange", visibility); });
      }
      attachExit(r);
      function checkDeadline() {
        if (currentRecording() === r) r.timer = setTimeout(checkDeadline, Math.max(1, r.end - performance.now()));
      }
      checkDeadline();
    }

    function attachExit(r) {
      function leave() { if (recording === r || result === r) clearRecording(false, true); }
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("pagehide", leave);
        r.removeExit = function () { window.removeEventListener("pagehide", leave); };
      }
    }

    function startRecording(seconds, replace, compare) {
      if (currentRecording()) return transition("recording", "already-running");
      if (result && !replace) return transition("ready", "replace-cancelled");
      var limit = seconds === 120 ? 120000 : 30000;
      var r = {
        baseline: compare && result ? comparisonSample(result) : null,
        serial: ++recordingSerial, limit: limit, frames: 0, totalMs: 0, longest: 0, foreground: 0,
        keys: [null], scripts: [], unknownFrames: 0, peaks: [], bars: Array(30).fill(null), marks: [],
        seconds: Array.from({ length: limit / 1000 }, function () { return { tool: 0, open: 0, page: 0 }; }),
        hidden: typeof document !== "undefined" && !!document.hidden, hiddenSince: 0, hiddenMs: 0,
        hiddenRanges: [], view: 0, cleanup: [], finishedAt: null
      };
      var types = [];
      try { types = PerformanceObserver.supportedEntryTypes || []; } catch {}
      for (var type of ["long-animation-frame", "longtask"]) {
        var observer = null;
        try {
          if (!types.includes(type)) continue;
          r.start = performance.now();
          r.end = r.start + limit;
          observer = new PerformanceObserver(function (list, self) {
            if (recording !== r || (self && self !== r.observer)) return;
            try { collectEntries(r, list.getEntries(), Math.min(r.limit, performance.now() - r.start)); }
            catch { r.incomplete = true; r.blocked = null; }
            currentRecording();
          });
          observer.observe({ type: type, buffered: false });
          r.observer = observer;
          r.mode = type;
          r.blocked = type === "longtask" ? null : 0;
          break;
        } catch { try { if (observer) observer.disconnect(); } catch {} }
      }
      if (!r.observer) {
        recorderSupported = false;
        return transition("unsupported", "observer-unavailable");
      }
      r.startedAt = new Date().toISOString();
      r.heapStart = heapEstimate();
      r.panelStart = !!recorderListeners.size;
      recording = r;
      try {
        marker(r, "start", 0);
        watchRecording(r);
      } catch {
        releaseRecording(r);
        if (r.removeExit) r.removeExit();
        recorderSupported = false;
        return transition("unsupported", "observer-unavailable");
      }
      recorderSupported = true;
      if (result && result.removeExit) result.removeExit();
      result = null;
      notifyRecorder();
      return transition("recording", "started");
    }

    function releaseRecording(r) {
      recording = null;
      try { r.observer.disconnect(); } catch {}
      clearTimeout(r.timer);
      r.cleanup.forEach(function (off) { try { off(); } catch {} });
      delete r.cleanup;
      delete r.scope;
      delete r.keys;
      delete r.observer;
      delete r.timer;
    }

    function stopRecording() {
      var r = recording;
      if (!r) return transition(result ? "ready" : "idle", "already-stopped");
      r.elapsed = Math.min(r.limit, performance.now() - r.start);
      r.reason = r.elapsed >= r.limit ? "deadline" : "manual";
      try { collectEntries(r, r.observer.takeRecords(), r.elapsed); }
      catch { r.incomplete = true; r.blocked = null; }
      if (r.hidden) r.hiddenMs += r.elapsed - r.hiddenSince;
      r.finishedAt = new Date().toISOString();
      r.heapEnd = heapEstimate();
      r.panelEnd = !!recorderListeners.size;
      marker(r, "stop", r.elapsed);
      releaseRecording(r);
      r.truncated = !!(r.foreground > 64 || r.contextLost || r.visibilityLost || r.scriptLimit || r.incomplete);
      result = r;
      notifyRecorder();
      return transition("ready", r.reason);
    }

    function clearRecording(dispose, exit) {
      var r = recording || result;
      if (r && r.removeExit) r.removeExit();
      if (recording) releaseRecording(recording);
      result = null;
      notifyRecorder();
      if (dispose) recorderListeners.clear();
      return transition("idle", dispose || exit ? "disposed" : "cleared");
    }

    var eventLabels = {
      start: "开始记录", stop: "结束记录", panelOpen: "打开设置", panelClose: "关闭设置",
      hidden: "窗口转入后台", visible: "窗口回到前台", switch: "主视图切换",
      open: "历史首帧返回", page: "向前翻页", tool: "工具结果到达"
    };
    function secondsLabel(ms) { return (ms / 1000).toFixed(1) + " 秒"; }
    function modeLabel(r) { return r.mode === "longtask" ? "长任务" : "长动画帧"; }

    function contextAt(r, peak) {
      if (peak.back || r.contextLost || r.visibilityLost) return { near: [], advice: "上下文不完整或包含后台时段，无法判断原因。" };
      var view = 0;
      var events = [];
      for (var m of r.marks) {
        if (m.at <= peak.at && (m.kind === "switch" || m.kind === "view")) view = m.view;
        if (!m.hidden && eventLabels[m.kind] && Math.abs(m.at - peak.at) <= 1000) events.push(m);
      }
      function same(m) { return m.scope === "main" && !!view && m.view === view; }
      events.sort(function (a,b) {
        return Number(same(b)) - Number(same(a)) || Math.abs(a.at - peak.at) - Math.abs(b.at - peak.at);
      });
      var near = events.slice(0,3).sort(function (a,b) { return a.at - b.at; });
      var advice = "原因未确定。下次只复现滚动、打开历史或切换会话中的一项。";
      if (near.some(function (m) { return same(m) && TIER_RANK[m.tier] >= 2; })) {
        advice = "附近收到较重的历史页。可对同一会话分别试智能优化与极致流畅，两次都要确认重新加载了历史。";
      } else if (near.filter(function (m) { return same(m) && m.kind === "tool"; }).length >= 2 &&
                 r.peaks.some(function (p) { return p !== peak && Math.abs(p.at - peak.at) <= 1000; })) {
        advice = "工具结果集中到达。对比输出期间和结束后的滚动，条数不能代表每条的大小。";
      }
      return { near: near, advice: advice };
    }

    function eventLabel(m) {
      var scope = { main: "当时主视图", other: "其他会话", unknown: "会话未知" }[m.scope];
      return (scope ? scope + " · " : "") + eventLabels[m.kind];
    }

    // Export only fixed labels and numeric fields. Local script ranks, heap, titles,
    // absolute clocks and all other diagnostics stay outside the clipboard path.
    function recordingReport(r) {
      if (!r || !r.reason) return "";
      var lines = [
        "轻量护航 v" + VERSION + " · " + modeLabel(r),
        "覆盖 " + secondsLabel(r.elapsed) + "，后台 " + secondsLabel(r.hiddenMs) + "，" + (r.reason === "manual" ? "手动停止" : "到期停止"),
        "共 " + r.frames + " 次，前台 " + r.foreground + " 次，最长 " + Math.round(r.longest) + " ms，累计耗时 " + Math.round(r.totalMs) + " ms",
        "明细截断或不完整 " + (r.truncated ? "是" : "否")
      ];
      if (r.frames && r.blocked !== null) lines.push("总阻塞 " + Math.round(r.blocked) + " ms");
      r.peaks.slice(0,3).forEach(function (p) {
        var labels = contextAt(r, p).near.map(eventLabel);
        lines.push("前台 " + secondsLabel(p.at) + " · " + Math.round(p.ms) + " ms" + (labels.length ? " · 附近 " + labels.join(" / ") : ""));
      });
      return lines.join("\n");
    }

    function RecordingStatus(props) {
      var tick = React.useState(0)[1];
      React.useEffect(function () {
        var timer;
        function refresh() {
          clearTimeout(timer);
          if (currentRecording() && !document.hidden) {
            tick(function (n) { return n + 1; });
            timer = setTimeout(refresh, 1000);
          }
        }
        document.addEventListener("visibilitychange", refresh);
        refresh();
        return function () { clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
      }, []);
      var r = recording;
      if (!r) return null;
      var left = Math.max(0, Math.ceil((r.end - performance.now()) / 1000));
      return h("div", { style: recordRow },
        h("strong", null, "记录中 · 剩余 " + left + " 秒"),
        h("span", null, modeLabel(r) + " " + r.frames + " 次 · 可关闭设置去复现"),
        h("button", { style: btnBase, onClick: props.stop }, "停止并查看")
      );
    }

    var recordRow = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" };
    function contextLine(m) {
      return (m.at / 1000).toFixed(3) + " 秒 · " + eventLabel(m) +
        (m.wait != null ? " · 历史首帧等待 " + m.wait + " ms" : "") +
        (m.tier ? " · 本页" + TIER_LABELS[m.tier] + " · " + m.chars + " 字符 · 工具结果 " + m.tools + " 条 · 裁剪 " + m.trimmed + " 条" : "");
    }

    // Compare only adjacent runs. Keep numeric summaries and a window-local
    // fingerprint of the view sequence; neither is exported or persisted.
    var viewSeed = Math.floor(Math.random() * 4294967296);
    function noteView(r, id) {
      var key = r.viewKey == null ? viewSeed : r.viewKey;
      for (var i = 0; i < id.length; i++) key = Math.imul(key ^ id.charCodeAt(i), 16777619);
      r.viewKey = Math.imul(key ^ id.length, 16777619);
    }

    function comparisonSample(r) {
      var opens = 0, pages = 0, tools = 0, wait = 0, uncertain = false;
      var activity = 0;
      for (var m of r.marks) {
        if (m.scope === "unknown") uncertain = true;
        if (m.scope !== "main") continue;
        var kind = m.kind === "open" ? 1 : m.kind === "page" ? 2 : 3;
        activity = Math.imul(activity ^ (m.view * 4 + kind), 16777619);
        if (m.kind === "open") { opens++; wait += m.wait; }
        if (m.kind === "page") pages++;
        if (m.kind === "tool") tools++;
      }
      return {
        mode: r.mode, elapsed: r.elapsed, hidden: r.hiddenMs, count: r.foreground,
        peak: r.peaks.length ? Math.round(r.peaks[0].ms) : null,
        blocked: r.blocked === null || !r.frames ? null : Math.round(r.blocked),
        activity: activity, viewKey: r.viewKey, uncertain: uncertain || !r.view || r.truncated,
        opens: opens, pages: pages, tools: tools, wait: opens === 1 ? wait : null
      };
    }

    function comparisonReason(a, b) {
      if (a.mode !== b.mode) return "采样方式不同";
      if (!a.count || !b.count) return "有一次未捕获前台样本";
      if (a.hidden || b.hidden) return "含后台时段";
      if (a.uncertain || b.uncertain || a.viewKey == null || b.viewKey == null) return "会话或记录信息不完整";
      if (a.viewKey !== b.viewKey) return "主视图或切换顺序不同";
      if (a.opens !== b.opens || a.pages !== b.pages) return "历史加载或翻页次数不同，可能复用了缓存";
      if (a.tools !== b.tools) return "实时工具结果数量不同";
      if (a.activity !== b.activity) return "工具或历史事件对应的主视图或顺序不同";
      if (Math.abs(a.elapsed - b.elapsed) > Math.min(a.elapsed, b.elapsed) * 0.1) return "录制时长相差超过 10%";
      return "";
    }

    function Comparison(props) {
      var a = props.run.baseline, b = comparisonSample(props.run), reason = comparisonReason(a, b);
      function row(label, x, y, unit) {
        var valid = x != null && y != null;
        var delta = !reason && valid && unit ? (y > x ? "+" : "") + (y - x) + unit : "";
        return h("tr", null, h("th", { scope: "row", style: { fontWeight: 500 } }, label),
          h("td", null, x == null ? "—" : x + (unit || "")), h("td", null, y == null ? "—" : y + (unit || "")), h("td", null, delta));
      }
      return h("div", { style: { padding: "10px", background: "rgba(128,128,128,.08)", borderRadius: "8px" } },
        h("strong", null, reason ? "仅供并列查看 · " + reason : "两次记录对比"),
        h("table", { style: { width: "100%", textAlign: "left", fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" } },
          h("thead", null, h("tr", null, h("th", null, "观测项"), h("th", null, "上次"), h("th", null, "本次"), h("th", null, reason ? "" : "变化"))),
          h("tbody", null,
            row("采样", modeLabel(a), modeLabel(b)),
            row("覆盖", secondsLabel(a.elapsed), secondsLabel(b.elapsed)),
            row("前台次数", a.count, b.count, " 次"),
            row("前台最长", a.peak, b.peak, " ms"),
            (a.blocked != null || b.blocked != null) && row("总阻塞", a.blocked, b.blocked, " ms"),
            (a.opens || b.opens) ? row("单次历史首帧等待", a.wait, b.wait, " ms") : null)),
        h("small", null, "请核对两次操作、内容与缓存状态。差值仅描述这两次观测，不能证明策略效果。报告只含本次。"));
    }

    function TrialControls(props) {
      var active = trial;
      var id = active ? active.id : mainViewSessionId();
      var reason = trialBlock(id);
      var current = resolveEffectivePolicy(id);
      var next = current === "ultra" ? "auto" : "ultra";
      function click() {
        var status = changeTrial(id, active ? "restore" : next);
        props.message(status === "started" ? "试用已开启。请关闭设置，在同一会话复现操作。" :
          status === "restored" ? "已结束试用，后续加载沿用保存的策略。" : "会话或策略已变化，未开始试用。请重新查看。");
      }
      if (active) return h("div", { style: recordRow },
        h("strong", null, (mainViewSessionId() === id ? "当前会话" : "另一会话") + "正在试用「" + POLICY_LABELS[active.mode] + "」"),
        h("button", { style: btnBase, onClick: click }, "结束试用并恢复"),
        h("small", null, "仅在此窗口生效，刷新后自动结束。已加载的内容保持原样。"));
      if (reason) return h("small", null, {
        disabled: "会话流瘦身已关，无法试用。", unavailable: "当前流守卫不可用，无法试用。",
        "unknown-view": "回到对话后可为当前会话试用策略。", protected: "当前会话受完整内容设置保护，暂不可试用。"
      }[reason]);
      return h("div", { style: recordRow },
        h("button", { style: btnBase, onClick: click }, "当前会话试用" + POLICY_LABELS[next]),
        h("small", null, "仅此窗口的新输出与后续加载生效。随时恢复，刷新后结束，不改保存的策略。"));
    }

    function RecorderCard(props) {
      var duration = React.useState(30);
      var selection = React.useState(null);
      var preview = React.useState("");
      var feedback = React.useState("");
      var r = result;
      function button(label, fn, primary) {
        return h("button", { style: primary ? btnPrimary : btnBase, onClick: fn }, label);
      }
      async function copy() {
        try {
          await navigator.clipboard.writeText(preview[0]);
          feedback[1]("已复制预览内容");
        } catch { feedback[1]("无法访问剪贴板，请在预览框内全选复制。"); }
      }
      function details() {
        var peak = selection[0] === null ? r.peaks[0] : selection[0].peak;
        var selected = selection[0] === null ? peak && peak.index : selection[0].index;
        var ctx = peak && contextAt(r, peak);
        var step = r.limit / 30;
        var counts = r.seconds.reduce(function (sum, s) { return sum + s.tool; }, 0);
        var localScripts = recordingSummary().topScripts;
        return h("div", { style: { display: "grid", gap: "9px", gridTemplateColumns: "minmax(0,1fr)" } },
          r.baseline && h(Comparison, { run: r }),
          h("div", null, modeLabel(r) + " · " + secondsLabel(r.elapsed) + "（后台 " + secondsLabel(r.hiddenMs) + "）· " +
            (r.reason === "manual" ? "手动停止" : "到期停止") + " · 实时工具结果 " + counts + " 条"),
          h("strong", null, "共 " + r.frames + " 次，前台 " + r.foreground + " 次 · 最长 " + Math.round(r.longest) +
            " ms · 累计耗时 " + Math.round(r.totalMs) + " ms" + (r.frames && r.blocked !== null ? " · 总阻塞 " + Math.round(r.blocked) + " ms" : "")),
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(30,minmax(0,1fr))", gap: "2px" }, role: "group", "aria-label": "每段最长耗时，方向键选择" },
            r.bars.map(function (p, index) {
              var empty = index * step >= r.elapsed;
              var title = (index * step / 1000) + "–" + ((index + 1) * step / 1000) + " 秒 · " +
                (empty ? "未录制" : !p ? "无样本" : Math.round(p.ms) + " ms" + (p.back ? "（含后台或可见性未知）" : ""));
              function select() { selection[1]({ peak: p, index: index, title: title }); }
              return h("button", {
                key: index, title: title, "aria-label": title, "aria-pressed": index === selected,
                style: { position: "relative", border: 0, padding: 0, minWidth: 0, height: "74px", cursor: "pointer",
                  background: empty ? "transparent" : "rgba(128,128,128,.1)", borderBottom: "2px " + (empty ? "dashed" : "solid") + " rgba(128,128,128,.42)",
                  boxShadow: index === selected ? "0 0 0 2px currentColor" : "none", borderRadius: "3px", color: "inherit" },
                onClick: select, onKeyDown: function (e) {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  var next = e.key === "ArrowLeft" ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling;
                  if (next) { next.focus(); next.click(); }
                }
              }, p && h("span", { style: { position: "absolute", bottom: 0, left: 0, right: 0, borderRadius: "3px",
                height: Math.max(4, p.ms / r.longest * 100) + "%", background: p.back ? "#888" : "#3b82f6" } }));
            })),
          h("div", { style: { opacity: .8 } }, "0–" + (r.limit / 1000) + " 秒 · 每柱 " + step / 1000 + " 秒内最长一条 · 灰柱含后台或未知 · 虚线未录制"),
          !r.foreground && h("div", null, "这段时间没有捕获可用的前台记录。可延长录制，输入延迟、网络与模型等待可能不在采样范围内。"),
          r.truncated && h("div", null, "部分明细已截断或采样不完整，仅供参考。"),
          r.foreground > 0 && h("div", { style: recordRow }, "前台峰值",
            r.peaks.slice(0,3).map(function (p,i) {
              return h("button", { key: i, style: peak === p ? btnPrimary : btnBase,
                onClick: function () { selection[1]({ peak: p, index: p.index }); }
              }, secondsLabel(p.at) + " · " + Math.round(p.ms) + " ms");
            })),
          peak ? h("div", { style: { padding: "10px", background: "rgba(128,128,128,.08)", borderRadius: "8px" } },
            h("b", null, (peak.at / 1000).toFixed(3) + " 秒 · " + Math.round(peak.ms) + " ms" + (peak.back ? " · 含后台或未知" : " · 前台")),
            h("div", null, "前后 1 秒内的记录，仅表示时间接近"),
            ctx.near.map(function (m,i) { return h("div", { key: i }, contextLine(m)); }),
            h("div", { style: { marginTop: "5px" } }, ctx.advice)
          ) : selection[0] && h("div", null, selection[0].title),
          h("details", null, h("summary", { style: { cursor: "pointer" } }, "本地采样环境与活动"),
            h("div", null, "设置页由" + (r.panelStart ? "打开" : "关闭") + "到" + (r.panelEnd ? "打开" : "关闭") + "，面板自身也可能产生耗时。"),
            r.heapStart != null && r.heapEnd != null && h("div", null, "JS 堆估计 " + r.heapStart + " → " + r.heapEnd + " MB，不能据此判断泄漏。"),
            localScripts.length > 0 && h("div", null, "脚本耗时仅供本地参考，不能与帧耗时相加。", localScripts.map(function (s) { return s.name + " " + s.ms + " ms"; }).join(" / ")),
            r.unknownFrames > 0 && h("div", null, r.unknownFrames + " 次长帧的脚本信息未知。"),
            h("div", { style: { maxHeight: "160px", overflow: "auto" } },
              r.marks.map(function (m,i) { return eventLabels[m.kind] && h("div", { key: i }, m.hidden ? "后台 · " : "", contextLine(m)); }))),
          h("div", { style: recordRow },
            button("再录一次作对比", function () { props.start(r.limit / 1000, true); }),
            button(preview[0] ? "收起预览" : "预览脱敏报告", function () { feedback[1](""); preview[1](preview[0] ? "" : recordingReport(r)); }, true),
            button("清除本次结果", function () { clearRecording(false); })),
          preview[0] && h("div", null,
            h("textarea", { "aria-label": "脱敏报告", readOnly: true, value: preview[0], rows: 8,
              style: { width: "100%", boxSizing: "border-box", background: "transparent", color: "inherit", font: "inherit" } }),
            h("div", { style: recordRow }, button("复制预览内容", copy, true), h("span", { role: "status" }, feedback[0]))));
      }
      return h("section", { style: Object.assign({}, surfaceCard, { display: "grid", gap: "10px", lineHeight: 1.65, gridTemplateColumns: "minmax(0,1fr)" }) },
        h("div", { style: recordRow }, h("strong", { style: { fontSize: "14px", marginRight: "auto" } }, "卡顿记录器"),
          !recording && h("select", { value: duration[0], "aria-label": "记录时长", onChange: function (e) { duration[1](Number(e.target.value)); }, style: btnBase },
            h("option", { value: 30 }, "30 秒"), h("option", { value: 120 }, "2 分钟")),
          !recording && button(r ? "重新记录" : "开始记录", function () { props.start(duration[0]); }, true)),
        h("div", { style: { opacity: .8 } }, "仅记录当前窗口，关闭设置后继续。刷新或退出后丢失，不写入磁盘。"),
        !recording && !trial && h(TrialControls, { message: props.message }),
        r && details());
    }

    var diagnostics = {
      version: VERSION,
      snapshot: snapshot,
      topHeavyDom: topHeavyDom,
      loaf: recordingSummary
    };
    function exposeDiagnostics() {
      globalThis.__DSH_PERF_GUARD__ = diagnostics;
      globalThis.__DSH_PERF_GUARD_SNAPSHOT__ = snapshot;
    }
    exposeDiagnostics();

    // ── 3) Performance Cockpit Settings UI ───────────────────────────────────
    var PRESET_CARDS = [
      {
        key: "light",
        icon: "🍃",
        title: "轻量无感",
        badge: "零流干预",
        desc: "仅启用纯 CSS 离屏跳过与手动冷归档，完全不介入消息流，最稳妥。"
      },
      {
        key: "heavy",
        icon: "🚀",
        title: "重度长会话",
        badge: "推荐",
        desc: "流窗口裁剪（100 条）+ CSS 离屏 + 长驻提醒，适合多轮工具调用与长上下文。"
      },
      {
        key: "archive",
        icon: "📦",
        title: "海量历史档",
        badge: "治侧边栏",
        desc: "针对上千条历史对话堆积，侧重 14 天+ 冷归档与标题离线检索还原。"
      },
      {
        key: "debug",
        icon: "🔬",
        title: "插件排查档",
        badge: "揪元凶",
        desc: "侧重存储小文件膨胀体检、长驻提醒与插件增删前后 Δ 对比快照。"
      }
    ];

    function pad2(n) { return n < 10 ? "0" + n : String(n); }
    function formatLocalTime(isoOrMs) {
      if (!isoOrMs) return "";
      var d = new Date(isoOrMs);
      if (isNaN(d.getTime())) return String(isoOrMs).slice(5, 16).replace("T", " ");
      return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }
    function formatLocalDate(isoOrMs) {
      if (!isoOrMs) return "";
      var d = new Date(isoOrMs);
      if (isNaN(d.getTime())) return "";
      return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }

    function computeHealthScore(domNodes, scan) {
      if (!scan) return null;
      var score = 100;
      if (domNodes > 12000) score -= 28;
      else if (domNodes > 6000) score -= 14;
      else if (domNodes > 3000) score -= 5;
      if (scan.sessions.totalCount >= 1500) score -= 30;
      else if (scan.sessions.totalCount >= 500) score -= 15;
      else if (scan.sessions.totalCount >= 200) score -= 6;
      var crit = scan.warnings.filter(function (w) { return w.level === "critical"; }).length;
      var warn = scan.warnings.filter(function (w) { return w.level === "warn"; }).length;
      score -= Math.min(30, crit * 14 + warn * 6);
      return Math.max(12, Math.min(100, score));
    }

    function HealthGauge(props) {
      var score = props.score;
      var unscanned = score === null || score === undefined;
      var color = unscanned ? "rgba(128,128,128,0.55)" : score >= 80 ? "#10b981" : score >= 55 ? "#f59e0b" : "#ef4444";
      var label = unscanned ? "点击体检" : score >= 80 ? "状态流畅" : score >= 55 ? "略显偏重" : "建议减负";
      var arcLen = 125.6; // semicircle r=40 -> pi*40
      var filled = unscanned ? 0 : (score / 100) * arcLen;
      return h("div", { style: { display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minWidth: "112px" } },
        h("svg", { width: 108, height: 64, viewBox: "0 0 108 64", style: { overflow: "visible" } },
          h("path", { d: "M 14 54 A 40 40 0 0 1 94 54", fill: "none", stroke: "rgba(128,128,128,0.22)", strokeWidth: 9, strokeLinecap: "round" }),
          filled > 0 ? h("path", { d: "M 14 54 A 40 40 0 0 1 94 54", fill: "none", stroke: color, strokeWidth: 9, strokeLinecap: "round", strokeDasharray: filled.toFixed(1) + " " + arcLen }) : null,
          h("text", { x: 54, y: 44, textAnchor: "middle", fill: "currentColor", fontSize: unscanned ? "18" : "21", fontWeight: "700", opacity: unscanned ? 0.45 : 1 }, unscanned ? "--" : String(score)),
          h("text", { x: 54, y: 58, textAnchor: "middle", fill: color, fontSize: "10", fontWeight: "600" }, label)
        )
      );
    }

    function Pill(props) {
      var bg = props.bg || "rgba(128,128,128,0.14)";
      var color = props.color || "inherit";
      return h("span", {
        style: {
          display: "inline-block",
          padding: "2px 8px",
          borderRadius: "999px",
          fontSize: "11px",
          fontWeight: 600,
          background: bg,
          color: color,
          lineHeight: 1.4,
          whiteSpace: "nowrap"
        }
      }, props.children);
    }

    function DeltaPill(props) {
      var cur = props.cur, prev = props.prev, prefix = props.prefix;
      if (typeof prev !== "number") {
        return h(Pill, null, prefix + " " + cur);
      }
      var d = cur - prev;
      if (d === 0) return h(Pill, null, prefix + " " + cur + " (±0)");
      var worse = d > 0;
      return h(Pill, {
        bg: worse ? "rgba(239,68,68,0.14)" : "rgba(16,185,129,0.14)",
        color: worse ? "#ef4444" : "#10b981"
      }, prefix + " " + cur + " (" + (d > 0 ? "+" + d : String(d)) + ")");
    }

    var surfaceCard = {
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.18))",
      borderRadius: "12px",
      padding: "15px 17px",
      marginBottom: "12px",
      background: "var(--dsh-surface-2, rgba(128,128,128,0.035))",
      boxShadow: "0 1px 2px rgba(15,23,42,0.04)"
    };
    var btnBase = {
      padding: "6px 12px",
      borderRadius: "8px",
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.26))",
      background: "transparent",
      color: "inherit",
      cursor: "pointer",
      fontSize: "12px",
      fontWeight: 500,
      transition: "all 0.15s ease"
    };
    var btnPrimary = Object.assign({}, btnBase, {
      background: "var(--dsh-accent, #2563eb)",
      color: "#ffffff",
      borderColor: "transparent",
      boxShadow: "0 1px 2px rgba(37,99,235,0.24)"
    });
    var kpiTile = {
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.16))",
      borderRadius: "9px",
      padding: "8px 10px",
      background: "var(--dsh-surface-1, rgba(128,128,128,0.03))",
      fontVariantNumeric: "tabular-nums",
      minWidth: 0
    };

    var archiveReasons = {
      "sqlite-store": "检测到 SQLite 存储目录，已暂停文件归档、还原和缓存归位。请使用 DSH 官方归档。",
      "storage-unverified": "无法核实存储目录，已暂停文件操作。",
      "protection-unavailable": "无法读取保护名单，已暂停归档。",
      "protection-limit": "此类保护已达 500 条，请先解除不再需要的保护。",
      "host-unverified": "无法核实宿主状态",
      "host-active": "宿主仍有任务", "active-session-guard": "近期写入",
      "exempt": "会话保护", "workspace-exempt": "工作区保护", "pinned": "官方置顶"
    };

    function archiveReason(code) { return archiveReasons[code] || code || "未知错误"; }

    function changeProtection(kind, id, enabled) {
      return apiPost("archive/protection", { kind: kind, id: id, enabled: enabled }).then(function (res) {
        if (!res || !res.ok) throw new Error(archiveReason(res && res.reason));
        if (typeof window.dispatchEvent === "function") window.dispatchEvent(new Event("light-guard-protection"));
      });
    }

    function ProtectionMenu(props) {
      var id = String(props.sessionId || "").replace(/[^A-Za-z0-9._-]/g, function (ch) {
        return "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
      });
      var state = React.useState(null), enabled = state[0], setEnabled = state[1];
      var status = React.useState(""), message = status[0], setMessage = status[1];
      React.useEffect(function () {
        var alive = true;
        apiGet("archive/protection").then(function (res) {
          if (!alive) return;
          if (!res || !res.ok) throw new Error("无法读取保护名单");
          setEnabled(res.rules.some(function (rule) { return rule.kind === "session" && rule.id === id; }));
        }).catch(function () { if (alive) setMessage("保护名单不可用"); });
        return function () { alive = false; };
      }, [id]);
      if (!id) return null;
      return h("button", {
        type: "button", role: "menuitem", disabled: enabled === null || !!message,
        title: "仅影响轻量护航的文件冷归档，官方置顶与工作区保护独立生效",
        style: { display: "block", width: "100%", padding: "6px 10px", border: 0, color: "inherit",
          background: "transparent", textAlign: "left", font: "inherit", cursor: "pointer" },
        onClick: function (e) {
          e.stopPropagation();
          setMessage("正在保存…");
          changeProtection("session", id, !enabled).then(function () {
            setEnabled(!enabled); setMessage("");
          }).catch(function (err) { setMessage(err.message); });
        }
      }, message || (enabled === null ? "读取保护名单…" : enabled ? "解除此会话的护航保护" : "禁止护航冷归档"));
    }

    function readHostSessionsListSnapshot() {
      try {
        if (!activeHostCtx || typeof activeHostCtx.get !== "function") return null;
        var sessionsSvc = activeHostCtx.get("sessions", false);
        if (!sessionsSvc || !sessionsSvc.list) return null;
        if (typeof sessionsSvc.list.getSnapshot === "function") return sessionsSvc.list.getSnapshot();
        if (typeof sessionsSvc.list.get === "function") return sessionsSvc.list.get();
      } catch {}
      return null;
    }

    // Only call retainInfo(id) on explicit single-row inspection to avoid allocating
    // persistent root-scoped observables for thousands of historical sessions.
    function readSingleSessionRetainInfo(sessionId) {
      if (!sessionId) return null;
      try {
        if (!activeHostCtx || typeof activeHostCtx.get !== "function") return null;
        var sessionsSvc = activeHostCtx.get("sessions", false);
        if (!sessionsSvc || typeof sessionsSvc.retainInfo !== "function") return null;
        var obs = sessionsSvc.retainInfo(sessionId);
        if (!obs) return null;
        if (typeof obs.getSnapshot === "function") return obs.getSnapshot();
        if (typeof obs.get === "function") return obs.get();
      } catch {}
      return null;
    }

    function subscribeHostSessionsList(onChange) {
      try {
        if (!activeHostCtx || typeof activeHostCtx.get !== "function") return null;
        var sessionsSvc = activeHostCtx.get("sessions", false);
        if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.subscribe === "function") {
          return sessionsSvc.list.subscribe(onChange);
        }
      } catch {}
      return null;
    }

    function formatRetainSources(retainedBy) {
      if (!retainedBy || typeof retainedBy !== "object") return "未驻留";
      var labels = [];
      var sourceMap = {
        mainView: "主视图",
        conversation: "主视图",
        recentViews: "最近访问",
        draft: "草稿状态",
        subagent: "子代理"
      };
      var keys = Object.keys(retainedBy);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (!(retainedBy[k] > 0)) continue;
        var lbl = Object.prototype.hasOwnProperty.call(sourceMap, k) ? sourceMap[k] : k;
        if (labels.indexOf(lbl) === -1) labels.push(lbl);
      }
      return labels.length > 0 ? labels.join(" + ") : "未驻留";
    }

    function formatObsChars(chars) {
      var n = Number(chars) || 0;
      if (n >= 1000000) return (n / 1000000).toFixed(1) + "M 字符";
      if (n >= 1000) return Math.round(n / 1000) + "K 字符";
      return n + " 字符";
    }

    function SettingsPanel() {
      var _tab = React.useState("overview"); // "overview" | "sessions" | "doctor" | "archive"
      var activeTab = _tab[0], setActiveTab = _tab[1];
      var _adv = React.useState(false);
      var showAdv = _adv[0], setShowAdv = _adv[1];
      var _exp = React.useState(false);
      var showExp = _exp[0], setShowExp = _exp[1];
      var _loaf = React.useState(recordingSummary);
      var loaf = _loaf[0], setLoaf = _loaf[1];

      var _cfg = React.useState(runtimeConfig);
      var cfg = _cfg[0], setCfg = _cfg[1];
      var _hostUp = React.useState(0);
      var hostUptimeSec = _hostUp[0], setHostUptimeSec = _hostUp[1];
      var _verInfo = React.useState({ hostVersion: "", diskVersion: "", reloadCount: 0 });
      var verInfo = _verInfo[0], setVerInfo = _verInfo[1];
      var _reloading = React.useState(false);
      var reloading = _reloading[0], setReloading = _reloading[1];
      var _msg = React.useState("");
      var msg = _msg[0], setMsg = _msg[1];
      var _scan = React.useState(null);
      var scan = _scan[0], setScan = _scan[1];
      var _scanning = React.useState(false);
      var scanning = _scanning[0], setScanning = _scanning[1];
      var _archiving = React.useState(false);
      var archiving = _archiving[0], setArchiving = _archiving[1];
      var _rules = React.useState([]), rules = _rules[0], setRules = _rules[1];
      var _block = React.useState(""), archiveBlock = _block[0], setArchiveBlock = _block[1];
      var _preview = React.useState(null);
      var preview = _preview[0], setPreview = _preview[1];
      var _previewPage = React.useState(1);
      var previewPage = _previewPage[0], setPreviewPage = _previewPage[1];
      var requests = React.useState(function () { return { preview: 0, list: 0, rules: 0 }; })[0];
      var _includeSubagents = React.useState(false);
      var includeSubagents = _includeSubagents[0], setIncludeSubagents = _includeSubagents[1];
      var _selectedKeys = React.useState({});
      var selectedKeys = _selectedKeys[0], setSelectedKeys = _selectedKeys[1];
      var _archList = React.useState(null);
      var archList = _archList[0], setArchList = _archList[1];
      var _archQ = React.useState("");
      var archQ = _archQ[0], setArchQ = _archQ[1];
      var _snapLabel = React.useState("");
      var snapLabel = _snapLabel[0], setSnapLabel = _snapLabel[1];
      var _liveDom = React.useState({ domNodes: 0, longTasks: 0, maxLtMs: 0 });
      var liveDom = _liveDom[0], setLiveDom = _liveDom[1];
      var _srConfirm = React.useState(null); // "hero" | "doctor" | null
      var srConfirm = _srConfirm[0], setSrConfirm = _srConfirm[1];
      var _srState = React.useState(readSoftReloadState);
      var srState = _srState[0], setSrState = _srState[1];
      var _sessSearch = React.useState("");
      var sessSearch = _sessSearch[0], setSessSearch = _sessSearch[1];
      var _sessOnlyRetained = React.useState(false);
      var sessOnlyRetained = _sessOnlyRetained[0], setSessOnlyRetained = _sessOnlyRetained[1];
      var _sessSort = React.useState("load"); // "load" | "retained" | "recent"
      var sessSort = _sessSort[0], setSessSort = _sessSort[1];
      var _sessPage = React.useState(1);
      var sessPage = _sessPage[0], setSessPage = _sessPage[1];
      var _sessBatchConfirm = React.useState(false);
      var sessBatchConfirm = _sessBatchConfirm[0], setSessBatchConfirm = _sessBatchConfirm[1];
      var _sessBatchScope = React.useState("filtered"); // "filtered" | "all"
      var sessBatchScope = _sessBatchScope[0], setSessBatchScope = _sessBatchScope[1];
      var _sessBatchRunning = React.useState(false);
      var sessBatchRunning = _sessBatchRunning[0], setSessBatchRunning = _sessBatchRunning[1];
      var _sessListSnap = React.useState(readHostSessionsListSnapshot);
      var sessListSnap = _sessListSnap[0], setSessListSnap = _sessListSnap[1];
      var _sessDetailId = React.useState("");
      var sessDetailId = _sessDetailId[0], setSessDetailId = _sessDetailId[1];
      var _sessDetailInfo = React.useState(null);
      var sessDetailInfo = _sessDetailInfo[0], setSessDetailInfo = _sessDetailInfo[1];
      var _showCacheGuide = React.useState(false);
      var showCacheGuide = _showCacheGuide[0], setShowCacheGuide = _showCacheGuide[1];

      React.useEffect(function () {
        var alive = true;
        readCurrentConfig().then(function (res) {
          if (!alive || !res || !res.ok) return;
          if (res.value) {
            saveCachedConfig(res.value);
            setCfg(res.value);
          }
          if (typeof res.hostUptimeSec === "number") setHostUptimeSec(res.hostUptimeSec);
          setVerInfo({
            hostVersion: res.hostVersion || "",
            diskVersion: res.diskVersion || "",
            reloadCount: Number(res.reloadCount) || 0
          });
        }).catch(function () {});


        var nodes = typeof document !== "undefined" ? document.querySelectorAll("*").length : 0;
        setLiveDom({ domNodes: nodes, longTasks: 0, maxLtMs: 0 });

        var unobserve = observePanel(function (next) { if (alive) setLoaf(next); });

        var onPolicyUpdate = function () {
          if (alive) setCfg(Object.assign({}, runtimeConfig));
        };
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("light-guard-policy", onPolicyUpdate);
        }

        return function () {
          alive = false;
          requests.list++;
          requests.preview++;
          unobserve();
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("light-guard-policy", onPolicyUpdate);
          }
        };
      }, []);

      React.useEffect(function () {
        if (loaf.running || typeof PerformanceObserver !== "function") return;
        var obs, alive = true;
        try {
          obs = new PerformanceObserver(function (list) {
            if (!alive || recording) return;
            var entries = list.getEntries();
            if (!entries.length) return;
            setLiveDom(function (prev) {
              var max = prev.maxLtMs;
              for (var e of entries) max = Math.max(max, Math.round(e.duration));
              return { domNodes: prev.domNodes, longTasks: prev.longTasks + entries.length, maxLtMs: max };
            });
          });
          obs.observe({ entryTypes: ["longtask"] });
        } catch {}
        return function () { alive = false; if (obs) try { obs.disconnect(); } catch {} };
      }, [loaf.running]);

      function loadRules() {
        var requestId = ++requests.rules;
        apiGet("archive/protection?labels=1").then(function (res) {
          if (requestId !== requests.rules) return;
          if (!res || !res.ok) throw new Error("protection-unavailable");
          setRules(res.rules);
          setArchiveBlock(res.archiveBlock || "");
        }).catch(function () {
          if (requestId === requests.rules) setArchiveBlock("protection-unavailable");
        });
      }

      React.useEffect(function () {
        if (activeTab !== "archive" && activeTab !== "sessions") return;
        function refresh() {
          if (activeTab === "archive") resetPreview();
          loadRules();
        }
        loadRules();
        if (typeof window.addEventListener === "function") window.addEventListener("light-guard-protection", refresh);
        var unsubSessions = null;
        if (activeTab === "sessions") {
          setSessListSnap(readHostSessionsListSnapshot());
          unsubSessions = subscribeHostSessionsList(function () {
            setSessListSnap(readHostSessionsListSnapshot());
          });
        }
        return function () {
          requests.rules++;
          if (typeof window.removeEventListener === "function") window.removeEventListener("light-guard-protection", refresh);
          if (typeof unsubSessions === "function") {
            try { unsubSessions(); } catch {}
          }
        };
      }, [activeTab]);

      function editRule(kind, id, enabled) {
        setArchiving(true);
        changeProtection(kind, id, enabled).then(function () {
          setMsg((enabled ? "已加入保护名单" : "已解除手动保护") + "，请重新预览归档清单。");
        }).catch(function (err) { setMsg("保护设置失败：" + err.message); })
          .finally(function () { setArchiving(false); });
      }

      function persistConfig(next) {
        if (next.archiveMinAgeDays !== cfg.archiveMinAgeDays || next.archiveMinSizeMB !== cfg.archiveMinSizeMB) resetPreview();
        saveCachedConfig(next);
        setCfg(next);
        var order = ++configWrite;
        apiPost("config", { value: next }, "PUT").then(function (res) {
          if (order !== configWrite) return;
          if (res && res.ok && res.value) {
            saveCachedConfig(res.value);
            setCfg(res.value);
            setMsg("配置已保存（独立写入本插件目录，未触碰 cordis.patch.yml）");
          } else {
            setMsg("保存失败：" + ((res && res.reason) || "未知错误"));
          }
        }).catch(function (e) { setMsg("保存异常：" + e.message); });
      }

      function choosePreset(presetKey) {
        resetPreview();
        configRevision++;
        var order = ++configWrite;
        apiPost("config", { applyPreset: presetKey }, "POST").then(function (res) {
          if (order !== configWrite) return;
          if (res && res.ok && res.value) {
            saveCachedConfig(res.value);
            setCfg(res.value);
            setMsg("已切换至预设：" + presetKey);
          }
        }).catch(function (e) { setMsg("切换预设失败：" + e.message); });
      }

      function doScan(switchTab, silent) {
        setScanning(true);
        if (!silent) setMsg("正在只读体检 $DSH_HOME …");
        apiGet("scan").then(function (res) {
          setScanning(false);
          if (res && res.ok) {
            setScan(res.report);
            setLiveDom(function (p) {
              return Object.assign({}, p, { domNodes: document.querySelectorAll("*").length });
            });
            if (switchTab) setActiveTab("doctor");
            if (!silent) setMsg("体检完成（耗时 " + res.report.durationMs + " ms，发现 " + res.report.warnings.length + " 项提醒）");
          } else {
            if (!silent) setMsg("体检失败：" + ((res && res.reason) || "未知错误"));
          }
        }).catch(function (e) {
          setScanning(false);
          if (!silent) setMsg("体检异常：" + e.message);
        });
      }

      function previewItemKey(it) {
        return (it && it.workspace ? it.workspace : "") + "/" + (it && it.sessionId ? it.sessionId : "");
      }

      function resetPreview() {
        requests.preview++;
        setPreview(null);
        setSelectedKeys({});
        setPreviewPage(1);
      }

      function doPreviewArchive(overrideIncludeSubagents) {
        resetPreview();
        var requestId = requests.preview;
        var useSub = typeof overrideIncludeSubagents === "boolean" ? overrideIncludeSubagents : includeSubagents;
        setMsg("正在预览可归档历史会话…");
        apiPost("archive/preview", {
          minAgeDays: cfg.archiveMinAgeDays,
          minSizeMB: cfg.archiveMinSizeMB,
          includeSubagents: useSub
        }).then(function (res) {
          if (requestId !== requests.preview) return;
          if (res && res.ok) {
            var nextSel = {};
            var allItems = Array.isArray(res.items) ? res.items : [];
            for (var i = 0; i < Math.min(PREVIEW_PAGE_SIZE, allItems.length); i++) {
              // Default-select regular sessions; keep subagents unchecked until user opts in
              if (!allItems[i].isSubagent) {
                nextSel[previewItemKey(allItems[i])] = true;
              }
            }
            setPreview(res);
            setSelectedKeys(nextSel);
            var skipSub = res.skipped && res.skipped.subagent ? ("，已跳过 " + res.skipped.subagent + " 个子代理会话") : "";
            setMsg("预览完成：命中 " + res.selectedCount + " 个会话（" + res.totalMB + " MB）" + skipSub);
          } else {
            setMsg("预览失败：" + archiveReason(res && res.reason));
            loadRules();
          }
        }).catch(function (e) { if (requestId === requests.preview) setMsg("预览失败：" + e.message); });
      }

      function getCheckedArchiveItems() {
        if (!preview || !Array.isArray(preview.items)) return [];
        return preview.items.filter(function (it) { return !!selectedKeys[previewItemKey(it)]; });
      }

      function formatFailedReasons(res) {
        var summary = Array.isArray(res && res.failedSummary) ? res.failedSummary : null;
        if (summary && summary.length > 0) {
          return summary.map(function (s) { return archiveReason(s.reason) + " ×" + s.count; }).join("，");
        }
        if (Array.isArray(res && res.failed) && res.failed.length > 0) {
          var map = {};
          for (var i = 0; i < res.failed.length; i++) {
            var r = (res.failed[i] && res.failed[i].reason) || "unknown";
            map[r] = (map[r] || 0) + 1;
          }
          return Object.keys(map).map(function (k) { return k + " ×" + map[k]; }).join("，");
        }
        return "";
      }

      function finishWithSidebarRefresh(baseMsg, shouldRefresh) {
        setMsg(baseMsg);
        if (!shouldRefresh) return;
        refreshHostSessionsList().then(function (refreshed) {
          if (!refreshed) {
            setMsg(baseMsg + "（如侧栏未更新，请点「软刷新前端界面」）");
          }
        });
      }

      function doRunArchive() {
        var chosen = getCheckedArchiveItems();
        if (archiving || chosen.length === 0) return;
        setArchiving(true);
        setMsg("正在安全冷归档 " + chosen.length + " 个已选会话（只移不删）…");
        var items = chosen.map(function (it) {
          return { workspace: it.workspace, sessionId: it.sessionId, mtimeMs: it.mtimeMs, bytes: it.bytes };
        });
        apiPost("archive/run", { items: items }).then(function (res) {
          setArchiving(false);
          if (res && res.ok) {
            var failCount = Number(res.failedCount) || 0;
            var baseMsg;
            if (failCount > 0) {
              var detail = formatFailedReasons(res);
              baseMsg = "已安全归档 " + res.movedCount + " 个会话，失败/跳过 " + failCount + " 个" + (detail ? ("（原因：" + detail + "）") : "");
            } else {
              baseMsg = "已安全归档 " + res.movedCount + " 个会话到 sessions-archive/（随时可一键还原）";
            }
            resetPreview();
            doScan(false, true);
            loadArchiveList(archQ);
            finishWithSidebarRefresh(baseMsg, Number(res.movedCount) > 0);
          } else {
            setMsg("归档失败：" + archiveReason(res && res.reason));
            resetPreview(); loadRules();
          }
        }).catch(function (e) {
          setArchiving(false);
          setMsg("归档异常：" + e.message);
        });
      }

      function selectTab(id) {
        if (id === "archive" && activeTab !== "archive") loadArchiveList(archQ, 1);
        setActiveTab(id);
      }

      function loadArchiveList(q, page) {
        var requestId = ++requests.list;
        apiGet("archive/list?q=" + encodeURIComponent(q || "") + "&page=" + (page || 1)).then(function (res) {
          if (requestId !== requests.list) return;
          if (res && res.ok) setArchList(Object.assign({}, res, { query: q }));
          else setMsg("归档库读取失败，请重试");
        }).catch(function (e) { if (requestId === requests.list) setMsg("归档库读取失败：" + e.message); });
      }

      function doRestoreOne(entry) {
        apiPost("archive/restore", { items: [{ workspace: entry.workspace, sessionId: entry.sessionId }] }).then(function (res) {
          if (res && res.ok && res.restoredCount > 0) {
            loadArchiveList(archList ? archList.query : archQ, archList && archList.page);
            finishWithSidebarRefresh(
              "已成对还原会话「" + (entry.title || entry.sessionId) + "」及元数据缓存到热区",
              true
            );
          } else {
            setMsg("还原失败：" + (res && res.reason ? archiveReason(res.reason) : JSON.stringify(res && res.failed)));
          }
        }).catch(function (e) { setMsg("还原异常：" + e.message); });
      }

      function doSyncGhostCache() {
        setMsg("正在通过官方 workspaceRegistry 规范清理侧栏幽灵条目（只移不删）…");
        apiPost("archive/sync-cache", {}).then(function (res) {
          if (res && res.ok) {
            loadArchiveList(archQ);
            finishWithSidebarRefresh(
              "清理完成：侧栏摘除 " + (res.detachedFromSidebar || 0) + " 条幽灵会话 · 官方归档区清理 " +
              (res.removedFromOfficialArchive || 0) + " 条 · 归位缓存 " + (res.movedCount || 0) + " 个",
              (res.detachedFromSidebar || 0) > 0 || (res.movedCount || 0) > 0
            );
          } else {
            setMsg("清理失败：" + archiveReason(res && res.reason));
          }
        }).catch(function (e) { setMsg("清理异常：" + e.message); });
      }

      function doOpenFolder(relPath) {
        apiPost("open-folder", { relPath: relPath }).then(function (res) {
          if (res && res.ok) setMsg("已在系统文件管理器中打开：" + relPath);
          else setMsg("打开目录失败：" + ((res && res.reason) || "未知错误"));
        }).catch(function (e) { setMsg("打开目录异常：" + e.message); });
      }

      function doTakeSnapshot() {
        var curNodes = typeof document !== "undefined" ? document.querySelectorAll("*").length : liveDom.domNodes;
        setMsg("正在记录性能快照…");
        var generation = instanceGeneration;
        apiPost("snapshot", {
          label: snapLabel || "手动快照",
          domNodes: curNodes,
          longTasks: liveDom.longTasks,
          maxLtMs: liveDom.maxLtMs
        }).then(function (res) {
          if (generation !== instanceGeneration) return;
          if (res && res.ok) {
            var next = Object.assign({}, runtimeConfig, { snapshots: res.snapshots || [] });
            saveCachedConfig(next);
            setCfg(next);
            setSnapLabel("");
            setMsg("已记录快照：" + res.snapshot.label);
          } else {
            setMsg("记录快照失败：" + ((res && res.reason) || "未知错误"));
          }
        }).catch(function (e) { setMsg("记录快照异常：" + e.message); });
      }

      function doClearSnapshots() {
        var generation = instanceGeneration;
        apiPost("snapshot", { clear: true }).then(function (res) {
          if (generation !== instanceGeneration) return;
          if (res && res.ok) {
            var next = Object.assign({}, runtimeConfig, { snapshots: [] });
            saveCachedConfig(next);
            setCfg(next);
            setMsg("已清空对比快照");
          }
        }).catch(function () {});
      }

      function stopLoafProfiler() {
        stopRecording();
        setActiveTab("doctor");
      }

      function startLoafProfiler(seconds, compare) {
        if (result && !window.confirm(compare
          ? "将只保留上次的统计摘要，并用相同时限重新记录。请在同一会话重复相同操作。继续吗？"
          : "重新记录将替换上次结果，是否继续？")) return;
        var outcome = startRecording(seconds, true, compare);
        if (outcome.status === "unsupported") setMsg("当前内核不支持卡顿采样，可继续使用手动体检。");
        else setMsg("");
      }

      function doHotReloadHost() {
        setReloading(true);
        setMsg("正在热重载本插件后端模块（不重启 DSH）…");
        apiPost("reload", {}).then(function (res) {
          setReloading(false);
          if (res && res.ok) {
            setVerInfo({
              hostVersion: res.hostVersion || "",
              diskVersion: res.diskVersion || "",
              reloadCount: Number(res.reloadCount) || 0
            });
            setMsg("热重载成功：后端业务模块已更新至 v" + res.hostVersion + "（累计热重载 " + res.reloadCount + " 次）");
          } else {
            setMsg("热重载失败：" + ((res && res.reason) || "未知错误"));
          }
        }).catch(function (e) {
          setReloading(false);
          setMsg("热重载异常：" + e.message);
        });
      }

      function readRendererMemory() {
        return readRendererMemoryNow();
      }

      function executeSoftReload() {
        var before = readRendererMemoryNow();
        var next = {
          status: "pending",
          attemptAt: Date.now(),
          beforeHeapMB: before.jsHeapUsedMB,
          beforeDom: before.domNodes
        };
        writeSoftReloadState(next);
        setSrState(next);
        // Clean teardown of our own resources before triggering reload
        clearRecording(false);
        if (ownedStyle && ownedStyle.parentNode) ownedStyle.parentNode.removeChild(ownedStyle);
        if (typeof window !== "undefined" && window.location) {
          setTimeout(function () { window.location.reload(); }, 60);
        }
      }

      function diagnoseMemory(rMem, hMem) {
        var front = rMem && Number.isFinite(rMem.jsHeapUsedMB) && rMem.jsHeapUsedMB >= 0;
        var back = hMem && Number.isFinite(hMem.rssMB) && hMem.rssMB >= 0;
        var highHeap = front && rMem.jsHeapUsedMB >= 250;
        var highRss = back && (hMem.rssMB >= 1200 || (hMem.uptimeHours >= 24 && hMem.rssMB >= 800));
        var manyNodes = rMem && rMem.domNodes >= 6000;
        function verdict(badge, advice, level) {
          var colors = {
            neutral: ["#64748b", "rgba(128,128,128,.12)"],
            normal: ["#10b981", "rgba(16,185,129,.12)"],
            warn: ["#d97706", "rgba(245,158,11,.12)"]
          }[level || "neutral"];
          return { badge: badge, advice: advice, color: colors[0], bg: colors[1], suggestSoftReload: !!highHeap };
        }
        if (highHeap && highRss) return verdict("前后端读数偏高", "前端堆和宿主 RSS 均达到提醒阈值。软刷新仅重载前端，先保存草稿，再对比体检结果。", "warn");
        if (highRss) return verdict("宿主 RSS 偏高", "后端体检读数较高。软刷新无法释放宿主内存，建议任务结束后再测一次。", "warn");
        if (highHeap) return verdict("前端堆偏高", "前端 JS 堆估计达到提醒阈值。保存草稿后可尝试软刷新，单次读数不能判断泄漏。" + (back ? "" : " 后端尚未测量。"), "warn");
        if (manyNodes) return verdict("页面元素较多", "DOM 元素较多可能影响排版。用卡顿记录器复现滚动，元素数量不能代表内存占用。", "warn");
        if (!front && !back) return verdict("内存读数不足", "浏览器未提供有效堆读数。点击重新体检获取后端读数。");
        if (!back) return verdict("仅有前端读数", "前端 JS 堆未达到提醒阈值。点击重新体检获取后端读数。");
        if (!front) return verdict("仅有后端读数", "宿主 RSS 未达到提醒阈值。浏览器未提供有效堆读数。");
        return verdict("均未达到提醒阈值", "当前前端堆估计与上次体检的宿主 RSS 均低于提醒阈值。若仍有卡顿，可录制复现过程。", "normal");
      }

      function doCopySummaryForAI() {
        if (!scan) return;
        var rMem = readRendererMemory();
        var hMem = scan.hostMemory || null;
        var cHits = cfg.cssOffscreenEnabled ? probeCssOffscreenHits() : null;
        var env = scan.environment || null;
        var heavyList = env && Array.isArray(env.heavyBundles) ? env.heavyBundles : [];
        var lines = [
          "[dsh-light-guard 只读体检摘要 v" + VERSION + "]",
          "注意：以下为客观观测数据；第三方插件 storages/ 与附件目录请勿直接删除，仅可按对应插件说明处理。",
          "- 体检时间: " + scan.scannedAt,
          "- 前端内存与 DOM: DOM=" + rMem.domNodes + (rMem.jsHeapUsedMB !== null ? (" | JS堆=" + rMem.jsHeapUsedMB + " MB") : "") + " | 流守卫=" + streamState.status + " | 当前预设=" + cfg.preset,
          "- CSS 离屏命中: " + (cHits ? ("侧栏 " + cHits.sidebar + " / 对话 " + cHits.chat + " / 步骤 " + cHits.steps) : "已关闭"),
          "- 后端宿主内存: " + (hMem ? ("RSS=" + hMem.rssMB + " MB | Node堆=" + hMem.heapUsedMB + " MB | 已运行=" + hMem.uptimeHours + " h") : ("已运行=" + (hostUptimeSec / 3600).toFixed(1) + " h")),
          "- 扩展与存储模式: " + (env ? ("已启用 " + (env.totalBundles || 0) + " 个扩展（高开销 " + heavyList.length + " 个" + (heavyList.length > 0 ? (": " + heavyList.map(function (b) { return b.label; }).join("、")) : "") + "）| 存储=" + (env.sqliteSessionStoreDetected ? "SQLite" : "JSONL")) : "未采集"),
          "- 活跃会话: " + scan.sessions.totalCount + " 个 (" + scan.sessions.totalMB + " MB)，其中 30 天前 " + scan.sessions.buckets.olderThan30d.count + " 个 (" + scan.sessions.buckets.olderThan30d.mb + " MB)，近 7 天 " + scan.sessions.buckets.recent7d.count + " 个",
          "- 冷归档库: " + (archList ? archList.totalCount + " 个 (" + archList.totalMB + " MB)" : "未加载"),
          "- 插件存储 Top 目录 (只读): " + scan.storages.dirs.slice(0, 6).map(function (d) { return d.name + "=" + d.files + "文件/" + d.mb + "MB"; }).join("; ")
        ];
        var text = lines.join("\n");
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
              setMsg("已复制客观体检摘要（已附安全边界说明，可直接发给 AI 辅助排查）");
            }).catch(function () {
              setMsg("复制失败，请检查剪贴板权限");
            });
          }
        } catch {
          setMsg("当前环境不支持剪贴板写入");
        }
      }

      function buildRecommendations() {
        if (!scan) return [];
        var recs = [];
        // 1. Own capability: reversible cold archive
        if (scan.sessions.buckets.olderThan30d.count >= 50 || scan.sessions.totalCount >= 300) {
          recs.push({
            id: "rec-archive",
            scope: "本插件功能",
            text: "发现 " + scan.sessions.buckets.olderThan30d.count + " 个 30 天前旧会话（" + scan.sessions.buckets.olderThan30d.mb + " MB），可先预览清单再可逆冷归档（只移不删）以减轻侧边栏压力。",
            actionLabel: "去预览归档 →",
            onAction: function () { selectTab("archive"); doPreviewArchive(); }
          });
        }
        // 2. Own capability: render optimization
        if (liveDom.domNodes > 5000 && (!cfg.streamGuardEnabled || !cfg.cssOffscreenEnabled)) {
          recs.push({
            id: "rec-heavy",
            scope: "本插件功能",
            text: "当前页面 DOM 节点较多（" + liveDom.domNodes.toLocaleString() + "），可切换「重度长会话」预设开启流瘦身与 CSS 离屏跳过。",
            actionLabel: "切换重度预设",
            onAction: function () { choosePreset("heavy"); }
          });
        }
        // 3. External observation (read-only, strictly no destructive suggestion)
        var heavyDirs = (scan.storages.dirs || []).filter(function (d) { return d.severity !== "ok"; }).slice(0, 2);
        for (var i = 0; i < heavyDirs.length; i++) {
          (function (d) {
            recs.push({
              id: "rec-stor-" + d.name,
              scope: "只读观测",
              text: "storages/" + d.name + " 当前含 " + d.files.toLocaleString() + " 个文件（" + d.mb + " MB），属外部存储数据，请勿直接删除，可按对应插件说明核查。",
              actionLabel: "打开目录",
              onAction: function () { doOpenFolder(d.relPath || ("storages/" + d.name)); }
            });
          })(heavyDirs[i]);
        }
        // 4. Heavy bundles observation (DSH 0.3.x)
        var heavyB = scan.environment && Array.isArray(scan.environment.heavyBundles) ? scan.environment.heavyBundles : [];
        if (heavyB.length >= 4) {
          recs.push({
            id: "rec-heavy-bundles",
            scope: "只读观测",
            text: "当前同时启用了 " + heavyB.length + " 个高开销扩展（" + heavyB.map(function (b) { return b.label; }).join("、") + "），若感觉界面偏卡，可在插件页按需关闭暂不使用的扩展。",
            actionLabel: null
          });
        }
        // 5. Host uptime observation
        if (hostUptimeSec >= 43200) {
          recs.push({
            id: "rec-uptime",
            scope: "只读观测",
            text: "宿主已连续运行 " + (hostUptimeSec / 3600).toFixed(1) + " 小时，若界面偏涩，可在无活跃任务时正常重启一次 DSH 释放内存。",
            actionLabel: null
          });
        }
        return recs;
      }

      function applySingleSessionPolicy(sid, mode) {
        setSessionPolicyRemote(sid, mode).then(function () {
          setCfg(Object.assign({}, runtimeConfig));
          var label = POLICY_LABELS[mode] || mode;
          setMsg("已将所选会话设为「" + label + "」。已加载的历史将在下次重新加载时生效。");
        }).catch(function (err) {
          setMsg("保存单会话策略失败：" + (err && err.message || err));
        });
      }

      function buildActionableAdvice() {
        var items = [];
        var ls = sessionStats.get(mainViewSessionId());
        if (!trial && cfg.streamGuardEnabled && ls && getExplicitSessionPolicy(ls.sessionId) !== "full" && ls.policy !== "full-once" && ls.sessionId && (ls.resultsTrimmed >= 10 || ls.trimmedChars >= 50000 || ls.tier === "heavy" || ls.tier === "extreme")) {
          var curMode = getExplicitSessionPolicy(ls.sessionId);
          items.push({
            id: "advice-session-tools",
            title: "当前会话内容较多（" + (TIER_LABELS[ls.tier] || ls.tier) + "）",
            detail: "最近加载累计折叠 " + ls.resultsTrimmed + " 条工具结果，共省略 " + ls.trimmedChars.toLocaleString() + " 个字符。",
            actionLabel: curMode === "ultra" ? "切回智能优化" : "对此会话启用极致流畅",
            onAction: function () {
              if (sessionStats.get(mainViewSessionId()) !== ls) {
                setMsg("当前会话已切换或重新加载，未更改策略。请重新查看建议。");
                return;
              }
              applySingleSessionPolicy(ls.sessionId, curMode === "ultra" ? "auto" : "ultra");
            }
          });
        }
        if (scan && (scan.sessions.buckets.olderThan30d.count >= 30 || scan.sessions.totalCount >= 200)) {
          items.push({
            id: "advice-old-sessions",
            title: "历史会话堆积较多",
            detail: "检测到 " + scan.sessions.buckets.olderThan30d.count + " 条超过 30 天的历史会话（共 " + scan.sessions.buckets.olderThan30d.mb + " MB）。",
            actionLabel: "预览可归档清单",
            onAction: function () { selectTab("archive"); doPreviewArchive(); }
          });
        }
        if (liveDom.domNodes >= 6000 || liveDom.longTasks >= 3) {
          items.push({
            id: "advice-loaf",
            title: "页面渲染元素或长任务偏高",
            detail: "当前页面 " + liveDom.domNodes.toLocaleString() + " 个 DOM 节点" +
              (liveDom.longTasks > 0 ? ("，已观测到 " + liveDom.longTasks + " 次长任务（最长 " + liveDom.maxLtMs + " ms）") : "") + "。",
            actionLabel: "查看卡顿记录器",
            onAction: function () { setActiveTab("doctor"); }
          });
        }
        return items;
      }

      var actionableAdvice = buildActionableAdvice();
      var sessionPolicyEntries = Object.entries(cfg.sessionPolicies || {});

      var healthScore = computeHealthScore(liveDom.domNodes, scan);
      var recommendations = buildRecommendations();
      var streamBadge = !cfg.streamGuardEnabled
        ? { text: "流瘦身已关", bg: "rgba(128,128,128,0.16)", color: "inherit" }
        : streamState.status === "yielded-to-lag-guard"
          ? { text: "避让 dsh-lag-guard 共存", bg: "rgba(59,130,246,0.16)", color: "#3b82f6" }
          : streamState.status === "installed"
            ? { text: "流守卫已生效", bg: "rgba(16,185,129,0.16)", color: "#10b981" }
            : { text: "流守卫待命", bg: "rgba(245,158,11,0.16)", color: "#f59e0b" };
      var cssHits = cfg.cssOffscreenEnabled ? probeCssOffscreenHits() : null;
      var cssBadge = !cfg.cssOffscreenEnabled
        ? null
        : (cssHits && (cssHits.sidebar > 0 || cssHits.chat > 0))
          ? {
              text: "CSS 离屏：侧栏 " + cssHits.sidebar + " / 对话 " + cssHits.chat + (cssHits.steps > 0 ? (" · 步骤 " + cssHits.steps) : ""),
              bg: "rgba(16,185,129,0.14)",
              color: "#10b981"
            }
          : { text: "CSS 离屏：当前页 0 命中", bg: "rgba(245,158,11,0.16)", color: "#f59e0b" };

      var maxStorageFiles = 1;
      if (scan && scan.storages && scan.storages.dirs && scan.storages.dirs.length > 0) {
        maxStorageFiles = Math.max(1, scan.storages.dirs[0].files);
      }

      var tabs = [
        { id: "overview", label: "概览与预设" },
        { id: "sessions", label: "会话负载" },
        { id: "doctor", label: "体检与快照" + (scan && scan.warnings.length > 0 ? " (" + scan.warnings.length + ")" : "") },
        { id: "archive", label: "冷归档库" + (archList ? " (" + archList.totalCount + ")" : "") }
      ];

      var heroIsDesktop = typeof window !== "undefined" && window.location && window.location.protocol === "dsh-app:";
      var heroSr = readSoftReloadState();
      var heroSrFailed = heroSr && heroSr.status === "failed";
      var heroSrVerified = heroSr && heroSr.status === "verified";

      function renderSoftReloadConfirmBox(isDesktopEnv, verifiedEnv) {
        return h("div", { style: { marginTop: "10px", fontSize: "12px", padding: "10px 12px", borderRadius: "8px", background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.4)", lineHeight: 1.6 } },
          h("div", { style: { fontWeight: 700, marginBottom: "4px", color: "#f59e0b" } },
            isDesktopEnv && !verifiedEnv ? "使用前必看（请花 3 秒确认，别担心数据安全）" : "确认立即软刷新前端界面？"
          ),
          (recording || result) && h("strong", null, "软刷新会清除本次卡顿记录，请先复制需要的报告。"),
          h("div", null, "1. 作用：仅重载前端界面释放 Chromium 渲染内存，不重启后端、不中断后台正在运行的 Agent 任务；输入栏未发送的草稿请先复制保存。"),
          isDesktopEnv && !verifiedEnv
            ? h("div", null, "2. 兼容提醒：如果您装了多个第三方插件，个别插件在桌面端重载时可能触发 web-boot 报错弹窗。")
            : null,
          isDesktopEnv && !verifiedEnv
            ? h("div", null, "3. 万一弹窗别慌：您的数据、会话和插件绝对不会丢失——直接点弹窗里的「重启」（不要点「禁用第三方插件」），几秒即可恢复正常；本插件会自动记住冲突，后续不再推荐。")
            : null,
          h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
            h("button", { style: btnPrimary, onClick: executeSoftReload }, "我已知晓，开始软刷新"),
            h("button", { style: btnBase, onClick: function () { setSrConfirm(null); } }, "取消")
          )
        );
      }

      return h("div", { style: { fontSize: "13px", lineHeight: 1.5, maxWidth: "820px" } },

        // ── Hero Performance Cockpit ──
        h("div", {
          style: Object.assign({}, surfaceCard, {
            background: "linear-gradient(135deg, rgba(37,99,235,0.08) 0%, rgba(16,185,129,0.05) 100%)",
            padding: "16px 18px"
          })
        },
          h("div", { style: { display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap" } },
            h(HealthGauge, { score: healthScore }),
            h("div", { style: { flex: 1, minWidth: "240px" } },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "6px" } },
                h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("span", { style: { fontSize: "16px", fontWeight: 700 } }, "轻量护航"),
                  h(Pill, null, "v" + VERSION),
                  h(Pill, { bg: streamBadge.bg, color: streamBadge.color }, streamBadge.text),
                  cssBadge ? h(Pill, { bg: cssBadge.bg, color: cssBadge.color }, cssBadge.text) : null,
                  (verInfo.hostVersion && verInfo.hostVersion !== VERSION) || (verInfo.diskVersion && verInfo.hostVersion && verInfo.diskVersion !== verInfo.hostVersion)
                    ? h(Pill, { bg: "rgba(245,158,11,0.18)", color: "#f59e0b" }, "后端 v" + (verInfo.hostVersion || "旧版") + " · 待热重载/重启")
                    : null
                ),
              ),
              h("div", { style: { fontSize: "12px", opacity: 0.78, marginBottom: "10px" } },
                "零后台轮询 · 官方 API 冷归档 · 前后端内存归因 · 可调参流瘦身"
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" } },
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.68 } }, "页面 DOM 节点"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, liveDom.domNodes.toLocaleString())
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.68 } }, "活跃会话数"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, scan ? (scan.sessions.totalCount + " 个") : "待体检")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.68 } }, "冷归档库"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, archList ? (archList.totalCount + " 个") : "—")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.68 } }, "宿主已运行"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, (hostUptimeSec / 3600).toFixed(1) + " h")
                )
              )
            )
          ),
          // ── Dedicated Quick Action Bar below KPIs ──
          h("div", {
            style: {
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
              marginTop: "12px",
              paddingTop: "11px",
              borderTop: "1px solid rgba(128,128,128,0.14)"
            }
          },
            h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
              h("button", {
                style: Object.assign({}, btnPrimary, { padding: "7px 16px", fontWeight: 600 }),
                disabled: scanning,
                onClick: function () { doScan(true); }
              }, scanning ? "扫描中…" : "立即体检"),
              h("button", {
                style: Object.assign({}, btnBase, {
                  padding: "7px 14px",
                  fontWeight: 600,
                  borderColor: heroSrFailed ? "rgba(245,158,11,0.5)" : "rgba(59,130,246,0.45)",
                  background: heroSrFailed ? "rgba(245,158,11,0.1)" : "rgba(59,130,246,0.09)",
                  color: heroSrFailed ? "#f59e0b" : "#3b82f6"
                }),
                onClick: function () { setSrConfirm(srConfirm === "hero" ? null : "hero"); }
              }, (heroSrFailed ? "↻ 重新测试软刷新" : "↻ 软刷新前端界面") + (heroSrVerified ? " ✓" : ""))
            ),
            h("div", { style: { fontSize: "11px", opacity: 0.72 } },
              heroSrVerified && typeof heroSr.beforeDom === "number" && typeof heroSr.afterDom === "number"
                ? ("✓ 上次软刷新：DOM " + heroSr.beforeDom.toLocaleString() + " → " + heroSr.afterDom.toLocaleString())
                : heroSrFailed
                  ? "⚠ 上次软刷新异常，建议正常重启 DSH"
                  : "软刷新仅重载界面，不中断后台任务"
            )
          ),
          srConfirm === "hero" ? renderSoftReloadConfirmBox(heroIsDesktop, heroSrVerified) : null,
          // Indeterminate progress bar during long-running scan/archive (zero polling when idle)
          (scanning || archiving)
            ? h("div", { style: { marginTop: "10px" }, role: "progressbar", "aria-busy": "true", "aria-label": scanning ? "正在体检" : "正在归档" },
                h("style", null, "@keyframes dshLgIndet{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}"),
                h("div", { style: { height: "4px", borderRadius: "999px", background: "rgba(59,130,246,0.16)", overflow: "hidden", position: "relative" } },
                  h("div", { style: { width: "35%", height: "100%", borderRadius: "999px", background: "#3b82f6", animation: "dshLgIndet 1.2s ease-in-out infinite" } })
                ),
                h("div", { style: { fontSize: "11px", opacity: 0.72, marginTop: "4px" } },
                  scanning ? "正在并发只读扫描 sessions/、storages/ 与 profile 扩展清单…" : "正在安全移动旧会话至 sessions-archive/（只移不删）…"
                )
              )
            : null
        ),

        // Long uptime gentle reminder
        cfg.longUptimeWarnEnabled && hostUptimeSec >= 43200
          ? h("div", { style: Object.assign({}, surfaceCard, { borderColor: "#f59e0b", background: "rgba(245,158,11,0.08)", padding: "10px 14px", fontSize: "12px" }) },
              "⏱ 宿主已连续运行 " + (hostUptimeSec / 3600).toFixed(1) + " 小时。若感觉界面发涩，建议在无活跃任务时正常重启一次以释放累积内存。"
            )
          : null,

        trial && h(TrialControls, { message: setMsg }),
        loaf.running ? h(RecordingStatus, { stop: stopLoafProfiler }) :
          loaf.finishedAt && activeTab !== "doctor" ? h("button", { style: btnBase, onClick: function () { setActiveTab("doctor"); } }, "查看卡顿记录") : null,
        // Status toast banner
        msg ? (function () {
          var isErr = /失败|异常|未找到|错误/.test(msg);
          var isOk = !isErr && /成功|完成|已复制|已切换|已还原|已归档|已保存|已清空/.test(msg);
          var tone = isErr ? "#ef4444" : isOk ? "#10b981" : "#3b82f6";
          var toneBg = isErr ? "rgba(239,68,68,0.1)" : isOk ? "rgba(16,185,129,0.1)" : "rgba(59,130,246,0.1)";
          return h("div", {
            style: {
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
              padding: "8px 12px",
              marginBottom: "12px",
              borderRadius: "8px",
              background: toneBg,
              borderLeft: "3px solid " + tone,
              fontSize: "12px"
            }
          },
            h("span", null, msg),
            h("button", {
              onClick: function () { setMsg(""); },
              title: "关闭提示",
              style: { border: "none", background: "transparent", color: "inherit", opacity: 0.65, cursor: "pointer", fontSize: "14px", lineHeight: 1, padding: "0 4px" }
            }, "×")
          );
        })() : null,

        // ── 3 Segmented Tabs ──
        h("div", {
          style: {
            display: "flex",
            gap: "6px",
            padding: "4px",
            borderRadius: "9px",
            background: "var(--dsh-surface-2, rgba(128,128,128,0.08))",
            marginBottom: "12px"
          }
        },
          tabs.map(function (t) {
            var active = activeTab === t.id;
            return h("button", {
              key: t.id,
              onClick: function () { selectTab(t.id); },
              style: {
                flex: 1,
                padding: "7px 10px",
                borderRadius: "7px",
                border: "none",
                cursor: "pointer",
                fontSize: "12px",
                fontWeight: active ? 600 : 500,
                background: active ? "var(--dsh-accent, #2563eb)" : "transparent",
                color: active ? "#ffffff" : "inherit",
                opacity: active ? 1 : 0.78,
                boxShadow: active ? "0 1px 3px rgba(37,99,235,0.28)" : "none",
                transition: "all 0.15s ease"
              }
            }, t.label);
          })
        ),

        // ── TAB 1: Overview & 2x2 Preset Cards ──
        activeTab === "overview" ? h("div", null,
          // Actionable Advice Card (100% backed by real observations, zero fabricated percentages)
          h("div", {
            style: Object.assign({}, surfaceCard, {
              borderColor: actionableAdvice.length > 0 ? "rgba(245,158,11,0.38)" : "rgba(16,185,129,0.28)",
              background: actionableAdvice.length > 0 ? "rgba(245,158,11,0.06)" : "rgba(16,185,129,0.05)",
              padding: "12px 14px"
            })
          },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: actionableAdvice.length > 0 ? "8px" : "4px" } },
              h("span", { style: { fontWeight: 600, fontSize: "12px", color: actionableAdvice.length > 0 ? "#d97706" : "#10b981" } },
                actionableAdvice.length > 0
                  ? ("🟡 护航建议：发现 " + actionableAdvice.length + " 项可优化内容")
                  : "🟢 护航建议：当前未检测到明显渲染或工具输出压力"
              ),
              h("button", {
                style: Object.assign({}, btnBase, { padding: "3px 9px", fontSize: "11px" }),
                onClick: function () { if (loaf.running || loaf.finishedAt) setActiveTab("doctor"); else startLoafProfiler(30); }
              }, loaf.running || loaf.finishedAt ? "卡顿记录器" : "记录卡顿 30 秒"),
              !loaf.running && !loaf.finishedAt && h("small", null, "仅当前窗口，刷新或退出后丢失")
            ),
            actionableAdvice.length > 0
              ? h("div", { style: { display: "flex", flexDirection: "column", gap: "7px", fontSize: "12px" } },
                  actionableAdvice.map(function (item) {
                    return h("div", {
                      key: item.id,
                      style: {
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "10px",
                        padding: "7px 9px",
                        borderRadius: "7px",
                        background: "var(--dsh-surface-1, rgba(128,128,128,0.05))"
                      }
                    },
                      h("div", { style: { flex: 1, minWidth: 0 } },
                        h("div", { style: { fontWeight: 600 } }, item.title),
                        h("div", { style: { fontSize: "11px", opacity: 0.78 } }, item.detail)
                      ),
                      h("button", {
                        style: Object.assign({}, btnPrimary, { padding: "4px 10px", fontSize: "11px", flexShrink: 0 }),
                        onClick: item.onAction
                      }, item.actionLabel)
                    );
                  })
                )
              : h("div", { style: { fontSize: "11px", opacity: 0.76 } },
                  "在侧栏右键任意会话可单独切换「性能护航 → 智能优化 / 极致流畅 / 完整内容 / 下次加载查看完整内容」。"
                )
          ),

          // Measured Impact Feedback Strip (100% real metrics, never fabricated)
          h("div", {
            style: Object.assign({}, surfaceCard, {
              background: "rgba(16,185,129,0.06)",
              borderColor: "rgba(16,185,129,0.24)",
              padding: "11px 14px"
            })
          },
            h("div", { style: { fontWeight: 600, fontSize: "12px", marginBottom: "6px", color: "#10b981" } },
              "已采取措施的实测减负效果（仅展示真实统计，绝不虚构）"
            ),
            h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "8px", fontSize: "12px" } },
              h("div", { style: kpiTile },
                h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "冷归档已减轻侧边栏"),
                archList && archList.totalCount > 0
                  ? h("div", { style: { fontWeight: 600 } },
                      "移出 " + archList.totalCount.toLocaleString() + " 个会话 (" + archList.totalMB + " MB)" +
                      (scan && (scan.sessions.totalCount + archList.totalCount) > 0
                        ? " · 占比 -" + Math.round((archList.totalCount / (scan.sessions.totalCount + archList.totalCount)) * 100) + "%"
                        : "")
                    )
                  : h("div", { style: { opacity: 0.65 } }, archList ? "尚未归档旧会话" : "打开冷归档库后读取")
              ),
              h("div", { style: kpiTile },
                h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "本窗口护航贡献 · 累计处理"),
                streamState.clampedRequests > 0 || streamState.toolsCharsDropped > 0 || streamState.trimmedChars > 0
                  ? h("div", { style: { fontWeight: 600 } },
                      "收紧窗口 " + streamState.clampedRequests + " 次 · 裁剪工具结果 " + streamState.resultsTrimmed + " 次 · 参数 " +
                      streamState.argsTrimmed + " 次 · 重复日志合并 " + streamState.repeatLogsFolded + " 组 · 省略原文约 " +
                      (streamState.toolsCharsDropped + streamState.trimmedChars).toLocaleString() + " 字符（含重载，不代表节省的内存）"
                    )
                  : h("div", { style: { opacity: 0.65 } },
                      streamState.status === "yielded-to-lag-guard"
                        ? "已由 dsh-lag-guard 接管"
                        : cfg.streamGuardEnabled ? "待命（打开长会话时自动生效）" : "当前已关闭"
                    )
              ),
              h("div", { style: kpiTile },
                h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "快照累计变化（首条 vs 最新）"),
                cfg.snapshots && cfg.snapshots.length >= 2
                  ? (function () {
                      var first = cfg.snapshots[0];
                      var last = cfg.snapshots[cfg.snapshots.length - 1];
                      return h("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap", marginTop: "2px" } },
                        h(DeltaPill, { prefix: "会话", cur: last.sessionsCount, prev: first.sessionsCount }),
                        h(DeltaPill, { prefix: "DOM", cur: last.domNodes, prev: first.domNodes })
                      );
                    })()
                  : h("div", { style: { opacity: 0.65 } }, "拍满 2 张快照后自动对比")
              )
            )
          ),

          h("div", { style: surfaceCard },
            h("div", { style: { fontWeight: 600, marginBottom: "10px" } }, "选择一套适合你的预设（点选即生效）"),
            h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "10px", marginBottom: "12px" } },
              PRESET_CARDS.map(function (card) {
                var active = cfg.preset === card.key;
                return h("div", {
                  key: card.key,
                  onClick: function () { choosePreset(card.key); },
                  style: {
                    border: active ? "1.5px solid var(--dsh-accent, #2563eb)" : "1px solid var(--dsh-border, rgba(128,128,128,0.24))",
                    borderRadius: "9px",
                    padding: "11px 13px",
                    cursor: "pointer",
                    background: active ? "rgba(37,99,235,0.09)" : "var(--dsh-surface-1, rgba(128,128,128,0.02))"
                  }
                },
                  h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" } },
                    h("span", { style: { fontWeight: 600, fontSize: "13px" } }, card.icon + " " + card.title),
                    active
                      ? h(Pill, { bg: "var(--dsh-accent, #2563eb)", color: "#fff" }, "当前生效 ✓")
                      : h(Pill, null, card.badge)
                  ),
                  h("div", { style: { fontSize: "12px", opacity: 0.78 } }, card.desc)
                );
              })
            ),
            // Quick toggles
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: "14px", paddingTop: "8px", borderTop: "1px solid rgba(128,128,128,0.16)", fontSize: "12px" } },
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.cssOffscreenEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", cssOffscreenEnabled: e.target.checked })); }
                }), " CSS 离屏跳过渲染"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.hangModeEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", hangModeEnabled: e.target.checked })); }
                }), " 挂机减负模式（暂停动画）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.streamGuardEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", streamGuardEnabled: e.target.checked, expUltraLeanEnabled: e.target.checked && cfg.expUltraLeanEnabled })); }
                }), " 会话流瘦身（总开关，关闭后也暂停单会话裁剪）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: cfg.adaptiveGuardEnabled !== false && !!cfg.streamGuardEnabled,
                  disabled: !cfg.streamGuardEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", adaptiveGuardEnabled: e.target.checked })); }
                }), " 智能自适应裁剪（按首帧内容分档）"
              )
            ),
            sessionPolicyEntries.length > 0 ? h("details", { style: { marginTop: "10px", paddingTop: "8px", borderTop: "1px solid rgba(128,128,128,0.16)", fontSize: "12px" } },
              h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, "单会话独立策略（已配置 " + sessionPolicyEntries.length + " 条）"),
              h("div", { style: { marginTop: "6px", maxHeight: "160px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" } },
                sessionPolicyEntries.map(function (pair) {
                  var sid = pair[0], mode = pair[1];
                  return h("div", { key: sid, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "4px 6px", borderRadius: "6px", background: "rgba(128,128,128,0.05)" } },
                    h("span", { title: sid, style: { fontFamily: "monospace", fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 } }, sid),
                    h(Pill, null, POLICY_LABELS[mode] || mode),
                    h("button", {
                      style: Object.assign({}, btnBase, { padding: "2px 7px", fontSize: "11px", flexShrink: 0 }),
                      onClick: function () { applySingleSessionPolicy(sid, "inherit"); }
                    }, "恢复跟随全局")
                  );
                })
              )
            ) : null
          ),

          // Collapsible Advanced Tuning Drawer
          h("div", { style: surfaceCard },
            h("div", {
              onClick: function () { setShowAdv(!showAdv); },
              style: { display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", fontWeight: 600 }
            },
              h("span", null, "高级参数微调" + (cfg.preset === "custom" ? "（自定义）" : "")),
              h("span", { style: { opacity: 0.7, fontSize: "12px" } }, showAdv ? "收起 ▴" : "展开 ▾")
            ),
            showAdv ? h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "10px", marginTop: "12px", fontSize: "12px" } },
              h("label", null, "首页消息上限 (10-500): ",
                h("input", {
                  type: "number", min: 10, max: 500, value: cfg.maxMessages, style: { width: "70px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxMessages: Number(e.target.value) || 120 })); }
                })
              ),
              h("label", null, "工具输出截断 (字符, 0=不截): ",
                h("input", {
                  type: "number", min: 0, max: 500000, step: 4096, value: cfg.maxToolResultChars, style: { width: "86px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxToolResultChars: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", null, "工具 Schema 上限 (字符): ",
                h("input", {
                  type: "number", min: 0, max: 1000000, step: 10000, value: cfg.maxHeaderToolsChars, style: { width: "86px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxHeaderToolsChars: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", null, "默认归档早于 (天): ",
                h("input", {
                  type: "number", min: 0, max: 3650, value: cfg.archiveMinAgeDays, style: { width: "70px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", archiveMinAgeDays: Number(e.target.value) || 0 })); }
                })
              )
            ) : null
          ),

          // Collapsible Experimental Features Drawer (all OFF by default)
          h("div", {
            style: Object.assign({}, surfaceCard, {
              borderStyle: "dashed",
              borderColor: "rgba(245,158,11,0.45)"
            })
          },
            h("div", {
              onClick: function () { setShowExp(!showExp); },
              style: { display: "flex", justifyContent: "space-between", alignItems: "center", cursor: "pointer", fontWeight: 600 }
            },
              h("span", null, "实验性功能（默认关闭 · 按需启用）"),
              h("span", { style: { opacity: 0.7, fontSize: "12px" } }, showExp ? "收起 ▴" : "展开 ▾")
            ),
            showExp ? h("div", { style: { marginTop: "10px", fontSize: "12px", display: "flex", flexDirection: "column", gap: "10px" } },
              h("div", { style: { opacity: 0.78, fontSize: "11px" } },
                "以下选项面向愿意以少量视觉或交互权衡换取更低 CPU/GPU 占用的用户；全部不改核心文件、随时可一键关闭。"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.expGpuLiteEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expGpuLiteEnabled: e.target.checked })); }
                }), " ", h("b", null, "代码块限高与隔离"), " — 将超长代码块 `<pre>` 限高为 280px 并加 `contain: content`，减少超长代码渲染重排（零全局通配符开销）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  disabled: !cfg.streamGuardEnabled,
                  checked: !!cfg.streamGuardEnabled && !!cfg.expUltraLeanEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expUltraLeanEnabled: e.target.checked })); }
                }), " ", h("b", null, "激进渲染裁剪"), " — 将首页历史窗口压至 ≤40 条、单条工具输出显示截断至 4,096 字符（保留开头 25% + 结尾 75%，不改落盘日志与模型上下文）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.expRepeatLogFoldEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expRepeatLogFoldEnabled: e.target.checked })); }
                }), " ", h("b", null, "重复终端日志折叠（实验性）"), " — 仅处理已识别的终端输出，连续相同的非空行达到 4 行时可合并为「… × N」。查看代码或数据原文时建议关闭。"
              ),
              h("button", { style: btnBase, onClick: function () { setActiveTab("doctor"); } }, "打开卡顿记录器"),
              h("div", { style: { paddingTop: "8px", borderTop: "1px solid rgba(128,128,128,0.18)" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("div", null,
                    h("b", null, "本插件后端模块热重载（不重启 DSH）"),
                    h("div", { style: { opacity: 0.72, fontSize: "11px" } },
                      "当前版本：前端 v" + VERSION + " ｜ 后端 " + (verInfo.hostVersion ? "v" + verInfo.hostVersion : "旧版未上报") +
                      (verInfo.diskVersion ? " ｜ 磁盘 v" + verInfo.diskVersion : "") +
                      "（仅热替换本插件业务模块；新增路由路径仍需重启 DSH）"
                    )
                  ),
                  h("button", { style: btnBase, disabled: reloading, onClick: doHotReloadHost }, reloading ? "重载中…" : "热重载后端模块")
                )
              )
            ) : null
          )
        ) : null,

        // ── TAB 2: Session Load & Retention Manager ──
        activeTab === "sessions" ? (function () {
          var byId = (sessListSnap && sessListSnap.byId && typeof sessListSnap.byId === "object") ? sessListSnap.byId : {};
          var exemptSet = new Set();
          for (var ri = 0; ri < rules.length; ri++) {
            if (rules[ri].kind === "session") exemptSet.add(rules[ri].id);
          }
          var seen = Object.create(null);
          var allIds = [];
          function pushId(id) {
            if (!id || typeof id !== "string" || seen[id]) return;
            seen[id] = true;
            allIds.push(id);
          }
          var hostIds = Object.keys(byId);
          for (var hi = 0; hi < hostIds.length; hi++) {
            var hRow = byId[hostIds[hi]];
            if (hRow && hRow.origin === "subagent") continue;
            pushId(hostIds[hi]);
          }
          var loadIds = Object.keys(sessionLoadCache || {});
          for (var li = 0; li < loadIds.length; li++) pushId(loadIds[li]);
          var policyIds = Object.keys(cfg.sessionPolicies || {});
          for (var pi = 0; pi < policyIds.length; pi++) pushId(policyIds[pi]);

          var rows = [];
          var retainedTotal = 0;
          var recentViewCount = 0;
          var runningCount = 0;
          var heavyRecentAll = [];
          var heavyRecentExplicitSkipped = 0;
          for (var i = 0; i < allIds.length; i++) {
            var sid = allIds[i];
            var meta = Object.prototype.hasOwnProperty.call(byId, sid) ? byId[sid] : null;
            var load = Object.prototype.hasOwnProperty.call(sessionLoadCache, sid) ? sessionLoadCache[sid] : null;
            var retainedBy = meta && meta.retainedBy && typeof meta.retainedBy === "object" ? meta.retainedBy : null;
            var isRetained = !!(retainedBy && Object.keys(retainedBy).some(function (k) { return retainedBy[k] > 0; }));
            var isRecent = !!(retainedBy && retainedBy.recentViews > 0);
            var isRunning = !!(meta && meta.running);
            var isCurrent = !!(retainedBy && (retainedBy.mainView > 0 || retainedBy.conversation > 0));
            if (isRetained) retainedTotal++;
            if (isRecent) recentViewCount++;
            if (isRunning) runningCount++;
            var encodedProtId = String(sid).replace(/[^A-Za-z0-9._-]/g, function (ch) {
              return "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
            });
            var rowPolicy = getExplicitSessionPolicy(sid);
            var rowTitle = String((meta && (meta.displayTitle || meta.title)) || (load && load.title) || sid);
            if (isRecent && load && (load.tier === "heavy" || load.tier === "extreme")) {
              if (rowPolicy === "inherit") {
                heavyRecentAll.push({ id: sid, title: rowTitle, tier: load.tier });
              } else {
                heavyRecentExplicitSkipped++;
              }
            }
            var rawTierRank = load && Object.prototype.hasOwnProperty.call(TIER_RANK, load.tier) ? (TIER_RANK[load.tier] + 1) : 0;
            rows.push({
              id: sid,
              encodedProtId: encodedProtId,
              title: rowTitle,
              running: isRunning,
              isCurrent: isCurrent,
              isRetained: isRetained,
              isRecent: isRecent,
              retainLabel: formatRetainSources(retainedBy),
              load: load,
              tierRank: rawTierRank,
              chars: load ? (Number(load.chars) || 0) : -1,
              updatedAt: (load && load.updatedAt) || (meta && meta.updatedAt) || 0,
              policy: rowPolicy,
              isProtected: exemptSet.has(encodedProtId)
            });
          }

          var q = sessSearch.trim().toLowerCase();
          var filtered = rows.filter(function (r) {
            if (sessOnlyRetained && !r.isRetained) return false;
            if (q && r.title.toLowerCase().indexOf(q) === -1 && r.id.toLowerCase().indexOf(q) === -1) return false;
            return true;
          });

          filtered.sort(function (a, b) {
            if (sessSort === "retained") {
              if (a.isRetained !== b.isRetained) return a.isRetained ? -1 : 1;
              if (a.running !== b.running) return a.running ? -1 : 1;
              return b.chars - a.chars;
            }
            if (sessSort === "recent") {
              return (b.updatedAt || 0) - (a.updatedAt || 0);
            }
            // default: load
            if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
            if (b.chars !== a.chars) return b.chars - a.chars;
            if (a.isRetained !== b.isRetained) return a.isRetained ? -1 : 1;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
          });

          var filteredIdSet = new Set(filtered.map(function (r) { return r.id; }));
          var heavyRecentFiltered = heavyRecentAll.filter(function (t) { return filteredIdSet.has(t.id); });
          var heavyRecentTotalCount = heavyRecentAll.length + heavyRecentExplicitSkipped;
          var hasFilterActive = !!q || sessOnlyRetained;
          var activeBatchTargets = (hasFilterActive && sessBatchScope === "filtered") ? heavyRecentFiltered : heavyRecentAll;

          var sessPages = Math.max(1, Math.ceil(filtered.length / PREVIEW_PAGE_SIZE));
          var safeSessPage = Math.min(sessPage, sessPages);
          var shownRows = filtered.slice((safeSessPage - 1) * PREVIEW_PAGE_SIZE, safeSessPage * PREVIEW_PAGE_SIZE);
          var compactBtn = Object.assign({}, btnBase, { padding: "3px 8px", fontSize: "11px", flexShrink: 0 });
          var tierTone = {
            extreme: { bg: "rgba(239,68,68,0.15)", color: "#ef4444" },
            heavy: { bg: "rgba(245,158,11,0.16)", color: "#d97706" },
            medium: { bg: "rgba(59,130,246,0.14)", color: "#3b82f6" },
            light: { bg: "rgba(16,185,129,0.14)", color: "#10b981" }
          };

          function applyUltraToBatchTargets(targets) {
            if (!targets || targets.length === 0 || sessBatchRunning) return;
            setSessBatchRunning(true);
            var okCount = 0;
            var skippedCount = 0;
            var failCount = 0;
            var chain = Promise.resolve();
            for (var ti = 0; ti < targets.length; ti++) {
              (function (target) {
                chain = chain.then(function () {
                  return setSessionPolicyRemote(target.id, "ultra-if-inherited").then(
                    function (res) {
                      if (res.skipped === "explicit-policy") skippedCount++;
                      else okCount++;
                    },
                    function () { failCount++; }
                  );
                });
              })(targets[ti]);
            }
            chain.then(function () {
              setSessBatchRunning(false);
              setSessBatchConfirm(false);
              setSessBatchScope("filtered");
              setCfg(Object.assign({}, runtimeConfig));
              setMsg("批量设置完成：成功 " + okCount + " 个，保留独立策略 " + skippedCount + " 个，失败 " + failCount + " 个。" +
                (okCount ? "已加载的历史将在下次重新加载时生效。" : ""));
            });
          }

          function inspectRowRetainInfo(sid) {
            if (sessDetailId === sid) {
              setSessDetailId("");
              setSessDetailInfo(null);
              return;
            }
            setSessDetailId(sid);
            setSessDetailInfo(readSingleSessionRetainInfo(sid));
          }

          return h("div", null,
            // Official Cache Tuning Assistant (read-only observation, zero forced eviction)
            h("div", {
              style: Object.assign({}, surfaceCard, {
                borderColor: heavyRecentTotalCount >= 2 ? "rgba(245,158,11,0.42)" : "rgba(59,130,246,0.24)",
                background: heavyRecentTotalCount >= 2 ? "rgba(245,158,11,0.06)" : "rgba(59,130,246,0.04)"
              })
            },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { fontWeight: 600, fontSize: "13px" } }, "会话驻留概览与官方缓存调优助手（只读观测 · 不强制销毁会话）"),
                h("button", {
                  style: compactBtn,
                  onClick: function () { setSessListSnap(readHostSessionsListSnapshot()); }
                }, "刷新驻留状态")
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px", marginBottom: "10px" } },
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "当前前端驻留"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (retainedTotal + " 个") : "未连接")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "最近访问缓存"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (recentViewCount + " 个") : "—")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "其中重负载会话"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700, color: heavyRecentTotalCount >= 2 ? "#d97706" : "inherit" } }, heavyRecentTotalCount + " 个")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "正在运行"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (runningCount + " 个") : "—")
                )
              ),
              heavyRecentTotalCount >= 2
                ? h("div", { style: { fontSize: "12px", padding: "8px 10px", borderRadius: "7px", background: "rgba(245,158,11,0.1)", marginBottom: "8px", lineHeight: 1.55 } },
                    h("div", { style: { fontWeight: 600, color: "#d97706", marginBottom: "4px" } },
                      "⚠ 当前有 " + recentViewCount + " 个最近访问的缓存会话，其中 " + heavyRecentTotalCount + " 个曾被观测为偏重/超重会话" +
                      (heavyRecentExplicitSkipped > 0 ? ("（" + heavyRecentExplicitSkipped + " 个已有独立策略将自动保留）") : "") + "。"
                    ),
                    h("div", null, "若长期使用后前端内存偏高，可为未设独立策略的重会话启用「极致流畅」，或在 DSH profile 的 cordis.patch.yml 中适当调小 recentViewLimit（降低上限可减少常驻内存，但切回旧会话会增加重新加载次数）。"),
                    h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "7px" } },
                      heavyRecentAll.length > 0
                        ? h("button", {
                            style: Object.assign({}, btnPrimary, { padding: "4px 10px", fontSize: "11px" }),
                            disabled: sessBatchRunning,
                            onClick: function () { setSessBatchScope("filtered"); setSessBatchConfirm(!sessBatchConfirm); }
                          }, sessBatchConfirm ? "收起批量确认" : ("预览批量设为极致流畅 (" + activeBatchTargets.length + " 个)"))
                        : null,
                      h("button", { style: compactBtn, onClick: function () { setShowCacheGuide(!showCacheGuide); } }, showCacheGuide ? "收起调整方法" : "查看官方缓存调整方法")
                    ),
                    sessBatchConfirm ? h("div", { style: { marginTop: "8px", padding: "8px 10px", borderRadius: "7px", background: "var(--dsh-surface-1, rgba(128,128,128,0.08))", border: "1px solid rgba(245,158,11,0.35)", fontSize: "11px" } },
                      h("div", { style: { fontWeight: 600, marginBottom: "5px" } },
                        "确认批量将以下未设独立策略的驻留重会话设为「极致流畅」（默认跳过已手动设为完整内容/智能优化/极致流畅的会话）："
                      ),
                      hasFilterActive ? h("div", { style: { display: "flex", gap: "10px", marginBottom: "6px" } },
                        h("label", { style: { cursor: "pointer" } },
                          h("input", { type: "radio", name: "lg-batch-scope", checked: sessBatchScope === "filtered", onChange: function () { setSessBatchScope("filtered"); } }),
                          " 仅当前筛选结果 (" + heavyRecentFiltered.length + " 个)"
                        ),
                        h("label", { style: { cursor: "pointer" } },
                          h("input", { type: "radio", name: "lg-batch-scope", checked: sessBatchScope === "all", onChange: function () { setSessBatchScope("all"); } }),
                          " 全部驻留重会话 (" + heavyRecentAll.length + " 个)"
                        )
                      ) : null,
                      activeBatchTargets.length > 0
                        ? h("div", { style: { maxHeight: "96px", overflowY: "auto", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "2px" } },
                            activeBatchTargets.map(function (t) {
                              return h("div", { key: t.id }, "• " + t.title + "（" + (TIER_LABELS[t.tier] || t.tier) + " · 当前：跟随全局）");
                            })
                          )
                        : h("div", { style: { opacity: 0.75, marginBottom: "6px" } }, "当前范围内无可修改的会话。"),
                      h("div", { style: { display: "flex", gap: "8px" } },
                        h("button", {
                          style: Object.assign({}, btnPrimary, { padding: "3px 10px", fontSize: "11px" }),
                          disabled: sessBatchRunning || activeBatchTargets.length === 0,
                          onClick: function () { applyUltraToBatchTargets(activeBatchTargets); }
                        }, sessBatchRunning ? "正在保存…" : ("确认修改 " + activeBatchTargets.length + " 个会话")),
                        h("button", { style: compactBtn, disabled: sessBatchRunning, onClick: function () { setSessBatchConfirm(false); } }, "取消")
                      )
                    ) : null
                  )
                : h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px", opacity: 0.82 } },
                    h("span", null, sessListSnap
                      ? "DSH 官方默认保留最近 10 个闲置会话的历史流（recentViewLimit），运行中与待确认会话自动受保护。"
                      : "当前环境未暴露 ctx.sessions.list，下方仅展示本插件已观测到的会话负载与独立策略。"),
                    h("button", { style: compactBtn, onClick: function () { setShowCacheGuide(!showCacheGuide); } }, showCacheGuide ? "收起调整方法" : "官方缓存调整指引")
                  ),
              showCacheGuide ? h("div", { style: { marginTop: "8px", padding: "8px 10px", borderRadius: "7px", background: "rgba(128,128,128,0.08)", fontSize: "11px", lineHeight: 1.6 } },
                h("div", { style: { fontWeight: 600, marginBottom: "4px" } }, "如何调整 DSH 官方最近访问缓存上限（本插件不自动改写官方配置）："),
                h("div", null, "在 $DSH_HOME 对应 profile 目录下的 cordis.patch.yml 中合并或追加如下条目（请务必保留您原有的其他插件配置，切勿直接覆盖整个文件；若已有 id: ui-workspace 条目，请直接在其 config 下修改 recentViewLimit）："),
                h("pre", { style: { margin: "5px 0 0", padding: "6px 8px", borderRadius: "6px", background: "rgba(0,0,0,0.08)", fontFamily: "monospace", fontSize: "11px", overflowX: "auto" } },
                  "- id: ui-workspace\n  config:\n    recentViewLimit: 3  # 官方默认 10；数值越小越省常驻内存，但切回旧会话会更频繁重新加载"
                )
              ) : null
            ),

            // Session Load Leaderboard
            h("div", { style: surfaceCard },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { fontWeight: 600 } }, "会话负载与驻留排行榜（区分已观测字符量，未观测明确标「未测量」）"),
                h("span", { style: { fontSize: "11px", opacity: 0.7 } },
                  "本页 " + shownRows.length + " 条 / 共 " + filtered.length + " 条" +
                  (sessPages > 1 ? ("（第 " + safeSessPage + " / " + sessPages + " 页）") : "")
                )
              ),
              h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "10px", fontSize: "12px" } },
                h("input", {
                  type: "text",
                  placeholder: "搜索会话标题或 ID…",
                  value: sessSearch,
                  onChange: function (e) { setSessSearch(e.target.value); setSessPage(1); setSessBatchScope("filtered"); setSessBatchConfirm(false); },
                  style: { flex: 1, minWidth: "160px", padding: "5px 9px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                }),
                h("label", { style: { cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "4px" } },
                  h("input", {
                    type: "checkbox",
                    checked: sessOnlyRetained,
                    onChange: function (e) { setSessOnlyRetained(e.target.checked); setSessPage(1); setSessBatchScope("filtered"); setSessBatchConfirm(false); }
                  }),
                  "仅看已驻留"
                ),
                h("select", {
                  value: sessSort,
                  onChange: function (e) { setSessSort(e.target.value); setSessPage(1); },
                  style: { padding: "4px 7px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                },
                  h("option", { value: "load" }, "按已观测负载排序"),
                  h("option", { value: "retained" }, "按驻留状态优先"),
                  h("option", { value: "recent" }, "按最近活动时间")
                )
              ),
              sessPages > 1 ? h("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "8px", fontSize: "12px" } },
                h("button", { style: compactBtn, disabled: safeSessPage <= 1, onClick: function () { setSessPage(safeSessPage - 1); } }, "上一页"),
                h("span", null, "第 " + safeSessPage + " / " + sessPages + " 页"),
                h("button", { style: compactBtn, disabled: safeSessPage >= sessPages, onClick: function () { setSessPage(safeSessPage + 1); } }, "下一页")
              ) : null,
              shownRows.length > 0 ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", maxHeight: "380px", overflowY: "auto" } },
                shownRows.map(function (row) {
                  var tone = row.load && Object.prototype.hasOwnProperty.call(tierTone, row.load.tier) ? tierTone[row.load.tier] : null;
                  var isDetailOpen = sessDetailId === row.id;
                  return h("div", {
                    key: row.id,
                    style: { padding: "8px 10px", borderRadius: "8px", border: "1px solid rgba(128,128,128,0.16)", background: row.isRetained ? "rgba(59,130,246,0.035)" : "rgba(128,128,128,0.02)" }
                  },
                    h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                      h("div", { style: { flex: 1, minWidth: "180px", overflow: "hidden" } },
                        h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
                          h("span", { title: row.id, style: { fontWeight: 600, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "280px" } }, row.title),
                          row.isCurrent ? h(Pill, { bg: "rgba(16,185,129,0.16)", color: "#10b981" }, "当前") : null,
                          row.running ? h(Pill, { bg: "rgba(59,130,246,0.16)", color: "#3b82f6" }, "运行中") : null,
                          row.isRetained && !row.isCurrent ? h(Pill, { bg: "rgba(139,92,246,0.14)", color: "#8b5cf6" }, row.retainLabel) : null,
                          !row.isRetained ? h(Pill, null, "未驻留") : null,
                          row.load
                            ? h(Pill, { bg: tone ? tone.bg : undefined, color: tone ? tone.color : undefined }, (TIER_LABELS[row.load.tier] || row.load.tier) + " · " + formatObsChars(row.load.chars))
                            : h(Pill, null, "未测量")
                        ),
                        h("div", { style: { fontSize: "11px", opacity: 0.68, marginTop: "3px", fontFamily: "monospace" } },
                          row.id.slice(0, 22) + (row.id.length > 22 ? "…" : "") +
                          (row.load && row.load.updatedAt ? (" · 上次观测 " + formatLocalTime(row.load.updatedAt)) : "") +
                          (row.load && row.load.toolResults > 0 ? (" · 工具结果 " + row.load.toolResults + " 条") : "")
                        )
                      ),
                      h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
                        h("select", {
                          "aria-label": "单会话性能策略",
                          value: row.policy,
                          onChange: function (e) { applySingleSessionPolicy(row.id, e.target.value); },
                          style: { padding: "3px 6px", fontSize: "11px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                        },
                          h("option", { value: "inherit" }, "跟随全局"),
                          h("option", { value: "auto" }, "智能优化"),
                          h("option", { value: "ultra" }, "极致流畅"),
                          h("option", { value: "full" }, "完整内容")
                        ),
                        h("button", {
                          style: compactBtn,
                          disabled: archiving,
                          onClick: function () { editRule("session", row.encodedProtId, !row.isProtected); }
                        }, row.isProtected ? "解除归档保护" : "禁止护航归档"),
                        h("button", {
                          style: compactBtn,
                          onClick: function () { inspectRowRetainInfo(row.id); }
                        }, isDetailOpen ? "收起详情" : "引用详情")
                      )
                    ),
                    isDetailOpen ? h("div", { style: { marginTop: "6px", padding: "6px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.07)", fontSize: "11px", lineHeight: 1.55 } },
                      sessDetailInfo
                        ? h("div", null,
                            "官方引用计数：", h("b", null, String(sessDetailInfo.referenceCount || 0)),
                            " ｜ 事件流保活连接：", h("b", null, String(sessDetailInfo.connectionCount || 0)),
                            " ｜ 驻留来源：", h("b", null, formatRetainSources(sessDetailInfo.retainedBy)),
                            sessDetailInfo.retainedFacets && Object.keys(sessDetailInfo.retainedFacets).length > 0
                              ? (" ｜ 活跃视图计算：" + Object.keys(sessDetailInfo.retainedFacets).join(", "))
                              : " ｜ 无活跃 UI 派生计算"
                          )
                        : h("div", { style: { opacity: 0.78 } }, "当前环境未提供 retainInfo(id) 详情（来源：" + row.retainLabel + "）。")
                    ) : null
                  );
                })
              ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "暂无匹配会话。打开任意会话后，其内容负载将自动记录在此。")
            )
          );
        })() : null,

        // ── TAB 3: Doctor & Snapshots ──
        activeTab === "doctor" ? (function () {
          var rMem = readRendererMemory();
          var hMem = scan && scan.hostMemory ? scan.hostMemory : null;
          var memDiag = diagnoseMemory(rMem, hMem);
          var isDesktop = typeof window !== "undefined" && window.location && window.location.protocol === "dsh-app:";
          var curSr = readSoftReloadState();
          var srFailed = curSr && curSr.status === "failed";
          var srVerified = curSr && curSr.status === "verified";
          return h("div", null,
            h(RecorderCard, { key: loaf.serial, start: startLoafProfiler, message: setMsg }),
            // Memory Attribution & Soft UI Reload Card (zero-polling, on-demand + circuit breaker)
            h("div", { style: surfaceCard },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("span", { style: { fontWeight: 600 } }, "前后端内存归因（按需读数 · 零轮询）"),
                  h(Pill, { bg: memDiag.bg, color: memDiag.color }, memDiag.badge),
                  srVerified
                    ? h(Pill, { bg: "rgba(16,185,129,0.14)", color: "#10b981" }, "软刷新本机已验证 ✓")
                    : srFailed
                      ? h(Pill, { bg: "rgba(245,158,11,0.16)", color: "#f59e0b" }, "上次软刷新异常 · 不推荐")
                      : isDesktop
                        ? h(Pill, null, "桌面端首次使用需确认")
                        : null
                ),
                h("button", {
                  style: (!srFailed && memDiag.suggestSoftReload) ? btnPrimary : btnBase,
                  onClick: function () { setSrConfirm(srConfirm === "doctor" ? null : "doctor"); }
                }, srFailed ? "重新测试软刷新" : "软刷新前端界面")
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "8px", marginBottom: "8px", fontSize: "12px" } },
                h("div", { style: { padding: "8px 10px", borderRadius: "8px", background: "rgba(128,128,128,0.06)" } },
                  h("div", { style: { opacity: 0.72, fontSize: "11px" } }, "前端界面（Chromium 渲染进程）"),
                  h("div", { style: { fontWeight: 700, fontSize: "14px", marginTop: "2px" } },
                    (rMem.jsHeapUsedMB !== null ? (rMem.jsHeapUsedMB + " MB 堆") : "浏览器未暴露堆读数") + " · " + rMem.domNodes.toLocaleString() + " DOM"
                  )
                ),
                h("div", { style: { padding: "8px 10px", borderRadius: "8px", background: "rgba(128,128,128,0.06)" } },
                  h("div", { style: { opacity: 0.72, fontSize: "11px" } }, "后端宿主（Node 进程）"),
                  h("div", { style: { fontWeight: 700, fontSize: "14px", marginTop: "2px" } },
                    hMem
                      ? (hMem.rssMB + " MB RSS · " + hMem.heapUsedMB + " MB 堆（已运行 " + hMem.uptimeHours + " h）")
                      : "点击下方「重新体检」读取后端内存"
                  )
                )
              ),
              h("div", { style: { fontSize: "12px", padding: "7px 10px", borderRadius: "7px", background: memDiag.bg, color: memDiag.color, lineHeight: 1.5 } },
                memDiag.advice
              ),
              // Before/After relief receipt after a verified soft reload
              srVerified && typeof curSr.beforeDom === "number" && typeof curSr.afterDom === "number"
                ? h("div", { style: { marginTop: "8px", fontSize: "11px", padding: "6px 10px", borderRadius: "7px", background: "rgba(16,185,129,0.08)", color: "#10b981" } },
                    "✓ 上次软刷新实测回执：" +
                    (curSr.beforeHeapMB !== null && curSr.afterHeapMB !== null ? ("前端堆 " + curSr.beforeHeapMB + " MB → " + curSr.afterHeapMB + " MB · ") : "") +
                    "DOM " + curSr.beforeDom.toLocaleString() + " → " + curSr.afterDom.toLocaleString()
                  )
                : null,
              // Circuit breaker warning when a previous soft reload did not settle cleanly
              srFailed
                ? h("div", { style: { marginTop: "8px", fontSize: "12px", padding: "8px 10px", borderRadius: "7px", background: "rgba(245,158,11,0.12)", border: "1px solid rgba(245,158,11,0.35)", lineHeight: 1.55 } },
                    h("b", { style: { color: "#f59e0b" } }, "⚠️ 检测到上次软刷新未正常完成（不建议在当前插件组合下使用）"),
                    h("div", { style: { marginTop: "3px", opacity: 0.9 } },
                      "这通常是您安装的其他第三方插件不支持桌面端前端重载导致的（您的数据、会话和插件不会受损）。建议改用「等当前任务结束后正常重启 DSH」；若后续调整过插件列表，可点右上角「重新测试软刷新」。"
                    )
                  )
                : null,
              // Clear, reassuring 2-step confirmation panel before triggering reload
              srConfirm === "doctor" ? renderSoftReloadConfirmBox(isDesktop, srVerified) : null,
              // Read-only heavy bundles & SQLite session store attribution (DSH 0.3.x)
              scan && scan.environment
                ? h("div", { style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid rgba(128,128,128,0.14)", fontSize: "12px" } },
                    h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginBottom: "6px" } },
                      h("span", { style: { fontWeight: 600 } }, "扩展开销与存储模式盘点（只读）"),
                      h(Pill, null, "已启用 " + (scan.environment.totalBundles || 0) + " 个扩展"),
                      scan.environment.heavyBundles && scan.environment.heavyBundles.length > 0
                        ? h(Pill, { bg: "rgba(245,158,11,0.15)", color: "#f59e0b" }, "含 " + scan.environment.heavyBundles.length + " 个高开销扩展")
                        : h(Pill, { bg: "rgba(16,185,129,0.14)", color: "#10b981" }, "扩展组合轻量"),
                      scan.environment.sqliteSessionStoreDetected
                        ? h(Pill, { bg: "rgba(59,130,246,0.15)", color: "#3b82f6" }, "SQLite 会话存储")
                        : h(Pill, null, "JSONL 会话存储")
                    ),
                    scan.environment.heavyBundles && scan.environment.heavyBundles.length > 0
                      ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: scan.environment.sqliteSessionStoreDetected ? "6px" : "0" } },
                          scan.environment.heavyBundles.map(function (hb) {
                            return h("span", {
                              key: hb.id,
                              title: hb.id + " · " + hb.reason,
                              style: { fontSize: "11px", padding: "3px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.08)", border: "1px solid rgba(128,128,128,0.18)" }
                            }, hb.label + "（" + hb.reason + "）");
                          })
                        )
                      : null,
                    scan.environment.sqliteSessionStoreDetected
                      ? h("div", { style: { fontSize: "11px", padding: "6px 9px", borderRadius: "6px", background: "rgba(59,130,246,0.1)", color: "#3b82f6", lineHeight: 1.5 } },
                          "ℹ 检测到 DSH 0.3.x SQLite 会话存储（" + (scan.environment.sqliteSignals || []).join(", ") + "）。SQLite 模式自带闲置会话归档与按需压缩，建议优先使用官方归档。"
                        )
                      : null
                  )
                : null
            ),

            h("div", { style: surfaceCard },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "10px" } },
              h("span", { style: { fontWeight: 600 } }, "存储与会话按需体检（只读）"),
              h("div", { style: { display: "flex", gap: "6px" } },
                scan ? h("button", { style: btnBase, onClick: doCopySummaryForAI }, "复制客观摘要（给 AI）") : null,
                h("button", { style: btnPrimary, disabled: scanning, onClick: function () { doScan(false); } }, scanning ? "扫描中…" : "重新体检")
              )
            ),
            scan ? h("div", { style: { fontSize: "12px" } },
              h("div", { style: { marginBottom: "8px" } },
                "活跃会话：", h("b", null, scan.sessions.totalCount), " 个（", scan.sessions.totalMB, " MB）｜30天前：",
                h("b", null, scan.sessions.buckets.olderThan30d.count), " 个（", scan.sessions.buckets.olderThan30d.mb, " MB）｜近7天：",
                h("b", null, scan.sessions.buckets.recent7d.count), " 个"
              ),
              recommendations.length > 0
                ? h("div", { style: { padding: "9px 11px", borderRadius: "8px", background: "rgba(37,99,235,0.06)", border: "1px solid rgba(37,99,235,0.18)", marginBottom: "10px", display: "flex", flexDirection: "column", gap: "7px" } },
                    h("div", { style: { fontWeight: 600, fontSize: "12px" } }, "按需参考建议（区分本插件功能与只读观测）"),
                    recommendations.map(function (rec) {
                      return h("div", { key: rec.id, style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px" } },
                        h("div", { style: { flex: 1 } },
                          h(Pill, { bg: rec.scope === "本插件功能" ? "rgba(37,99,235,0.14)" : "rgba(128,128,128,0.16)", color: rec.scope === "本插件功能" ? "#2563eb" : "inherit" }, rec.scope),
                          h("span", { style: { marginLeft: "6px" } }, rec.text)
                        ),
                        rec.actionLabel ? h("button", { style: Object.assign({}, btnBase, { padding: "3px 9px", fontSize: "11px", flexShrink: 0 }), onClick: rec.onAction }, rec.actionLabel) : null
                      );
                    })
                  )
                : h("div", { style: { padding: "8px 10px", borderRadius: "7px", background: "rgba(16,185,129,0.1)", color: "#10b981", marginBottom: "10px" } }, "✓ 当前状态健康，无需额外清理或调参。"),

              h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "插件存储占用 Top 目录（只读观测，请勿直接删除）："),
              h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", marginBottom: "10px" } },
                scan.storages.dirs.slice(0, 8).map(function (d) {
                  var pct = Math.max(4, Math.round((d.files / maxStorageFiles) * 100));
                  var barColor = d.severity === "critical" ? "#ef4444" : d.severity === "warn" ? "#f59e0b" : "#3b82f6";
                  return h("div", { key: d.name, style: { padding: "6px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.05)" } },
                    h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "4px" } },
                      h("span", { style: { fontFamily: "monospace", fontWeight: 600 } }, d.name),
                      h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
                        h("span", { style: { fontSize: "11px", opacity: 0.8 } }, d.files.toLocaleString() + " 文件 · " + d.mb + " MB"),
                        h(Pill, {
                          bg: d.severity === "critical" ? "rgba(239,68,68,0.15)" : d.severity === "warn" ? "rgba(245,158,11,0.15)" : "rgba(16,185,129,0.14)",
                          color: d.severity === "critical" ? "#ef4444" : d.severity === "warn" ? "#f59e0b" : "#10b981"
                        }, d.severity === "critical" ? "膨胀" : d.severity === "warn" ? "偏高" : "正常"),
                        h("button", { style: Object.assign({}, btnBase, { padding: "2px 8px", fontSize: "11px" }), onClick: function () { doOpenFolder(d.relPath || ("storages/" + d.name)); } }, "打开目录")
                      )
                    ),
                    h("div", { style: { height: "5px", borderRadius: "3px", background: "rgba(128,128,128,0.15)", overflow: "hidden" } },
                      h("div", { style: { width: pct + "%", height: "100%", background: barColor } })
                    )
                  );
                })
              ),

              scan.heavyAssets && scan.heavyAssets.length > 0 ? h("div", null,
                h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "大体积附件 / 历史备份目录（只读）："),
                scan.heavyAssets.map(function (a) {
                  return h("div", { key: a.name, style: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "4px 6px", borderBottom: "1px solid rgba(128,128,128,0.12)" } },
                    h("span", { style: { fontFamily: "monospace" } }, a.name + " · " + a.files.toLocaleString() + " 文件 · " + a.mb + " MB"),
                    h("button", { style: Object.assign({}, btnBase, { padding: "2px 8px", fontSize: "11px" }), onClick: function () { doOpenFolder(a.relPath || a.name); } }, "打开目录")
                  );
                })
              ) : null
            ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "点击右上角「立即体检」扫描 sessions/、storages/ 与大体积附件（平时零后台占用）。")
          ),

          // Before/After Plugin Snapshots with Delta Pills
          h("div", { style: surfaceCard },
            h("div", { style: { fontWeight: 600, marginBottom: "8px" } }, "插件前后性能对比快照"),
            h("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "10px" } },
              h("input", {
                type: "text",
                placeholder: "快照备注（如：安装 XX 插件前 / 冷归档后）",
                value: snapLabel,
                style: { flex: 1, padding: "5px 9px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" },
                onChange: function (e) { setSnapLabel(e.target.value); }
              }),
              h("button", { style: btnPrimary, onClick: doTakeSnapshot }, "拍快照"),
              cfg.snapshots && cfg.snapshots.length > 0
                ? h("button", { style: btnBase, onClick: doClearSnapshots }, "清空")
                : null
            ),
            cfg.snapshots && cfg.snapshots.length > 0 ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
              cfg.snapshots.map(function (s, idx) {
                var prev = idx > 0 ? cfg.snapshots[idx - 1] : null;
                return h("div", { key: s.at + idx, style: { padding: "7px 10px", borderRadius: "7px", background: "rgba(128,128,128,0.05)", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" } },
                  h("div", null,
                    h("b", null, s.label),
                    h("span", { style: { marginLeft: "8px", fontSize: "11px", opacity: 0.65 } }, formatLocalTime(s.at))
                  ),
                  h("div", { style: { display: "flex", gap: "5px", flexWrap: "wrap" } },
                    h(DeltaPill, { prefix: "DOM", cur: s.domNodes, prev: prev && prev.domNodes }),
                    h(DeltaPill, { prefix: "会话", cur: s.sessionsCount, prev: prev && prev.sessionsCount }),
                    h(DeltaPill, { prefix: "存储文件", cur: s.storageFiles, prev: prev && prev.storageFiles })
                  )
                );
              })
            ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "在增删第三方插件前后各拍一张快照，自动用红/绿徽章标出 DOM 与存储增量。")
          )
        );
        })() : null,

        // ── TAB 3: Reversible Cold Archive ──
        activeTab === "archive" ? (function () {
          var allPreviewItems = preview && Array.isArray(preview.items) ? preview.items : [];
          var previewList = allPreviewItems.slice((previewPage - 1) * PREVIEW_PAGE_SIZE, previewPage * PREVIEW_PAGE_SIZE);
          var previewPages = Math.ceil(allPreviewItems.length / PREVIEW_PAGE_SIZE);
          var pageSelected = previewList.filter(function (it) { return selectedKeys[previewItemKey(it)]; }).length;
          function pager(page, pages, change) {
            if (!(pages > 1)) return null;
            return h("div", { style: { display: "flex", gap: "6px", alignItems: "center", margin: "6px 0", fontSize: "12px" } },
              h("button", { style: btnBase, disabled: page <= 1, onClick: function () { change(page - 1); } }, "上一页"),
              h("span", null, "第 " + page + " / " + pages + " 页"),
              h("button", { style: btnBase, disabled: page >= pages, onClick: function () { change(page + 1); } }, "下一页")
            );
          }
          var checkedItems = getCheckedArchiveItems();
          var checkedMB = +(checkedItems.reduce(function (s, x) { return s + (Number(x.bytes) || 0); }, 0) / 1048576).toFixed(1);

          // Group visible preview items by workspace for clear multi-workspace selection
          var wsGroups = [];
          var wsMap = Object.create(null);
          for (var gi = 0; gi < previewList.length; gi++) {
            var item = previewList[gi];
            var wsKey = item.workspace || "_unknown";
            if (!wsMap[wsKey]) {
              wsMap[wsKey] = {
                workspace: wsKey,
                label: item.workspaceLabel || wsKey,
                items: []
              };
              wsGroups.push(wsMap[wsKey]);
            }
            wsMap[wsKey].items.push(item);
          }

          function toggleItemKey(k) {
            setSelectedKeys(function (prev) {
              var next = Object.assign({}, prev);
              if (next[k]) delete next[k];
              else next[k] = true;
              return next;
            });
          }

          function toggleGroup(workspaceKey, shouldSelect) {
            setSelectedKeys(function (prev) {
              var next = Object.assign({}, prev);
              for (var i = 0; i < previewList.length; i++) {
                var cur = previewList[i];
                if ((cur.workspace || "_unknown") !== workspaceKey) continue;
                var k = previewItemKey(cur);
                if (shouldSelect) next[k] = true;
                else delete next[k];
              }
              return next;
            });
          }

          function selectBatchMode(mode) {
            var next = {};
            if (mode === "page") {
              next = Object.assign({}, selectedKeys);
              previewList.forEach(function (it) { next[previewItemKey(it)] = true; });
            } else if (mode === "all") {
              for (var i = 0; i < allPreviewItems.length; i++) next[previewItemKey(allPreviewItems[i])] = true;
            } else if (mode === "main") {
              for (var j = 0; j < allPreviewItems.length; j++) {
                if (!allPreviewItems[j].isSubagent) next[previewItemKey(allPreviewItems[j])] = true;
              }
            }
            setSelectedKeys(next);
          }

          var skipped = preview && preview.skipped || {};
          var reasons = ["pinned", "exempt", "workspace-exempt", "host-active", "host-unverified"]
            .filter(function (key) { return skipped[key]; })
            .map(function (key) { return archiveReason(key) + " " + skipped[key] + " 条"; });
          var compactButton = Object.assign({}, btnBase, { padding: "3px 7px", fontSize: "11px", flexShrink: 0 });
          return h("div", null,
          h("div", { style: surfaceCard },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" } },
              h("b", null, "冷归档保护 · 手动规则 " + rules.length),
              h("button", { style: compactButton, onClick: function () { resetPreview(); loadRules(); } }, "刷新名单")),
            h("div", { style: { fontSize: "12px", opacity: 0.8 } },
              "自动跳过官方置顶、仍有任务和近期写入的会话。手动保护只影响轻量护航，取消置顶后仍有效。"),
            archiveBlock ? h("p", { role: "alert", style: { fontWeight: 600 } }, archiveReason(archiveBlock)) : null,
            rules.length ? h("details", { style: { marginTop: "8px", fontSize: "12px" } },
              h("summary", { style: { cursor: "pointer" } }, "查看和解除保护"),
              h("div", { style: { maxHeight: "180px", overflowY: "auto" } }, rules.map(function (rule) {
                return h("div", { key: rule.kind + "/" + rule.id, style: { display: "flex", alignItems: "center", gap: "8px", padding: "5px 0" } },
                  h("span", null, rule.kind === "session" ? "会话" : "工作区"),
                  h("span", { title: rule.id, style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, rule.label || rule.id),
                  h("button", { style: compactButton, disabled: archiving, onClick: function () { editRule(rule.kind, rule.id, false); } }, "解除保护"));
              }))) : null
          ),
          !archiveBlock ? h("div", { style: surfaceCard },
            h("div", { style: { fontWeight: 600, marginBottom: "8px" } }, "安全冷归档（按工作区分组 · 支持单条勾选 · 只移不删）"),
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center", fontSize: "12px" } },
              h("label", null, "早于(天): ",
                h("input", {
                  type: "number", min: 0, max: 3650, value: cfg.archiveMinAgeDays, style: { width: "64px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { archiveMinAgeDays: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", null, "最小体积(MB): ",
                h("input", {
                  type: "number", min: 0, max: 500, value: cfg.archiveMinSizeMB, style: { width: "64px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { archiveMinSizeMB: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", { style: { cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "4px" } },
                h("input", {
                  type: "checkbox",
                  checked: includeSubagents, disabled: archiving,
                  onChange: function (e) {
                    var nextVal = e.target.checked;
                    setIncludeSubagents(nextVal);
                    doPreviewArchive(nextVal);
                  }
                }),
                "包含子代理会话"
              ),
              h("button", { style: btnBase, disabled: archiving, onClick: function () { doPreviewArchive(); } }, "预览归档清单"),
              preview && checkedItems.length > 0
                ? h("button", { style: btnPrimary, disabled: archiving, onClick: doRunArchive }, archiving ? "归档中…" : ("确认归档已选 " + checkedItems.length + " 个 (" + checkedMB + " MB)"))
                : null
            ),
            preview ? h("div", { style: { marginTop: "10px" } },
              reasons.length ? h("div", { style: { fontSize: "12px", marginBottom: "8px" } }, "已跳过 · " + reasons.join(" · ")) : null,
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px", marginBottom: "6px", fontSize: "11px" } },
                h("span", { style: { opacity: 0.78 } },
                  "已选 " + checkedItems.length + " / 共 " + allPreviewItems.length + " 条（本页 " + pageSelected +
                  "，其他页 " + (checkedItems.length - pageSelected) + "）" +
                  (preview.matchedCount > allPreviewItems.length ? " · 总匹配 " + preview.matchedCount + " 条，当前仅列出首批" : "") +
                  (preview.skipped && preview.skipped.subagent > 0 ? (" · 已隐藏 " + preview.skipped.subagent + " 个子代理") : "") +
                  (preview.skipped && preview.skipped.active > 0 ? (" · 已保护 " + preview.skipped.active + " 个活跃会话") : "")
                ),
                previewList.length > 0 ? h("div", { style: { display: "flex", gap: "4px", flexWrap: "wrap" } },
                  h("button", { style: btnBase, onClick: function () { selectBatchMode("page"); } }, "全选本页"),
                  previewPages > 1 ? h("button", { style: btnBase, onClick: function () { selectBatchMode("all"); } }, "全选所有页（" + allPreviewItems.length + "）") : null,
                  includeSubagents ? h("button", { style: btnBase, onClick: function () { selectBatchMode("main"); } }, "仅选全部主会话") : null,
                  h("button", { style: Object.assign({}, btnBase, { padding: "2px 7px", fontSize: "11px" }), onClick: function () { selectBatchMode("none"); } }, "取消全选")
                ) : null
              ),
              pager(previewPage, previewPages, setPreviewPage),
              wsGroups.length > 0 ? h("div", { key: previewPage, style: { maxHeight: "260px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "8px" } },
                wsGroups.map(function (grp) {
                  var grpCheckedCount = grp.items.filter(function (x) { return !!selectedKeys[previewItemKey(x)]; }).length;
                  var grpAllChecked = grpCheckedCount === grp.items.length && grp.items.length > 0;
                  return h("div", { key: grp.workspace, style: { border: "1px solid rgba(128,128,128,0.18)", borderRadius: "7px", padding: "6px 8px" } },
                    h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "5px", fontSize: "11px" } },
                      h("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                        h("input", {
                          type: "checkbox",
                          checked: grpAllChecked,
                          onChange: function (e) { toggleGroup(grp.workspace, e.target.checked); }
                        }),
                        h("span", { title: grp.workspace }, grp.label)
                      ),
                      h("button", { style: compactButton, disabled: archiving, onClick: function () { editRule("workspace", grp.workspace, true); } }, "保护工作区"),
                      h("span", { style: { opacity: 0.65, flexShrink: 0 } }, grpCheckedCount + "/" + grp.items.length)
                    ),
                    h("div", { style: { display: "flex", flexDirection: "column", gap: "3px" } },
                      grp.items.map(function (it) {
                        var k = previewItemKey(it);
                        var isChecked = !!selectedKeys[k];
                        return h("div", {
                          key: k,
                          style: {
                            padding: "4px 6px",
                            borderRadius: "5px",
                            background: isChecked ? "rgba(37,99,235,0.08)" : "rgba(128,128,128,0.04)",
                            fontSize: "12px",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: "8px",
                            cursor: "pointer"
                          }
                        },
                          h("label", { style: { display: "inline-flex", alignItems: "center", gap: "6px", overflow: "hidden", minWidth: 0, flex: 1, cursor: "pointer" } },
                            h("input", {
                              type: "checkbox",
                              checked: isChecked,
                              onChange: function () { toggleItemKey(k); }
                            }),
                            it.isSubagent ? h(Pill, { bg: "rgba(139,92,246,0.16)", color: "#8b5cf6" }, "子代理") : null,
                            h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: it.title ? 600 : 400 } },
                              it.title || ("未命名会话 (" + it.sessionId.slice(0, 14) + "…)")
                            )
                          ),
                          h("span", { style: { fontFamily: "monospace", fontSize: "11px", opacity: 0.72, flexShrink: 0 } }, it.ageDays + "天前 · " + it.mb + " MB"),
                          h("button", { style: compactButton, disabled: archiving, onClick: function () { editRule("session", it.sessionId, true); } }, "保护会话")
                        );
                      })
                    )
                  );
                })
              ) : h("div", { style: { fontSize: "12px", opacity: 0.72 } }, "当前条件下暂无可归档会话。")
            ) : null
          ) : null,
          h("div", { style: surfaceCard },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
              h("span", { style: { fontWeight: 600 } }, "已归档会话离线检索与一键还原"),
              h("button", { style: compactButton, disabled: !!archiveBlock, onClick: doSyncGhostCache }, "归位侧栏幽灵缓存")
            ),
            h("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "10px" } },
              h("input", {
                type: "text",
                placeholder: "搜索已归档会话标题 / ID / 工作区…",
                value: archQ,
                style: { flex: 1, padding: "5px 9px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" },
                onChange: function (e) { setArchQ(e.target.value); },
                onKeyDown: function (e) { if (e.key === "Enter") loadArchiveList(archQ); }
              }),
              h("button", { style: btnPrimary, onClick: function () { loadArchiveList(archQ); } }, "搜索 / 刷新")
            ),
            archList ? h("div", null,
              h("div", { style: { fontSize: "12px", opacity: 0.72, marginBottom: "6px" } },
                "归档库共 " + archList.totalCount + " 个，当前匹配 " + archList.matchedCount + " 个（" + archList.totalMB + " MB）"
              ),
              pager(archList.page, archList.pageCount, function (page) { loadArchiveList(archList.query, page); }),
              h("div", { key: archList.page, style: { maxHeight: "260px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" } },
                archList.entries.map(function (ent) {
                  return h("div", {
                    key: ent.workspace + "/" + ent.sessionId,
                    style: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.04)" }
                  },
                    h("div", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginRight: "10px" } },
                      h("div", { style: { fontWeight: 600, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis" } }, ent.title || "未命名会话"),
                      h("div", { style: { fontFamily: "monospace", fontSize: "11px", opacity: 0.65 } },
                        (ent.originalMtimeMs ? formatLocalDate(ent.originalMtimeMs) + " · " : "") +
                        ent.mb + " MB · " + ent.sessionId
                      )
                    ),
                    h("button", { style: compactButton, disabled: !!archiveBlock, onClick: function () { doRestoreOne(ent); } }, "还原")
                  );
                })
              )
            ) : h("div", { style: { opacity: 0.7, fontSize: "12px" } }, "点击「搜索 / 刷新」查看冷归档库。")
          )
        );
        })() : null
      );
    }

    var activeHostCtx = null;

    function mainViewSessionId() {
      try {
        var sessions = activeHostCtx && activeHostCtx.get("sessions", false);
        var byId = sessions && sessions.list.getSnapshot().byId;
        var id = "";
        for (var key in byId) {
          if (!Object.prototype.hasOwnProperty.call(byId, key)) continue;
          var row = byId[key];
          if (!row || !row.retainedBy || !(row.retainedBy.mainView > 0)) continue;
          if (id || !row.id || row.id !== key) return "";
          id = row.id;
        }
        return id;
      } catch { return ""; }
    }

    function refreshHostSessionsList() {
      try {
        if (!activeHostCtx || typeof activeHostCtx.get !== "function") {
          return Promise.resolve(false);
        }
        var sessionsSvc = activeHostCtx.get("sessions", false);
        if (!sessionsSvc || typeof sessionsSvc.refresh !== "function") {
          return Promise.resolve(false);
        }
        return Promise.resolve(sessionsSvc.refresh())
          .then(function () { return true; })
          .catch(function () { return false; });
      } catch {
        return Promise.resolve(false);
      }
    }

    function registerSettingsSection(ctx) {
      try {
        var slots = ctx.get("slots", false);
        if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") {
          return null;
        }
        var dispose = null, disposeMenu = null;
        try {
          var menuName = "sidebar.workspaces.session.menu.item";
          disposeMenu = slots.inject(menuName, function () {
            return slots.register({ name: menuName, id: PLUGIN_NAME + ".protect", order: 390 }, ProtectionMenu);
          });
        } catch {}
        slots.inject("settings.section", function () {
          try {
            var d = slots.register({
              name: "settings.section",
              id: PLUGIN_NAME,
              order: 65,
              label: "轻量护航"
            }, SettingsPanel);
            if (typeof d === "function") dispose = d;
          } catch {}
        });
        return function () {
          try { if (typeof disposeMenu === "function") disposeMenu(); } catch {}
          try { if (typeof dispose === "function") dispose(); } catch {}
        };
      } catch {
        return null;
      }
    }

    function registerContextMenu(ctx) {
      var disposeInject = null;
      var disposeReg = null;
      function bind(contextMenus) {
        if (!contextMenus || typeof contextMenus.register !== "function") return null;
        return contextMenus.register({
          id: PLUGIN_NAME + ".session-policy",
          target: "session",
          order: 380,
          resolve: function (target) {
            var sid = target && typeof target.sessionId === "string" ? target.sessionId : "";
            if (!sid) return [];
            if (runtimeConfig.streamGuardEnabled && target && typeof target.displayTitle === "string" && target.displayTitle &&
                Object.prototype.hasOwnProperty.call(sessionLoadCache, sid) &&
                sessionLoadCache[sid].title !== target.displayTitle) {
              sessionLoadCache[sid].title = target.displayTitle;
              persistSessionLoadCache();
            }
            var current = getExplicitSessionPolicy(sid);
            var globalMode = getGlobalEffectiveMode();
            var globalDesc = globalMode === "ultra" ? "极致流畅" : globalMode === "auto" ? "智能优化" : globalMode === "off" ? "关闭" : "固定窗口";
            var hasFullOnce = oneTimeFullSessions.has(sid);
            var cached = sessionLoadCache[sid];
            var tierHint = cached && TIER_LABELS[cached.tier] ? ("（上次：" + TIER_LABELS[cached.tier] + "）") : "";
            var notify = function (text, ok) {
              try {
                if (typeof contextMenus.notify === "function") contextMenus.notify(text, ok !== false);
              } catch {}
            };
            function makeModeItem(modeKey, baseLabel) {
              var active = current === modeKey;
              return {
                id: "mode-" + modeKey,
                label: (active ? "✓ " : "   ") + baseLabel,
                failureLabel: "保存单会话护航策略失败，请稍后重试",
                run: function () {
                  return setSessionPolicyRemote(sid, modeKey).then(function () {
                    var label = POLICY_LABELS[modeKey] || modeKey;
                    notify(!runtimeConfig.streamGuardEnabled ? "策略已保存，总开关关闭期间暂停裁剪" : "已将此会话设为「" + label + "」：新到达消息立即生效，已加载历史将在下次重新打开/刷新后生效", true);
                  });
                }
              };
            }
            return [{
              id: "perf-guard",
              label: "性能护航" + tierHint,
              children: [
                makeModeItem("inherit", "跟随全局（当前：" + globalDesc + "）"),
                makeModeItem("auto", "智能优化"),
                makeModeItem("ultra", "极致流畅"),
                makeModeItem("full", "完整内容"),
                {
                  id: "full-once",
                  separatorBefore: true,
                  label: (hasFullOnce ? "✓ " : "   ") + "下次加载查看完整内容",
                  run: function () {
                    if (oneTimeFullSessions.has(sid)) {
                      oneTimeFullSessions.delete(sid);
                      persistOneTimeFullSessions();
                      notify("已取消「下次加载查看完整内容」预约", true);
                    } else {
                      if (trial && trial.id === sid) trial = null;
                      oneTimeFullSessions.add(sid);
                      persistOneTimeFullSessions();
                      notify("下次重新加载此会话时显示完整内容，含向上翻页。仅切换会话可能沿用已有内容。", true);
                    }
                  }
                }
              ]
            }];
          }
        });
      }
      try {
        if (typeof ctx.inject === "function") {
          disposeInject = ctx.inject(["contextMenus"], function (scope) {
            if (typeof disposeReg === "function") {
              try { disposeReg(); } catch {}
              disposeReg = null;
            }
            try { disposeReg = bind(scope && scope.contextMenus); } catch {}
            return function () {
              if (typeof disposeReg === "function") {
                try { disposeReg(); } catch {}
                disposeReg = null;
              }
            };
          });
        } else if (typeof ctx.get === "function") {
          disposeReg = bind(ctx.get("contextMenus", false));
        }
      } catch {}
      return function () {
        if (typeof disposeReg === "function") {
          try { disposeReg(); } catch {}
          disposeReg = null;
        }
        if (typeof disposeInject === "function") {
          try { disposeInject(); } catch {}
          disposeInject = null;
        } else if (disposeInject && typeof disposeInject.dispose === "function") {
          try { disposeInject.dispose(); } catch {}
          disposeInject = null;
        }
      };
    }

    function apply(ctx) {
      var disposeSection = null;
      var disposeMenu = null;
      var generation = instanceGeneration;
      try {
        var reactivating = !enabledInstance;
        enabledInstance = true;
        if (reactivating) refreshConfig();
        exposeDiagnostics();
        activeHostCtx = ctx;
        installStreamGuard();
        applyCssOptimization(runtimeConfig);
        disposeSection = registerSettingsSection(ctx);
        disposeMenu = registerContextMenu(ctx);
      } catch (err) {
        try { console.error("[dsh-light-guard] apply failed:", err); } catch {}
      }
      return function () {
        if (generation !== instanceGeneration) return;
        detachGuard();
        clearRecording(true);
        activeHostCtx = null;
        try { if (typeof disposeMenu === "function") disposeMenu(); } catch {}
        try { if (typeof disposeSection === "function") disposeSection(); } catch {}
      };
    }

    exports.name = PLUGIN_NAME;
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  }
});
} catch (err) {
  if (!/duplicate factory registration/i.test(String(err && err.message || err))) {
    if (typeof queueMicrotask === "function") queueMicrotask(function () { throw err; });
    else setTimeout(function () { throw err; }, 0);
  }
}
