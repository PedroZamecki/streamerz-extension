// The behaviour the desktop relies on, unchanged by the popup (run with npm test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, opened, relayPort } from "./helpers/fakes.mjs";

test("concurrent requests share a hidden context and never open helper tabs", async () => {
  const { state, call } = worker();
  await Promise.all([call({ op: "page" }), call({ op: "search", query: "creator" })]);
  assert.equal(state.creates, 1);
  assert.equal(state.tabs.length, 0);
  const headerRule = state.rules.flatMap(r => r.addRules || []).find(r => r.id === 4);
  assert.equal(headerRule.condition.resourceTypes.join(), "sub_frame");
  assert.equal(headerRule.condition.initiatorDomains.join(), "lhijoeeghjcohapolkfkacipklhbnecc");
  // "^": the address ends there, or (Firefox matches the fragment too) a "#" follows.
  assert.equal(headerRule.condition.urlFilter, "|https://www.tiktok.com/live/history/center^");
});

test("a lost send response is never retried", async () => {
  const { state, call } = worker();
  state.reply = () => { throw new Error("reply lost"); };
  await assert.rejects(call({ op: "fetch", url: "https://webcast.tiktok.com/webcast/room/chat/", init: { method: "POST", body: ":)" } }), /reply lost/);
  assert.equal(state.messages.length, 1);
  assert.equal(state.contexts.length, 0);
});

test("discarded context recovers once for reads and cleans up when disconnected", async () => {
  const { state, call } = worker();
  let attempts = 0;
  state.reply = () => { if (++attempts === 1) throw new Error("no receiver"); return { params: {} }; };
  await call({ op: "page" });
  assert.equal(state.creates, 2);
  assert.equal(state.messages.length, 2);
  await call({ op: "close" });
  assert.equal(state.contexts.length, 0);
});

test("failed page load is discarded for the next attempt", async () => {
  const { state, call } = worker();
  state.reply = () => ({ error: "page not ready" });
  await call({ op: "page" });
  assert.equal(state.contexts.length, 0);
  state.reply = () => ({ params: { device_id: "42" } });
  await call({ op: "page" });
  assert.equal(state.creates, 2);
});

test("reader only receives session cookies, and login alone opens a visible tab", async () => {
  const { state, call } = worker();
  assert.equal((await call({ op: "session" })).cookie, "sessionid=session");
  assert.equal(state.creates, 0);
  await call({ op: "login" });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].url, "https://www.tiktok.com/login");
});

test("the reader can reuse TikTok's device cookie without unrelated browser cookies", async () => {
  const { state, call } = worker();
  state.cookies.push({ name: "ttwid", value: "device" });
  assert.equal((await call({ op: "session" })).cookie, "sessionid=session; ttwid=device");
  assert.equal(state.creates, 0);
  assert.equal(state.tabs.length, 0);
});

test("logged-out accounts do not load an expensive context or open a window", async () => {
  const { state, call } = worker();
  state.cookies = [];
  await assert.rejects(call({ op: "page" }), error => error.code === "login_required");
  assert.equal(state.creates, 0);
  assert.equal(state.tabs.length, 0);
});


test("disconnect during creation cannot reopen an orphaned context", async () => {
  const t = worker();
  const { state, chrome, bridge, call } = t;
  let finish;
  chrome.offscreen.createDocument = () => new Promise(resolve => {
    finish = () => { state.creates++; state.contexts = [{}]; resolve(); };
  });
  const request = call({ op: "page" });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(finish);
  const closing = (bridge.invalidate(), bridge.closeContext());
  finish();
  await assert.rejects(request, /Streamerz closed/);
  await closing;
  assert.equal(state.contexts.length, 0);
  assert.equal(state.messages.length, 0);
});


test("repeated login requests reuse the existing TikTok sign-in tab", async () => {
  const { state, call } = worker();
  await call({ op: "login" });
  await call({ op: "login" });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].active, true);
});

