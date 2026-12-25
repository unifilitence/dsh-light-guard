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
