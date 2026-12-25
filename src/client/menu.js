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
