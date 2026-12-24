/**
 * Four-scenario performance regression benchmark for dsh-light-guard v0.13.0+.
 *
 * Scenarios:
 *   1. short         — 6 lightweight turns (verifies near-zero overhead & zero trimming)
 *   2. normal        — 30 normal turns with moderate code/tool output
 *   3. long-history  — 250-turn history (cursor=1500) with 60 returned records
 *   4. tool-dense    — 40 heavy tool results (25 KB each, ~1 MB total)
 *
 * Run: `npm run bench`
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import vm from "node:vm";

const clientSource = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");

function makeMsg(text, seq) {
  return {
    type: "event",
    event: {
      type: "assistant/message",
      seq,
      data: { message: { role: "assistant", content: [{ type: "text", text }] } }
    }
  };
}

function makeTool(text, seq) {
  return {
    type: "event",
    event: {
      type: "tool/result",
      seq,
      data: { message: { role: "tool", content: [{ type: "text", text }] } }
    }
  };
}

function measureRecordsChars(records) {
  let chars = 0;
  for (const r of records) {
    const blocks = r?.event?.data?.message?.content;
    if (Array.isArray(blocks)) {
      for (const b of blocks) if (typeof b?.text === "string") chars += b.text.length;
    }
  }
  return chars;
}

const SCENARIOS = [
  {
    name: "short",
    label: "短会话 (6条)",
    cursor: 6,
    records: Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? makeMsg("短消息内容 ".repeat(12), i + 1) : makeTool("ok: 0 errors", i + 1)))
  },
  {
    name: "normal",
    label: "普通多轮 (30条)",
    cursor: 30,
    records: Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? makeTool("log line\n".repeat(400), i + 1) : makeMsg("正常讨论回复 ".repeat(40), i + 1)))
  },
  {
    name: "long-history",
    label: "超长历史 (cursor=1500, 60条)",
    cursor: 1500,
    records: Array.from({ length: 60 }, (_, i) => (i % 4 === 0 ? makeTool("build output ".repeat(500), 1440 + i) : makeMsg("长对话历史回复 ".repeat(35), 1440 + i)))
  },
  {
    name: "tool-dense",
    label: "工具密集 (40条×25KB)",
    cursor: 400,
    records: Array.from({ length: 40 }, (_, i) => makeTool("T".repeat(25000), 360 + i))
  }
];

const MODES = [
  { key: "off", label: "关闭优化", cfg: { streamGuardEnabled: false, adaptiveGuardEnabled: false } },
  { key: "static", label: "固定默认", cfg: { streamGuardEnabled: true, adaptiveGuardEnabled: false, maxMessages: 100, maxToolResultChars: 49152 } },
  { key: "auto", label: "智能优化", cfg: { streamGuardEnabled: true, adaptiveGuardEnabled: true, maxMessages: 100, maxToolResultChars: 49152 } },
  { key: "ultra", label: "极致流畅", cfg: { streamGuardEnabled: true, expUltraLeanEnabled: true, maxMessages: 100 } }
];

async function runCase(scenario, mode) {
  const store = new Map([["dsh.lightGuard.config.v1", JSON.stringify(mode.cfg)]]);
  let lastReq = null;

  class SessionEventStream {
    constructor(id) { this.address = { sessionId: id }; }
    async *follow(req) {
      lastReq = req;
      yield { type: "opened", cursor: scenario.cursor, page: { records: scenario.records, hasMore: true } };
    }
  }

  const sandbox = {
    performance,
    window: { __ModuleLoader__: { load({ factory }) { factory((id) => (id === "react" ? {} : { SessionEventStream })); } } },
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) }
  };
  vm.runInNewContext(clientSource, sandbox);

  const stream = new SessionEventStream(`bench-${scenario.name}`);
  // First open + second open (reflects cached adaptive window)
  const t0 = performance.now();
  let openedPage = null;
  for await (const frame of stream.follow({ maxMessages: 200 })) {
    if (frame.type === "opened") openedPage = frame.page;
  }
  const firstOpenMs = +(performance.now() - t0).toFixed(2);
  for await (const _ of stream.follow({ maxMessages: 200 })) {}
  const nextWindow = lastReq.maxMessages;
  const snap = sandbox.__DSH_PERF_GUARD_SNAPSHOT__();

  return {
    firstOpenMs,
    nextWindow,
    rawChars: measureRecordsChars(scenario.records),
    keptChars: measureRecordsChars(openedPage.records),
    trimmedResults: snap.streamState.lastSession?.resultsTrimmed || 0,
    tier: snap.streamState.lastSession?.tier || "-"
  };
}

const results = {};
console.log("\n| 场景 | 模式 | 识别档位 | 下次窗口 | 首帧处理耗时 | 保留字符 / 原始字符 | 折叠工具条数 |");
console.log("|---|---|---|---|---|---|---|");

for (const sc of SCENARIOS) {
  results[sc.name] = {};
  for (const mode of MODES) {
    const r = await runCase(sc, mode);
    results[sc.name][mode.key] = r;
    const ratio = r.rawChars > 0 ? Math.round((r.keptChars / r.rawChars) * 100) : 100;
    console.log(`| ${sc.label} | ${mode.label} | ${r.tier} | ${r.nextWindow} | ${r.firstOpenMs} ms | ${r.keptChars.toLocaleString()} / ${r.rawChars.toLocaleString()} (${ratio}%) | ${r.trimmedResults} |`);
  }
}

// Regression invariants
assert.equal(results.short.auto.tier, "light", "short session must stay light");
assert.equal(results.short.auto.trimmedResults, 0, "short session must have zero trimming");
assert.equal(results.short.auto.nextWindow, 100, "short session respects the configured cap");
assert.ok(results.short.auto.firstOpenMs < 15, `short session overhead too high: ${results.short.auto.firstOpenMs}ms`);

assert.equal(results["tool-dense"].auto.tier, "extreme", "tool-dense 1MB session must classify as extreme");
assert.equal(results["tool-dense"].auto.nextWindow, 40, "tool-dense session must tighten next window to 40");
assert.ok(results["tool-dense"].auto.keptChars < results["tool-dense"].static.keptChars * 0.25,
  "adaptive mode must trim tool-dense session substantially more than static 48KB cap");

console.log("\n✅ All 4-scenario regression invariants passed.");
