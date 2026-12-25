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
