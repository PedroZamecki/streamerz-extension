import { test } from "node:test";
import assert from "node:assert/strict";
import { createRing, createState, project, EVENT_CODES, RING_SIZE } from "../src/tiktok/state.js";
import { report } from "../src/popup/model.js";
import { worker, opened, say, settle, popupPort } from "./helpers/fakes.mjs";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
const TOKEN = "f".repeat(64);
const SECRETS = [JWT, TOKEN, "sessionid=9c1f0a7d2b3e4c5d6e7f8a9b0c1d2e3f", "Cookie: sid_tt=abc123", "Bearer sk-live-123456",
  "secret_handle_name", "https://private.example/path?access=1", "file:///home/someone/tiktok-setup.html#token=" + TOKEN,
  "Error: boom\n    at handle (bridge.js:12:3)", "hidden message text"];

const leaks = text => SECRETS.filter(secret => text.includes(secret) || text.includes(secret.slice(0, 24)));

test("the ring keeps the newest five, collapsing repeats into a count", () => {
  let at = 0;
  const ring = createRing(() => ++at);
  ring.record("desktop.connected");
  ring.record("desktop.connected");
  ring.record("desktop.connected");
  assert.deepEqual(ring.entries(), [{ code: "desktop.connected", component: "desktop", at: 3, count: 3 }]);
  for (const code of ["pairing.saved", "pairing.refused", "account.ready", "queue.full", "moderation.detached", "queue.limited"]) ring.record(code);
  assert.equal(ring.entries().length, RING_SIZE);
  assert.deepEqual(ring.entries().map(e => e.code), ["queue.limited", "moderation.detached", "queue.full", "account.ready", "pairing.refused"]);
});

test("anything that is not a known code becomes unknown", () => {
  const ring = createRing(() => 1);
  for (const secret of SECRETS) ring.record(secret);
  ring.record({ code: JWT });
  assert.deepEqual(ring.entries(), [{ code: "unknown", component: "unknown", at: 1, count: SECRETS.length + 1 }]);
  assert.ok(EVENT_CODES.includes("unknown"));
});

test("the projection drops every free-form value and unknown field", () => {
  for (const secret of SECRETS) {
    const out = JSON.stringify(project({
      revision: secret, connection: secret, pairing: secret, host: secret, port: secret, pendingPort: secret,
      protocolRange: { minimum: secret, maximum: secret }, updateSide: secret, heartbeatMs: secret,
      accountState: secret, accountReason: secret, handle: secret === "secret_handle_name" ? JWT : secret, roomHandle: secret === "secret_handle_name" ? TOKEN : secret,
      capacity: { depth: secret, limit: secret, state: secret, nextSendAt: secret, message: secret },
      moderation: { mode: "controller", twitch: secret, youtube: secret, tab: secret, title: secret },
      events: [{ code: secret, component: secret, at: secret, count: secret, detail: secret }],
      token: secret, cookie: secret, url: secret, error: secret,
    }));
    assert.deepEqual(leaks(out), [], secret);
  }
});

test("the copied report has no handle, room, address or free text", () => {
  const snapshot = project({ connection: "connected", pairing: "paired", host: "127.0.0.1", port: 8090, heartbeatMs: 5,
    accountState: "ready", handle: "secret_handle_name", roomHandle: "secret_handle_name",
    events: [{ code: "account.ready", at: 1797250000000, count: 2 }] });
  const text = report({ ...snapshot, token: TOKEN, cookie: SECRETS[2] }, "1.6.0");
  assert.deepEqual(leaks(text), []);
  assert.doesNotMatch(text, /ws:|127\.0\.0\.1|@/);
  assert.match(text, /^version: 1\.6\.0$/m);
  assert.match(text, /^protocol: 2$/m);
  assert.match(text, /^port: 8090$/m);
  assert.match(text, /^heartbeatMs: 5$/m);
  assert.match(text, /^2026-12-\d\dT\d\d:\d\d:\d\d\.\d{3}Z account\.ready x2$/m);
  assert.match(report(snapshot, JWT), /^version: unknown$/m);
  assert.match(report(null, "1.6.0"), /^connection: unknown$/m);
});

test("secrets in every source the worker reads stay out of the popup and the report", async () => {
  const t = worker();
  const socket = await opened(t);
  const popup = popupPort(t);
  t.state.cookies.push({ name: "sid_tt", value: JWT });
  await say(socket, { op: "hello_ack", protocol: 2, minimum: 2, maximum: 2, features: ["telemetry", JWT] });
  await say(socket, { op: "desktop_state", room: { handle: JWT }, queue: { depth: 1, state: TOKEN, note: JWT }, moderation: { twitch: JWT, youtube: TOKEN } });
  for (const [i, secret] of SECRETS.entries()) {
    t.state.reply = () => ({ error: secret, code: secret });
    await say(socket, { id: 10 + i * 3, op: "page" });
    t.state.reply = () => { throw new Error(secret); };
    await say(socket, { id: 11 + i * 3, op: "search", query: secret });
    t.state.reply = () => ({ status: 200, body: JSON.stringify({ data: { username: secret === "secret_handle_name" ? JWT : secret } }) });
    await say(socket, { id: 12 + i * 3, op: "fetch", url: "https://www.tiktok.com/passport/web/account/info/?x=" + encodeURIComponent(secret) });
    await say(socket, { op: "hello_refused", reason: secret });
  }
  await settle();
  const shown = JSON.stringify(popup.posted);
  assert.deepEqual(leaks(shown), []);
  assert.deepEqual(leaks(report(popup.snapshot(), "1.6.0")), []);
  assert.ok(popup.snapshot().events.length <= RING_SIZE);
});

test("nothing is computed for the popup while none is open", () => {
  const state = createState({ now: () => 1 });
  let calls = 0;
  const off = state.subscribe(() => calls++);
  state.update({ port: 8090 });
  state.update({ port: 8090 });
  assert.equal(calls, 2, "the first snapshot and one change");
  off();
  state.update({ port: 1 });
  assert.equal(calls, 2);
});
