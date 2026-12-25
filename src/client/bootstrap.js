/**
 * dsh-light-guard — generated from src/client/ by npm run build:client.
 *
 * ZERO background polling, ZERO rAF loops, ZERO unsolicited network beacons.
 * Provides:
 *   1. Pure CSS offscreen rendering optimization (`content-visibility: auto`) + optional Hang Mode;
 *   2. Configurable SessionEventStream slimming (auto-yields if `dsh-lag-guard` is already active);
 *   3. On-demand diagnostics, recording, session policies and reversible archives.
 */
try {
window.__ModuleLoader__.load({
  id: "dsh-light-guard",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var h = React.createElement;

    var PLUGIN_NAME = "dsh-light-guard";
    var VERSION = "__PLUGIN_VERSION__";
    var PREVIEW_PAGE_SIZE = 50;
    // @include config.js

    // @include styles.js

    // @include policy.js

    // @include slimming.js

    // @include stream.js

    // @include lifecycle.js

    // @include recorder.js

    // @include ui/recorder.js

    var diagnostics = {
      version: VERSION,
      snapshot: snapshot,
      topHeavyDom: topHeavyDom,
      loaf: recordingSummary
    };
    function exposeDiagnostics() {
      globalThis.__DSH_PERF_GUARD__ = diagnostics;
      globalThis.__DSH_PERF_GUARD_SNAPSHOT__ = snapshot;
    }
    exposeDiagnostics();

    // @include ui/shared.js

    // @include sessions.js

    // @include ui/panel.js

    // @include menu.js

    function apply(ctx) {
      var disposeSection = null;
      var disposeMenu = null;
      var generation = instanceGeneration;
      try {
        var reactivating = !enabledInstance;
        enabledInstance = true;
        if (reactivating) refreshConfig();
        exposeDiagnostics();
        activeHostCtx = ctx;
        installStreamGuard();
        applyCssOptimization(runtimeConfig);
        disposeSection = registerSettingsSection(ctx);
        disposeMenu = registerContextMenu(ctx);
      } catch (err) {
        try { console.error("[dsh-light-guard] apply failed:", err); } catch {}
      }
      return function () {
        if (generation !== instanceGeneration) return;
        detachGuard();
        clearRecording(true);
        activeHostCtx = null;
        try { if (typeof disposeMenu === "function") disposeMenu(); } catch {}
        try { if (typeof disposeSection === "function") disposeSection(); } catch {}
      };
    }

    exports.name = PLUGIN_NAME;
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  }
});
} catch (err) {
  if (!/duplicate factory registration/i.test(String(err && err.message || err))) {
    if (typeof queueMicrotask === "function") queueMicrotask(function () { throw err; });
    else setTimeout(function () { throw err; }, 0);
  }
}
