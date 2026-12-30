// The classic scripts that run in TikTok's page and in the offscreen document.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { RELAY_PORT } from "../src/tiktok/protocol.js";
import { event, plain } from "./helpers/fakes.mjs";

function frame({ pathname, hash = "", search = "", storage = new Map(), referrer = "", ancestorOrigins }) {
  const messages = [], replaced = [];
  const parent = { postMessage(m, origin) { messages.push({ m, origin }); } };
  const sessionStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const history = { state: null, replaceState(_, __, url) { replaced.push(url); } };
  vm.runInNewContext(readFileSync(new URL("../src/tiktok/frame.js", import.meta.url), "utf8"), {
    window: { parent, addEventListener() {}, fetch() {} }, parent, location: { pathname, hash, search, ancestorOrigins }, document: { referrer },
    sessionStorage, history, URL, URLSearchParams, performance: { setResourceTimingBufferSize() {}, getEntriesByType: () => [] },
    setTimeout() {}, Function,
  });
  return { messages, replaced, storage };
}

test("login redirects report sign-in immediately, without an idle loading loop", () => {
  const { messages } = frame({ pathname: "/login" });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].origin, "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc");
  assert.equal(messages[0].m.ready, true);
  assert.match(messages[0].m.error, /Log in/);
});

test("Firefox's frame answers its own moz-extension page after TikTok's login redirect", () => {
  // Firefox sends no referrer from an extension: the background page names itself in the address.
  const parent = "moz-extension://9f64fc19-5a5d-4538-8b47-4acd59127c5a";
  const first = frame({ pathname: "/live/history/center", hash: "#streamerz-parent=" + encodeURIComponent(parent) });
  // The address loses it before TikTok's scripts run, so TikTok never sees it.
  assert.deepEqual(first.replaced, ["/live/history/center"]);
  const login = frame({ pathname: "/login", referrer: "https://www.tiktok.com/live/history/center", storage: first.storage });
  assert.equal(login.messages[0].origin, parent);
  // Only an extension's origin is ever taken.
  const forged = frame({ pathname: "/login", hash: "#streamerz-parent=https%3A%2F%2Fevil.example" });
  assert.equal(forged.messages[0].origin, "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc");
});


test("the frame answers a store's copy of the extension, whose id is not the local one", () => {
  // Chromium's referrer is empty in the hidden page: the answer went to the local id, and TikTok never loaded.
  const store = "chrome-extension://anckdakmhognoancpeefjlgicihplcjc";
  const first = frame({ pathname: "/live/history/center", ancestorOrigins: [store] });
  assert.equal(first.storage.get("streamerz-parent"), store);
  const login = frame({ pathname: "/login", referrer: "https://www.tiktok.com/live/history/center", ancestorOrigins: [store] });
  assert.equal(login.messages[0].origin, store);
  // Only an extension's origin is ever taken.
  const forged = frame({ pathname: "/login", ancestorOrigins: ["https://evil.example"] });
  assert.equal(forged.messages[0].origin, "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc");
});

test("offscreen.js ignores null runtime messages", () => {
  let onMsg;
  const frameEl = { contentWindow: null };
  const ctx = vm.createContext({
    document: { createElement: () => frameEl, body: { append() {} } },
    window: { addEventListener() {} },
    chrome: { runtime: { id: "ext", onMessage: { addListener(f) { onMsg = f; } } } },
    setTimeout, clearTimeout,
  });
  vm.runInContext(readFileSync(new URL("../src/tiktok/offscreen.js", import.meta.url), "utf8"), ctx);
  assert.equal(onMsg(null, { id: "ext" }, () => {}), undefined);
});

