    function RecordingStatus(props) {
      var tick = React.useState(0)[1];
      React.useEffect(function () {
        var timer;
        function refresh() {
          clearTimeout(timer);
          if (currentRecording() && !document.hidden) {
            tick(function (n) { return n + 1; });
            timer = setTimeout(refresh, 1000);
          }
        }
        document.addEventListener("visibilitychange", refresh);
        refresh();
        return function () { clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
      }, []);
      var r = recording;
      if (!r) return null;
      var left = Math.max(0, Math.ceil((r.end - performance.now()) / 1000));
      return h("div", { style: recordRow },
        h("strong", null, "记录中 · 剩余 " + left + " 秒"),
        h("span", null, modeLabel(r) + " " + r.frames + " 次 · 可关闭设置去复现"),
        h("button", { style: btnBase, onClick: props.stop }, "停止并查看")
      );
    }

    var recordRow = { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" };
    function contextLine(m) {
      return (m.at / 1000).toFixed(3) + " 秒 · " + eventLabel(m) +
        (m.wait != null ? " · 历史首帧等待 " + m.wait + " ms" : "") +
        (m.tier ? " · 本页" + TIER_LABELS[m.tier] + " · " + m.chars + " 字符 · 工具结果 " + m.tools + " 条 · 裁剪 " + m.trimmed + " 条" : "");
    }

    // Compare only adjacent runs. Keep numeric summaries and a window-local
    // fingerprint of the view sequence; neither is exported or persisted.
    var viewSeed = Math.floor(Math.random() * 4294967296);
    function noteView(r, id) {
      var key = r.viewKey == null ? viewSeed : r.viewKey;
      for (var i = 0; i < id.length; i++) key = Math.imul(key ^ id.charCodeAt(i), 16777619);
      r.viewKey = Math.imul(key ^ id.length, 16777619);
    }

    function comparisonSample(r) {
      var opens = 0, pages = 0, tools = 0, wait = 0, uncertain = false;
      var activity = 0;
      for (var m of r.marks) {
        if (m.scope === "unknown") uncertain = true;
        if (m.scope !== "main") continue;
        var kind = m.kind === "open" ? 1 : m.kind === "page" ? 2 : 3;
        activity = Math.imul(activity ^ (m.view * 4 + kind), 16777619);
        if (m.kind === "open") { opens++; wait += m.wait; }
        if (m.kind === "page") pages++;
        if (m.kind === "tool") tools++;
      }
      return {
        mode: r.mode, elapsed: r.elapsed, hidden: r.hiddenMs, count: r.foreground,
        peak: r.peaks.length ? Math.round(r.peaks[0].ms) : null,
        blocked: r.blocked === null || !r.frames ? null : Math.round(r.blocked),
        activity: activity, viewKey: r.viewKey, uncertain: uncertain || !r.view || r.truncated,
        opens: opens, pages: pages, tools: tools, wait: opens === 1 ? wait : null
      };
    }

    function comparisonReason(a, b) {
      if (a.mode !== b.mode) return "采样方式不同";
      if (!a.count || !b.count) return "有一次未捕获前台样本";
      if (a.hidden || b.hidden) return "含后台时段";
      if (a.uncertain || b.uncertain || a.viewKey == null || b.viewKey == null) return "会话或记录信息不完整";
      if (a.viewKey !== b.viewKey) return "主视图或切换顺序不同";
      if (a.opens !== b.opens || a.pages !== b.pages) return "历史加载或翻页次数不同，可能复用了缓存";
      if (a.tools !== b.tools) return "实时工具结果数量不同";
      if (a.activity !== b.activity) return "工具或历史事件对应的主视图或顺序不同";
      if (Math.abs(a.elapsed - b.elapsed) > Math.min(a.elapsed, b.elapsed) * 0.1) return "录制时长相差超过 10%";
      return "";
    }

    function Comparison(props) {
      var a = props.run.baseline, b = comparisonSample(props.run), reason = comparisonReason(a, b);
      function row(label, x, y, unit) {
        var valid = x != null && y != null;
        var delta = !reason && valid && unit ? (y > x ? "+" : "") + (y - x) + unit : "";
        return h("tr", null, h("th", { scope: "row", style: { fontWeight: 500 } }, label),
          h("td", null, x == null ? "—" : x + (unit || "")), h("td", null, y == null ? "—" : y + (unit || "")), h("td", null, delta));
      }
      return h("div", { style: { padding: "10px", background: "rgba(128,128,128,.08)", borderRadius: "8px" } },
        h("strong", null, reason ? "仅供并列查看 · " + reason : "两次记录对比"),
        h("table", { style: { width: "100%", textAlign: "left", fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" } },
          h("thead", null, h("tr", null, h("th", null, "观测项"), h("th", null, "上次"), h("th", null, "本次"), h("th", null, reason ? "" : "变化"))),
          h("tbody", null,
            row("采样", modeLabel(a), modeLabel(b)),
            row("覆盖", secondsLabel(a.elapsed), secondsLabel(b.elapsed)),
            row("前台次数", a.count, b.count, " 次"),
            row("前台最长", a.peak, b.peak, " ms"),
            (a.blocked != null || b.blocked != null) && row("总阻塞", a.blocked, b.blocked, " ms"),
            (a.opens || b.opens) ? row("单次历史首帧等待", a.wait, b.wait, " ms") : null)),
        h("small", null, "请核对两次操作、内容与缓存状态。差值仅描述这两次观测，不能证明策略效果。报告只含本次。"));
    }

    function TrialControls(props) {
      var active = trial;
      var id = active ? active.id : mainViewSessionId();
      var reason = trialBlock(id);
      var current = resolveEffectivePolicy(id);
      var next = current === "ultra" ? "auto" : "ultra";
      function click() {
        var status = changeTrial(id, active ? "restore" : next);
        props.message(status === "started" ? "试用已开启。请关闭设置，在同一会话复现操作。" :
          status === "restored" ? "已结束试用，后续加载沿用保存的策略。" : "会话或策略已变化，未开始试用。请重新查看。");
      }
      if (active) return h("div", { style: recordRow },
        h("strong", null, (mainViewSessionId() === id ? "当前会话" : "另一会话") + "正在试用「" + POLICY_LABELS[active.mode] + "」"),
        h("button", { style: btnBase, onClick: click }, "结束试用并恢复"),
        h("small", null, "仅在此窗口生效，刷新后自动结束。已加载的内容保持原样。"));
      if (reason) return h("small", null, {
        disabled: "会话流瘦身已关，无法试用。", unavailable: "当前流守卫不可用，无法试用。",
        "unknown-view": "回到对话后可为当前会话试用策略。", protected: "当前会话受完整内容设置保护，暂不可试用。"
      }[reason]);
      return h("div", { style: recordRow },
        h("button", { style: btnBase, onClick: click }, "当前会话试用" + POLICY_LABELS[next]),
        h("small", null, "仅此窗口的新输出与后续加载生效。随时恢复，刷新后结束，不改保存的策略。"));
    }

    function RecorderCard(props) {
      var duration = React.useState(30);
      var selection = React.useState(null);
      var preview = React.useState("");
      var feedback = React.useState("");
      var r = result;
      function button(label, fn, primary) {
        return h("button", { style: primary ? btnPrimary : btnBase, onClick: fn }, label);
      }
      async function copy() {
        try {
          await navigator.clipboard.writeText(preview[0]);
          feedback[1]("已复制预览内容");
        } catch { feedback[1]("无法访问剪贴板，请在预览框内全选复制。"); }
      }
      function details() {
        var peak = selection[0] === null ? r.peaks[0] : selection[0].peak;
        var selected = selection[0] === null ? peak && peak.index : selection[0].index;
        var ctx = peak && contextAt(r, peak);
        var step = r.limit / 30;
        var counts = r.seconds.reduce(function (sum, s) { return sum + s.tool; }, 0);
        var localScripts = recordingSummary().topScripts;
        return h("div", { style: { display: "grid", gap: "9px", gridTemplateColumns: "minmax(0,1fr)" } },
          r.baseline && h(Comparison, { run: r }),
          h("div", null, modeLabel(r) + " · " + secondsLabel(r.elapsed) + "（后台 " + secondsLabel(r.hiddenMs) + "）· " +
            (r.reason === "manual" ? "手动停止" : "到期停止") + " · 实时工具结果 " + counts + " 条"),
          h("strong", null, "共 " + r.frames + " 次，前台 " + r.foreground + " 次 · 最长 " + Math.round(r.longest) +
            " ms · 累计耗时 " + Math.round(r.totalMs) + " ms" + (r.frames && r.blocked !== null ? " · 总阻塞 " + Math.round(r.blocked) + " ms" : "")),
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(30,minmax(0,1fr))", gap: "2px" }, role: "group", "aria-label": "每段最长耗时，方向键选择" },
            r.bars.map(function (p, index) {
              var empty = index * step >= r.elapsed;
              var title = (index * step / 1000) + "–" + ((index + 1) * step / 1000) + " 秒 · " +
                (empty ? "未录制" : !p ? "无样本" : Math.round(p.ms) + " ms" + (p.back ? "（含后台或可见性未知）" : ""));
              function select() { selection[1]({ peak: p, index: index, title: title }); }
              return h("button", {
                key: index, title: title, "aria-label": title, "aria-pressed": index === selected,
                style: { position: "relative", border: 0, padding: 0, minWidth: 0, height: "74px", cursor: "pointer",
                  background: empty ? "transparent" : "rgba(128,128,128,.1)", borderBottom: "2px " + (empty ? "dashed" : "solid") + " rgba(128,128,128,.42)",
                  boxShadow: index === selected ? "0 0 0 2px currentColor" : "none", borderRadius: "3px", color: "inherit" },
                onClick: select, onKeyDown: function (e) {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  var next = e.key === "ArrowLeft" ? e.currentTarget.previousElementSibling : e.currentTarget.nextElementSibling;
                  if (next) { next.focus(); next.click(); }
                }
              }, p && h("span", { style: { position: "absolute", bottom: 0, left: 0, right: 0, borderRadius: "3px",
                height: Math.max(4, p.ms / r.longest * 100) + "%", background: p.back ? "#888" : "#3b82f6" } }));
            })),
          h("div", { style: { opacity: .8 } }, "0–" + (r.limit / 1000) + " 秒 · 每柱 " + step / 1000 + " 秒内最长一条 · 灰柱含后台或未知 · 虚线未录制"),
          !r.foreground && h("div", null, "这段时间没有捕获可用的前台记录。可延长录制，输入延迟、网络与模型等待可能不在采样范围内。"),
          r.truncated && h("div", null, "部分明细已截断或采样不完整，仅供参考。"),
          r.foreground > 0 && h("div", { style: recordRow }, "前台峰值",
            r.peaks.slice(0,3).map(function (p,i) {
              return h("button", { key: i, style: peak === p ? btnPrimary : btnBase,
                onClick: function () { selection[1]({ peak: p, index: p.index }); }
              }, secondsLabel(p.at) + " · " + Math.round(p.ms) + " ms");
            })),
          peak ? h("div", { style: { padding: "10px", background: "rgba(128,128,128,.08)", borderRadius: "8px" } },
            h("b", null, (peak.at / 1000).toFixed(3) + " 秒 · " + Math.round(peak.ms) + " ms" + (peak.back ? " · 含后台或未知" : " · 前台")),
            h("div", null, "前后 1 秒内的记录，仅表示时间接近"),
            ctx.near.map(function (m,i) { return h("div", { key: i }, contextLine(m)); }),
            h("div", { style: { marginTop: "5px" } }, ctx.advice)
          ) : selection[0] && h("div", null, selection[0].title),
          h("details", null, h("summary", { style: { cursor: "pointer" } }, "本地采样环境与活动"),
            h("div", null, "设置页由" + (r.panelStart ? "打开" : "关闭") + "到" + (r.panelEnd ? "打开" : "关闭") + "，面板自身也可能产生耗时。"),
            r.heapStart != null && r.heapEnd != null && h("div", null, "JS 堆估计 " + r.heapStart + " → " + r.heapEnd + " MB，不能据此判断泄漏。"),
            localScripts.length > 0 && h("div", null, "脚本耗时仅供本地参考，不能与帧耗时相加。", localScripts.map(function (s) { return s.name + " " + s.ms + " ms"; }).join(" / ")),
            r.unknownFrames > 0 && h("div", null, r.unknownFrames + " 次长帧的脚本信息未知。"),
            h("div", { style: { maxHeight: "160px", overflow: "auto" } },
              r.marks.map(function (m,i) { return eventLabels[m.kind] && h("div", { key: i }, m.hidden ? "后台 · " : "", contextLine(m)); }))),
          h("div", { style: recordRow },
            button("再录一次作对比", function () { props.start(r.limit / 1000, true); }),
            button(preview[0] ? "收起预览" : "预览脱敏报告", function () { feedback[1](""); preview[1](preview[0] ? "" : recordingReport(r)); }, true),
            button("清除本次结果", function () { clearRecording(false); })),
          preview[0] && h("div", null,
            h("textarea", { "aria-label": "脱敏报告", readOnly: true, value: preview[0], rows: 8,
              style: { width: "100%", boxSizing: "border-box", background: "transparent", color: "inherit", font: "inherit" } }),
            h("div", { style: recordRow }, button("复制预览内容", copy, true), h("span", { role: "status" }, feedback[0]))));
      }
      return h("section", { style: Object.assign({}, surfaceCard, { display: "grid", gap: "10px", lineHeight: 1.65, gridTemplateColumns: "minmax(0,1fr)" }) },
        h("div", { style: recordRow }, h("strong", { style: { fontSize: "14px", marginRight: "auto" } }, "卡顿记录器"),
          !recording && h("select", { value: duration[0], "aria-label": "记录时长", onChange: function (e) { duration[1](Number(e.target.value)); }, style: btnBase },
            h("option", { value: 30 }, "30 秒"), h("option", { value: 120 }, "2 分钟")),
          !recording && button(r ? "重新记录" : "开始记录", function () { props.start(duration[0]); }, true)),
        h("div", { style: { opacity: .8 } }, "记录与对比仅限此窗口。关闭设置继续录制，刷新或退出后清除。"),
        !recording && !trial && h(TrialControls, { message: props.message }),
        r && details());
    }
