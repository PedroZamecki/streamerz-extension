// Builds the unpacked folders, the store ZIPs and their checksums into dist/.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { zip } from "./zip.mjs";
import { PROTOCOL } from "../src/tiktok/protocol.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCALES = ["en", "pt_BR"];
const POPUP = ["popup.html", "popup.css", "popup.js", "model.js", "logo.svg"];
const SHARED = ["background.js", "bridge.js", "state.js", "protocol.js", "frame.js"];
const CHROMIUM = [...SHARED, "offscreen.html", "offscreen.js"];
const FIREFOX = [...SHARED, "background.html"];

const json = value => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const sha256 = data => createHash("sha256").update(data).digest("hex");

export async function collect(root = ROOT) {
  const read = path => readFile(join(root, path));
  const readJson = async path => JSON.parse(await read(path));
  // The release workflow sets the version from the commits; package.json holds the first one.
  const version = process.env.EXTENSION_VERSION || (await readJson("package.json")).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a version: ${version}`);
  const icon = await read("src/assets/icon.png");

  async function locales() {
    const files = new Map();
    for (const locale of LOCALES) {
      const path = `_locales/${locale}/messages.json`;
      files.set(path, json(await readJson(path)));
    }
    return files;
  }

  async function copy(files, from, to, names) {
    for (const name of names) files.set(`${to}/${name}`, await read(`${from}/${name}`));
  }

  async function popup(files) {
    await copy(files, "src/popup", "popup", POPUP);
    // The icon sprite goes into the page itself: no script builds markup at run time.
    const sprite = (await read("src/popup/icons.svg")).toString().replace(/<!--[\s\S]*?-->\s*/, "");
    const page = files.get("popup/popup.html").toString();
    if (!page.includes("<!-- icons -->")) throw new Error("popup.html lost its icon marker");
    files.set("popup/popup.html", Buffer.from(page.replace("<!-- icons -->", () => sprite.trim())));
  }

  async function tiktok(manifestName, names) {
    const manifest = await readJson(`src/tiktok/${manifestName}`);
    const { manifest_version, name, ...rest } = manifest;
    const files = await locales();
    files.set("manifest.json", json({ manifest_version, name, version, ...rest }));
    files.set("icon.png", icon);
    await copy(files, "src/tiktok", "tiktok", names);
    await popup(files);
    return files;
  }

  const chromium = await tiktok("manifest.chromium.json", CHROMIUM);
  const firefox = await tiktok("manifest.firefox.json", FIREFOX);

  return {
    version,
    builds: {
      "chromium-tiktok": chromium,
      "firefox-tiktok": firefox,
    },
  };
}

// Stores refuse the manifest's "key"; the unpacked folder keeps it so the extension id stays fixed.
function forStore(files) {
  const copy = new Map(files);
  const manifest = JSON.parse(copy.get("manifest.json"));
  delete manifest.key;
  copy.set("manifest.json", json(manifest));
  return copy;
}

export async function build({ root = ROOT, out = join(root, "dist") } = {}) {
  const { version, builds } = await collect(root);
  await rm(out, { recursive: true, force: true });
  for (const [name, files] of Object.entries(builds)) {
    for (const [path, data] of files) {
      await mkdir(dirname(join(out, name, path)), { recursive: true });
      await writeFile(join(out, name, path), data);
    }
  }
  const chrome = zip(forStore(builds["chromium-tiktok"]));
  const zips = {
    "streamerz-tiktok-chrome.zip": chrome,
    "streamerz-tiktok-edge.zip": chrome,
    "streamerz-tiktok-firefox.zip": zip(forStore(builds["firefox-tiktok"])),
    // What Streamerz places itself, for a copy loaded from its folder: with the key.
    "streamerz-bridge-chromium.zip": zip(builds["chromium-tiktok"]),
    "streamerz-bridge-firefox.zip": zip(builds["firefox-tiktok"]),
  };
  for (const [name, data] of Object.entries(zips)) await writeFile(join(out, name), data);
  const checksums = {
    version,
    protocol: PROTOCOL,
    builds: Object.fromEntries(Object.entries(builds).map(([name, files]) =>
      [name, Object.fromEntries([...files.keys()].sort().map(path => [path, sha256(files.get(path))]))])),
    zips: Object.fromEntries(Object.entries(zips).map(([name, data]) => [name, { sha256: sha256(data), size: data.length }])),
  };
  await writeFile(join(out, "manifest-checksums.json"), json(checksums));
  return checksums;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = await build();
  console.log(`Built Streamerz Bridge ${result.version}`);
  for (const [name, { size }] of Object.entries(result.zips)) console.log(`  dist/${name}  ${(size / 1024).toFixed(1)} KB`);
}
