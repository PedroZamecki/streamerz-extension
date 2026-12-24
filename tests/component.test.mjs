import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "../scripts/build.mjs";
import { component, signed } from "../scripts/component.mjs";
import { unzip } from "../scripts/zip.mjs";

test("the release says what Streamerz needs to place it, and keeps the unpacked copy's id", async () => {
  const out = await mkdtemp(join(tmpdir(), "bridge-"));
  try {
    const checksums = await build({ out });
    const made = component(checksums);
    assert.equal(made.id, "browser-extension");
    assert.equal(made.version, checksums.version);
    assert.match(made.build, /^[0-9a-f]{16}$/);
    assert.deepEqual(made.files.map(file => file.target), ["chromium", "firefox"]);
    for (const { name, size } of made.files) {
      const data = await readFile(join(out, name));
      assert.equal(data.length, size);
      const manifest = JSON.parse(unzip(data).get("manifest.json"));
      assert.equal(manifest.version, checksums.version);
      if (name.includes("chromium")) assert.ok(manifest.key, "a folder without the key gets another id");
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("only the trusted key signs, over every file", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  const files = { "b.zip": Buffer.from("b"), "a.json": Buffer.from("a") };
  const { sums, signature } = signed(files, pem, raw + "\n");
  assert.deepEqual(sums.trim().split("\n").map(line => line.slice(66)), ["a.json", "b.zip"]);
  assert.ok(verify(null, Buffer.from(sums), createPublicKey(publicKey.export({ type: "spki", format: "pem" })), Buffer.from(signature, "base64")));
  const other = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => signed(files, other, raw), /not the one Streamerz trusts/);
  assert.throws(() => signed(files, "", raw));
});
