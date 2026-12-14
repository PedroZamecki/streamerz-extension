// The controller behind the separate extension and the optional module of the unified build.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createController, eligibility } from "../src/moderation/controller.js";
import { createStandalone } from "../src/moderation/standalone.js";
import { createIntegrated } from "../src/moderation/integrated.js";
import { createState } from "../src/tiktok/state.js";
import { MODERATION_ACCESS } from "../src/tiktok/protocol.js";
import { event, settle, worker, popupPort, plain } from "./helpers/fakes.mjs";

const TWITCH = "https://www.twitch.tv/moderator/someone";
const YOUTUBE = "https://www.youtube.com/live_chat?v=abcdefghijk&is_popout=1";
const CONFIG = { url: "ws://127.0.0.1:8090/streamerz/moderation", token: "t".repeat(64) };

function browser() {
  const state = { sockets: [], scripts: [], badges: [], ports: [], tab: { id: 7, url: TWITCH }, granted: true, stored: {}, removed: [], config: CONFIG };
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.bufferedAmount = 0; this.sent = []; state.sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; this.onclose?.(); }
  }
  const ext = {
    runtime: { getURL: path => "chrome-extension://x/" + path },
    scripting: { executeScript: async script => { state.scripts.push(script); } },
    tabs: {
      connect: () => {
        const port = { onMessage: event(), onDisconnect: event(), posted: [], postMessage(m) { this.posted.push(m); }, disconnect() { this.closed = true; } };
        state.ports.push(port);
        return port;
      },
      query: async () => [state.tab],
      onRemoved: event(), onUpdated: event(),
    },
    action: {
      onClicked: event(),
      setBadgeText: async b => { state.badges.push(b.text); },
      setTitle: async () => {},
    },
    permissions: { contains: async () => state.granted, remove: async access => { state.removed.push(access); }, onRemoved: event() },
    storage: { local: { get: async () => ({ ...state.stored }), set: async v => Object.assign(state.stored, v) } },
  };
  const fetch = async () => ({ ok: true, json: async () => state.config.url ? { ...state.config, moderation: state.config } : {} });
  return { state, ext, Socket, fetch };
}

async function attachFeed(b, ready = true) {
  const socket = b.state.sockets.at(-1);
  socket.onopen();
  await socket.onmessage({ data: '{"op":"ready"}' });
  const port = b.state.ports.at(-1);
  port.onMessage.emit({ op: "feed", ready });
  return { socket, port };
}

test("only moderator views and YouTube live chat popouts are eligible", () => {
  assert.deepEqual(eligibility(TWITCH), { platform: "twitch", video: "" });
  assert.equal(eligibility("https://dashboard.twitch.tv/u/me/stream-manager").platform, "twitch");
  assert.deepEqual(eligibility(YOUTUBE), { platform: "youtube", video: "abcdefghijk" });
  for (const url of ["https://www.twitch.tv/someone", "https://www.youtube.com/watch?v=abcdefghijk", "https://www.youtube.com/live_chat",
    "http://www.twitch.tv/moderator/x", "https://evil.example/moderator/x", "", undefined]) {
    assert.equal(eligibility(url), null, String(url));
  }
});

test("the toolbar button of the separate extension attaches, feeds Streamerz and detaches", async () => {
  const b = browser();
  const standalone = createStandalone({ ext: b.ext, fetch: b.fetch, WebSocket: b.Socket });
  standalone.start();
  await standalone.clicked(b.state.tab);
  const { socket, port } = await attachFeed(b);
  assert.deepEqual(socket.sent[0], { op: "hello", token: CONFIG.token, platform: "twitch", video: "" });
  assert.deepEqual(b.state.scripts.map(s => s.files[0]), ["moderation/page.js", "moderation/tab.js"]);
  assert.deepEqual(socket.sent.at(-1), { op: "feed", ready: true });
  assert.equal(b.state.badges.at(-1), "ON");
  await socket.onmessage({ data: '{"op":"approve","id":"held"}' });
  await socket.onmessage({ data: '{"op":"idle"}' });
  assert.deepEqual(port.posted, [{ op: "approve", id: "held" }, { op: "refresh" }]);
  await standalone.clicked(b.state.tab);
  assert.equal(socket.closed, true);
  assert.equal(port.closed, true);
  assert.equal(b.state.badges.at(-1), "");
});

test("an unsupported tab or a missing setup opens nothing", async () => {
  const b = browser();
  const standalone = createStandalone({ ext: b.ext, fetch: b.fetch, WebSocket: b.Socket });
  await standalone.clicked({ id: 1, url: "https://example.org/" });
  b.state.config = {};
  await standalone.clicked(b.state.tab);
  b.state.config = { url: "ws://evil.example/streamerz/moderation", token: "x" };
  await standalone.clicked(b.state.tab);
  assert.equal(b.state.sockets.length, 0);
  assert.equal(b.state.badges.at(-1), "!");
});

test("only confirmed feeds count, and navigation removes a tab", async () => {
  const b = browser();
  const controller = createController({ ext: b.ext, WebSocket: b.Socket, loadConfig: async () => CONFIG });
  await controller.attach(b.state.tab);
  assert.deepEqual(controller.counts(), { twitch: 0, youtube: 0, connecting: 1 });
  await attachFeed(b);
  await controller.attach({ id: 8, url: YOUTUBE });
  await attachFeed(b, false);
  assert.deepEqual(controller.counts(), { twitch: 1, youtube: 0, connecting: 1 });
  controller.detach(7);
  assert.deepEqual(controller.counts(), { twitch: 0, youtube: 0, connecting: 1 });
  controller.detachAll();
  assert.deepEqual(controller.counts(), { twitch: 0, youtube: 0, connecting: 0 });
});

