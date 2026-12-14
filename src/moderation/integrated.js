// The optional moderation bridge inside the Streamerz Bridge popup. Off until the user turns it on and
// grants the access it asks for. On, it still attaches nothing until the user picks a tab.
import { MODERATION_ACCESS } from "../tiktok/protocol.js";
import { createController, eligibility } from "./controller.js";

export function createIntegrated({ ext, state, fetch = globalThis.fetch.bind(globalThis), WebSocket: Socket }) {
  let enabled = false;
  let tab = null;
  let failed = false;

  const controller = createController({
    ext,
    WebSocket: Socket,
    async loadConfig() {
      const response = await fetch(ext.runtime.getURL("config.json"), { cache: "no-store" });
      return response.ok ? (await response.json()).moderation : null;
    },
    onTab(_tabId, status) {
      if (status === "attached") state.record("moderation.attached");
      else if (status === "detached") state.record("moderation.detached");
      else if (status === "failed" && enabled) {
        failed = true;
        state.record("moderation.failed");
      }
    },
    onChange: publish,
  });

  function publish() {
    let tabState = null;
    if (enabled && tab) tabState = controller.tabState(tab.id) ?? (eligibility(tab.url) ? "eligible" : "unsupported");
    const counts = controller.counts();
    state.update({ moderation: { mode: "controller", enabled, available: !failed, tab: tabState,
      twitch: counts.twitch, youtube: counts.youtube, connecting: counts.connecting } });
  }

  async function activeTab() {
    const [current] = await ext.tabs.query({ active: true, lastFocusedWindow: true });
    return current ?? null;
  }

  async function refresh() {
    tab = await activeTab().catch(() => null);
    publish();
  }

  async function enable(value) {
    if (value) {
      if (!(await ext.permissions.contains(MODERATION_ACCESS))) {
        enabled = false;
        publish();
        return "refused";
      }
      enabled = true;
      failed = false;
      await ext.storage.local.set({ moderationEnabled: true });
      state.record("moderation.enabled");
    } else {
      enabled = false;
      failed = false;
      controller.detachAll();
      await ext.storage.local.set({ moderationEnabled: false });
      await ext.permissions.remove(MODERATION_ACCESS).catch(() => {});
      state.record("moderation.disabled");
    }
    await refresh();
    return "ok";
  }

  async function attachCurrent() {
    if (!enabled) return "unavailable";
    tab = await activeTab();
    if (!tab) return "unsupportedTab";
    failed = false;
    const code = await controller.attach(tab);
    if (code === "notConfigured") {
      failed = true;
      state.record("moderation.failed");
    }
    publish();
    return code;
  }

  async function detachCurrent() {
    tab = await activeTab();
    if (tab) controller.detach(tab.id);
    publish();
    return "ok";
  }

  async function restore() {
    const saved = await ext.storage.local.get("moderationEnabled").catch(() => ({}));
    enabled = saved.moderationEnabled === true && await ext.permissions.contains(MODERATION_ACCESS).catch(() => false);
    publish();
  }

  function start() {
    ext.tabs.onRemoved.addListener(tabId => controller.detach(tabId));
    ext.tabs.onUpdated.addListener((tabId, change) => {
      if (change.status === "loading" || change.url) controller.detach(tabId);
    });
    // Access taken back in the browser's settings turns the module off.
    ext.permissions.onRemoved.addListener(async () => {
      if (enabled && !(await ext.permissions.contains(MODERATION_ACCESS))) {
        enabled = false;
        controller.detachAll();
        publish();
      }
    });
    return restore();
  }

  return { start, enable, attachCurrent, detachCurrent, refresh, controller };
}
