        // ── TAB 1: Overview & 2x2 Preset Cards ──
        activeTab === "overview" ? h("div", null,
          h("div", { style: Object.assign({}, surfaceCard, { background: "linear-gradient(115deg,rgba(37,99,235,.08),rgba(16,185,129,.055))" }) },
            h("div", { style: Object.assign({}, recordRow, { justifyContent: "space-between" }) },
              h("strong", { style: { fontSize: "14px" } }, "本窗口护航贡献"),
              h("div", { style: recordRow },
                !loaf.running && h("button", { style: btnPrimary, onClick: function () { startLoafProfiler(30); } }, "记录卡顿 30 秒"),
                h("button", { style: btnBase, disabled: scanning, onClick: function () { doScan(true); } }, scanning ? "体检中…" : "立即体检"))),
            h("div", { style: { marginTop: "10px", lineHeight: 1.7 } },
              "收紧窗口 " + streamState.clampedRequests + " 次 · 裁剪工具结果 " + streamState.resultsTrimmed +
              " 次 · 省略原文约 " + (streamState.toolsCharsDropped + streamState.trimmedChars).toLocaleString() + " 字符"),
            h("small", { style: { opacity: .74 } }, "统计含重复加载。录制时可以关闭设置，刷新后记录消失。")),
          actionableAdvice.length > 0 && h("div", { style: surfaceCard },
            h("strong", { style: { display: "block", marginBottom: "8px" } }, "护航建议"),
            h("div", { style: { display: "flex", flexDirection: "column", gap: "7px", fontSize: "12px" } },
                  actionableAdvice.map(function (item) {
                    return h("div", {
                      key: item.id,
                      style: {
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "10px",
                        padding: "7px 9px",
                        borderRadius: "7px",
                        background: "var(--dsh-surface-1, rgba(128,128,128,0.05))"
                      }
                    },
                      h("div", { style: { flex: 1, minWidth: 0 } },
                        h("div", { style: { fontWeight: 600 } }, item.title),
                        h("div", { style: { fontSize: "11px", opacity: 0.78 } }, item.detail)
                      ),
                      h("button", {
                        style: Object.assign({}, btnPrimary, { padding: "4px 10px", fontSize: "11px", flexShrink: 0 }),
                        onClick: item.onAction
                      }, item.actionLabel)
                    );
                  })
            )
          ),
          h("div", { style: surfaceCard },
            h("div", { style: { fontWeight: 600, marginBottom: "10px" } }, "选择预设"),
            h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(205px,100%), 1fr))", gap: "9px", marginBottom: "12px" } },
              PRESET_CARDS.map(function (card) {
                var active = cfg.preset === card.key;
                return h("button", {
                  key: card.key, type: "button", "aria-pressed": active,
                  onClick: function () { choosePreset(card.key); },
                  style: {
                    font: "inherit", textAlign: "left", color: "inherit", minWidth: 0,
                    border: active ? "1.5px solid var(--dsh-accent, #2563eb)" : "1px solid var(--dsh-border, rgba(128,128,128,0.24))",
                    borderRadius: "9px",
                    padding: "11px 13px",
                    cursor: "pointer",
                    background: active ? "rgba(37,99,235,0.09)" : "var(--dsh-surface-1, rgba(128,128,128,0.02))"
                  }
                },
                  h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" } },
                    h("span", { style: { fontWeight: 600, fontSize: "13px" } }, card.title),
                    active
                      ? h(Pill, { bg: "var(--dsh-accent, #2563eb)", color: "#fff" }, "已选 ✓")
                      : h(Pill, null, card.badge)
                  ),
                  h("span", { style: { fontSize: "12px", opacity: .78 } }, card.desc)
                );
              })
            ),
            h("div", { style: Object.assign({}, recordRow, { justifyContent: "space-between" }) },
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.streamGuardEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", streamGuardEnabled: e.target.checked, expUltraLeanEnabled: e.target.checked && cfg.expUltraLeanEnabled })); }
                }), " 会话流瘦身（总开关）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.cssOffscreenEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", cssOffscreenEnabled: e.target.checked })); }
                }), " 跳过离屏排版"
              ),
              h("small", { style: { opacity: .72 } }, "关闭总开关也会暂停单会话裁剪。")
            ),
            sessionPolicyEntries.length > 0 ? h("details", { style: { marginTop: "10px", paddingTop: "8px", borderTop: "1px solid rgba(128,128,128,0.16)", fontSize: "12px" } },
              h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, "单会话独立策略（已配置 " + sessionPolicyEntries.length + " 条）"),
              h("div", { style: { marginTop: "6px", maxHeight: "160px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" } },
                sessionPolicyEntries.map(function (pair) {
                  var sid = pair[0], mode = pair[1];
                  return h("div", { key: sid, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "4px 6px", borderRadius: "6px", background: "rgba(128,128,128,0.05)" } },
                    h("span", { title: sid, style: { fontFamily: "monospace", fontSize: "11px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 } }, sid),
                    h(Pill, null, POLICY_LABELS[mode] || mode),
                    h("button", {
                      style: Object.assign({}, btnBase, { padding: "2px 7px", fontSize: "11px", flexShrink: 0 }),
                      onClick: function () { applySingleSessionPolicy(sid, "inherit"); }
                    }, "恢复跟随全局")
                  );
                })
              )
            ) : null
          ),

          // Collapsible Advanced Tuning Drawer
          h("div", { style: surfaceCard },
            h("button", {
              "aria-expanded": showAdv, onClick: function () { setShowAdv(!showAdv); },
              style: Object.assign({}, btnBase, { width: "100%", display: "flex", justifyContent: "space-between", fontWeight: 600, border: 0, padding: 0 })
            },
              h("span", null, "高级设置" + (cfg.preset === "custom" ? "（自定义）" : "")),
              h("span", null, showAdv ? "收起 ▴" : "展开 ▾")
            ),
            showAdv && h("div", { style: Object.assign({}, recordRow, { marginTop: "12px" }) },
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.hangModeEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", hangModeEnabled: e.target.checked })); }
                }), " 挂机减负模式（暂停动画）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: cfg.adaptiveGuardEnabled !== false && !!cfg.streamGuardEnabled,
                  disabled: !cfg.streamGuardEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", adaptiveGuardEnabled: e.target.checked })); }
                }), " 智能自适应裁剪（按首帧内容分档）"
              )
            ),
            showAdv && h("small", null, "本窗口累计裁剪参数 " + streamState.argsTrimmed + " 次，合并重复日志 " + streamState.repeatLogsFolded + " 组。"),
            showAdv ? h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "10px", marginTop: "12px", fontSize: "12px" } },
              h("label", null, "首页消息上限 (10-500): ",
                h("input", {
                  type: "number", min: 10, max: 500, value: cfg.maxMessages, style: { width: "70px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxMessages: Number(e.target.value) || 120 })); }
                })
              ),
              h("label", null, "工具输出截断 (字符, 0=不截): ",
                h("input", {
                  type: "number", min: 0, max: 500000, step: 4096, value: cfg.maxToolResultChars, style: { width: "86px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxToolResultChars: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", null, "工具 Schema 上限 (字符): ",
                h("input", {
                  type: "number", min: 0, max: 1000000, step: 10000, value: cfg.maxHeaderToolsChars, style: { width: "86px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", maxHeaderToolsChars: Number(e.target.value) || 0 })); }
                })
              ),
              h("label", null, "默认归档早于 (天): ",
                h("input", {
                  type: "number", min: 0, max: 3650, value: cfg.archiveMinAgeDays, style: { width: "70px", marginLeft: "4px" },
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { preset: "custom", archiveMinAgeDays: Number(e.target.value) || 0 })); }
                })
              )
            ) : null
          ),

          // Collapsible Experimental Features Drawer (all OFF by default)
          h("div", {
            style: Object.assign({}, surfaceCard, {
              borderStyle: "dashed",
              borderColor: "rgba(245,158,11,0.45)"
            })
          },
            h("button", {
              "aria-expanded": showExp, onClick: function () { setShowExp(!showExp); },
              style: Object.assign({}, btnBase, { display: "flex", justifyContent: "space-between", width: "100%", padding: 0, border: 0, fontWeight: 600 })
            },
              h("span", null, "实验性功能（默认关闭 · 按需启用）"),
              h("span", { style: { opacity: 0.7, fontSize: "12px" } }, showExp ? "收起 ▴" : "展开 ▾")
            ),
            showExp ? h("div", { style: { marginTop: "10px", fontSize: "12px", display: "flex", flexDirection: "column", gap: "10px" } },
              h("div", { style: { opacity: 0.78, fontSize: "11px" } },
                "以下选项面向愿意以少量视觉或交互权衡换取更低 CPU/GPU 占用的用户；全部不改核心文件、随时可一键关闭。"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.expGpuLiteEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expGpuLiteEnabled: e.target.checked })); }
                }), " ", h("b", null, "代码块限高与隔离"), " — 将超长代码块 `<pre>` 限高为 280px 并加 `contain: content`，减少超长代码渲染重排（零全局通配符开销）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  disabled: !cfg.streamGuardEnabled,
                  checked: !!cfg.streamGuardEnabled && !!cfg.expUltraLeanEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expUltraLeanEnabled: e.target.checked })); }
                }), " ", h("b", null, "激进渲染裁剪"), " — 将首页历史窗口压至 ≤40 条、单条工具输出显示截断至 4,096 字符（保留开头 25% + 结尾 75%，不改落盘日志与模型上下文）"
              ),
              h("label", { style: { cursor: "pointer" } },
                h("input", {
                  type: "checkbox",
                  checked: !!cfg.expRepeatLogFoldEnabled,
                  onChange: function (e) { persistConfig(Object.assign({}, cfg, { expRepeatLogFoldEnabled: e.target.checked })); }
                }), " ", h("b", null, "重复终端日志折叠（实验性）"), " — 仅处理已识别的终端输出，连续相同的非空行达到 4 行时可合并为「… × N」。查看代码或数据原文时建议关闭。"
              ),
              h("div", { style: { paddingTop: "8px", borderTop: "1px solid rgba(128,128,128,0.18)" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
                  h("div", null,
                    h("b", null, "本插件后端模块热重载（不重启 DSH）"),
                    h("div", { style: { opacity: 0.72, fontSize: "11px" } },
                      "当前版本：前端 v" + VERSION + " ｜ 后端 " + (verInfo.hostVersion ? "v" + verInfo.hostVersion : "旧版未上报") +
                      (verInfo.diskVersion ? " ｜ 磁盘 v" + verInfo.diskVersion : "") +
                      "（仅热替换本插件业务模块；新增路由路径仍需重启 DSH）"
                    )
                  ),
                  h("button", { style: btnBase, disabled: reloading, onClick: doHotReloadHost }, reloading ? "重载中…" : "热重载后端模块")
                )
              )
            ) : null
          )
        ) : null
