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
