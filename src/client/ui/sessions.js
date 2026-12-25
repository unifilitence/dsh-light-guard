        // ── TAB 2: Session Load & Retention Manager ──
        activeTab === "sessions" ? (function () {
          var byId = (sessListSnap && sessListSnap.byId && typeof sessListSnap.byId === "object") ? sessListSnap.byId : {};
          var exemptSet = new Set();
          for (var ri = 0; ri < rules.length; ri++) {
            if (rules[ri].kind === "session") exemptSet.add(rules[ri].id);
          }
          var seen = Object.create(null);
          var allIds = [];
          function pushId(id) {
            if (!id || typeof id !== "string" || seen[id]) return;
            seen[id] = true;
            allIds.push(id);
          }
          var hostIds = Object.keys(byId);
          for (var hi = 0; hi < hostIds.length; hi++) {
            var hRow = byId[hostIds[hi]];
            if (hRow && hRow.origin === "subagent") continue;
            pushId(hostIds[hi]);
          }
          var loadIds = Object.keys(sessionLoadCache || {});
          for (var li = 0; li < loadIds.length; li++) pushId(loadIds[li]);
          var policyIds = Object.keys(cfg.sessionPolicies || {});
          for (var pi = 0; pi < policyIds.length; pi++) pushId(policyIds[pi]);

          var rows = [];
          var retainedTotal = 0;
          var recentViewCount = 0;
          var runningCount = 0;
          var heavyRecentAll = [];
          var heavyRecentExplicitSkipped = 0;
          for (var i = 0; i < allIds.length; i++) {
            var sid = allIds[i];
            var meta = Object.prototype.hasOwnProperty.call(byId, sid) ? byId[sid] : null;
            var load = Object.prototype.hasOwnProperty.call(sessionLoadCache, sid) ? sessionLoadCache[sid] : null;
            var retainedBy = meta && meta.retainedBy && typeof meta.retainedBy === "object" ? meta.retainedBy : null;
            var isRetained = !!(retainedBy && Object.keys(retainedBy).some(function (k) { return retainedBy[k] > 0; }));
            var isRecent = !!(retainedBy && retainedBy.recentViews > 0);
            var isRunning = !!(meta && meta.running);
            var isCurrent = !!(retainedBy && (retainedBy.mainView > 0 || retainedBy.conversation > 0));
            if (isRetained) retainedTotal++;
            if (isRecent) recentViewCount++;
            if (isRunning) runningCount++;
            var encodedProtId = String(sid).replace(/[^A-Za-z0-9._-]/g, function (ch) {
              return "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
            });
            var rowPolicy = getExplicitSessionPolicy(sid);
            var rowTitle = String((meta && (meta.displayTitle || meta.title)) || (load && load.title) || sid);
            if (isRecent && load && (load.tier === "heavy" || load.tier === "extreme")) {
              if (rowPolicy === "inherit") {
                heavyRecentAll.push({ id: sid, title: rowTitle, tier: load.tier });
              } else {
                heavyRecentExplicitSkipped++;
              }
            }
            var rawTierRank = load && Object.prototype.hasOwnProperty.call(TIER_RANK, load.tier) ? (TIER_RANK[load.tier] + 1) : 0;
            rows.push({
              id: sid,
              encodedProtId: encodedProtId,
              title: rowTitle,
              running: isRunning,
              isCurrent: isCurrent,
              isRetained: isRetained,
              isRecent: isRecent,
              retainLabel: formatRetainSources(retainedBy),
              load: load,
              tierRank: rawTierRank,
              chars: load ? (Number(load.chars) || 0) : -1,
              updatedAt: (load && load.updatedAt) || (meta && meta.updatedAt) || 0,
              policy: rowPolicy,
              isProtected: exemptSet.has(encodedProtId)
            });
          }

          var q = sessSearch.trim().toLowerCase();
          var filtered = rows.filter(function (r) {
            if (sessOnlyRetained && !r.isRetained) return false;
            if (q && r.title.toLowerCase().indexOf(q) === -1 && r.id.toLowerCase().indexOf(q) === -1) return false;
            return true;
          });

          filtered.sort(function (a, b) {
            if (sessSort === "retained") {
              if (a.isRetained !== b.isRetained) return a.isRetained ? -1 : 1;
              if (a.running !== b.running) return a.running ? -1 : 1;
              return b.chars - a.chars;
            }
            if (sessSort === "recent") {
              return (b.updatedAt || 0) - (a.updatedAt || 0);
            }
            // default: load
            if (b.tierRank !== a.tierRank) return b.tierRank - a.tierRank;
            if (b.chars !== a.chars) return b.chars - a.chars;
            if (a.isRetained !== b.isRetained) return a.isRetained ? -1 : 1;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
          });

          var filteredIdSet = new Set(filtered.map(function (r) { return r.id; }));
          var heavyRecentFiltered = heavyRecentAll.filter(function (t) { return filteredIdSet.has(t.id); });
          var heavyRecentTotalCount = heavyRecentAll.length + heavyRecentExplicitSkipped;
          var hasFilterActive = !!q || sessOnlyRetained;
          var activeBatchTargets = (hasFilterActive && sessBatchScope === "filtered") ? heavyRecentFiltered : heavyRecentAll;

          var sessPages = Math.max(1, Math.ceil(filtered.length / PREVIEW_PAGE_SIZE));
          var safeSessPage = Math.min(sessPage, sessPages);
          var shownRows = filtered.slice((safeSessPage - 1) * PREVIEW_PAGE_SIZE, safeSessPage * PREVIEW_PAGE_SIZE);
          var compactBtn = Object.assign({}, btnBase, { padding: "3px 8px", fontSize: "11px", flexShrink: 0 });
          var tierTone = {
            extreme: { bg: "rgba(239,68,68,0.15)", color: "#ef4444" },
            heavy: { bg: "rgba(245,158,11,0.16)", color: "#d97706" },
            medium: { bg: "rgba(59,130,246,0.14)", color: "#3b82f6" },
            light: { bg: "rgba(16,185,129,0.14)", color: "#10b981" }
          };

          function applyUltraToBatchTargets(targets) {
            if (!targets || targets.length === 0 || sessBatchRunning) return;
            setSessBatchRunning(true);
            var okCount = 0;
            var skippedCount = 0;
            var failCount = 0;
            var chain = Promise.resolve();
            for (var ti = 0; ti < targets.length; ti++) {
              (function (target) {
                chain = chain.then(function () {
                  return setSessionPolicyRemote(target.id, "ultra-if-inherited").then(
                    function (res) {
                      if (res.skipped === "explicit-policy") skippedCount++;
                      else okCount++;
                    },
                    function () { failCount++; }
                  );
                });
              })(targets[ti]);
            }
            chain.then(function () {
              setSessBatchRunning(false);
              setSessBatchConfirm(false);
              setSessBatchScope("filtered");
              setCfg(Object.assign({}, runtimeConfig));
              setMsg("批量设置完成：成功 " + okCount + " 个，保留独立策略 " + skippedCount + " 个，失败 " + failCount + " 个。" +
                (okCount ? "已加载的历史将在下次重新加载时生效。" : ""));
            });
          }

          function inspectRowRetainInfo(sid) {
            if (sessDetailId === sid) {
              setSessDetailId("");
              setSessDetailInfo(null);
              return;
            }
            setSessDetailId(sid);
            setSessDetailInfo(readSingleSessionRetainInfo(sid));
          }

          return h("div", null,
            // Official Cache Tuning Assistant (read-only observation, zero forced eviction)
            h("div", {
              style: Object.assign({}, surfaceCard, {
                borderColor: heavyRecentTotalCount >= 2 ? "rgba(245,158,11,0.42)" : "rgba(59,130,246,0.24)",
                background: heavyRecentTotalCount >= 2 ? "rgba(245,158,11,0.06)" : "rgba(59,130,246,0.04)"
              })
            },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { fontWeight: 600, fontSize: "13px" } }, "会话驻留概览与官方缓存调优助手（只读观测 · 不强制销毁会话）"),
                h("button", {
                  style: compactBtn,
                  onClick: function () { setSessListSnap(readHostSessionsListSnapshot()); }
                }, "刷新驻留状态")
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px", marginBottom: "10px" } },
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "当前前端驻留"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (retainedTotal + " 个") : "未连接")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "最近访问缓存"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (recentViewCount + " 个") : "—")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "其中重负载会话"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700, color: heavyRecentTotalCount >= 2 ? "#d97706" : "inherit" } }, heavyRecentTotalCount + " 个")
                ),
                h("div", { style: kpiTile },
                  h("div", { style: { fontSize: "11px", opacity: 0.7 } }, "正在运行"),
                  h("div", { style: { fontSize: "15px", fontWeight: 700 } }, sessListSnap ? (runningCount + " 个") : "—")
                )
              ),
              heavyRecentTotalCount >= 2
                ? h("div", { style: { fontSize: "12px", padding: "8px 10px", borderRadius: "7px", background: "rgba(245,158,11,0.1)", marginBottom: "8px", lineHeight: 1.55 } },
                    h("div", { style: { fontWeight: 600, color: "#d97706", marginBottom: "4px" } },
                      "⚠ 当前有 " + recentViewCount + " 个最近访问的缓存会话，其中 " + heavyRecentTotalCount + " 个曾被观测为偏重/超重会话" +
                      (heavyRecentExplicitSkipped > 0 ? ("（" + heavyRecentExplicitSkipped + " 个已有独立策略将自动保留）") : "") + "。"
                    ),
                    h("div", null, "若长期使用后前端内存偏高，可为未设独立策略的重会话启用「极致流畅」，或在 DSH profile 的 cordis.patch.yml 中适当调小 recentViewLimit（降低上限可减少常驻内存，但切回旧会话会增加重新加载次数）。"),
                    h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "7px" } },
                      heavyRecentAll.length > 0
                        ? h("button", {
                            style: Object.assign({}, btnPrimary, { padding: "4px 10px", fontSize: "11px" }),
                            disabled: sessBatchRunning,
                            onClick: function () { setSessBatchScope("filtered"); setSessBatchConfirm(!sessBatchConfirm); }
                          }, sessBatchConfirm ? "收起批量确认" : ("预览批量设为极致流畅 (" + activeBatchTargets.length + " 个)"))
                        : null,
                      h("button", { style: compactBtn, onClick: function () { setShowCacheGuide(!showCacheGuide); } }, showCacheGuide ? "收起调整方法" : "查看官方缓存调整方法")
                    ),
                    sessBatchConfirm ? h("div", { style: { marginTop: "8px", padding: "8px 10px", borderRadius: "7px", background: "var(--dsh-surface-1, rgba(128,128,128,0.08))", border: "1px solid rgba(245,158,11,0.35)", fontSize: "11px" } },
                      h("div", { style: { fontWeight: 600, marginBottom: "5px" } },
                        "确认批量将以下未设独立策略的驻留重会话设为「极致流畅」（默认跳过已手动设为完整内容/智能优化/极致流畅的会话）："
                      ),
                      hasFilterActive ? h("div", { style: { display: "flex", gap: "10px", marginBottom: "6px" } },
                        h("label", { style: { cursor: "pointer" } },
                          h("input", { type: "radio", name: "lg-batch-scope", checked: sessBatchScope === "filtered", onChange: function () { setSessBatchScope("filtered"); } }),
                          " 仅当前筛选结果 (" + heavyRecentFiltered.length + " 个)"
                        ),
                        h("label", { style: { cursor: "pointer" } },
                          h("input", { type: "radio", name: "lg-batch-scope", checked: sessBatchScope === "all", onChange: function () { setSessBatchScope("all"); } }),
                          " 全部驻留重会话 (" + heavyRecentAll.length + " 个)"
                        )
                      ) : null,
                      activeBatchTargets.length > 0
                        ? h("div", { style: { maxHeight: "96px", overflowY: "auto", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "2px" } },
                            activeBatchTargets.map(function (t) {
                              return h("div", { key: t.id }, "• " + t.title + "（" + (TIER_LABELS[t.tier] || t.tier) + " · 当前：跟随全局）");
                            })
                          )
                        : h("div", { style: { opacity: 0.75, marginBottom: "6px" } }, "当前范围内无可修改的会话。"),
                      h("div", { style: { display: "flex", gap: "8px" } },
                        h("button", {
                          style: Object.assign({}, btnPrimary, { padding: "3px 10px", fontSize: "11px" }),
                          disabled: sessBatchRunning || activeBatchTargets.length === 0,
                          onClick: function () { applyUltraToBatchTargets(activeBatchTargets); }
                        }, sessBatchRunning ? "正在保存…" : ("确认修改 " + activeBatchTargets.length + " 个会话")),
                        h("button", { style: compactBtn, disabled: sessBatchRunning, onClick: function () { setSessBatchConfirm(false); } }, "取消")
                      )
                    ) : null
                  )
                : h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px", opacity: 0.82 } },
                    h("span", null, sessListSnap
                      ? "DSH 官方默认保留最近 10 个闲置会话的历史流（recentViewLimit），运行中与待确认会话自动受保护。"
                      : "当前环境未暴露 ctx.sessions.list，下方仅展示本插件已观测到的会话负载与独立策略。"),
                    h("button", { style: compactBtn, onClick: function () { setShowCacheGuide(!showCacheGuide); } }, showCacheGuide ? "收起调整方法" : "官方缓存调整指引")
                  ),
              showCacheGuide ? h("div", { style: { marginTop: "8px", padding: "8px 10px", borderRadius: "7px", background: "rgba(128,128,128,0.08)", fontSize: "11px", lineHeight: 1.6 } },
                h("div", { style: { fontWeight: 600, marginBottom: "4px" } }, "如何调整 DSH 官方最近访问缓存上限（本插件不自动改写官方配置）："),
                h("div", null, "在 $DSH_HOME 对应 profile 目录下的 cordis.patch.yml 中合并或追加如下条目（请务必保留您原有的其他插件配置，切勿直接覆盖整个文件；若已有 id: ui-workspace 条目，请直接在其 config 下修改 recentViewLimit）："),
                h("pre", { style: { margin: "5px 0 0", padding: "6px 8px", borderRadius: "6px", background: "rgba(0,0,0,0.08)", fontFamily: "monospace", fontSize: "11px", overflowX: "auto" } },
                  "- id: ui-workspace\n  config:\n    recentViewLimit: 3  # 官方默认 10；数值越小越省常驻内存，但切回旧会话会更频繁重新加载"
                )
              ) : null
            ),

            // Session Load Leaderboard
            h("div", { style: surfaceCard },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { fontWeight: 600 } }, "会话负载与驻留排行榜（区分已观测字符量，未观测明确标「未测量」）"),
                h("span", { style: { fontSize: "11px", opacity: 0.7 } },
                  "本页 " + shownRows.length + " 条 / 共 " + filtered.length + " 条" +
                  (sessPages > 1 ? ("（第 " + safeSessPage + " / " + sessPages + " 页）") : "")
                )
              ),
              h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "10px", fontSize: "12px" } },
                h("input", {
                  type: "text",
                  placeholder: "搜索会话标题或 ID…",
                  value: sessSearch,
                  onChange: function (e) { setSessSearch(e.target.value); setSessPage(1); setSessBatchScope("filtered"); setSessBatchConfirm(false); },
                  style: { flex: 1, minWidth: "160px", padding: "5px 9px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                }),
                h("label", { style: { cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "4px" } },
                  h("input", {
                    type: "checkbox",
                    checked: sessOnlyRetained,
                    onChange: function (e) { setSessOnlyRetained(e.target.checked); setSessPage(1); setSessBatchScope("filtered"); setSessBatchConfirm(false); }
                  }),
                  "仅看已驻留"
                ),
                h("select", {
                  value: sessSort,
                  onChange: function (e) { setSessSort(e.target.value); setSessPage(1); },
                  style: { padding: "4px 7px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                },
                  h("option", { value: "load" }, "按已观测负载排序"),
                  h("option", { value: "retained" }, "按驻留状态优先"),
                  h("option", { value: "recent" }, "按最近活动时间")
                )
              ),
              sessPages > 1 ? h("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "8px", fontSize: "12px" } },
                h("button", { style: compactBtn, disabled: safeSessPage <= 1, onClick: function () { setSessPage(safeSessPage - 1); } }, "上一页"),
                h("span", null, "第 " + safeSessPage + " / " + sessPages + " 页"),
                h("button", { style: compactBtn, disabled: safeSessPage >= sessPages, onClick: function () { setSessPage(safeSessPage + 1); } }, "下一页")
              ) : null,
              shownRows.length > 0 ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", maxHeight: "380px", overflowY: "auto" } },
                shownRows.map(function (row) {
                  var tone = row.load && Object.prototype.hasOwnProperty.call(tierTone, row.load.tier) ? tierTone[row.load.tier] : null;
                  var isDetailOpen = sessDetailId === row.id;
                  return h("div", {
                    key: row.id,
                    style: { padding: "8px 10px", borderRadius: "8px", border: "1px solid rgba(128,128,128,0.16)", background: row.isRetained ? "rgba(59,130,246,0.035)" : "rgba(128,128,128,0.02)" }
                  },
                    h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                      h("div", { style: { flex: 1, minWidth: "180px", overflow: "hidden" } },
                        h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
                          h("span", { title: row.id, style: { fontWeight: 600, fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "280px" } }, row.title),
                          row.isCurrent ? h(Pill, { bg: "rgba(16,185,129,0.16)", color: "#10b981" }, "当前") : null,
                          row.running ? h(Pill, { bg: "rgba(59,130,246,0.16)", color: "#3b82f6" }, "运行中") : null,
                          row.isRetained && !row.isCurrent ? h(Pill, { bg: "rgba(139,92,246,0.14)", color: "#8b5cf6" }, row.retainLabel) : null,
                          !row.isRetained ? h(Pill, null, "未驻留") : null,
                          row.load
                            ? h(Pill, { bg: tone ? tone.bg : undefined, color: tone ? tone.color : undefined }, (TIER_LABELS[row.load.tier] || row.load.tier) + " · " + formatObsChars(row.load.chars))
                            : h(Pill, null, "未测量")
                        ),
                        h("div", { style: { fontSize: "11px", opacity: 0.68, marginTop: "3px", fontFamily: "monospace" } },
                          row.id.slice(0, 22) + (row.id.length > 22 ? "…" : "") +
                          (row.load && row.load.updatedAt ? (" · 上次观测 " + formatLocalTime(row.load.updatedAt)) : "") +
                          (row.load && row.load.toolResults > 0 ? (" · 工具结果 " + row.load.toolResults + " 条") : "")
                        )
                      ),
                      h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
                        h("select", {
                          "aria-label": "单会话性能策略",
                          value: row.policy,
                          onChange: function (e) { applySingleSessionPolicy(row.id, e.target.value); },
                          style: { padding: "3px 6px", fontSize: "11px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" }
                        },
                          h("option", { value: "inherit" }, "跟随全局"),
                          h("option", { value: "auto" }, "智能优化"),
                          h("option", { value: "ultra" }, "极致流畅"),
                          h("option", { value: "full" }, "完整内容")
                        ),
                        h("button", {
                          style: compactBtn,
                          disabled: archiving,
                          onClick: function () { editRule("session", row.encodedProtId, !row.isProtected); }
                        }, row.isProtected ? "解除归档保护" : "禁止护航归档"),
                        h("button", {
                          style: compactBtn,
                          onClick: function () { inspectRowRetainInfo(row.id); }
                        }, isDetailOpen ? "收起详情" : "引用详情")
                      )
                    ),
                    isDetailOpen ? h("div", { style: { marginTop: "6px", padding: "6px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.07)", fontSize: "11px", lineHeight: 1.55 } },
                      sessDetailInfo
                        ? h("div", null,
                            "官方引用计数：", h("b", null, String(sessDetailInfo.referenceCount || 0)),
                            " ｜ 事件流保活连接：", h("b", null, String(sessDetailInfo.connectionCount || 0)),
                            " ｜ 驻留来源：", h("b", null, formatRetainSources(sessDetailInfo.retainedBy)),
                            sessDetailInfo.retainedFacets && Object.keys(sessDetailInfo.retainedFacets).length > 0
                              ? (" ｜ 活跃视图计算：" + Object.keys(sessDetailInfo.retainedFacets).join(", "))
                              : " ｜ 无活跃 UI 派生计算"
                          )
                        : h("div", { style: { opacity: 0.78 } }, "当前环境未提供 retainInfo(id) 详情（来源：" + row.retainLabel + "）。")
                    ) : null
                  );
                })
              ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "暂无匹配会话。打开任意会话后，其内容负载将自动记录在此。")
            )
          );
        })() : null