test("reconnecting rereads pairing settings, wakes on setup tab, and cleans up setup tabs on pair", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  await new Promise(resolve => setImmediate(resolve));
  state.settings = { url: "ws://127.0.0.1:8090/streamerz/tiktok", token: "first" };
  await bridge.connect();
  assert.equal(state.sockets.length, 1);
  state.sockets[0].onclose();

  // Opening tiktok-setup.html wakes connect() immediately, and pairing closes the setup tab while keeping the window alive.
  state.tabs = [{ id: 10, windowId: 1, url: "file:///tmp/tiktok-setup.html" }];
  state.settings = { url: "ws://127.0.0.1:8091/streamerz/tiktok", token: "second" };
  state.events.updated.emit(10, { url: "file:///tmp/tiktok-setup.html" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.sockets.length, 2);
  assert.equal(state.sockets[1].url, state.settings.url);

  await state.sockets[1].onmessage({ data: JSON.stringify({ id: 1, op: "session" }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.tabs.some(t => (t.url || "").includes("tiktok-setup.html")), false);
  assert.equal(state.tabs.length, 1);
});

test("explicit pairing overrides stale unpacked settings without losing bundled fallback", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  await new Promise(resolve => setImmediate(resolve));
  state.fileSettings = { url: "ws://127.0.0.1:8080/streamerz/tiktok", token: "old", build: "" };
  state.settings = { url: "ws://127.0.0.1:8090/streamerz/tiktok", token: "new" };
  await bridge.connect();
  assert.equal(state.sockets.at(-1).url, state.settings.url);
  assert.equal((await bridge.settings()).token, "new");
  state.settings = {};
  assert.equal((await bridge.settings()).url, state.fileSettings.url);
  chrome.storage.local.get = async () => { throw new Error("storage unavailable"); };
  assert.equal((await bridge.settings()).token, "old");
});


test("the hello says the extension can relay a live's socket and hand off moderation", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  const socket = await opened(t);
  assert.deepEqual(JSON.parse(socket.sent[0]).features, ["relay", "moderation_handoff", "telemetry", "once", "resume", "diagnostics"]);
});

test("moderation_handoff opens or reuses a non-incognito TikTok tab without touching cookies or offscreen", async () => {
  const t = worker();
  const { state, chrome, bridge, call } = t;
  let cookieReads = 0;
  chrome.cookies.getAll = async () => { cookieReads++; return state.cookies; };
  state.tabs = [
    { id: 1, windowId: 1, url: "https://www.tiktok.com/@creator/live", incognito: true },
    { id: 2, windowId: 1, url: "https://www.tiktok.com/@other/live", incognito: false },
  ];
  const created = structuredClone(await call({ op: "moderation_handoff", channel: "@Creator", target: "live" }));
  assert.deepEqual(created, {
    ok: true,
    reused: false,
    target: "live",
    url: "https://www.tiktok.com/@Creator/live",
  });
  assert.equal(cookieReads, 0, "handoff must not read or export cookies");
  assert.equal(state.creates, 0, "handoff must not create an offscreen context");
  assert.equal(state.tabs.length, 3);

  let focusedWindow = null;
  chrome.windows.update = async (id, changes) => { focusedWindow = { id, ...changes }; };
  const reused = structuredClone(await call({ op: "moderation_handoff", channel: "creator", target: "live" }));
  assert.deepEqual(reused, {
    ok: true,
    reused: true,
    target: "live",
    url: "https://www.tiktok.com/@creator/live",
  });
  assert.equal(state.tabs.length, 3, "existing non-incognito tab is reused");
  assert.equal(focusedWindow?.focused, true);

  const profile = structuredClone(await call({ op: "moderation_handoff", channel: "creator", target: "user_profile", user: "@viewer.1" }));
  assert.deepEqual(profile, {
    ok: true,
    reused: false,
    target: "user_profile",
    url: "https://www.tiktok.com/@viewer.1",
  });
});

test("moderation_handoff rejects invalid targets and stale disconnects mid-flight", async () => {
  const t = worker();
  const { state, chrome, bridge, call } = t;
  await assert.rejects(call({ op: "moderation_handoff", channel: "../evil", target: "live" }), err => err.code === "invalid_target");
  await assert.rejects(call({ op: "moderation_handoff", channel: "creator", target: "user_profile", user: "bad user" }), err => err.code === "invalid_target");
  await assert.rejects(call({ op: "moderation_handoff", channel: "creator", target: "user_profile", user: "" }), err => err.code === "invalid_target");
  assert.equal(state.tabs.length, 0);

  let finishQuery;
  chrome.tabs.query = () => new Promise(resolve => { finishQuery = () => resolve([]); });
  const pending = call({ op: "moderation_handoff", channel: "creator", target: "live" });
  await new Promise(resolve => setImmediate(resolve));
  bridge.invalidate();
  finishQuery();
  await assert.rejects(pending, err => err.code === "stale_session");
  assert.equal(state.tabs.length, 0);
});

