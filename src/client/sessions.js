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
