// Describes a release to Streamerz (component.json) and signs its files (SHA256SUMS, SHA256SUMS.sig).
// Streamerz installs only files from a list signed by the key it pins for this repository
// (release-key.pub), so this refuses to sign with another one.
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ROOT } from "./build.mjs";
import { PROTOCOL } from "../src/tiktok/protocol.js";

// The oldest Streamerz that can place these files.
const DESKTOP = "1.16.0";
const TARGETS = { chromium: "streamerz-bridge-chromium.zip", firefox: "streamerz-bridge-firefox.zip" };
const sha256 = data => createHash("sha256").update(data).digest("hex");

export function component(checksums) {
  const { version, builds, zips } = checksums;
  return {
    schema: 1,
    id: "browser-extension",
    version,
    build: sha256(JSON.stringify([builds["chromium-tiktok"], builds["firefox-tiktok"]])).slice(0, 16),
    protocol: { min: PROTOCOL, max: PROTOCOL },
    desktop: { min: DESKTOP },
    files: Object.entries(TARGETS).map(([target, name]) => ({ target, name, size: zips[name].size, sha256: zips[name].sha256 })),
  };
}

// The list `sha256sum` writes, and a base64 Ed25519 signature over it.
export function signed(files, pem, trusted) {
  const key = createPrivateKey(pem);
  const own = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  if (own !== trusted.trim()) throw new Error("this signing key is not the one Streamerz trusts (release-key.pub)");
  const sums = Object.keys(files).sort().map(name => `${sha256(files[name])}  ${name}\n`).join("");
  return { sums, signature: sign(null, Buffer.from(sums), key).toString("base64") };
}

// Adds the component files to a release's paths and returns them all.
export async function describe(checksums, paths, pem, dist = join(ROOT, "dist")) {
  const manifest = join(dist, "component.json");
  await writeFile(manifest, JSON.stringify(component(checksums), null, 2) + "\n");
  const all = [...paths, manifest];
  const files = {};
  for (const path of all) files[basename(path)] = await readFile(path);
  const { sums, signature } = signed(files, pem, await readFile(join(ROOT, "release-key.pub"), "utf8"));
  await writeFile(join(dist, "SHA256SUMS"), sums);
  await writeFile(join(dist, "SHA256SUMS.sig"), signature);
  return [...all, join(dist, "SHA256SUMS"), join(dist, "SHA256SUMS.sig")];
}