test("detaching a tab that is still connecting is not a failure", async () => {
  const b = browser();
  const state = createState({ now: () => 1 });
  b.state.stored.moderationEnabled = true;
  const module = createIntegrated({ ext: b.ext, state, fetch: b.fetch, WebSocket: b.Socket });
  await module.start();
  await module.attachCurrent();
  await module.detachCurrent();
  assert.equal(state.snapshot().moderation.available, true);
  assert.equal(state.snapshot().events.some(e => e.code === "moderation.failed"), false);
  await module.attachCurrent();
  // The desktop refusing the socket is one.
  b.state.sockets.at(-1).close();
  assert.equal(state.snapshot().moderation.available, false);
});

test("turned off while the settings are read, a tab is not attached", async () => {
  const b = browser();
  let finish;
  const controller = createController({ ext: b.ext, WebSocket: b.Socket, loadConfig: () => new Promise(r => { finish = () => r(CONFIG); }) });
  const attaching = controller.attach(b.state.tab);
  await settle();
  controller.detachAll();
  finish();
  await attaching;
  assert.equal(b.state.sockets.length, 0);
});

test("the module is off until turned on with access, attaches nothing by itself, and Off releases it", async () => {
  const b = browser();
  const state = createState({ now: () => 1 });
  const module = createIntegrated({ ext: b.ext, state, fetch: b.fetch, WebSocket: b.Socket });
  await module.start();
  assert.equal(state.snapshot().moderation.enabled, false);
  assert.equal(await module.attachCurrent(), "unavailable");
  b.state.granted = false;
  assert.equal(await module.enable(true), "refused");
  assert.equal(state.snapshot().moderation.enabled, false);
  b.state.granted = true;
  assert.equal(await module.enable(true), "ok");
  assert.equal(b.state.sockets.length, 0);
  assert.equal(state.snapshot().moderation.tab, "eligible");
  assert.equal(await module.attachCurrent(), "ok");
  assert.equal(state.snapshot().moderation.tab, "connecting");
  await attachFeed(b);
  const shown = state.snapshot().moderation;
  assert.deepEqual([shown.tab, shown.twitch, shown.youtube], ["attached", 1, 0]);
  await module.enable(false);
  assert.equal(b.state.sockets[0].closed, true);
  assert.deepEqual(plain(b.state.removed), [MODERATION_ACCESS]);
  assert.equal(b.state.stored.moderationEnabled, false);
  assert.deepEqual([state.snapshot().moderation.enabled, state.snapshot().moderation.twitch], [false, 0]);
  assert.ok(state.snapshot().events.some(e => e.code === "moderation.disabled"));
});

test("the module says when moderation is not set up, never a false count", async () => {
  const b = browser();
  b.state.config = {};
  b.state.stored.moderationEnabled = true;
  const state = createState({ now: () => 1 });
  const module = createIntegrated({ ext: b.ext, state, fetch: b.fetch, WebSocket: b.Socket });
  await module.start();
  await module.refresh();
  assert.equal(await module.attachCurrent(), "notConfigured");
  assert.equal(state.snapshot().moderation.available, false);
  assert.equal(b.state.sockets.length, 0);
});

test("the popup reaches the module through the worker only", async () => {
  const calls = [];
  const moderation = {
    enable: async value => { calls.push(["enable", value]); return "ok"; },
    attachCurrent: async () => { calls.push(["attach"]); return "ok"; },
    detachCurrent: async () => { calls.push(["detach"]); return "ok"; },
    refresh: async () => calls.push(["refresh"]),
  };
  const t = worker({ moderation });
  await settle();
  const popup = popupPort(t);
  await popup.ask({ type: "moderationEnable", opId: 1, enable: "yes" });
  await popup.ask({ type: "attachCurrent", opId: 2, script: "alert(1)" });
  await popup.ask({ type: "detachCurrent", opId: 3 });
  assert.deepEqual(calls, [["refresh"], ["enable", false], ["attach"], ["detach"]]);
});

test("tab.js keeps the page's channel apart from the extension", () => {
  const listeners = [], posted = [], sent = [];
  let connected;
  const window = { addEventListener(_t, f) { listeners.push(f); }, removeEventListener() {}, postMessage(m) { posted.push(m); } };
  vm.runInNewContext(readFileSync(new URL("../src/moderation/tab.js", import.meta.url), "utf8"), {
    window, location: { origin: "https://www.twitch.tv" }, crypto: { randomUUID: () => "channel" },
    chrome: { runtime: { onConnect: { addListener(f) { connected = f; } } } },
  });
  const port = { name: "streamerz-moderation", onMessage: event(), onDisconnect: event(), postMessage: m => sent.push(m) };
  connected(port);
  const from = data => listeners[0]({ source: window, origin: "https://www.twitch.tv", data });
  from({ streamerzModeration: "page", channel: "forged", op: "raid", id: "1" });
  from({ streamerzModeration: "page", channel: "channel", op: "raid", id: "2" });
  assert.deepEqual(plain(sent), [{ op: "raid", id: "2" }]);
  port.onMessage.emit({ op: "approve", id: "3" });
  assert.equal(posted.at(-1).op, "approve");
});
