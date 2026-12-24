import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, opened, cookieSettles, say, settle, settingsFor, popupPort, ID, POPUP_URL, plain } from "./helpers/fakes.mjs";

const ack = { op: "hello_ack", protocol: 2, minimum: 2, maximum: 2, features: ["telemetry"] };
const tick = t => [...t.state.intervals.values()][0].callback();
const now = t => t.bridge.state.snapshot();

test("an open socket is not a connection until the hello is accepted", async () => {
  const t = worker();
  const socket = await opened(t);
  assert.equal(now(t).connection, "connecting");
  await say(socket, ack);
  assert.equal(now(t).connection, "connected");
  assert.equal(now(t).pairing, "paired");
  assert.equal(now(t).port, 8090);
});

test("a legacy desktop is connected on its first request", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, { id: 1, op: "session" });
  assert.equal(now(t).connection, "connected");
});

test("heartbeat is the measured time of the matching pong, and goes stale on a miss", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  const first = JSON.parse(socket.sent.at(-1));
  assert.deepEqual(first, { op: "ping", seq: 1 });
  t.state.clock += 7;
  await say(socket, { op: "pong", seq: 99 });
  assert.equal(now(t).heartbeatMs, null);
  await say(socket, { op: "pong", seq: 1 });
  assert.equal(now(t).heartbeatMs, 7);
  tick(t);
  tick(t);
  assert.equal(now(t).heartbeatStale, true);
  assert.equal(now(t).events[0].code, "heartbeat.missed");
  t.state.clock += 3;
  await say(socket, { op: "pong", seq: 3 });
  assert.deepEqual([now(t).heartbeatMs, now(t).heartbeatStale], [3, false]);
  socket.onclose();
  assert.equal(now(t).heartbeatMs, null);
  assert.equal(t.state.intervals.size, 0);
});

test("a protocol refusal names the side to update and stops the retries", async () => {
  for (const [minimum, maximum, side] of [[3, 4, "extension"], [1, 1, "streamerz"]]) {
    const t = worker();
    const socket = await opened(t);
    await say(socket, { op: "hello_refused", reason: "protocol", minimum, maximum });
    assert.equal(socket.closed, true);
    socket.onclose();
    assert.equal(now(t).connection, "mismatch");
    assert.equal(now(t).updateSide, side);
    assert.deepEqual(now(t).protocolRange, { minimum, maximum });
    assert.equal([...t.state.timers.values()].some(timer => timer.ms === 1000), false);
    t.state.events.alarm.emit();
    await settle();
    assert.equal(t.state.sockets.length, 1, "the alarm does not retry a refused pair");
    await popupPort(t).ask({ type: "reconnect", opId: 1 });
    assert.equal(t.state.sockets.length, 2);
    assert.equal(now(t).connection, "connecting");
  }
});

test("an old attempt never replaces the current state", async () => {
  const t = worker();
  const old = await opened(t);
  await popupPort(t).ask({ type: "reconnect", opId: 1 });
  const current = t.state.sockets.at(-1);
  current.onopen();
  await say(current, ack);
  await say(old, { op: "hello_refused", reason: "protocol", minimum: 3, maximum: 3 });
  old.onopen();
  assert.equal(now(t).connection, "connected");
  assert.equal(t.state.intervals.size, 1);
});

test("a refused pairing is told apart, and a new pairing clears it", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, { op: "hello_refused", reason: "pairing" });
  socket.onclose();
  assert.equal(now(t).pairing, "refused");
  assert.equal(now(t).connection, "disconnected");
  t.state.events.updated.emit(1, { url: "file:///tmp/tiktok-setup.html#url=" + encodeURIComponent(settingsFor(8091).url) + "&token=" + "b".repeat(64) });
  await settle();
  assert.equal(now(t).pairing, "saved");
  assert.equal(now(t).port, 8091);
  assert.equal(t.state.sockets.at(-1).url, settingsFor(8091).url);
});

test("changing the port never sends the saved token to it", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  const popup = popupPort(t);
  for (const bad of ["0", "65536", "80a", "", "-1", "1e3", null, {}]) {
    assert.equal((await popup.ask({ type: "beginPairing", opId: 1, port: bad })).code, "invalidPort", String(bad));
  }
  assert.equal((await popup.ask({ type: "beginPairing", opId: 2, port: 9999 })).code, "ok");
  assert.equal(popup.snapshot().pendingPort, 9999);
  assert.equal(popup.snapshot().port, 8090);
  assert.equal(socket.closed, undefined, "the working connection stays");
  await popup.ask({ type: "reconnect", opId: 3 });
  assert.ok(t.state.sockets.every(s => s.url === settingsFor(8090).url));
  assert.equal(t.state.settings.url, settingsFor(8090).url);
  await popup.ask({ type: "cancelPairing", opId: 4 });
  assert.equal(popup.snapshot().pendingPort, null);
});

test("desktop state fills the room, the queue and read-only moderation counts", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  assert.deepEqual([now(t).roomHandle, now(t).capacity, now(t).moderation], [null, null, null]);
  await say(socket, { op: "desktop_state", room: { handle: "host.one" }, queue: { depth: 20, limit: 20, state: "full" }, moderation: { twitch: 1, youtube: 2 } });
  assert.equal(now(t).roomHandle, "host.one");
  assert.deepEqual(now(t).capacity, { depth: 20, limit: 20, state: "full", nextSendAt: null });
  assert.equal(now(t).moderation.mode, "readonly");
  assert.equal(now(t).events[0].code, "queue.full");
  await say(socket, { op: "desktop_state", room: null });
  assert.equal(now(t).roomHandle, "");
  assert.equal(now(t).capacity.depth, 20, "an absent field leaves what was known");
});

