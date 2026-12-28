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

      function restoreMessage(entry, item) {
        var message = "会话「" + (entry.title || entry.sessionId) + "」的文件已还原。";
        var status = item && item.workspaceStatus;
        var official = item && item.officialArchiveStatus;
        var warning = status !== "attached" && status !== "unassigned";
        if (status === "attached") message += "已回到原工作区。";
        else if (status === "missing") message += "原工作区已不存在。";
        else if (status === "conflict") message += "此会话已属于其他工作区，请在所属工作区查找。";
        else if (status === "unassigned") message += "归档中没有原工作区记录。";
        else if (status === "unavailable") message += "DSH 工作区服务不可用。";
        else message += "未能确认原工作区归属。";

        if (official === "restored") {
          message += "请在 DSH 官方归档中查看。";
        } else {
          if (official && official !== "not-requested") {
            warning = true;
            message += official === "pinned" ? "保留了会话置顶，未重新归档。" : "未恢复原来的 DSH 官方归档状态。";
          }
          if (status !== "attached" && status !== "conflict") {
            message += "请刷新侧栏后在「未分组」中查找。";
          }
        }
        if (item && item.cacheStatus === "not-restored") {
          warning = true;
          message += "未还原归档中的元数据缓存。";
        }
        return (warning ? "请注意：" : "") + message;
      }

      function doRestoreOne(entry) {
        apiPost("archive/restore", { items: [{ workspace: entry.workspace, sessionId: entry.sessionId }] }).then(function (res) {
          if (res && res.ok && res.restoredCount > 0) {
            loadArchiveList(archList ? archList.query : archQ, archList && archList.page);
            finishWithSidebarRefresh(restoreMessage(entry, res.restored && res.restored[0]), true);
          } else {
            var failure = res && res.failed && res.failed[0];
            setMsg("还原失败：" + archiveReason((res && res.reason) || (failure && failure.reason)));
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
