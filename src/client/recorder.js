    // Window-scoped recorder. Only lifecycle changes notify the settings tree.
    // Keep the raw view key in the active closure, never in any sample or report.
    var recording = null, result = null, recorderListeners = new Set();
    var recordingSerial = 0, recorderSupported = true;

    function heapEstimate() {
      try {
        var n = performance.memory.usedJSHeapSize;
        if (Number.isFinite(n) && n >= 0) return Math.round(n / 1048576);
      } catch {}
      return null;
    }

    function recordingSummary() {
      var r = recording || result;
      return {
        running: !!recording, supported: recorderSupported, startedAt: r && r.startedAt, finishedAt: r && r.finishedAt,
        frames: r ? r.frames : 0, totalMs: r ? Math.round(r.totalMs) : 0,
        mode: r && r.mode, serial: r ? r.serial : 0,
        topScripts: r ? r.scripts.map(function (ms, i) {
          return { name: i ? "脚本 #" + i : "未知脚本", ms: Math.round(ms) };
        }).filter(function (s) { return s.ms > 0; }).sort(function (a,b) { return b.ms - a.ms; }).slice(0,6) : []
      };
    }

    function notifyRecorder() {
      var summary = recordingSummary();
      recorderListeners.forEach(function (fn) { try { fn(summary); } catch {} });
    }

    function transition(status, reason) { return { status: status, reason: reason }; }

    function marker(r, kind, at, extra) {
      if (r.marks.length >= 128) { r.contextLost = true; return; }
      r.marks.push(Object.assign({ kind: kind, at: at, hidden: r.hidden, view: r.view }, extra));
    }

    function observePanel(fn) {
      recorderListeners.add(fn);
      if (currentRecording() && recorderListeners.size === 1) marker(recording, "panelOpen", performance.now() - recording.start);
      fn(recordingSummary());
      return function () {
        recorderListeners.delete(fn);
        if (currentRecording() && !recorderListeners.size) {
          marker(recording, "panelClose", performance.now() - recording.start);
          return transition("recording", "panel-hidden");
        }
      };
    }

    function currentRecording() {
      if (recording && performance.now() >= recording.end) stopRecording();
      return recording;
    }

    // Only numerical counters from the existing stream path. Never visit message text.
    function recordActivity(kind, id, entry, load, stats, received, sent) {
      try {
        var r = currentRecording();
        if (!r) return;
        if (kind === "tool" && (!entry || (entry.event || entry).type !== "tool/result")) return;
        var at = (received == null ? performance.now() : received) - r.start;
        if (!(at >= 0 && at < r.limit)) return;
        var slot = r.seconds[Math.floor(at / 1000)];
        slot[kind]++;
        var scope = r.scope(id);
        var extra = { scope: scope };
        if (load) {
          extra.chars = load.totalChars;
          extra.tier = load.tier;
          extra.tools = load.toolResultCount;
          extra.trimmed = stats.resultsTrimmed;
          if (kind === "open") extra.wait = Math.max(0, Math.round(received - sent));
        }
        marker(r, kind, at, extra);
      } catch {} // Diagnostics must never change a stream's yield or failure.
    }

    // Numeric, per-run keys for local ranking. No URLs, names or script objects retained.
    function countScripts(r, scripts) {
      if (!scripts || !scripts.length) { r.unknownFrames++; return; }
      for (var i = 0; i < scripts.length; i++) {
        var script = scripts[i], src = script.sourceURL, ms = script.duration, id = 0;
        if (!Number.isFinite(ms) || ms <= 0) continue;
        if (typeof src === "string" && src.length && src.length <= 2048) {
          var key = r.serial;
          for (var j = 0; j < src.length; j++) key = Math.imul(key ^ src.charCodeAt(j), 16777619);
          id = r.keys.indexOf(key);
          if (id < 0 && r.keys.length <= 32) id = r.keys.push(key) - 1;
          if (id < 0) { r.scriptLimit = true; id = 0; }
        }
        r.scripts[id] = (r.scripts[id] || 0) + ms;
      }
    }

    function collectEntries(r, entries, until) {
      for (var i = 0; i < entries.length; i++) {
        try {
          var e = entries[i], at = e.startTime - r.start, ms = e.duration;
          if (e.entryType !== r.mode || !Number.isFinite(e.startTime) || !(at >= 0 && at < until) ||
              !Number.isFinite(ms) || ms <= 0) continue;
          var back = r.visibilityLost || r.hidden && at + ms > r.hiddenSince ||
            r.hiddenRanges.some(function (x) { return at < x[1] && at + ms > x[0]; });
          var index = Math.floor(at * 30 / r.limit);
          var sample = { at: at, ms: ms, back: back, index: index };
          r.frames++;
          r.totalMs += ms;
          r.longest = Math.max(r.longest, ms);
          if (!r.bars[index] || r.bars[index].ms < ms) r.bars[index] = sample;
          if (!back) {
            r.foreground++;
            var pos = r.peaks.length;
            if (pos < 64 || r.peaks[63].ms < ms) {
              while (pos && r.peaks[pos - 1].ms < ms) pos--;
              r.peaks.splice(pos, 0, sample);
              if (r.peaks.length > 64) r.peaks.pop();
            }
          }
          if (r.mode === "long-animation-frame") {
            var blocked = e.blockingDuration;
            if (!Number.isFinite(blocked) || blocked < 0 || blocked > ms) r.blocked = null;
            else if (r.blocked !== null) r.blocked += blocked;
            countScripts(r, e.scripts);
          }
        } catch { r.incomplete = true; r.blocked = null; }
      }
    }

    function watchRecording(r) {
      var main = "", lastKnown = "", generation = 0;
      function changeView() {
        if (currentRecording() !== r) return;
        var next = mainViewSessionId();
        if (main === next) return;
        main = next;
        r.view = next ? ++generation : 0;
        if (next && next !== lastKnown) noteView(r, next);
        marker(r, next && lastKnown && next !== lastKnown ? "switch" : "view", performance.now() - r.start);
        if (next) lastKnown = next;
      }
      var off = subscribeHostSessionsList(changeView);
      if (typeof off === "function") {
        r.cleanup.push(off);
        changeView();
      }
      r.scope = function (id) { return !main || !id || !off ? "unknown" : main === id ? "main" : "other"; };
      function visibility() {
        if (currentRecording() !== r || r.hidden === !!document.hidden) return;
        var at = performance.now() - r.start;
        r.hidden = !!document.hidden;
        if (r.hidden) r.hiddenSince = at;
        else {
          r.hiddenMs += at - r.hiddenSince;
          if (r.hiddenRanges.length < 64) r.hiddenRanges.push([r.hiddenSince, at]);
          else r.visibilityLost = true;
        }
        marker(r, r.hidden ? "hidden" : "visible", at);
      }
      if (typeof document !== "undefined" && document.addEventListener) {
        document.addEventListener("visibilitychange", visibility);
        r.cleanup.push(function () { document.removeEventListener("visibilitychange", visibility); });
      }
      attachExit(r);
      function checkDeadline() {
        if (currentRecording() === r) r.timer = setTimeout(checkDeadline, Math.max(1, r.end - performance.now()));
      }
      checkDeadline();
    }

    function attachExit(r) {
      function leave() { if (recording === r || result === r) clearRecording(false, true); }
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("pagehide", leave);
        r.removeExit = function () { window.removeEventListener("pagehide", leave); };
      }
    }

    function startRecording(seconds, replace, compare) {
      if (currentRecording()) return transition("recording", "already-running");
      if (result && !replace) return transition("ready", "replace-cancelled");
      var limit = seconds === 120 ? 120000 : 30000;
      var r = {
        baseline: compare && result ? comparisonSample(result) : null,
        serial: ++recordingSerial, limit: limit, frames: 0, totalMs: 0, longest: 0, foreground: 0,
        keys: [null], scripts: [], unknownFrames: 0, peaks: [], bars: Array(30).fill(null), marks: [],
        seconds: Array.from({ length: limit / 1000 }, function () { return { tool: 0, open: 0, page: 0 }; }),
        hidden: typeof document !== "undefined" && !!document.hidden, hiddenSince: 0, hiddenMs: 0,
        hiddenRanges: [], view: 0, cleanup: [], finishedAt: null
      };
      var types = [];
      try { types = PerformanceObserver.supportedEntryTypes || []; } catch {}
      for (var type of ["long-animation-frame", "longtask"]) {
        var observer = null;
        try {
          if (!types.includes(type)) continue;
          r.start = performance.now();
          r.end = r.start + limit;
          observer = new PerformanceObserver(function (list, self) {
            if (recording !== r || (self && self !== r.observer)) return;
            try { collectEntries(r, list.getEntries(), Math.min(r.limit, performance.now() - r.start)); }
            catch { r.incomplete = true; r.blocked = null; }
            currentRecording();
          });
          observer.observe({ type: type, buffered: false });
          r.observer = observer;
          r.mode = type;
          r.blocked = type === "longtask" ? null : 0;
          break;
        } catch { try { if (observer) observer.disconnect(); } catch {} }
      }
      if (!r.observer) {
        recorderSupported = false;
        return transition("unsupported", "observer-unavailable");
      }
      r.startedAt = new Date().toISOString();
      r.heapStart = heapEstimate();
      r.panelStart = !!recorderListeners.size;
      recording = r;
      try {
        marker(r, "start", 0);
        watchRecording(r);
      } catch {
        releaseRecording(r);
        if (r.removeExit) r.removeExit();
        recorderSupported = false;
        return transition("unsupported", "observer-unavailable");
      }
      recorderSupported = true;
      if (result && result.removeExit) result.removeExit();
      result = null;
      notifyRecorder();
      return transition("recording", "started");
    }

    function releaseRecording(r) {
      recording = null;
      try { r.observer.disconnect(); } catch {}
      clearTimeout(r.timer);
      r.cleanup.forEach(function (off) { try { off(); } catch {} });
      delete r.cleanup;
      delete r.scope;
      delete r.keys;
      delete r.observer;
      delete r.timer;
    }

    function stopRecording() {
      var r = recording;
      if (!r) return transition(result ? "ready" : "idle", "already-stopped");
      r.elapsed = Math.min(r.limit, performance.now() - r.start);
      r.reason = r.elapsed >= r.limit ? "deadline" : "manual";
      try { collectEntries(r, r.observer.takeRecords(), r.elapsed); }
      catch { r.incomplete = true; r.blocked = null; }
      if (r.hidden) r.hiddenMs += r.elapsed - r.hiddenSince;
      r.finishedAt = new Date().toISOString();
      r.heapEnd = heapEstimate();
      r.panelEnd = !!recorderListeners.size;
      marker(r, "stop", r.elapsed);
      releaseRecording(r);
      r.truncated = !!(r.foreground > 64 || r.contextLost || r.visibilityLost || r.scriptLimit || r.incomplete);
      result = r;
      notifyRecorder();
      return transition("ready", r.reason);
    }

    function clearRecording(dispose, exit) {
      var r = recording || result;
      if (r && r.removeExit) r.removeExit();
      if (recording) releaseRecording(recording);
      result = null;
      notifyRecorder();
      if (dispose) recorderListeners.clear();
      return transition("idle", dispose || exit ? "disposed" : "cleared");
    }

    var eventLabels = {
      start: "开始记录", stop: "结束记录", panelOpen: "打开设置", panelClose: "关闭设置",
      hidden: "窗口转入后台", visible: "窗口回到前台", switch: "主视图切换",
      open: "历史首帧返回", page: "向前翻页", tool: "工具结果到达"
    };
    function secondsLabel(ms) { return (ms / 1000).toFixed(1) + " 秒"; }
    function modeLabel(r) { return r.mode === "longtask" ? "长任务" : "长动画帧"; }

    function contextAt(r, peak) {
      if (peak.back || r.contextLost || r.visibilityLost) return { near: [], advice: "上下文不完整或包含后台时段，无法判断原因。" };
      var view = 0;
      var events = [];
      for (var m of r.marks) {
        if (m.at <= peak.at && (m.kind === "switch" || m.kind === "view")) view = m.view;
        if (!m.hidden && eventLabels[m.kind] && Math.abs(m.at - peak.at) <= 1000) events.push(m);
      }
      function same(m) { return m.scope === "main" && !!view && m.view === view; }
      events.sort(function (a,b) {
        return Number(same(b)) - Number(same(a)) || Math.abs(a.at - peak.at) - Math.abs(b.at - peak.at);
      });
      var near = events.slice(0,3).sort(function (a,b) { return a.at - b.at; });
      var advice = "原因未确定。下次只复现滚动、打开历史或切换会话中的一项。";
      if (near.some(function (m) { return same(m) && TIER_RANK[m.tier] >= 2; })) {
        advice = "附近收到较重的历史页。可对同一会话分别试智能优化与极致流畅，两次都要确认重新加载了历史。";
      } else if (near.filter(function (m) { return same(m) && m.kind === "tool"; }).length >= 2 &&
                 r.peaks.some(function (p) { return p !== peak && Math.abs(p.at - peak.at) <= 1000; })) {
        advice = "工具结果集中到达。对比输出期间和结束后的滚动，条数不能代表每条的大小。";
      }
      return { near: near, advice: advice };
    }

    function eventLabel(m) {
      var scope = { main: "当时主视图", other: "其他会话", unknown: "会话未知" }[m.scope];
      return (scope ? scope + " · " : "") + eventLabels[m.kind];
    }

    // Export only fixed labels and numeric fields. Local script ranks, heap, titles,
    // absolute clocks and all other diagnostics stay outside the clipboard path.
    function recordingReport(r) {
      if (!r || !r.reason) return "";
      var lines = [
        "轻量护航 v" + VERSION + " · " + modeLabel(r),
        "覆盖 " + secondsLabel(r.elapsed) + "，后台 " + secondsLabel(r.hiddenMs) + "，" + (r.reason === "manual" ? "手动停止" : "到期停止"),
        "共 " + r.frames + " 次，前台 " + r.foreground + " 次，最长 " + Math.round(r.longest) + " ms，累计耗时 " + Math.round(r.totalMs) + " ms",
        "明细截断或不完整 " + (r.truncated ? "是" : "否")
      ];
      if (r.frames && r.blocked !== null) lines.push("总阻塞 " + Math.round(r.blocked) + " ms");
      r.peaks.slice(0,3).forEach(function (p) {
        var labels = contextAt(r, p).near.map(eventLabel);
        lines.push("前台 " + secondsLabel(p.at) + " · " + Math.round(p.ms) + " ms" + (labels.length ? " · 附近 " + labels.join(" / ") : ""));
      });
      return lines.join("\n");
    }
