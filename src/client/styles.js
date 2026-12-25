    // ── 1) Pure CSS Offscreen Optimization, Hang Mode & Experimental GPU Lite ─
    var SIDEBAR_ROW_SELECTOR = "[role='treeitem'][class*='sessionRow']";
    var CHAT_TURN_SELECTOR = "[data-chat-turn]:not([hidden]), [data-testid*='turn'], [class*='turnContainer'], [class*='messageItem']";
    var STEP_PROCESS_SELECTOR = "[data-step-process]:not([hidden])";

    function probeCssOffscreenHits() {
      if (typeof document === "undefined") return { sidebar: 0, chat: 0, steps: 0, styleInjected: false };
      var sidebar = 0;
      var chat = 0;
      var steps = 0;
      try { sidebar = document.querySelectorAll(SIDEBAR_ROW_SELECTOR).length; } catch {}
      try { chat = document.querySelectorAll(CHAT_TURN_SELECTOR).length; } catch {}
      try { steps = document.querySelectorAll(STEP_PROCESS_SELECTOR).length; } catch {}
      var styleEl = document.getElementById(STYLE_ELEMENT_ID);
      return { sidebar: sidebar, chat: chat, steps: steps, styleInjected: !!(styleEl && styleEl.textContent) };
    }

    function applyCssOptimization(cfg) {
      if (!enabledInstance || typeof document === "undefined" || !document.head) return;
      var existing = document.getElementById(STYLE_ELEMENT_ID);
      if (existing && existing !== ownedStyle) return;
      if (!cfg.cssOffscreenEnabled && !cfg.hangModeEnabled && !cfg.expGpuLiteEnabled) {
        if (existing && existing === ownedStyle) existing.remove();
        return;
      }
      var rules = [];
      if (cfg.cssOffscreenEnabled) {
        rules.push(
          SIDEBAR_ROW_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 34px; }",
          CHAT_TURN_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 120px; }"
        );
        if (cfg.preset === "heavy" || cfg.expUltraLeanEnabled || (typeof cfg.maxMessages === "number" && cfg.maxMessages <= 120)) {
          rules.push(
            STEP_PROCESS_SELECTOR + " { content-visibility: auto; contain-intrinsic-size: auto 48px; }"
          );
        }
      }
      if (cfg.hangModeEnabled) {
        // Targeted selectors ONLY — never use `*, *::before, *::after` which quadruples Blink style matching cost!
        rules.push(
          "[class*='spinner'], [class*='Spinner'], [class*='pulse'], [class*='Pulse'], [class*='loading'], [class*='Loading'] { animation: none !important; }",
          "[role='main'], main { scroll-behavior: auto !important; }"
        );
      }
      if (cfg.expGpuLiteEnabled) {
        // Targeted code-block height cap only (no global wildcard rules)
        rules.push(
          "pre { max-height: 280px !important; overflow: auto !important; contain: content; }"
        );
      }
      var cssText = rules.join("\n");
      if (!existing) {
        existing = document.createElement("style");
        existing.id = STYLE_ELEMENT_ID;
        ownedStyle = existing;
        document.head.appendChild(existing);
      }
      if (existing.textContent !== cssText) {
        existing.textContent = cssText;
      }
    }
