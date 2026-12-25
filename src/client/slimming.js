    function elideText(text, limit) {
      return text.slice(0, limit) + foldNotice(text.length - limit);
    }

    function headTailNotice(hidden) {
      return "\n──────── [dsh-light-guard] 已折叠 " + hidden + " 字符（仅影响前端显示，保留开头 25% 与结尾 75%） ────────\n";
    }

    function elideTextHeadTail(text, limit) {
      if (limit < 64) return elideText(text, limit);
      var headLen = Math.max(16, Math.floor(limit * 0.25));
      var tailLen = limit - headLen;
      var hidden = text.length - limit;
      return text.slice(0, headLen) + headTailNotice(hidden) + text.slice(text.length - tailLen);
    }

    function isLikelyStructuredOrCode(text, lines) {
      var trimmed = text.trimStart ? text.trimStart() : text.replace(/^\s+/, "");
      if (!trimmed) return true;
      var ch0 = trimmed.charAt(0);
      if (ch0 === "{" || ch0 === "[" || ch0 === "<") return true;
      if (text.indexOf("```") !== -1) return true;
      if (/^diff --git /m.test(text) || /^@@ -\d+/m.test(text)) return true;
      if (/^[ \t]*\|.*\|[ \t]*$/m.test(text)) return true;
      // Sample up to 60 non-empty lines to detect indented source code or CSV/TSV
      var sampled = 0, codeLike = 0, commaCols = {}, tabCols = {}, commaRows = 0, tabRows = 0;
      for (var i = 0; i < lines.length && sampled < 60; i++) {
        var ln = lines[i];
        if (!ln || !ln.trim()) continue;
        sampled++;
        var clean = ln.charAt(ln.length - 1) === "\r" ? ln.slice(0, -1) : ln;
        if (/^\s*(?:def\s+\w+\s*\(|class\s+\w+|import\s+\w+|from\s+[\w.]+\s+import\b|function\s+\w+\s*\()/.test(clean)) {
          return true;
        }
        var indented = clean.charAt(0) === "\t" || clean.slice(0, 2) === "  ";
        if (indented && (/[{};=]|=>|\bfunction\b|\bconst\b|\breturn\b|\bdef\b|\bclass\b/.test(clean) || /^\s+[A-Za-z_][\w.]*\s*\([^)]*\)\s*$/.test(clean))) {
          codeLike++;
        }
        var cParts = clean.split(",");
        if (cParts.length >= 2) {
          commaRows++;
          commaCols[cParts.length] = (commaCols[cParts.length] || 0) + 1;
        }
        var tParts = clean.split("\t");
        if (tParts.length >= 2) {
          tabRows++;
          tabCols[tParts.length] = (tabCols[tParts.length] || 0) + 1;
        }
      }
      if (sampled >= 6 && (codeLike / sampled) >= 0.35) return true;
      if (sampled >= 6 && commaRows >= sampled * 0.5) {
        var cKeys = Object.keys(commaCols);
        for (var ci = 0; ci < cKeys.length; ci++) {
          if (commaCols[cKeys[ci]] >= sampled * 0.5) return true;
        }
      }
      if (sampled >= 6 && tabRows >= sampled * 0.5) {
        var tKeys = Object.keys(tabCols);
        for (var ti = 0; ti < tKeys.length; ti++) {
          if (tabCols[tKeys[ti]] >= sampled * 0.5) return true;
        }
      }
      return false;
    }

    // v4 results can carry only a call ID. Match it within this stream/page,
    // never across sessions, and keep no arguments or result text.
    function isTerminalToolEvent(ev, data, pending) {
      var toolName = data.name || data.toolName || data.tool || (data.message && data.message.name) || ev.toolName || ev.name;
      var id = data.callId || (data.message && data.message.toolCallId);
      var terminal = typeof toolName === "string" &&
        /^(bash|sh|zsh|shell|pwsh|powershell|cmd|terminal|exec|run_command|command|execute|run_shell|shell_command|exec_command)$/i.test(toolName.trim());
      if (ev.type === "tool/call" && pending && id) {
        pending.delete(id);
        if (terminal) pending.add(id);
        if (pending.size > 256) pending.delete(pending.values().next().value);
      }
      if (ev.type !== "tool/result") return false;
      var matched = pending && id && pending.delete(id);
      return toolName ? terminal : !!matched;
    }

    // Experimental opt-in: collapse >= 4 identical consecutive non-empty plain terminal log lines.
    function foldRepeatedLogLines(text) {
      if (typeof text !== "string" || text.length < 2048) return null;
      var lines = text.split("\n");
      if (lines.length < 8 || isLikelyStructuredOrCode(text, lines)) return null;
      var out = [];
      var groups = 0;
      var i = 0;
      while (i < lines.length) {
        var rawLine = lines[i];
        var cleanLine = rawLine.length > 0 && rawLine.charAt(rawLine.length - 1) === "\r"
          ? rawLine.slice(0, -1)
          : rawLine;
        var j = i + 1;
        if (cleanLine.length > 0 && cleanLine.length <= 300 && cleanLine.trim().length > 0 &&
            !/[,\t]/.test(cleanLine)) {
          while (j < lines.length) {
            var nextRaw = lines[j];
            var nextClean = nextRaw.length > 0 && nextRaw.charAt(nextRaw.length - 1) === "\r"
              ? nextRaw.slice(0, -1)
              : nextRaw;
            if (nextClean !== cleanLine) break;
            j++;
          }
        }
        var run = j - i;
        if (run >= 4) {
          out.push(cleanLine + "  × " + run);
          groups++;
        } else {
          for (var k = i; k < j; k++) out.push(lines[k]);
        }
        i = j;
      }
      if (groups === 0) return null;
      var next = out.join("\n");
      var saved = text.length - next.length;
      if (saved <= 0) return null;
      return { text: next, groups: groups, saved: saved };
    }

    function measureChars(val) {
      try {
        var s = JSON.stringify(val);
        return s ? s.length : 0;
      } catch {
        return 0;
      }
    }

    function foldNotice(hidden) {
      return "\n… [dsh-light-guard] 已折叠 " + hidden + " 字符（仅影响前端显示，原始日志与模型上下文未改动）";
    }

    // Only change the display copy. The controller can reuse frozen wire records.
    function slimEvent(entry, limits, localStats, pending) {
      if (!entry || typeof entry !== "object") return entry;
      if (limits && !limits.enabled) return entry;
      var ev = entry.event || entry;
      if (!ev || typeof ev !== "object" || typeof ev.type !== "string") return entry;
      var isTool = ev.type.indexOf("tool") !== -1;
      if (!isTool && ev.type !== "request/header") return entry;
      var data = ev.data && typeof ev.data === "object" ? ev.data : ev;
      var next = data;

      var maxTools = limits ? limits.maxHeaderToolsChars : (Number(runtimeConfig.maxHeaderToolsChars) || 0);
      if (maxTools > 0 && ev.type === "request/header" && data.header && Array.isArray(data.header.tools) && data.header.tools.length > 0) {
        var chars = measureChars(data.header.tools);
        if (chars > maxTools) {
          next = Object.assign({}, data, { header: Object.assign({}, data.header, {
            toolsDropped: data.header.tools.length, toolsChars: chars, tools: []
          }) });
          streamState.toolsCharsDropped += chars;
        }
      }

      var maxRes = limits ? limits.maxToolResultChars : (Number(runtimeConfig.maxToolResultChars) || 0);
      var foldLogs = runtimeConfig.expRepeatLogFoldEnabled && isTool && isTerminalToolEvent(ev, data, pending);
      if (isTool && (maxRes > 0 || foldLogs)) {
        for (var field of ["output", "content"]) {
          if (typeof data[field] !== "string") continue;
          var curText = data[field];
          var changedField = false;
          var folded = foldLogs && foldRepeatedLogLines(curText);
          if (folded) {
            curText = folded.text;
            changedField = true;
            streamState.repeatLogsFolded += folded.groups;
            streamState.trimmedChars += folded.saved;
            if (localStats) localStats.trimmedChars += folded.saved;
          }
          if (maxRes > 0 && curText.length > maxRes) {
            var cut = curText.length - maxRes;
            streamState.trimmedChars += cut;
            curText = elideTextHeadTail(curText, maxRes);
            streamState.resultsTrimmed++;
            changedField = true;
            if (localStats) { localStats.resultsTrimmed++; localStats.trimmedChars += cut; }
          }
          if (changedField) {
            if (next === data) next = Object.assign({}, data);
            next[field] = curText;
          }
        }
        // v4 stores tool results as typed blocks. Share one budget across all
        // text blocks (head 25% + tail 75% when maxRes >= 64) and leave images,
        // errors, references and other non-text data intact.
        var blocks = data.message && data.message.content;
        if (ev.type === "tool/result" && Array.isArray(blocks)) {
          var workBlocks = blocks;
          var copied = false;
          if (foldLogs) {
            for (var fi = 0; fi < workBlocks.length; fi++) {
              var fb = workBlocks[fi];
              if (!fb || fb.type !== "text" || typeof fb.text !== "string") continue;
              var bFold = foldRepeatedLogLines(fb.text);
              if (bFold) {
                if (!copied) { workBlocks = workBlocks.slice(); copied = true; }
                workBlocks[fi] = Object.assign({}, fb, { text: bFold.text });
                streamState.repeatLogsFolded += bFold.groups;
                streamState.trimmedChars += bFold.saved;
                if (localStats) localStats.trimmedChars += bFold.saved;
              }
            }
          }
          if (maxRes > 0) {
            var totalTextLen = 0;
            for (var ti = 0; ti < workBlocks.length; ti++) {
              var tb = workBlocks[ti];
              if (tb && tb.type === "text" && typeof tb.text === "string") totalTextLen += tb.text.length;
            }
            if (totalTextLen > maxRes) {
              if (!copied) { workBlocks = workBlocks.slice(); copied = true; }
              var hidden = totalTextLen - maxRes;
              if (maxRes < 64) {
                var remaining = maxRes, firstCut = -1;
                for (var i = 0; i < workBlocks.length; i++) {
                  var block = workBlocks[i];
                  if (!block || block.type !== "text" || typeof block.text !== "string") continue;
                  var take = Math.min(remaining, block.text.length);
                  if (take < block.text.length) {
                    if (firstCut === -1) firstCut = i;
                    workBlocks[i] = Object.assign({}, block, { text: block.text.slice(0, take) });
                  }
                  remaining -= take;
                }
                if (firstCut !== -1) workBlocks[firstCut].text += foldNotice(hidden);
              } else {
                // Head 25% from front + Tail 75% from back across all text blocks
                var headBudget = Math.max(16, Math.floor(maxRes * 0.25));
                var tailBudget = maxRes - headBudget;
                var headKeep = new Array(workBlocks.length).fill(0);
                var tailKeep = new Array(workBlocks.length).fill(0);
                var remH = headBudget;
                for (var hi = 0; hi < workBlocks.length && remH > 0; hi++) {
                  var hb = workBlocks[hi];
                  if (!hb || hb.type !== "text" || typeof hb.text !== "string") continue;
                  var hTake = Math.min(remH, hb.text.length);
                  headKeep[hi] = hTake;
                  remH -= hTake;
                }
                var remT = tailBudget;
                for (var bi = workBlocks.length - 1; bi >= 0 && remT > 0; bi--) {
                  var bb = workBlocks[bi];
                  if (!bb || bb.type !== "text" || typeof bb.text !== "string") continue;
                  var avail = Math.max(0, bb.text.length - headKeep[bi]);
                  var tTake = Math.min(remT, avail);
                  tailKeep[bi] = tTake;
                  remT -= tTake;
                }
                var noticePlaced = false;
                for (var ci = 0; ci < workBlocks.length; ci++) {
                  var cb = workBlocks[ci];
                  if (!cb || cb.type !== "text" || typeof cb.text !== "string") continue;
                  var hK = headKeep[ci], tK = tailKeep[ci], len = cb.text.length;
                  if (hK + tK >= len) continue;
                  var hPart = hK > 0 ? cb.text.slice(0, hK) : "";
                  var tPart = tK > 0 ? cb.text.slice(len - tK) : "";
                  var sep = "";
                  if (!noticePlaced) {
                    sep = headTailNotice(hidden);
                    noticePlaced = true;
                  }
                  workBlocks[ci] = Object.assign({}, cb, { text: hPart + sep + tPart });
                }
              }
              streamState.trimmedChars += hidden;
              streamState.resultsTrimmed++;
              if (localStats) { localStats.resultsTrimmed++; localStats.trimmedChars += hidden; }
            }
          }
          if (copied) {
            next = Object.assign({}, next, { message: Object.assign({}, data.message, { content: workBlocks }) });
          }
        }
      }

      var maxArgs = limits ? limits.maxToolCallArgsChars : (Number(runtimeConfig.maxToolCallArgsChars) || 0);
      if (maxArgs > 0 && isTool && typeof data.arguments === "string" && data.arguments.length > maxArgs) {
        var argsCut = data.arguments.length - maxArgs;
        streamState.trimmedChars += argsCut;
        if (localStats) { localStats.trimmedChars += argsCut; }
        // The v4 UI can JSON.parse tool input. Keep a clearly marked display
        // preview instead of exposing syntactically broken JSON fragments.
        var args = elideText(data.arguments, maxArgs);
        if (ev.type === "tool/call" || /^\s*[\[{]/.test(data.arguments)) {
          args = JSON.stringify({ "dsh-light-guard": args });
        }
        next = Object.assign({}, next, { arguments: args });
        streamState.argsTrimmed++;
      }
      if (next === data) return entry;
      var updated = data === ev ? next : Object.assign({}, ev, { data: next });
      return ev === entry ? updated : Object.assign({}, entry, { event: updated });
    }

    function slimPage(page, limits, localStats, pending) {
      var records = page && page.records;
      if (!Array.isArray(records)) return page;
      streamState.records += records.length;
      if (!limits || !limits.enabled) return page;
      var copy = null;
      if (!pending && runtimeConfig.expRepeatLogFoldEnabled) pending = new Set();
      for (var i = 0; i < records.length; i++) {
        var updated = slimEvent(records[i], limits, localStats, pending);
        if (updated === records[i]) continue;
        if (!copy) copy = records.slice();
        copy[i] = updated;
      }
      return copy ? Object.assign({}, page, { records: copy }) : page;
    }
