// Stand-ins for the browser: no browser, desktop or TikTok account needed.
import { createBridge } from "../../src/tiktok/bridge.js";
import { createState } from "../../src/tiktok/state.js";

export const ID = "lhijoeeghjcohapolkfkacipklhbnecc";
export const POPUP_URL = `chrome-extension://${ID}/popup/popup.html`;
export const settle = () => new Promise(resolve => setImmediate(resolve));
export const plain = value => JSON.parse(JSON.stringify(value));

export function event() {
  const listeners = [];
  return {
    addListener: listener => listeners.push(listener),
    emit: (...args) => listeners.map(listener => listener(...args)),
    listeners,
  };
}

export function worker({ moderation, memory = {}, contexts = [] } = {}) {
  const state = {
    cookies: [{ name: "sessionid", value: "session" }, { name: "unrelated", value: "private" }],
    contexts, creates: 0, closes: 0, tabs: [], messages: [], rules: [], documents: [], sockets: [],
    settings: {}, session: memory, timers: new Map(), intervals: new Map(), clock: 1000, epoch: 1797250000000, reloads: 0,
    reply: () => ({ params: { device_id: "42" } }),
    events: { message: event(), connect: event(), startup: event(), installed: event(), updated: event(), cookie: event(), alarm: event() },
  };
  const chrome = {
    runtime: {
      id: ID,
      getContexts: async () => state.contexts,
      getManifest: () => ({ version: "1.6.0" }),
      sendMessage: async message => { state.messages.push(message); return state.reply(message); },
      getURL: path => `chrome-extension://${ID}/` + path,
      reload: () => { state.reloads++; },
      onStartup: state.events.startup,
      onInstalled: state.events.installed,
      onMessage: state.events.message,
      onConnect: state.events.connect,
    },
    offscreen: {
      createDocument: async options => { state.creates++; state.documents.push(options); state.contexts = [{}]; },
      closeDocument: async () => { state.closes++; state.contexts = []; },
    },
    declarativeNetRequest: { updateSessionRules: async rules => { state.rules.push(rules); } },
    tabs: {
      create: async tab => { state.tabs.push({ ...tab, id: (state.nextTabId = (state.nextTabId || 0) + 1), windowId: tab.windowId ?? 1 }); },
      query: async q => state.tabs.filter(t => (q?.windowId == null || t.windowId === q.windowId) && (!q?.url || (t.url || "").startsWith(q.url.replace(/\*$/, "")))),
      update: async (id, changes) => { Object.assign(state.tabs.find(t => t.id === id), changes); },
      remove: async id => { state.tabs = state.tabs.filter(t => t.id !== id); },
      onUpdated: state.events.updated,
    },
    windows: { update: async () => {} },
    cookies: { getAll: async () => state.cookies, onChanged: state.events.cookie },
    alarms: { create(name, info) { state.alarm = info; }, onAlarm: state.events.alarm },
    storage: { session: {
      get: async name => (name in state.session ? { [name]: state.session[name] } : {}),
      set: async value => { Object.assign(state.session, value); },
      remove: async name => { delete state.session[name]; },
    }, local: { get: async () => ({ ...state.settings }), set: async value => Object.assign(state.settings, value) } },
  };
  let nextTimer = 0;
  let nextInterval = 0;
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; state.sockets.push(this); }
    send(data) { this.sent.push(data); }
    close() { this.closed = true; }
  }
  const bridge = createBridge({
    ext: chrome,
    WebSocket: Socket,
    moderation,
    state: createState({ now: () => state.epoch }),
    performance: { now: () => state.clock },
    fetch: async () => ({ ok: true, json: async () => ({ ...(state.fileSettings || state.settings) }) }),
    setInterval: (callback, ms) => { const id = ++nextInterval; state.intervals.set(id, { callback, ms }); return id; },
    clearInterval: id => { state.intervals.delete(id); },
    setTimeout: (callback, ms) => { const id = ++nextTimer; state.timers.set(id, { callback, ms }); return id; },
    clearTimeout: id => { state.timers.delete(id); },
  });
  bridge.start();
  const call = request => bridge.handle(structuredClone(request));
  return { state, chrome, bridge, call };
}

export const settingsFor = (port, token = "a".repeat(64)) => ({ url: `ws://127.0.0.1:${port}/streamerz/tiktok`, token });

// A socket that reached "open" against the given port.
export async function opened(t, port = 8090) {
  await settle();
  t.state.settings = settingsFor(port);
  await t.bridge.connect();
  const socket = t.state.sockets.at(-1);
  socket.onopen();
  return socket;
}

// Lets TikTok's cookie settle, then waits for what follows (a digest needs more than one turn).
export async function cookieSettles(t) {
  const [id, timer] = [...t.state.timers].find(([, timer]) => timer.ms === 1000) ?? [];
  if (timer) { t.state.timers.delete(id); timer.callback(); }
  await new Promise(resolve => setTimeout(resolve, 20));
}

export const say = (socket, message) => socket.onmessage({ data: JSON.stringify(message) });

function connected(t, name, sender) {
  const port = {
    name, sender, posted: [], disconnected: false,
    onMessage: event(), onDisconnect: event(),
    postMessage(message) { this.posted.push(plain(message)); },
    disconnect() { this.disconnected = true; },
  };
  t.state.events.connect.emit(port);
  return port;
}

export const relayPort = (t, sender = { id: ID, url: `chrome-extension://${ID}/tiktok/offscreen.html` }) => connected(t, "relay.v1", sender);

export function popupPort(t, sender = { id: ID, url: POPUP_URL }) {
  const port = connected(t, "popup.v1", sender);
  port.snapshot = () => port.posted.filter(m => m.type === "snapshot").at(-1)?.snapshot;
  port.ask = async message => {
    await Promise.all(port.onMessage.emit(message));
    return port.posted.filter(m => m.type === "result").at(-1);
  };
  return port;
}
