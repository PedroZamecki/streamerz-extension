// The Firefox build keeps TikTok in an iframe of its background page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridge } from "../src/tiktok/bridge.js";
import { event, settle } from "./helpers/fakes.mjs";

// Firefox's background page: TikTok runs in an iframe of it, which the test answers for.
function firefox() {
  const listeners = [];
  const posted = [];
  const frames = [];
  const timers = new Map();
  let nextTimer = 0;
  let removed = false;
  const browser = {
    runtime: { id: "ff", getManifest: () => ({ version: "1.6.0" }), getURL: p => "moz-extension://ff/" + p,
      onStartup: event(), onInstalled: event(), onMessage: event(), onConnect: event() },
    declarativeNetRequest: { updateSessionRules: async () => {} },
    tabs: { query: async () => [], onUpdated: event() },
    windows: { update: async () => {} },
    cookies: { getAll: async () => [{ name: "sessionid", value: "s" }], onChanged: event() },
    alarms: { get: async () => null, create() {}, onAlarm: event() },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  const bridge = createBridge({
    ext: browser,
    window: { addEventListener(type, fn) { if (type === "message") listeners.push(fn); } },
    location: { origin: "moz-extension://ff" },
    document: {
      body: { appendChild() {} },
      createElement: () => {
        const el = { contentWindow: { postMessage(m, target) { posted.push({ m, target }); } }, remove() { this.removed = true; removed = true; } };
        frames.push(el);
        return el;
      },
    },
    fetch: async () => ({ ok: false }),
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return 1; }, clearInterval() {}, WebSocket: class {},
  });
  bridge.start();
  const say = (data, el = frames.at(-1), origin = "https://www.tiktok.com") =>
    listeners[0]({ source: el.contentWindow, origin, data: { streamerz: true, ...data } });
  const call = request => bridge.handle(structuredClone(request));
  return { bridge, frames, posted, timers, say, call, settle, removed: () => removed };
}

test("Firefox bridge validates origin and settles pending requests on closeContext", async () => {
  const { bridge, frames, posted, timers, say, call, settle, removed } = firefox();

  const req = call({ op: "page" });
  await settle();
  // Wrong origin from the same contentWindow must be ignored.
  say({ ready: true }, frames[0], "https://evil.example");
  await settle();
  assert.equal(posted.length, 0);

  // Valid TikTok origin readies the frame and posts the request.
  say({ ready: true });
  await settle();
  assert.equal(posted.length, 1);

  // Closing the context while a request is in flight resolves it cleanly and clears its 30s timer.
  await bridge.closeContext();
  const res = await req;
  assert.equal(removed(), true);
  assert.equal(res.error, "Streamerz closed");
  assert.equal(timers.size, 0);
});

test("Firefox discards a frame that reports it failed to load", async () => {
  const { frames, posted, timers, say, call, settle } = firefox();
  const first = call({ op: "page" });
  await settle();
  say({ ready: true, error: "x", code: "login_required" });
  await assert.rejects(first, error => error.message === "x" && error.code === "login_required");
  assert.equal(frames[0].removed, true);
  assert.equal(timers.size, 0);

  const second = call({ op: "page" });
  await settle();
  assert.equal(frames.length, 2);
  say({ ready: true });
  await settle();
  say({ id: posted.at(-1).m.id, result: { params: {} } });
  assert.deepEqual((await second).params, {});
});

test("Firefox discards a frame that never loads", async () => {
  const { frames, timers, call, settle } = firefox();
  const first = call({ op: "page" });
  const failed = assert.rejects(first, /didn't load/);
  await settle();
  const [id, timer] = [...timers].find(([, t]) => t.ms === 30000);
  timers.delete(id);
  timer.fn();
  await failed;
  assert.equal(frames[0].removed, true);

  const second = call({ op: "page" });
  await settle();
  assert.equal(frames.length, 2);
  await call({ op: "close" });
  await assert.rejects(second, /Streamerz closed/);
});

test("Firefox sends the relayed live's acks to the frame without waiting for an answer", async () => {
  const { posted, timers, say, call, settle } = firefox();
  const opening = call({ op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" });
  await settle();
  say({ ready: true });
  await settle();
  say({ id: posted.at(-1).m.id, result: { ok: true } });
  assert.deepEqual(await opening, { ok: true });
  assert.equal(timers.size, 0);
  await call({ op: "relay_send", data: "AQ==" });
  assert.deepEqual(posted.at(-1), { m: { streamerz: true, request: { op: "relay_send", data: "AQ==" } }, target: "https://www.tiktok.com" });
  assert.equal(timers.size, 0);
});
