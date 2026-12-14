import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as model from "../src/popup/model.js";
import { project, validPort } from "../src/tiktok/state.js";

const base = project({ connection: "connected", pairing: "paired", host: "127.0.0.1", port: 8080, accountState: "ready" });
const snapshot = patch => ({ ...base, ...patch });
const catalog = JSON.parse(readFileSync(new URL("../_locales/en/messages.json", import.meta.url), "utf8"));
const say = text => catalog[text.key].message.replace(/\$P(\d)\$/g, (_, i) => text.args[i - 1]);

test("header has the four connection states, plus checking and unavailable", () => {
  assert.equal(say(model.header(null).text), "Checking status");
  assert.equal(say(model.header(base, { lost: true }).text), "Status unavailable");
  const words = { connected: "Connected", connecting: "Connecting", disconnected: "Disconnected", mismatch: "Version Mismatch" };
  for (const [connection, expected] of Object.entries(words)) {
    const view = model.header(snapshot({ connection }));
    assert.equal(say(view.text), expected);
    assert.equal(view.state, connection);
    assert.ok(view.icon);
  }
});

test("account has the four states, and never infers a logout", () => {
  const ready = model.account(snapshot({ handle: "me", roomHandle: "host" }));
  assert.deepEqual([say(ready.text), say(ready.handle), say(ready.room)], ["Ready", "Account @me", "Room @host"]);
  assert.equal(say(model.account(snapshot({ roomHandle: "" })).room), "No active room");
  assert.equal(say(model.account(snapshot({ roomHandle: null })).room), "Room not reported");
  const login = model.account(snapshot({ accountState: "loginRequired", handle: "stale" }));
  assert.deepEqual([say(login.text), login.handle, login.showLogin, login.showRetry], ["Login Needed", null, true, false]);
  const loading = model.account(snapshot({ accountState: "loading" }));
  assert.deepEqual([say(loading.text), loading.icon, loading.showLogin, loading.showRetry], ["Offscreen Loading", "loader-circle", false, false]);
  const failed = model.account(snapshot({ accountState: "notActive", accountReason: "loadFailed" }));
  assert.deepEqual([say(failed.text), say(failed.reason), failed.showRetry, failed.showLogin], ["Not Active", "TikTok did not load.", true, false]);
  assert.equal(model.account(snapshot({ accountState: "notActive", connection: "disconnected" })).showRetry, false);
});

test("a gone worker is unavailable, not still checking", () => {
  assert.equal(say(model.account(null).text), "Checking status");
  assert.equal(say(model.account(null, { lost: true }).text), "Status unavailable");
});

test("a version mismatch says which side to update", () => {
  const view = patch => model.desktop(snapshot({ connection: "mismatch", ...patch })).mismatch;
  assert.equal(say(view({ updateSide: "streamerz", protocolRange: { minimum: 1, maximum: 1 } }).update), "Update Streamerz");
  assert.equal(say(view({ updateSide: "extension", protocolRange: { minimum: 3, maximum: 4 } }).update), "Update the extension");
  assert.equal(say(view({ updateSide: "extension", protocolRange: { minimum: 3, maximum: 4 } }).range), "The extension speaks protocol 2. Streamerz supports 3 to 4.");
  assert.match(say(view({}).update), /Check the versions/);
  assert.equal(model.desktop(base).mismatch, null);
});

test("desktop card: endpoint, heartbeat, pairing and recovery", () => {
  const view = model.desktop(snapshot({ port: 8090, heartbeatMs: 12 }));
  assert.equal(view.endpoint, "127.0.0.1:8090");
  assert.equal(view.endpointUrl, "ws://127.0.0.1:8090/streamerz/tiktok");
  assert.equal(say(view.heartbeat), "12 ms");
  assert.equal(say(model.desktop(base).heartbeat), "Unavailable");
  assert.equal(say(model.desktop(snapshot({ heartbeatMs: 3, heartbeatStale: true })).heartbeat), "3 ms, outdated");
  const unpaired = model.desktop(snapshot({ connection: "disconnected", pairing: "notPaired" }));
  assert.equal(unpaired.canReconnect, false);
  assert.match(say(unpaired.guidance), /Accounts > TikTok > Browser account/);
  const offline = model.desktop(snapshot({ connection: "disconnected", pairing: "saved" }));
  assert.deepEqual([offline.canReconnect, say(offline.guidance)], [true, "Check pairing in Streamerz"]);
  assert.equal(model.desktop(snapshot({ connection: "connecting" })).canReconnect, false);
  assert.match(say(model.desktop(snapshot({ pendingPort: 9000 })).guidance), /port 9000/);
});

test("only one next action is primary: pairing, then reconnect, then TikTok", () => {
  assert.equal(model.primaryAction(snapshot({ pairing: "notPaired", connection: "disconnected" })), "repair");
  assert.equal(model.primaryAction(snapshot({ pairing: "refused", connection: "disconnected" })), "repair");
  assert.equal(model.primaryAction(snapshot({ pairing: "saved", connection: "disconnected" })), "reconnect");
  assert.equal(model.primaryAction(base), "openLive");
});

test("queue shows a meter only with a real bound", () => {
  assert.equal(model.capacity(base), null);
  const bounded = model.capacity(snapshot({ capacity: { depth: 2, limit: 10, state: "paced", nextSendAt: null } }));
  assert.deepEqual([say(bounded.line), bounded.meter, say(bounded.state)], ["Queue 2 of 10", { value: 2, max: 10 }, "Waiting"]);
  const depth = model.capacity(snapshot({ capacity: { depth: 2, limit: null, state: "limited", nextSendAt: null } }));
  assert.deepEqual([say(depth.line), depth.meter, say(depth.state)], ["Queue 2", null, "Rate limited"]);
});

test("moderation is omitted, read-only or a switch, and never counts a failed read as zero", () => {
  assert.equal(model.moderation(base), null);
  const readonly = model.moderation(snapshot({ moderation: { mode: "readonly", twitch: 1, youtube: 0, available: true } }));
  assert.deepEqual([readonly.controller, say(readonly.hint), say(readonly.twitch)], [false, "Manage in Streamerz", "Twitch 1"]);
  const module = patch => model.moderation(snapshot({ moderation: { mode: "controller", enabled: true, available: true, twitch: 0, youtube: 0, connecting: 0, tab: "eligible", ...patch } }));
  assert.deepEqual([module({}).attach, module({}).detach], [true, false]);
  assert.deepEqual([module({ tab: "attached" }).attach, module({ tab: "attached" }).detach], [false, true]);
  assert.match(say(module({ tab: "unsupported" }).hint), /YouTube live chat popout/);
  assert.deepEqual([module({ enabled: false }).attach, module({ enabled: false }).detach], [false, false]);
  assert.equal(say(module({ available: false }).youtube), "YouTube unavailable");
});

test("ports are whole numbers from 1 to 65535", () => {
  for (const [input, expected] of [["1", 1], [" 8090 ", 8090], ["65535", 65535], [8080, 8080]]) assert.equal(validPort(input), expected);
  for (const input of ["0", "65536", "99999", "-1", "80.5", "0x50", "8e3", "", " ", "12 3", null, undefined, NaN, 1.5]) {
    assert.equal(validPort(input), null, String(input));
  }
});
