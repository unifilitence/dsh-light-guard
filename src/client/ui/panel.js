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
      var _srConfirm = React.useState(null); // "doctor" | null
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

      // @include archive-actions.js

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

      // @include diagnosis.js

      var actionableAdvice = activeTab === "overview" ? buildActionableAdvice() : [];
      var sessionPolicyEntries = activeTab === "overview" ? Object.entries(cfg.sessionPolicies || {}) : [];
      var recommendations = activeTab === "doctor" && scan ? buildRecommendations() : [];
      var streamBadge = !cfg.streamGuardEnabled
        ? { text: "流瘦身已关", bg: "rgba(128,128,128,0.16)", color: "inherit" }
        : streamState.status === "yielded-to-lag-guard"
          ? { text: "避让 dsh-lag-guard 共存", bg: "rgba(59,130,246,0.16)", color: "#3b82f6" }
          : streamState.status === "installed"
            ? { text: "流守卫已生效", bg: "rgba(16,185,129,0.16)", color: "#10b981" }
            : { text: "流守卫待命", bg: "rgba(245,158,11,0.16)", color: "#f59e0b" };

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

      function renderSoftReloadConfirmBox(isDesktopEnv, verifiedEnv) {
        return h("div", { style: { marginTop: "10px", fontSize: "12px", padding: "10px 12px", borderRadius: "8px", background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.4)", lineHeight: 1.6 } },
          h("div", { style: { fontWeight: 700, marginBottom: "4px", color: "#f59e0b" } },
            "确认软刷新前端？"
          ),
          (recording || result || trial) && h("strong", null, "刷新会清除本窗口的卡顿记录并结束试用。"),
          h("div", null, "重载界面前请先保存未发送的草稿。后端服务继续运行。"),
          isDesktopEnv && !verifiedEnv
            ? h("div", null, "首次使用时可能遇到其他插件加载异常。如出现恢复提示，请先尝试重启。")
            : null,
          h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
            h("button", { style: btnPrimary, onClick: executeSoftReload }, "我已知晓，开始软刷新"),
            h("button", { style: btnBase, onClick: function () { setSrConfirm(null); } }, "取消")
          )
        );
      }

      return h("div", { style: { fontSize: "13px", lineHeight: 1.5, maxWidth: "820px" } },

        h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "12px" } },
          h("strong", { style: { fontSize: "16px" } }, "轻量护航"),
          h("small", { style: { marginRight: "auto", opacity: .72 } }, "v" + VERSION),
          h(Pill, { bg: streamBadge.bg, color: streamBadge.color }, streamBadge.text),
          (verInfo.hostVersion && verInfo.hostVersion !== VERSION) || (verInfo.diskVersion && verInfo.hostVersion && verInfo.diskVersion !== verInfo.hostVersion)
            ? h(Pill, { bg: "rgba(245,158,11,0.18)", color: "#f59e0b" }, "后端 v" + (verInfo.hostVersion || "旧版") + " · 待热重载/重启")
            : null
        ),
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
          : null,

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
          var isWarning = msg.indexOf("请注意：") === 0;
          var isErr = /失败|异常|未找到|错误/.test(msg);
          var isOk = !isErr && /成功|完成|已复制|已切换|已还原|已归档|已保存|已清空/.test(msg);
          var tone = isWarning ? "#d97706" : isErr ? "#ef4444" : isOk ? "#10b981" : "#3b82f6";
          var toneBg = isWarning ? "rgba(217,119,6,0.1)" : isErr ? "rgba(239,68,68,0.1)" : isOk ? "rgba(16,185,129,0.1)" : "rgba(59,130,246,0.1)";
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

        // ── Settings sections ──
        h("div", {
          style: {
            display: "flex", flexWrap: "wrap",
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
              "aria-pressed": active,
              onClick: function () { selectTab(t.id); },
              style: {
                flex: "1 1 88px",
                padding: "8px 5px",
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

        // @include ui/overview.js,

        // @include ui/sessions.js,

        // @include ui/doctor.js,

        // @include ui/archive.js
      );
    }
