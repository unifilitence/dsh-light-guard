        // ── TAB 3: Doctor & Snapshots ──
        activeTab === "doctor" ? (function () {
          var rMem = readRendererMemory();
          var hMem = scan && scan.hostMemory ? scan.hostMemory : null;
          var memDiag = diagnoseMemory(rMem, hMem);
          var isDesktop = typeof window !== "undefined" && window.location && window.location.protocol === "dsh-app:";
          var curSr = readSoftReloadState();
          var srFailed = curSr && curSr.status === "failed";
          var srVerified = curSr && curSr.status === "verified";
          return h("div", null,
            h(RecorderCard, { key: loaf.serial, start: startLoafProfiler, message: setMsg }),
            // Memory Attribution & Soft UI Reload Card (zero-polling, on-demand + circuit breaker)
            h("div", { style: surfaceCard },
              h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
                h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("span", { style: { fontWeight: 600 } }, "前端与宿主内存"),
                  h(Pill, { bg: memDiag.bg, color: memDiag.color }, memDiag.badge),
                  srVerified
                    ? h(Pill, { bg: "rgba(16,185,129,0.14)", color: "#10b981" }, "软刷新本机已验证 ✓")
                    : srFailed
                      ? h(Pill, { bg: "rgba(245,158,11,0.16)", color: "#f59e0b" }, "上次软刷新异常 · 不推荐")
                      : isDesktop
                        ? h(Pill, null, "桌面端首次使用需确认")
                        : null
                ),
                h("button", {
                  style: (!srFailed && memDiag.suggestSoftReload) ? btnPrimary : btnBase,
                  onClick: function () { setSrConfirm(srConfirm === "doctor" ? null : "doctor"); }
                }, srFailed ? "重新测试软刷新" : "软刷新前端界面")
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "8px", marginBottom: "8px", fontSize: "12px" } },
                h("div", { style: { padding: "8px 10px", borderRadius: "8px", background: "rgba(128,128,128,0.06)" } },
                  h("div", { style: { opacity: 0.72, fontSize: "11px" } }, "前端界面（Chromium 渲染进程）"),
                  h("div", { style: { fontWeight: 700, fontSize: "14px", marginTop: "2px" } },
                    (rMem.jsHeapUsedMB !== null ? (rMem.jsHeapUsedMB + " MB 堆") : "浏览器未暴露堆读数") + " · " + rMem.domNodes.toLocaleString() + " DOM"
                  )
                ),
                h("div", { style: { padding: "8px 10px", borderRadius: "8px", background: "rgba(128,128,128,0.06)" } },
                  h("div", { style: { opacity: 0.72, fontSize: "11px" } }, "后端宿主（Node 进程）"),
                  h("div", { style: { fontWeight: 700, fontSize: "14px", marginTop: "2px" } },
                    hMem
                      ? (hMem.rssMB + " MB RSS · " + hMem.heapUsedMB + " MB 堆（已运行 " + hMem.uptimeHours + " h）")
                      : "点击下方「重新体检」读取后端内存"
                  )
                )
              ),
              h("div", { style: { fontSize: "12px", padding: "7px 10px", borderRadius: "7px", background: memDiag.bg, color: memDiag.color, lineHeight: 1.5 } },
                memDiag.advice
              ),
              // Before/After relief receipt after a verified soft reload
              srVerified && typeof curSr.beforeDom === "number" && typeof curSr.afterDom === "number"
                ? h("div", { style: { marginTop: "8px", fontSize: "11px", padding: "6px 10px", borderRadius: "7px", background: "rgba(16,185,129,0.08)", color: "#10b981" } },
                    "✓ 上次软刷新实测回执：" +
                    (curSr.beforeHeapMB !== null && curSr.afterHeapMB !== null ? ("前端堆 " + curSr.beforeHeapMB + " MB → " + curSr.afterHeapMB + " MB · ") : "") +
                    "DOM " + curSr.beforeDom.toLocaleString() + " → " + curSr.afterDom.toLocaleString()
                  )
                : null,
              // Circuit breaker warning when a previous soft reload did not settle cleanly
              srFailed
                ? h("div", { style: { marginTop: "8px", fontSize: "12px", padding: "8px 10px", borderRadius: "7px", background: "rgba(245,158,11,0.12)", border: "1px solid rgba(245,158,11,0.35)", lineHeight: 1.55 } },
                    h("b", { style: { color: "#f59e0b" } }, "⚠️ 检测到上次软刷新未正常完成（不建议在当前插件组合下使用）"),
                    h("div", { style: { marginTop: "3px", opacity: 0.9 } },
                      "这通常是您安装的其他第三方插件不支持桌面端前端重载导致的（您的数据、会话和插件不会受损）。建议改用「等当前任务结束后正常重启 DSH」；若后续调整过插件列表，可点右上角「重新测试软刷新」。"
                    )
                  )
                : null,
              // Clear, reassuring 2-step confirmation panel before triggering reload
              srConfirm === "doctor" ? renderSoftReloadConfirmBox(isDesktop, srVerified) : null,
              // Read-only heavy bundles & SQLite session store attribution (DSH 0.3.x)
              scan && scan.environment
                ? h("div", { style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid rgba(128,128,128,0.14)", fontSize: "12px" } },
                    h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginBottom: "6px" } },
                      h("span", { style: { fontWeight: 600 } }, "扩展开销与存储模式盘点（只读）"),
                      h(Pill, null, "已启用 " + (scan.environment.totalBundles || 0) + " 个扩展"),
                      scan.environment.heavyBundles && scan.environment.heavyBundles.length > 0
                        ? h(Pill, { bg: "rgba(245,158,11,0.15)", color: "#f59e0b" }, "含 " + scan.environment.heavyBundles.length + " 个高开销扩展")
                        : h(Pill, { bg: "rgba(16,185,129,0.14)", color: "#10b981" }, "扩展组合轻量"),
                      scan.environment.sqliteSessionStoreDetected
                        ? h(Pill, { bg: "rgba(59,130,246,0.15)", color: "#3b82f6" }, "SQLite 会话存储")
                        : h(Pill, null, "JSONL 会话存储")
                    ),
                    scan.environment.heavyBundles && scan.environment.heavyBundles.length > 0
                      ? h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: scan.environment.sqliteSessionStoreDetected ? "6px" : "0" } },
                          scan.environment.heavyBundles.map(function (hb) {
                            return h("span", {
                              key: hb.id,
                              title: hb.id + " · " + hb.reason,
                              style: { fontSize: "11px", padding: "3px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.08)", border: "1px solid rgba(128,128,128,0.18)" }
                            }, hb.label + "（" + hb.reason + "）");
                          })
                        )
                      : null,
                    scan.environment.sqliteSessionStoreDetected
                      ? h("div", { style: { fontSize: "11px", padding: "6px 9px", borderRadius: "6px", background: "rgba(59,130,246,0.1)", color: "#3b82f6", lineHeight: 1.5 } },
                          "ℹ 检测到 DSH 0.3.x SQLite 会话存储（" + (scan.environment.sqliteSignals || []).join(", ") + "）。SQLite 模式自带闲置会话归档与按需压缩，建议优先使用官方归档。"
                        )
                      : null
                  )
                : null
            ),

            h("div", { style: surfaceCard },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "10px" } },
              h("span", { style: { fontWeight: 600 } }, "存储与会话按需体检（只读）"),
              h("div", { style: { display: "flex", gap: "6px" } },
                scan ? h("button", { style: btnBase, onClick: doCopySummaryForAI }, "复制客观摘要（给 AI）") : null,
                h("button", { style: btnPrimary, disabled: scanning, onClick: function () { doScan(false); } }, scanning ? "扫描中…" : "重新体检")
              )
            ),
            scan ? h("div", { style: { fontSize: "12px" } },
              h("div", { style: { marginBottom: "8px" } },
                "活跃会话：", h("b", null, scan.sessions.totalCount), " 个（", scan.sessions.totalMB, " MB）｜30天前：",
                h("b", null, scan.sessions.buckets.olderThan30d.count), " 个（", scan.sessions.buckets.olderThan30d.mb, " MB）｜近7天：",
                h("b", null, scan.sessions.buckets.recent7d.count), " 个"
              ),
              recommendations.length > 0
                ? h("div", { style: { padding: "9px 11px", borderRadius: "8px", background: "rgba(37,99,235,0.06)", border: "1px solid rgba(37,99,235,0.18)", marginBottom: "10px", display: "flex", flexDirection: "column", gap: "7px" } },
                    h("div", { style: { fontWeight: 600, fontSize: "12px" } }, "按需参考建议（区分本插件功能与只读观测）"),
                    recommendations.map(function (rec) {
                      return h("div", { key: rec.id, style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px" } },
                        h("div", { style: { flex: 1 } },
                          h(Pill, { bg: rec.scope === "本插件功能" ? "rgba(37,99,235,0.14)" : "rgba(128,128,128,0.16)", color: rec.scope === "本插件功能" ? "#2563eb" : "inherit" }, rec.scope),
                          h("span", { style: { marginLeft: "6px" } }, rec.text)
                        ),
                        rec.actionLabel ? h("button", { style: Object.assign({}, btnBase, { padding: "3px 9px", fontSize: "11px", flexShrink: 0 }), onClick: rec.onAction }, rec.actionLabel) : null
                      );
                    })
                  )
                : h("div", { style: { padding: "8px 10px", borderRadius: "7px", background: "rgba(16,185,129,0.1)", color: "#10b981", marginBottom: "10px" } }, "✓ 当前状态健康，无需额外清理或调参。"),

              h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "插件存储占用 Top 目录（只读观测，请勿直接删除）："),
              h("div", { style: { display: "flex", flexDirection: "column", gap: "6px", marginBottom: "10px" } },
                scan.storages.dirs.slice(0, 8).map(function (d) {
                  var pct = Math.max(4, Math.round((d.files / maxStorageFiles) * 100));
                  var barColor = d.severity === "critical" ? "#ef4444" : d.severity === "warn" ? "#f59e0b" : "#3b82f6";
                  return h("div", { key: d.name, style: { padding: "6px 8px", borderRadius: "6px", background: "rgba(128,128,128,0.05)" } },
                    h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "4px" } },
                      h("span", { style: { fontFamily: "monospace", fontWeight: 600 } }, d.name),
                      h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
                        h("span", { style: { fontSize: "11px", opacity: 0.8 } }, d.files.toLocaleString() + " 文件 · " + d.mb + " MB"),
                        h(Pill, {
                          bg: d.severity === "critical" ? "rgba(239,68,68,0.15)" : d.severity === "warn" ? "rgba(245,158,11,0.15)" : "rgba(16,185,129,0.14)",
                          color: d.severity === "critical" ? "#ef4444" : d.severity === "warn" ? "#f59e0b" : "#10b981"
                        }, d.severity === "critical" ? "膨胀" : d.severity === "warn" ? "偏高" : "正常"),
                        h("button", { style: Object.assign({}, btnBase, { padding: "2px 8px", fontSize: "11px" }), onClick: function () { doOpenFolder(d.relPath || ("storages/" + d.name)); } }, "打开目录")
                      )
                    ),
                    h("div", { style: { height: "5px", borderRadius: "3px", background: "rgba(128,128,128,0.15)", overflow: "hidden" } },
                      h("div", { style: { width: pct + "%", height: "100%", background: barColor } })
                    )
                  );
                })
              ),

              scan.heavyAssets && scan.heavyAssets.length > 0 ? h("div", null,
                h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "大体积附件 / 历史备份目录（只读）："),
                scan.heavyAssets.map(function (a) {
                  return h("div", { key: a.name, style: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "4px 6px", borderBottom: "1px solid rgba(128,128,128,0.12)" } },
                    h("span", { style: { fontFamily: "monospace" } }, a.name + " · " + a.files.toLocaleString() + " 文件 · " + a.mb + " MB"),
                    h("button", { style: Object.assign({}, btnBase, { padding: "2px 8px", fontSize: "11px" }), onClick: function () { doOpenFolder(a.relPath || a.name); } }, "打开目录")
                  );
                })
              ) : null
            ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "点击「重新体检」查看会话、插件存储和附件占用。")
          ),

          // Before/After Plugin Snapshots with Delta Pills
          h("details", { style: surfaceCard },
            h("summary", { style: { fontWeight: 600, cursor: "pointer" } }, "环境体检与快照 · 已保存 " + (cfg.snapshots || []).length + " 份"),
            h("p", { style: { opacity: .8 } }, "记录页面元素和存储用量，便于在增删插件前后对照。最多保留 20 份，刷新后仍可查看。"),
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center", marginBottom: "10px" } },
              h("input", {
                type: "text",
                placeholder: "快照备注（如：安装 XX 插件前 / 冷归档后）",
                value: snapLabel,
                style: { flex: 1, padding: "5px 9px", fontSize: "12px", borderRadius: "6px", border: "1px solid rgba(128,128,128,0.3)", background: "transparent", color: "inherit" },
                onChange: function (e) { setSnapLabel(e.target.value); }
              }),
              h("button", { style: btnPrimary, onClick: doTakeSnapshot }, "拍快照"),
              cfg.snapshots && cfg.snapshots.length > 0
                ? h("button", { style: btnBase, onClick: doClearSnapshots }, "清空")
                : null
            ),
            cfg.snapshots && cfg.snapshots.length > 0 ? h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
              cfg.snapshots.map(function (s, idx) {
                var prev = idx > 0 ? cfg.snapshots[idx - 1] : null;
                return h("div", { key: s.at + idx, style: { padding: "7px 10px", borderRadius: "7px", background: "rgba(128,128,128,0.05)", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" } },
                  h("div", null,
                    h("b", null, s.label),
                    h("span", { style: { marginLeft: "8px", fontSize: "11px", opacity: 0.65 } }, formatLocalTime(s.at))
                  ),
                  h("div", { style: { display: "flex", gap: "5px", flexWrap: "wrap" } },
                    h(DeltaPill, { prefix: "DOM", cur: s.domNodes, prev: prev && prev.domNodes }),
                    h(DeltaPill, { prefix: "会话", cur: s.sessionsCount, prev: prev && prev.sessionsCount }),
                    h(DeltaPill, { prefix: "存储文件", cur: s.storageFiles, prev: prev && prev.storageFiles })
                  )
                );
              })
            ) : h("div", { style: { opacity: 0.72, fontSize: "12px" } }, "在增删第三方插件前后各拍一张快照，自动用红/绿徽章标出 DOM 与存储增量。")
          )
        );
        })() : null
