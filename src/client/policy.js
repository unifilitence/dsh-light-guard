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
