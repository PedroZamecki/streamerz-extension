import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { EVENT_CODES, ACCOUNT_STATES, PAIRINGS, QUEUE_STATES } from "../src/tiktok/state.js";
import { checkCatalogs } from "../scripts/lint.mjs";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const en = JSON.parse(read("_locales/en/messages.json"));
const pt = JSON.parse(read("_locales/pt_BR/messages.json"));
// Where messages are looked up: the popup, the moderation scripts and the manifests.
const sources = ["popup", "moderation", "tiktok"].flatMap(dir =>
  readdirSync(new URL(`../src/${dir}/`, import.meta.url))
    .filter(name => (dir === "tiktok" ? /^manifest\..*json$/ : /\.(js|html|json)$/).test(name))
    .map(name => read(`src/${dir}/${name}`))).join("\n");

test("Portuguese has every English message with the same placeholders, and nothing extra", () => {
  assert.deepEqual(checkCatalogs(en, pt, "pt_BR"), []);
  assert.deepEqual(Object.keys(pt), Object.keys(en));
  for (const catalog of [en, pt]) {
    for (const [key, { message, placeholders = {} }] of Object.entries(catalog)) {
      assert.match(key, /^[A-Za-z0-9_]+$/);
      const used = [...message.matchAll(/\$([A-Za-z0-9_]+)\$/g)].map(m => m[1].toLowerCase());
      assert.deepEqual([...new Set(used)].sort(), Object.keys(placeholders).sort(), key);
    }
  }
});

test("every message the code asks for exists", () => {
  const wanted = new Set();
  const families = "status|desktop|port|pairing|heartbeat|mismatch|tiktok|account|room|queue|moderation|diagnostics|result|component|event";
  for (const [, key] of sources.matchAll(new RegExp(`(?:["']|__MSG_)((?:${families})_[A-Za-z]+(?:_[A-Za-z]+)?)(?:["']|__)`, "g"))) wanted.add(key);
  for (const state of ACCOUNT_STATES) wanted.add("account_" + state);
  for (const state of PAIRINGS) wanted.add("pairing_" + state);
  for (const state of QUEUE_STATES) wanted.add("queue_" + state);
  for (const code of EVENT_CODES) {
    wanted.add("event_" + code.replace(".", "_"));
    wanted.add("component_" + code.split(".")[0]);
  }
  wanted.add("appName");
  assert.deepEqual([...wanted].filter(key => !en[key]), []);
});

test("the design's Portuguese wording is kept", () => {
  const expected = {
    status_connected: "Conectado", status_connecting: "Conectando", status_disconnected: "Desconectado",
    status_mismatch: "Versões incompatíveis", mismatch_updateStreamerz: "Atualize o Streamerz", mismatch_updateExtension: "Atualize a extensão",
    pairing_notPaired: "Sem pareamento", account_loginRequired: "Login necessário", account_notActive: "Inativo",
    tiktok_open: "Abrir TikTok LIVE", moderation_heading: "Ponte de moderação", diagnostics_copy: "Copiar diagnóstico",
    diagnostics_empty: "Nenhum evento recente",
  };
  for (const [key, message] of Object.entries(expected)) assert.equal(pt[key].message, message, key);
});