test("a relayed live keeps the hidden context, and its frames go to Streamerz", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  const socket = await opened(t);
  state.reply = m => m.request.op === "relay_open" ? { ok: true } : {};
  await socket.onmessage({ data: JSON.stringify({ id: 1, op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" }) });
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { id: 1, ok: true });
  assert.equal([...state.timers.values()].some(t => t.ms === 90000), false, "no idle expiry while relaying");
  // Heartbeats go to the frame without an answer, before its first frame too.
  const before = socket.sent.length;
  await socket.onmessage({ data: JSON.stringify({ op: "relay_send", data: "AQ==" }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.messages.at(-1).request.op, "relay_send");
  assert.equal(socket.sent.length, before);
  // The frame's pushes reach Streamerz; another extension's or another page's don't.
  const { id } = chrome.runtime, url = chrome.runtime.getURL("tiktok/offscreen.html");
  for (const sender of [{ id: "someone-else", url }, { id, url: "https://www.tiktok.com/" }, { id, url: chrome.runtime.getURL("popup/popup.html") }]) {
    const other = relayPort(t, sender);
    assert.equal(other.disconnected, true);
    other.onMessage.emit({ op: "relay_frame", data: "AA==" });
  }
  assert.equal(socket.sent.length, before);
  const port = relayPort(t);
  port.onMessage.emit({ op: "relay_frame", data: "AA==" });
  assert.deepEqual(socket.sent.slice(before).map(JSON.parse), [{ op: "relay_frame", data: "AA==" }]);
  // From then on the acks go back on the same port, one message each.
  const messages = state.messages.length;
  await socket.onmessage({ data: JSON.stringify({ op: "relay_send", data: "Ag==" }) });
  assert.deepEqual(port.posted, [{ op: "relay_send", data: "Ag==" }]);
  assert.equal(state.messages.length, messages);
  assert.equal(socket.sent.length, before + 1);
  // The offscreen page is gone: the next one is a request again, which finds out and recovers.
  port.onDisconnect.emit();
  await socket.onmessage({ data: JSON.stringify({ op: "relay_send", data: "Aw==" }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.messages.length, messages + 1);
  // Closed: the context expires as usual again.
  await socket.onmessage({ data: JSON.stringify({ op: "relay_close" }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...state.timers.values()].map(t => t.ms).filter(ms => ms === 90000), [90000]);
});

test("a reset from Streamerz closes the TikTok frame, so the next relay gets a new one", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  const socket = await opened(t);
  state.reply = () => ({ ok: true });
  await socket.onmessage({ data: JSON.stringify({ id: 1, op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" }) });
  await socket.onmessage({ data: JSON.stringify({ op: "relay_close", reset: true }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.contexts.length, 0);
  await socket.onmessage({ data: JSON.stringify({ id: 2, op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" }) });
  assert.equal(state.creates, 2);
});

test("a TikTok frame closed under a relay tells Streamerz it ended", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  const socket = await opened(t);
  state.reply = () => ({ ok: true });
  await socket.onmessage({ data: JSON.stringify({ id: 1, op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" }) });
  await bridge.closeContext();
  assert.ok(socket.sent.some(m => JSON.parse(m).op === "relay_closed"));
});

test("a lost connection to Streamerz is tried again within seconds, a little later each time", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  await opened(t);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    state.sockets.at(-1).onclose();
    const [id, timer] = [...state.timers].find(([, t]) => t.ms < 90000);
    waits.push(timer.ms);
    state.timers.delete(id);
    timer.callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(waits, [1000, 2000, 5000, 10000, 30000, 30000]);
  // Once Streamerz answers, the next loss is retried quickly again.
  const socket = state.sockets.at(-1);
  socket.onopen();
  await socket.onmessage({ data: JSON.stringify({ id: 1, op: "session" }) });
  socket.onclose();
  assert.ok([...state.timers.values()].some(t => t.ms === 1000));
});

test("activity replaces the idle timer and expiry releases the hidden context", async () => {
  const { state, call } = worker();
  await call({ op: "page" });
  await call({ op: "page" });
  assert.equal(state.timers.size, 1);
  const timer = [...state.timers.values()][0];
  assert.equal(timer.ms, 90000);
  timer.callback();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.contexts.length, 0);
});

test("the idle timer waits for the requests that are running", async () => {
  const { state, call } = worker();
  await new Promise(resolve => setImmediate(resolve));
  await call({ op: "page" });
  const finish = [];
  state.reply = () => new Promise((resolve, reject) => finish.push({ resolve, reject }));
  const post = call({ op: "fetch", url: "https://webcast.tiktok.com/webcast/room/chat/", init: { method: "POST", body: "hi" } });
  const read = call({ op: "page" });
  await new Promise(resolve => setImmediate(resolve));
  // Whatever is still armed fires now.
  const expire = async () => {
    for (const [id, timer] of [...state.timers]) { state.timers.delete(id); timer.callback(); }
    await new Promise(resolve => setImmediate(resolve));
  };
  await expire();
  assert.equal(state.contexts.length, 1);

  finish[1].resolve({ params: {} });
  await read;
  await expire();
  assert.equal(state.contexts.length, 1, "the POST still runs");

  finish[0].resolve({ status: 200, body: "" });
  assert.equal((await post).status, 200);
  assert.deepEqual([...state.timers.values()].map(t => t.ms), [90000]);
  await expire();
  assert.equal(state.contexts.length, 0);
});

test("a read that fails twice still leaves its context to expire", async () => {
  const { state, call } = worker();
  await new Promise(resolve => setImmediate(resolve));
  await call({ op: "page" });
  state.reply = () => { throw new Error("no receiver"); };
  await assert.rejects(call({ op: "page" }), /no receiver/);
  assert.equal(state.contexts.length, 1);
  assert.deepEqual([...state.timers.values()].map(t => t.ms), [90000]);
});

test("ping timer runs only while connected and malformed WS messages are ignored", async () => {
  const t = worker();
  const { state, chrome, bridge } = t;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.intervals.size, 0, "no ping interval while disconnected");

  state.settings = { url: "ws://127.0.0.1:8090/streamerz/tiktok", token: "a".repeat(64) };
  await bridge.connect();
  const sock = state.sockets.at(-1);
  assert.equal(state.intervals.size, 0, "no ping interval before onopen");
  sock.onopen();
  assert.equal(state.intervals.size, 1);
  [...state.intervals.values()][0].callback();
  assert.equal(sock.sent.includes('{"op":"ping"}'), true);

  // Primitive or malformed JSON messages must not throw.
  await sock.onmessage({ data: "null" });
  await sock.onmessage({ data: "42" });
  await sock.onmessage({ data: "{bad" });

  sock.onclose();
  assert.equal(state.intervals.size, 0, "ping interval cleared on close");
});

test("re-pairing disconnects cleanly and closes active context", async () => {
  const t = worker();
  const { state, chrome, bridge, call } = t;
  await new Promise(resolve => setImmediate(resolve));
  state.settings = { url: "ws://127.0.0.1:8090/streamerz/tiktok", token: "a".repeat(64) };
  await bridge.connect();
  state.sockets[0].onopen();
  await call({ op: "page" });
  assert.equal(state.contexts.length, 1);
  assert.equal(state.intervals.size, 1);

  const newToken = "b".repeat(64);
  state.events.updated.emit(5, { url: "file:///tmp/tiktok-setup.html#url=" + encodeURIComponent("ws://127.0.0.1:8091/streamerz/tiktok") + "&token=" + newToken });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.sockets[0].closed, true);
  assert.equal(state.contexts.length, 0);
  assert.equal(state.intervals.size, 0);
});

test("failed offscreen creation cleans up session rules", async () => {
  const t = worker();
  const { state, chrome, bridge, call } = t;
  chrome.offscreen.createDocument = async () => { throw new Error("offscreen failed"); };
  await assert.rejects(call({ op: "page" }), /offscreen failed/);
  assert.deepEqual(structuredClone(state.rules.at(-1)), { removeRuleIds: [1, 2, 3, 4, 5, 6] });
});

