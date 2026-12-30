// The connection recovers by itself: the TikTok page stays, and nothing is sent twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, opened, say, settle, cookieSettles } from "./helpers/fakes.mjs";

const ack = { op: "hello_ack", protocol: 2, minimum: 2, maximum: 2, features: ["telemetry"] };
const CHAT = { op: "fetch", url: "https://webcast.tiktok.com/webcast/room/chat/", init: { method: "POST", body: "hi" } };
const ACCOUNT = { op: "fetch", url: "https://www.tiktok.com/passport/web/account/info/?aid=1988" };
const signedIn = () => ({ status: 200, body: JSON.stringify({ data: { username: "creator" } }) });
const sent = socket => socket.sent.map(text => JSON.parse(text));
const answered = (socket, id) => sent(socket).find(m => m.id === id);
const renewed = t => {
  const cookie = { name: "sessionid", domain: ".tiktok.com" };
  t.state.events.cookie.emit({ cookie, removed: true, cause: "overwrite" });
  t.state.events.cookie.emit({ cookie, removed: false, cause: "explicit" });
};
const digested = () => new Promise(resolve => setTimeout(resolve, 20));

async function ready(options) {
  const t = worker(options);
  const socket = await opened(t);
  await say(socket, ack);
  await say(socket, { id: 1, op: "page" });
  t.state.reply = signedIn;
  await say(socket, { id: 2, ...ACCOUNT });
  await digested();
  return { t, socket };
}

test("TikTok renewing its login cookie with the same value changes nothing", async () => {
  const { t, socket } = await ready();
  renewed(t);
  await cookieSettles(t);
  assert.equal(t.state.closes, 0);
  assert.equal(t.bridge.state.raw.accountState, "ready");
  assert.ok(!sent(socket).some(m => m.op === "session_changed"));
});

test("another login still starts over", async () => {
  const { t, socket } = await ready();
  t.state.cookies = [{ name: "sessionid", value: "someone else" }];
  renewed(t);
  await cookieSettles(t);
  assert.equal(t.state.closes, 1);
  assert.equal(sent(socket).filter(m => m.op === "session_changed").length, 1);
});

test("a lost connection keeps the TikTok page and resumes it", async () => {
  const { t, socket } = await ready();
  const page = answered(socket, 1).page;
  assert.match(page, /^[0-9a-f-]{36}$/);
  socket.onclose();
  await settle();
  assert.equal(t.state.contexts.length, 1);
  assert.equal(t.bridge.state.raw.handle, "creator");
  const next = await opened(t);
  assert.equal(sent(next)[0].resume, page);
  await say(next, { id: 1, op: "page" });
  assert.equal(t.state.creates, 1);
});

test("a TikTok page nobody comes back for is closed after a minute", async () => {
  const { t, socket } = await ready();
  socket.onclose();
  await settle();
  const grace = [...t.state.timers.values()].find(timer => timer.ms === 60000);
  grace.callback();
  await settle();
  assert.equal(t.state.contexts.length, 0);
  assert.equal(t.bridge.state.raw.accountState, "notActive");
  assert.equal(sent(await opened(t))[0].resume, undefined);
});

test("a relayed live ends with the connection, its page stays", async () => {
  const { t, socket } = await ready();
  t.state.reply = () => ({ ok: true });
  await say(socket, { id: 3, op: "relay_open", url: "wss://webcast.tiktok.com/x" });
  socket.onclose();
  await settle();
  assert.equal(t.state.messages.at(-1).request.op, "relay_close");
  assert.equal(t.state.contexts.length, 1);
});

test("a keyed message runs once, and asking again gets its answer", async () => {
  const { t, socket } = await ready();
  let finish;
  t.state.reply = () => new Promise(resolve => { finish = resolve; });
  const before = t.state.messages.length;
  const first = say(socket, { id: 3, ...CHAT, key: "m1" });
  await digested();
  socket.onclose();
  const next = await opened(t);
  const again = say(next, { id: 1, ...CHAT, key: "m1" });
  await settle();
  finish({ status: 200, body: "{\"status_code\":0}" });
  await Promise.all([first, again]);
  assert.equal(t.state.messages.length, before + 1);
  assert.equal(answered(next, 1).status, 200);
  assert.ok(!t.state.messages.at(-1).request.key, "the key is between Streamerz and the extension");
  await say(next, { id: 2, ...CHAT, key: "m1" });
  assert.equal(answered(next, 2).status, 200);
  assert.equal(t.state.messages.length, before + 1);
});

test("a message sent just before the browser stopped the worker is not sent again", async () => {
  const { t, socket } = await ready();
  t.state.reply = () => new Promise(() => {});
  say(socket, { id: 3, ...CHAT, key: "m1" });
  await digested();
  const later = worker({ memory: t.state.session, contexts: t.state.contexts });
  const again = await opened(later);
  await say(again, { id: 1, ...CHAT, key: "m1" });
  assert.equal(answered(again, 1).code, "unknown");
  assert.equal(later.state.messages.length, 0);
});

test("a message that never left says so and can be sent again", async () => {
  const { t, socket } = await ready();
  t.state.reply = () => ({ error: "TikTok didn't load.", code: "not_sent" });
  await say(socket, { id: 3, ...CHAT, key: "m1" });
  assert.equal(answered(socket, 3).code, "not_sent");
  t.state.reply = () => ({ status: 200, body: "{}" });
  await say(socket, { id: 4, ...CHAT, key: "m1" });
  assert.equal(answered(socket, 4).status, 200);
});

test("one failed request keeps the page, a second in a row replaces it", async () => {
  const { t, socket } = await ready();
  t.state.reply = () => ({ error: "Failed to fetch", code: "request_failed" });
  await say(socket, { id: 3, op: "search", query: "x" });
  assert.equal(t.state.contexts.length, 1);
  await say(socket, { id: 4, op: "search", query: "x" });
  assert.equal(t.state.contexts.length, 0);
});

