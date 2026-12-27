import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { build } from "../scripts/build.mjs";
import { unzip, zip } from "../scripts/zip.mjs";
import { MODERATION_ACCESS } from "../src/tiktok/protocol.js";

let out, checksums;
before(async () => {
  out = await mkdtemp(join(tmpdir(), "streamerz-build-"));
  checksums = await build({ out });
});
after(() => rm(out, { recursive: true, force: true }));

const sha256 = data => createHash("sha256").update(data).digest("hex");
const archive = async name => unzip(await readFile(join(out, name)));
const manifest = files => JSON.parse(files.get("manifest.json"));

// Every file a manifest, page or module points at must be in the package.
function referenced(files) {
  const m = manifest(files);
  const wanted = new Set([
    m.background?.service_worker, m.background?.page, m.action?.default_popup, m.browser_action?.default_popup,
    ...Object.values(m.icons ?? {}), ...(m.content_scripts ?? []).flatMap(c => c.js),
  ].filter(Boolean));
  if (m.default_locale) wanted.add(`_locales/${m.default_locale}/messages.json`);
  for (const [path, data] of files) {
    const text = data.toString();
    const local = target => posix.normalize(posix.join(posix.dirname(path), target));
    if (path.endsWith(".js")) for (const [, target] of text.matchAll(/(?:from|import)\s+"(\.[^"]+)"/g)) wanted.add(local(target));
    if (path.endsWith(".html")) for (const [, target] of text.matchAll(/(?:src|href)="(?!#)([^"]+)"/g)) wanted.add(local(target));
    for (const [, target] of text.matchAll(/["'](tiktok\/[a-z.]+\.html|moderation\/[a-z]+\.js|popup\/popup\.html)["']/g)) wanted.add(target);
  }
  return [...wanted];
}

test("the four store ZIPs hold complete packages without the development key", async () => {
  for (const name of ["streamerz-tiktok-chrome.zip", "streamerz-tiktok-edge.zip", "streamerz-tiktok-firefox.zip", "streamerz-moderation-chrome.zip"]) {
    const files = await archive(name);
    assert.ok(files.has("manifest.json"), name);
    assert.equal(manifest(files).key, undefined, name);
    assert.equal(files.has("config.json"), false, name);
    for (const path of referenced(files)) {
      // The shared bridge names the offscreen page, which Firefox never opens.
      if (path === "tiktok/offscreen.html" && manifest(files).manifest_version === 2) continue;
      assert.ok(files.has(path), `${name}: ${path}`);
    }
    assert.equal(sha256(await readFile(join(out, name))), checksums.zips[name].sha256);
  }
});

test("the unpacked Chromium build keeps the key, so Streamerz can bundle it", async () => {
  const unpacked = JSON.parse(await readFile(join(out, "chromium-tiktok/manifest.json"), "utf8"));
  assert.ok(unpacked.key);
  const id = [...createHash("sha256").update(Buffer.from(unpacked.key, "base64")).digest("hex").slice(0, 32)]
    .map(c => String.fromCharCode(97 + parseInt(c, 16))).join("");
  assert.equal(id, "lhijoeeghjcohapolkfkacipklhbnecc");
  assert.deepEqual(unpacked.host_permissions, ["https://*.tiktok.com/*"]);
  assert.equal(unpacked.optional_permissions, undefined);
  assert.equal(unpacked.optional_host_permissions, undefined);
});

test("versions come from the release, else package.json", async () => {
  const own = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
  const version = process.env.EXTENSION_VERSION || own;
  for (const name of ["streamerz-tiktok-chrome.zip", "streamerz-tiktok-firefox.zip"]) assert.equal(manifest(await archive(name)).version, version);
  assert.equal(checksums.version, version);
});

test("the Firefox package is a valid MV2 add-on", async () => {
  const files = await archive("streamerz-tiktok-firefox.zip");
  const m = manifest(files);
  assert.equal(m.manifest_version, 2);
  assert.equal(m.browser_specific_settings.gecko.id, "tiktok-bridge@streamerz.app");
  assert.equal(m.background.persistent, true);
  assert.equal(m.background.service_worker, undefined);
  assert.equal(m.action, undefined);
  assert.equal(m.browser_action.default_popup, "popup/popup.html");
  assert.ok(m.permissions.includes("https://*.tiktok.com/*"));
  assert.equal(m.permissions.includes("offscreen"), false);
  assert.equal(files.has("tiktok/offscreen.js"), false);
  assert.ok(files.has("tiktok/background.html"));
});

test("the unified build asks for moderation access only as optional", async () => {
  const unified = JSON.parse(await readFile(join(out, "chromium-unified/manifest.json"), "utf8"));
  assert.deepEqual(unified.optional_permissions, MODERATION_ACCESS.permissions);
  assert.deepEqual(unified.optional_host_permissions, MODERATION_ACCESS.origins);
  assert.deepEqual(unified.host_permissions, ["https://*.tiktok.com/*"]);
  assert.equal(unified.background.service_worker, "tiktok/background.unified.js");
  for (const path of Object.keys(checksums.builds["chromium-unified"])) await readFile(join(out, "chromium-unified", path));
  assert.ok(checksums.builds["chromium-unified"]["moderation/page.js"]);
  assert.equal(checksums.builds["chromium-tiktok"]["moderation/page.js"], undefined);
});

test("the popup is built with its icons in the page", async () => {
  const page = (await archive("streamerz-tiktok-chrome.zip")).get("popup/popup.html").toString();
  assert.match(page, /<symbol id="i-monitor"/);
  assert.doesNotMatch(page, /<!-- icons -->/);
});

test("each package has only the texts it can show", async () => {
  const texts = async name => Object.keys(JSON.parse((await archive(name)).get("_locales/pt_BR/messages.json")));
  const own = key => key.startsWith("moderation_action");
  for (const name of ["streamerz-tiktok-chrome.zip", "streamerz-tiktok-firefox.zip"]) {
    const keys = await texts(name);
    assert.deepEqual(keys.filter(own), [], name);
    assert.ok(keys.includes("appName") && keys.includes("moderation_heading"), name);
  }
  const moderation = await texts("streamerz-moderation-chrome.zip");
  assert.ok(moderation.length && moderation.every(own));
});

test("checksums match the folders, and building again gives the same bytes", async () => {
  for (const [name, files] of Object.entries(checksums.builds)) {
    for (const [path, hash] of Object.entries(files)) assert.equal(sha256(await readFile(join(out, name, path))), hash, `${name}/${path}`);
  }
  const again = await mkdtemp(join(tmpdir(), "streamerz-build-"));
  try {
    assert.deepEqual(await build({ out: again }), checksums);
    assert.deepEqual((await readdir(again)).sort(), (await readdir(out)).sort());
  } finally {
    await rm(again, { recursive: true, force: true });
  }
});

test("the ZIP writer round-trips", () => {
  const files = new Map([["b.txt", Buffer.from("b".repeat(200))], ["a/a.txt", Buffer.from("a")]]);
  const back = unzip(zip(files));
  assert.deepEqual([...back.keys()], ["a/a.txt", "b.txt"]);
  assert.equal(back.get("b.txt").toString(), "b".repeat(200));
});