test("offscreen.js keeps one port for the relayed live, and opens another when the worker stopped", () => {
  const origin = "https://www.tiktok.com", posted = [], ports = [];
  const frameEl = { contentWindow: { postMessage: (m, target) => posted.push({ m, target }) } };
  let onWindow;
  const ctx = vm.createContext({
    document: { createElement: () => frameEl, body: { append() {} } },
    window: { addEventListener(_, f) { onWindow = f; } },
    chrome: { runtime: { id: "ext", onMessage: { addListener() {} }, connect({ name }) {
      const port = { name, sent: [], onMessage: event(), onDisconnect: event(), postMessage(m) { this.sent.push(m); } };
      ports.push(port);
      return port;
    } } },
    setTimeout, clearTimeout,
  });
  vm.runInContext(readFileSync(new URL("../src/tiktok/offscreen.js", import.meta.url), "utf8"), ctx);
  const push = (data, from = origin) => onWindow({ source: frameEl.contentWindow, origin: from, data: { streamerz: true, push: { op: "relay_frame", data } } });
  push("AA==", "https://evil.example");
  assert.equal(ports.length, 0);
  push("AA==");
  push("AQ==");
  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, RELAY_PORT);
  assert.deepEqual(ports[0].sent.map(m => m.data), ["AA==", "AQ=="]);
  // What comes back on it goes to TikTok's frame, with no id: no answer.
  ports[0].onMessage.emit({ op: "relay_send", data: "Ag==" });
  assert.deepEqual(plain(posted), [{ m: { streamerz: true, request: { op: "relay_send", data: "Ag==" } }, target: origin }]);
  ports[0].onDisconnect.emit();
  push("Aw==");
  assert.deepEqual(ports[1].sent.map(m => m.data), ["Aw=="]);
  // Or it stopped and hasn't said so yet.
  ports[1].postMessage = () => { throw new Error("Attempting to use a disconnected port object"); };
  push("BA==");
  assert.deepEqual(ports[2].sent.map(m => m.data), ["BA=="]);
});

test("frame.js survives malformed rehydration JSON on search and rejects non-extension origins", async () => {
  const messages = [];
  const listeners = [];
  const fetched = [];
  const parent = { postMessage(m, origin) { messages.push({ m, origin }); } };
  const windowObj = {
    parent,
    byted_acrawler: {},
    addEventListener(type, fn) { if (type === "message") listeners.push(fn); },
    fetch: async url => { fetched.push(url); return { status: 200, text: async () => '{"status_code":0}' }; },
  };
  vm.runInNewContext(readFileSync(new URL("../src/tiktok/frame.js", import.meta.url), "utf8"), {
    window: windowObj,
    fetch: windowObj.fetch,
    parent,
    location: { pathname: "/live/history/center", hash: "", search: "" },
    document: {
      referrer: "",
      cookie: "",
      getElementById: () => ({ textContent: "{corrupt json" }),
    },
    sessionStorage: { getItem: () => null, setItem() {} },
    history: { state: null, replaceState() {} },
    URL, URLSearchParams,
    performance: {
      setResourceTimingBufferSize() {},
      getEntriesByType: () => [{ name: "https://webcast.tiktok.com/webcast/room/?device_id=42&aid=1988" }],
      now: () => 0,
    },
    setTimeout() {}, Function,
  });

  // Forged origin with chrome-extension:// prefix but invalid characters must be rejected.
  await listeners[0]({ source: parent, origin: "chrome-extension://bad.origin/evil", data: { streamerz: true, id: 1, request: { op: "page" } } });
  assert.equal(messages.some(m => m.m.id === 1), false);

  // Search succeeds even when rehydration JSON is malformed.
  await listeners[0]({
    source: parent,
    origin: "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc",
    data: { streamerz: true, id: 2, request: { op: "search", query: "creator" } },
  });
  const reply = messages.find(m => m.m.id === 2);
  assert.equal(reply.m.result.status, 200);
  assert.match(fetched[0], /keyword=creator/);
});

test("frame.js says how a request went, and never what was asked or answered", async () => {
  const messages = [], listeners = [];
  const parent = { postMessage(m) { messages.push(plain(m)); } };
  let clock = 3480000, answer;
  const fetch = async () => { clock += 212; return answer(); };
  vm.runInNewContext(readFileSync(new URL("../src/tiktok/frame.js", import.meta.url), "utf8"), {
    window: { parent, fetch, addEventListener(type, fn) { if (type === "message") listeners.push(fn); } }, fetch, parent,
    location: { pathname: "/live/history/center", hash: "", search: "" }, document: { referrer: "", cookie: "" },
    sessionStorage: { getItem: () => null, setItem() {} }, history: { state: null, replaceState() {} }, URL, URLSearchParams,
    performance: { setResourceTimingBufferSize() {}, getEntriesByType: () => [], now: () => clock }, setTimeout() {}, Function,
  });
  let id = 0;
  const ask = async () => {
    await listeners[0]({ source: parent, origin: "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc",
      data: { streamerz: true, id: ++id, request: { op: "fetch", url: "https://webcast.tiktok.com/webcast/room/chat/?content=secret", init: { method: "POST" } } } });
    return messages.find(m => m.id === id).result;
  };
  answer = () => new Response("", { status: 200, headers: { "content-type": "text/plain", "bdturing-verify": "secret" } });
  assert.deepEqual(await ask(), { status: 200, body: "", trace: { page: 3480, ms: 212, type: "text/plain", size: 0, check: "bdturing-verify" } });
  answer = () => new Response("", { headers: { "content-type": "secret", "captcha-secret": "secret" } });
  assert.deepEqual((await ask()).trace, { page: 3480, ms: 212, type: "other", size: 0, check: "verification" });
  // TikTok's wrapper gave nothing back: said in words, not as a TypeError.
  answer = () => undefined;
  assert.deepEqual(await ask(), { error: "TikTok's page gave no answer", code: "request_failed", trace: { page: 3480, ms: 212 } });
  answer = () => { throw new TypeError("Failed to fetch"); };
  const failed = await ask();
  assert.equal(failed.code, "request_failed");
  assert.equal(failed.error, "Failed to fetch");
  assert.ok(!JSON.stringify(messages).includes("secret"));
});