test("the account is ready only from the account answer, and signing out clears it", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  assert.equal(now(t).accountState, "notActive");
  let finish;
  t.state.reply = () => new Promise(resolve => { finish = resolve; });
  const page = say(socket, { id: 1, op: "page" });
  await settle();
  assert.equal(now(t).accountState, "loading");
  finish({ params: {} });
  await page;
  assert.equal(now(t).accountState, "loading", "a loaded page does not say who is signed in");
  t.state.reply = () => ({ status: 200, body: JSON.stringify({ data: { username: "creator" } }) });
  await say(socket, { id: 2, op: "fetch", url: "https://www.tiktok.com/passport/web/account/info/?aid=1988" });
  assert.deepEqual([now(t).accountState, now(t).handle], ["ready", "creator"]);
  // The idle expiry does not sign anyone out.
  await t.bridge.closeContext();
  assert.equal(now(t).accountState, "ready");
  t.state.cookies = [];
  t.state.events.cookie.emit({ cookie: { name: "sessionid", domain: ".tiktok.com" }, removed: true, cause: "explicit" });
  await cookieSettles(t);
  assert.deepEqual([now(t).accountState, now(t).handle], ["loginRequired", null]);
});

test("no session and a failed load are different states", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  t.state.reply = () => ({ error: "TikTok's page didn't finish loading" });
  await say(socket, { id: 1, op: "page" });
  assert.deepEqual([now(t).accountState, now(t).accountReason], ["notActive", "loadFailed"]);
  t.state.cookies = [];
  await say(socket, { id: 2, op: "page" });
  assert.equal(now(t).accountState, "loginRequired");
});

test("a page that stops loading ends Ready, a single refused request does not", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  t.state.reply = () => ({ status: 200, body: JSON.stringify({ data: { username: "creator" } }) });
  await say(socket, { id: 1, op: "fetch", url: "https://www.tiktok.com/passport/web/account/info/" });
  t.state.reply = () => ({ error: "TikTok didn't answer. Try again." });
  await say(socket, { id: 2, op: "search", query: "x" });
  assert.equal(now(t).accountState, "ready");
  await say(socket, { id: 3, op: "page" });
  assert.deepEqual([now(t).accountState, now(t).accountReason, now(t).handle], ["notActive", "loadFailed", null]);
});

test("opening the popup reads state only", async () => {
  const t = worker();
  await settle();
  const popup = popupPort(t);
  popup.onDisconnect.emit();
  popupPort(t);
  await settle();
  assert.equal(popup.snapshot().pairing, "notPaired");
  assert.equal(t.state.creates, 0);
  assert.equal(t.state.sockets.length, 0);
  assert.equal(t.state.tabs.length, 0);
  assert.equal(t.state.timers.size + t.state.intervals.size, 0);
});

test("only the packaged popup page may use the port", async () => {
  const t = worker();
  await settle();
  for (const sender of [
    { id: "other", url: POPUP_URL },
    { id: ID, url: "https://www.tiktok.com/" },
    { id: ID, url: POPUP_URL + "?x" },
    undefined,
  ]) {
    const port = popupPort(t, sender ?? null);
    assert.equal(port.disconnected, true);
    assert.equal(port.onMessage.listeners.length, 0);
    assert.equal(port.posted.length, 0);
  }
  const other = popupPort(t);
  assert.equal(await other.ask({ type: "__proto__" }), undefined);
  assert.equal(await other.ask({ type: "toString" }), undefined);
  assert.equal((await other.ask({ type: "moderationEnable", opId: 1, enable: true })).code, "unavailable");
});

test("open LIVE reuses the exact page and builds it from a validated handle only", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, ack);
  const popup = popupPort(t);
  await popup.ask({ type: "openLive", opId: 1, url: "https://evil.example" });
  assert.deepEqual(t.state.tabs.map(tab => tab.url), ["https://www.tiktok.com/live"]);
  await say(socket, { op: "desktop_state", room: { handle: "../../evil" } });
  await popup.ask({ type: "openLive", opId: 2 });
  assert.equal(t.state.tabs.length, 1);
  await say(socket, { op: "desktop_state", room: { handle: "host" } });
  await popup.ask({ type: "openLive", opId: 3 });
  await popup.ask({ type: "openLive", opId: 4 });
  assert.deepEqual(t.state.tabs.map(tab => tab.url), ["https://www.tiktok.com/live", "https://www.tiktok.com/@host/live"]);
  await popup.ask({ type: "login", opId: 5 });
  assert.equal(t.state.tabs.at(-1).url, "https://www.tiktok.com/login");
});

test("retry asks Streamerz to read the account again, and needs the connection", async () => {
  const t = worker();
  await settle();
  const popup = popupPort(t);
  assert.equal((await popup.ask({ type: "retryAccount", opId: 1 })).code, "notConnected");
  assert.equal((await popup.ask({ type: "reconnect", opId: 2 })).code, "notPaired");
  const socket = await opened(t);
  await say(socket, ack);
  assert.equal((await popup.ask({ type: "retryAccount", opId: 3 })).code, "ok");
  assert.equal(socket.sent.at(-1), '{"op":"session_changed"}');
  assert.equal(popup.snapshot().accountState, "loading");
  assert.deepEqual(plain(popup.posted.at(-1)), { type: "result", action: "retryAccount", opId: 3, ok: true, code: "ok" });
});
