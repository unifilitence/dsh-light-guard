    // ── 3) Performance Cockpit Settings UI ───────────────────────────────────
    var PRESET_CARDS = [
      {
        key: "light",
        title: "轻量无感",
        badge: "零流干预",
        desc: "跳过离屏排版，保留原始消息窗口和工具输出。"
      },
      {
        key: "heavy",
        title: "重度长会话",
        badge: "推荐",
        desc: "首屏最多 100 条，按负载收紧工具输出。"
      },
      {
        key: "archive",
        title: "海量历史档",
        badge: "14 天",
        desc: "适合侧栏积压。可预览并手动归档旧会话。"
      },
      {
        key: "debug",
        title: "插件排查档",
        badge: "对照",
        desc: "增删插件前后，对照存储和页面元素变化。"
      }
    ];

    function pad2(n) { return n < 10 ? "0" + n : String(n); }
    function formatLocalTime(isoOrMs) {
      if (!isoOrMs) return "";
      var d = new Date(isoOrMs);
      if (isNaN(d.getTime())) return String(isoOrMs).slice(5, 16).replace("T", " ");
      return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    }
    function formatLocalDate(isoOrMs) {
      if (!isoOrMs) return "";
      var d = new Date(isoOrMs);
      if (isNaN(d.getTime())) return "";
      return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }

    function Pill(props) {
      var bg = props.bg || "rgba(128,128,128,0.14)";
      var color = props.color || "inherit";
      return h("span", {
        style: {
          display: "inline-block",
          padding: "2px 8px",
          borderRadius: "999px",
          fontSize: "11px",
          fontWeight: 600,
          background: bg,
          color: color,
          lineHeight: 1.4,
          whiteSpace: "nowrap"
        }
      }, props.children);
    }

    function DeltaPill(props) {
      var cur = props.cur, prev = props.prev, prefix = props.prefix;
      if (typeof prev !== "number") {
        return h(Pill, null, prefix + " " + cur);
      }
      var d = cur - prev;
      if (d === 0) return h(Pill, null, prefix + " " + cur + " (±0)");
      var worse = d > 0;
      return h(Pill, {
        bg: worse ? "rgba(239,68,68,0.14)" : "rgba(16,185,129,0.14)",
        color: worse ? "#ef4444" : "#10b981"
      }, prefix + " " + cur + " (" + (d > 0 ? "+" + d : String(d)) + ")");
    }

    var surfaceCard = {
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.18))",
      borderRadius: "12px",
      padding: "15px 17px",
      marginBottom: "12px",
      background: "var(--dsh-surface-2, rgba(128,128,128,0.035))",
      boxShadow: "0 1px 2px rgba(15,23,42,0.04)"
    };
    var btnBase = {
      padding: "6px 12px",
      borderRadius: "8px",
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.26))",
      background: "transparent",
      color: "inherit",
      cursor: "pointer",
      fontSize: "12px",
      fontWeight: 500,
      transition: "all 0.15s ease"
    };
    var btnPrimary = Object.assign({}, btnBase, {
      background: "var(--dsh-accent, #2563eb)",
      color: "#ffffff",
      borderColor: "transparent",
      boxShadow: "0 1px 2px rgba(37,99,235,0.24)"
    });
    var kpiTile = {
      border: "1px solid var(--dsh-border, rgba(128,128,128,0.16))",
      borderRadius: "9px",
      padding: "8px 10px",
      background: "var(--dsh-surface-1, rgba(128,128,128,0.03))",
      fontVariantNumeric: "tabular-nums",
      minWidth: 0
    };

    var archiveReasons = {
      "session-already-live": "其他项目已有相同 ID 的会话。请在所属工作区查找，冷归档已保留。",
      "destination-exists": "原位置已有同名会话，未覆盖，冷归档已保留。",
      "archive-not-found": "找不到这条冷归档，请刷新列表。",
      "sqlite-store": "检测到 SQLite 存储目录，已暂停文件归档、还原和缓存归位。请使用 DSH 官方归档。",
      "storage-unverified": "无法核实存储目录，已暂停文件操作。",
      "protection-unavailable": "无法读取保护名单，已暂停归档。",
      "protection-limit": "此类保护已达 500 条，请先解除不再需要的保护。",
      "host-unverified": "无法核实宿主状态",
      "host-active": "宿主仍有任务", "active-session-guard": "近期写入",
      "exempt": "会话保护", "workspace-exempt": "工作区保护", "pinned": "官方置顶"
    };