test("frame.js relays only a TikTok socket, and passes its frames and its end to the extension", async () => {
  const messages = [], listeners = [], sockets = [];
  const parent = { postMessage(m) { messages.push(m); } };
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(d) { this.sent.push(d); }
    close() { this.closed = true; }
  }
  const windowObj = { parent, byted_acrawler: {}, addEventListener(type, fn) { if (type === "message") listeners.push(fn); }, fetch() {} };
  vm.runInNewContext(readFileSync(new URL("../src/tiktok/frame.js", import.meta.url), "utf8"), {
    window: windowObj, parent, WebSocket: Socket, ArrayBuffer, Uint8Array, String, btoa, atob,
    location: { pathname: "/live/history/center", hash: "", search: "" }, document: { referrer: "", cookie: "" },
    sessionStorage: { getItem: () => null, setItem() {} }, history: { state: null, replaceState() {} }, URL, URLSearchParams,
    performance: { setResourceTimingBufferSize() {}, getEntriesByType: () => [] },
    setTimeout() { return 0; }, clearTimeout() {}, Function,
  });
  const ask = (id, request) => listeners[0]({ source: parent, origin: "chrome-extension://lhijoeeghjcohapolkfkacipklhbnecc", data: { streamerz: true, id, request } });
  await ask(1, { op: "relay_open", url: "wss://evil.example/ws" });
  assert.match(messages.find(m => m.id === 1).result.error, /unsupported/);
  assert.equal(sockets.length, 0);

  const opening = ask(2, { op: "relay_open", url: "wss://webcast-ws.tiktok.com/webcast/im/ws_proxy/?room_id=1" });
  sockets[0].onopen();
  await opening;
  assert.deepEqual(JSON.parse(JSON.stringify(messages.find(m => m.id === 2).result)), { ok: true });
  sockets[0].onmessage({ data: new Uint8Array([0, 255, 10]).buffer });
  assert.deepEqual(JSON.parse(JSON.stringify(messages.at(-1).push)), { op: "relay_frame", data: "AP8K" });
  await ask(3, { op: "relay_send", data: "AQI=" });
  assert.deepEqual([...sockets[0].sent[0]], [1, 2]);
  // Without an id (an ack on the open port) it is sent and nothing is answered.
  const before = messages.length;
  await ask(undefined, { op: "relay_send", data: "Aw==" });
  assert.deepEqual([...sockets[0].sent[1]], [3]);
  assert.equal(messages.length, before);
  // A browser without its own base64 gives the same text, for frames of any size.
  const big = Uint8Array.from({ length: 70000 }, (_, i) => i * 7);
  const relayed = () => { sockets[0].onmessage({ data: big.slice().buffer }); return messages.at(-1).push.data; };
  assert.equal(relayed(), Buffer.from(big).toString("base64"));
  const native = Uint8Array.prototype.toBase64;
  if (native) {
    delete Uint8Array.prototype.toBase64;
    try { assert.equal(relayed(), Buffer.from(big).toString("base64")); } finally {
      Object.defineProperty(Uint8Array.prototype, "toBase64", { value: native, writable: true, configurable: true });
    }
  }
  sockets[0].onclose({ code: 1006 });
  assert.equal(messages.at(-1).push.op, "relay_closed");
});