// Streamerz reads the page's details again after each failure: that alone never proved the page works.
test("a page that fails every message is replaced, though it still says which device it is", async () => {
  const { t, socket } = await ready();
  t.state.reply = m => m.request.op === "page" ? { params: { device_id: "42" } } : { error: "Failed to fetch", code: "request_failed" };
  await say(socket, { id: 3, ...CHAT, key: "m1" });
  await say(socket, { id: 4, op: "page" });
  assert.equal(t.state.contexts.length, 1);
  await say(socket, { id: 5, ...CHAT, key: "m2" });
  assert.equal(t.state.contexts.length, 0);
});

test("two missed heartbeats reconnect", async () => {
  const { t, socket } = await ready();
  const beat = [...t.state.intervals.values()].at(-1).callback;
  beat();
  assert.ok(!socket.closed);
  beat();
  await settle();
  assert.ok(socket.closed);
  assert.equal(t.bridge.state.raw.connection, "disconnected");
  assert.ok([...t.state.timers.values()].some(timer => timer.ms === 1000));
});

test("the answers kept are the last eight", async () => {
  const { t, socket } = await ready();
  t.state.reply = () => ({ status: 200, body: "{}" });
  for (let i = 0; i < 12; i++) await say(socket, { id: 10 + i, ...CHAT, key: "m" + i });
  assert.deepEqual(t.state.session.answers.map(([key]) => key), ["m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11"]);
});

test("a restarted browser has another ledger, so nothing is asked again of it", async () => {
  const { t, socket } = await ready();
  const { ledger } = sent(socket)[0];
  assert.match(ledger, /^[0-9a-f-]{36}$/);
  const sameRun = await opened(worker({ memory: t.state.session, contexts: t.state.contexts }));
  assert.equal(sent(sameRun)[0].ledger, ledger, "the worker restarted, the browser did not");
  const restarted = await opened(worker());
  assert.notEqual(sent(restarted)[0].ledger, ledger);
});

test("a message is not sent once the login is another", async () => {
  const { t, socket } = await ready();
  const before = t.state.messages.length;
  // The cookie is already another one, and its change hasn't settled yet.
  t.state.cookies = [{ name: "sessionid", value: "someone else" }];
  await say(socket, { id: 3, ...CHAT, key: "m1" });
  await digested();
  assert.equal(answered(socket, 3).code, "not_sent");
  assert.equal(t.state.messages.length, before);
  assert.equal(sent(socket).filter(m => m.op === "session_changed").length, 1);
});

test("TikTok turned off in Streamerz closes the page and stops trying", async () => {
  const { t, socket } = await ready();
  await say(socket, { op: "hello_refused", reason: "disabled" });
  socket.onclose?.();
  await digested();
  assert.equal(t.state.contexts.length, 0);
  assert.ok(![...t.state.timers.values()].some(timer => timer.ms === 1000), "no quick retries");
  t.state.events.alarm.emit({ name: "streamerz" });
  await settle();
  assert.equal(t.bridge.state.raw.connection, "connecting", "the alarm still looks");
});

test("while Streamerz is closed the alarm and the retry timer never both try", async () => {
  const t = worker();
  await opened(t);
  const quick = () => [...t.state.timers.values()].filter(timer => [1000, 2000, 5000, 10000, 30000].includes(timer.ms)).length;
  for (let i = 0; i < 6; i++) {
    t.state.sockets.at(-1).onclose();
    assert.equal(quick(), 1, "a retry is waiting");
    const before = t.state.sockets.length;
    t.state.events.alarm.emit({ name: "streamerz" });
    await settle();
    assert.equal(t.state.sockets.length, before + 1);
    assert.equal(quick(), 0, "the alarm's attempt took its place");
  }
});

async function fire(t, ms) {
  const [id, timer] = [...t.state.timers].find(([, timer]) => timer.ms === ms);
  t.state.timers.delete(id);
  timer.callback();
  await settle();
}

for (const fault of ["opening", "waiting for hello", "error without close", "closing", "ping failed"]) {
  test("the bridge recovers after " + fault, async () => {
    const t = worker();
    const socket = await opened(t);
    if (fault === "error without close") socket.onerror();
    else if (fault === "ping failed" || fault === "closing") {
      await say(socket, ack);
      if (fault === "closing") socket.readyState = 2;
      else socket.send = () => { throw new Error("closed"); };
      [...t.state.intervals.values()][0].callback();
    } else {
      if (fault === "opening") socket.readyState = 0;
      await fire(t, 12000);
    }
    assert.ok(socket.closed);
    await fire(t, 1000);
    const next = t.state.sockets.at(-1);
    assert.notEqual(next, socket);
    next.onopen();
    await say(next, ack);
    await say(socket, ack);
    assert.equal(t.bridge.state.raw.connection, "connected");
    assert.equal(t.state.timers.size, 0);
    assert.equal(t.state.intervals.size, 1);
  });
}

test("a stalled settings read cannot replace the next connection", async () => {
  const t = worker();
  const socket = await opened(t);
  socket.onclose();
  let release;
  const get = t.chrome.storage.local.get;
  t.chrome.storage.local.get = () => new Promise(resolve => { release = resolve; });
  await fire(t, 1000);
  await fire(t, 12000);
  t.chrome.storage.local.get = get;
  await fire(t, 2000);
  const next = t.state.sockets.at(-1);
  next.onopen();
  await say(next, ack);
  release(t.state.settings);
  await settle();
  assert.equal(t.state.sockets.length, 2);
  assert.equal(t.bridge.state.raw.connection, "connected");
});
