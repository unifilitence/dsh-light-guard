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
