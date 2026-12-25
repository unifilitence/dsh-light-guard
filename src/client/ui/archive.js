        // ── TAB 4: Reversible Cold Archive ──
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
              h("span", { style: { fontWeight: 600 } }, "检索与还原"),
              h("details", null,
                h("summary", { style: { fontSize: "12px", cursor: "pointer" } }, "高级维护"),
                h("p", null, "仅当已归档会话仍在侧栏显示时使用。"),
              h("button", { style: compactButton, disabled: !!archiveBlock, onClick: doSyncGhostCache }, "归位侧栏幽灵缓存")
              )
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
