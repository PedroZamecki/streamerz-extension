// What the extension sends and accepts matches the published contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, opened, say, settle, settingsFor, popupPort, relayPort } from "./helpers/fakes.mjs";
import { schema, valid } from "./helpers/schema.mjs";
import { PROTOCOL, FEATURES } from "../src/tiktok/protocol.js";

const toDesktop = m => valid(m, schema.$defs.toDesktop);
const toExtension = m => valid(m, schema.$defs.toExtension);

test("every message the extension sends is in the contract", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, { op: "hello_ack", protocol: 2, minimum: 2, maximum: 2, features: ["telemetry"] });
  t.state.reply = m => m.request.op === "relay_open" ? { ok: true } : { params: { device_id: "42" } };
  await say(socket, { id: 1, op: "page" });
  await say(socket, { id: 2, op: "session" });
  await say(socket, { id: 3, op: "relay_open", url: "wss://webcast-ws.tiktok.com/x" });
  await say(socket, { id: 4, op: "moderation_handoff", channel: "creator", target: "live" });
  await say(socket, { id: 5, op: "unknown" });
  relayPort(t).onMessage.emit({ op: "relay_frame", data: "AA==" });
  await t.bridge.closeContext();
  await popupPort(t).ask({ type: "retryAccount", opId: 1 });
  const sent = socket.sent.map(JSON.parse);
  for (const op of ["hello", "ping", "relay_frame", "relay_closed", "session_changed"]) assert.ok(sent.some(m => m.op === op), op);
  for (const message of sent) assert.ok(toDesktop(message), JSON.stringify(message));
  assert.equal(sent[0].protocol, PROTOCOL);
  assert.deepEqual(sent[0].features, FEATURES);
});

test("the desktop's messages in the contract are understood, and malformed ones are not in it", () => {
  for (const message of [
    { op: "hello_ack", protocol: 2, minimum: 2, maximum: 2, features: ["telemetry"] },
    { op: "hello_refused", reason: "protocol", minimum: 3, maximum: 3 },
    { op: "pong", seq: 1 },
    { op: "desktop_state", room: { handle: "creator" }, queue: { depth: 1, limit: 20, state: "ready", nextSendAt: null }, moderation: { twitch: 1, youtube: 0 } },
    { id: 1, op: "page" },
    { op: "relay_send", data: "AQ==" },
    { op: "relay_close", reset: true },
  ]) assert.ok(toExtension(message), JSON.stringify(message));
  assert.ok(!toExtension({ op: "hello_refused", reason: "protocol", token: "x" }));
  assert.ok(!toDesktop({ op: "hello", token: "short", protocol: 2, version: "1.6.0", features: [] }));
});

test("a desktop without telemetry gets the same ping as before", async () => {
  const t = worker();
  const socket = await opened(t);
  await say(socket, { id: 1, op: "session" });
  [...t.state.intervals.values()][0].callback();
  assert.equal(socket.sent.at(-1), '{"op":"ping"}');
  assert.equal(t.state.intervals.size, 1);
  assert.equal([...t.state.intervals.values()][0].ms, 20000);
  await settle();
  assert.equal(t.bridge.state.snapshot().heartbeatMs, null);
  assert.equal(settingsFor(8090).url, socket.url);
});

test("only a desktop that asks gets browser diagnostics, and only known codes", async () => {
  const { project, DIAGNOSTICS } = await import("../src/tiktok/state.js");
  assert.deepEqual(DIAGNOSTICS, schema.$defs.diagnostic.properties.code.enum);
  for (const code of DIAGNOSTICS) {
    const event = project({ diagnostic: code, handle: "creator", error: "secret" });
    assert.deepEqual(event, { op: "diagnostic", code });
    assert.ok(toDesktop(event));
  }
  assert.equal(project({ diagnostic: "secret" }), null);
  assert.ok(!toDesktop({ op: "diagnostic", code: "page.closed", token: "secret" }));
  for (const enabled of [false, true]) {
    const t = worker();
    const socket = await opened(t);
    await say(socket, { op: "hello_ack", features: enabled ? ["telemetry", "diagnostics"] : ["telemetry"] });
    t.state.reply = () => ({ error: "secret", code: "request_failed" });
    const fetch = { op: "fetch", url: "https://webcast.tiktok.com/webcast/room/chat/?private", init: { method: "POST", body: "secret" } };
    await say(socket, { id: 1, ...fetch, key: "private" });
    await say(socket, { id: 2, ...fetch, key: "private" });
    await say(socket, { id: 3, ...fetch, key: "another" });
    const reports = socket.sent.map(JSON.parse).filter(m => m.op === "diagnostic");
    assert.deepEqual(reports.map(m => m.code), enabled ? [
      "page.opening", "account.loadFailed", "page.failed", "send.recalled", "page.failed", "page.replacing", "page.closed",
    ] : []);
    assert.ok(reports.every(toDesktop));
    assert.equal(t.state.messages.length, 2);
    socket.onclose();
    const old = await opened(t);
    await say(old, { id: 1, op: "page" });
    assert.ok(!old.sent.map(JSON.parse).some(m => m.op === "diagnostic"));
  }
});
