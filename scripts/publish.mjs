// Publishes the TikTok extension to the Chrome Web Store, Edge Add-ons and Mozilla AMO, and puts the
// ZIPs and the signed Firefox add-on on the GitHub release tiktok-extension-vX.Y.Z.
//
//   node scripts/publish.mjs [--stores all|chrome,edge,firefox] [--check] [--no-release] [--available] [--latest]
//
// --check only signs in to each store and reads the item: nothing is built or uploaded.
// --available skips the stores whose credentials are not set instead of failing on them.
// --latest makes the GitHub release a full release marked latest, not a pre-release.
import { createHmac, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe } from "./component.mjs";
import { build, ROOT } from "./build.mjs";
import { unzip } from "./zip.mjs";

export const STORES = ["chrome", "edge", "firefox"];
export const GECKO_ID = "tiktok-bridge@streamerz.app";
const AMO = "https://addons.mozilla.org/api/v5/addons";
const CHROME = "https://chromewebstore.googleapis.com";
const EDGE = "https://api.addons.microsoftedge.microsoft.com/v1/products";
const NEEDS = {
  chrome: ["CHROME_CLIENT_ID", "CHROME_CLIENT_SECRET", "CHROME_REFRESH_TOKEN", "CHROME_PUBLISHER_ID", "CHROME_EXTENSION_ID"],
  edge: ["EDGE_CLIENT_ID", "EDGE_API_KEY", "EDGE_PRODUCT_ID"],
  firefox: ["AMO_JWT_ISSUER", "AMO_JWT_SECRET"],
};

export function parseStores(text = "all") {
  const names = text.toLowerCase().split(",").map(name => name.trim()).filter(Boolean);
  for (const name of names) if (name !== "all" && !STORES.includes(name)) throw new Error(`unknown store ${name}`);
  return !names.length || names.includes("all") ? [...STORES] : [...new Set(names)];
}

export function amoToken(issuer, secret, now = Math.floor(Date.now() / 1000)) {
  const part = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iss: issuer, jti: randomBytes(16).toString("hex"), iat: now, exp: now + 60 })}`;
  return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}

// Response bodies can repeat what was sent: cut them short and take the secrets out.
export function redact(text, secrets) {
  let clean = String(text).replace(/\s+/g, " ").trim();
  for (const secret of secrets.filter(Boolean)) clean = clean.replaceAll(secret, "***");
  return clean.length > 300 ? clean.slice(0, 300) + "..." : clean;
}

export function createPublisher({ env, fetch = globalThis.fetch, wait = ms => new Promise(r => setTimeout(r, ms)), log = console.log }) {
  const secrets = () => Object.entries(env).filter(([key]) => /SECRET|TOKEN|KEY/.test(key)).map(([, value]) => value);

  async function request(step, url, options = {}, accept = []) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
    if (!response.ok && !accept.includes(response.status)) {
      const body = await response.text().catch(() => "");
      throw Object.assign(new Error(`${step}: HTTP ${response.status} ${redact(body, [...secrets(), options.headers?.Authorization?.split(" ")[1]])}`), { status: response.status });
    }
    return response;
  }
  const json = async (step, url, options) => (await request(step, url, options)).json();

  async function until(step, read, done, attempts = 60) {
    for (let i = 0; i < attempts; i++) {
      const value = await read();
      if (done(value)) return value;
      await wait(10_000);
    }
    throw new Error(`${step}: still not finished, run the workflow again later`);
  }

  function missing(store) {
    const names = NEEDS[store].filter(name => !env[name]);
    return names.length ? `credentials not set (${names.join(", ")})` : null;
  }

  async function chromeAccess() {
    const body = new URLSearchParams({ client_id: env.CHROME_CLIENT_ID, client_secret: env.CHROME_CLIENT_SECRET,
      refresh_token: env.CHROME_REFRESH_TOKEN, grant_type: "refresh_token" });
    const { access_token } = await json("Google sign-in", "https://oauth2.googleapis.com/token", { method: "POST", body });
    return { headers: { Authorization: `Bearer ${access_token}` },
      item: `publishers/${env.CHROME_PUBLISHER_ID}/items/${env.CHROME_EXTENSION_ID}` };
  }

  const chrome = {
    async check() {
      const { headers, item } = await chromeAccess();
      await request("item read", `${CHROME}/v2/${item}:fetchStatus`, { headers });
      return "signed in, item reachable";
    },
    async publish(zip, version) {
      const { headers, item } = await chromeAccess();
      const status = () => json("status", `${CHROME}/v2/${item}:fetchStatus`, { headers });
      const before = await status();
      const submitted = [before.submittedItemRevisionStatus, before.publishedItemRevisionStatus]
        .flatMap(revision => revision?.distributionChannels ?? []).map(channel => channel.crxVersion);
      if (submitted.includes(version)) return `${version} is already submitted`;
      let { uploadState } = await json("upload", `${CHROME}/upload/v2/${item}:upload`,
        { method: "POST", headers: { ...headers, "Content-Type": "application/zip" }, body: zip });
      if (uploadState === "IN_PROGRESS") {
        uploadState = (await until("upload", status, s => s.lastAsyncUploadState !== "IN_PROGRESS")).lastAsyncUploadState;
      }
      if (uploadState !== "SUCCEEDED") throw new Error(`upload: ${redact(uploadState, secrets())}`);
      const { state } = await json("publish", `${CHROME}/v2/${item}:publish`, { method: "POST", headers });
      return `${version} submitted (${redact(state, secrets())})`;
    },
  };

  const edgeHeaders = () => ({ Authorization: `ApiKey ${env.EDGE_API_KEY}`, "X-ClientID": env.EDGE_CLIENT_ID });

  async function edgeOperation(step, response, path) {
    const id = response.headers.get("location")?.split("/").pop();
    if (!id) throw new Error(`${step}: no operation id`);
    const result = await until(step, () => json(step, `${EDGE}/${env.EDGE_PRODUCT_ID}/${path}/${encodeURIComponent(id)}`, { headers: edgeHeaders() }),
      value => value.status !== "InProgress");
    if (result.status !== "Succeeded") throw new Error(`${step}: ${redact(`${result.status} ${result.message ?? ""} ${result.errorCode ?? ""}`, secrets())}`);
  }

  const edge = {
    async check() {
      // 404 means signed in with no draft open; refused credentials answer 401 or 403.
      await request("draft read", `${EDGE}/${env.EDGE_PRODUCT_ID}/submissions/draft`, { headers: edgeHeaders() }, [404]);
      return "signed in, product reachable";
    },
    async publish(zip, version) {
      const base = `${EDGE}/${env.EDGE_PRODUCT_ID}/submissions`;
      const uploaded = await request("upload", `${base}/draft/package`,
        { method: "POST", headers: { ...edgeHeaders(), "Content-Type": "application/zip" }, body: zip });
      await edgeOperation("upload", uploaded, "submissions/draft/package/operations");
      const submitted = await request("submit", base, { method: "POST",
        headers: { ...edgeHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ notes: `Version ${version}` }) });
      await edgeOperation("submit", submitted, "submissions/operations");
      return `${version} submitted for review`;
    },
  };

  const amoHeaders = () => ({ Authorization: `JWT ${amoToken(env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET)}` });
  const addon = `${AMO}/addon/${encodeURIComponent(GECKO_ID)}`;

  async function amoVersion(version) {
    const response = await request("version read", `${addon}/versions/v${version}/`, { headers: amoHeaders() }, [404]);
    return response.status === 404 ? null : response.json();
  }

  const firefox = {
    async check() {
      await request("add-on read", `${addon}/`, { headers: amoHeaders() });
      // An empty upload creates nothing: 400 when uploads are allowed, 403 when the agreement is waiting.
      await request("upload permission", `${AMO}/upload/`, { method: "POST",
        headers: { ...amoHeaders(), "Content-Type": "application/json" }, body: "{}" }, [400]);
      return "signed in, uploads allowed";
    },
    async publish(zip, version) {
      if (await amoVersion(version)) return `${version} is already on AMO`;
      const form = new FormData();
      form.set("channel", "unlisted");
      form.set("upload", new Blob([zip], { type: "application/zip" }), "streamerz-tiktok-firefox.zip");
      const { uuid } = await json("upload", `${AMO}/upload/`, { method: "POST", headers: amoHeaders(), body: form });
      const checked = await until("validation", () => json("validation", `${AMO}/upload/${encodeURIComponent(uuid)}/`, { headers: amoHeaders() }),
        value => value.processed);
      if (!checked.valid) throw new Error(`validation: ${redact(JSON.stringify(checked.validation), secrets())}`);
      await request("version submit", `${addon}/versions/`, { method: "POST",
        headers: { ...amoHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ upload: uuid }) });
      return `${version} submitted for signing`;
    },
    // Waits for AMO to sign the version and returns the file. Firefox installs only signed add-ons.
    async signed(version) {
      const found = await until("signing", () => amoVersion(version), value => value?.file?.status === "public" && value.file.url, 90);
      const data = Buffer.from(await (await request("signed download", found.file.url, { headers: amoHeaders() })).arrayBuffer());
      if (!isSigned(data, version)) throw new Error("AMO's file is not the signed add-on of this version");
      return data;
    },
  };

  const stores = { chrome, edge, firefox };

  return {
    stores,
    missing,
    async run(store, action, ...args) {
      const problem = missing(store);
      if (problem) return { store, ok: false, detail: problem };
      try {
        const detail = await stores[store][action](...args);
        log(`  ${store}: ${detail}`);
        return { store, ok: true, detail };
      } catch (error) {
        const detail = redact(error.message, secrets());
        log(`  ${store}: ${detail}`);
        return { store, ok: false, detail };
      }
    },
  };
}

export function isSigned(data, version) {
  try {
    const files = unzip(data);
    const manifest = JSON.parse(files.get("manifest.json"));
    return [...files.keys()].some(name => /^META-INF\/.*\.(rsa|sig)$/.test(name))
      && manifest.version === version && manifest.browser_specific_settings?.gecko?.id === GECKO_ID;
  } catch {
    return false;
  }
}

async function release(env, version, files, latest) {
  const gh = (...args) => promisify(execFile)("gh", args, { env: { ...process.env, ...env } });
  const tag = `tiktok-extension-v${version}`;
  const repo = env.RELEASE_REPO || env.GITHUB_REPOSITORY;
  const where = repo ? ["--repo", repo] : [];
  const exists = await gh("release", "view", tag, ...where).then(() => true, () => false);
  if (exists) {
    await gh("release", "upload", tag, ...files, "--clobber", ...where);
  } else {
    const target = !env.RELEASE_REPO && env.GITHUB_SHA ? ["--target", env.GITHUB_SHA] : [];
    const kind = latest ? ["--latest"] : ["--prerelease", "--latest=false"];
    await gh("release", "create", tag, ...files, ...kind, "--title", `TikTok extension ${version}`,
      "--notes", `Streamerz Bridge, the Streamerz TikTok extension ${version}: store packages and the signed Firefox add-on.`, ...target, ...where);
  }
  return tag;
}

async function main(argv, env) {
  const at = argv.indexOf("--stores");
  const check = argv.includes("--check");
  const publisher = createPublisher({ env });
  const results = [];
  let selected = parseStores(at >= 0 ? argv[at + 1] : "all");
  if (argv.includes("--available")) {
    for (const store of selected.filter(store => publisher.missing(store))) {
      results.push({ store, ok: true, skipped: true, detail: "skipped, credentials not set" });
    }
    selected = selected.filter(store => !publisher.missing(store));
  }

  if (check) {
    for (const store of selected) results.push(await publisher.run(store, "check"));
  } else {
    const checksums = await build();
    const { version } = checksums;
    const dist = join(ROOT, "dist");
    const zipPath = store => join(dist, `streamerz-tiktok-${store}.zip`);
    for (const store of selected) results.push(await publisher.run(store, "publish", await readFile(zipPath(store)), version));
    if (!argv.includes("--no-release")) {
      let files = STORES.map(zipPath).concat(["streamerz-moderation-chrome.zip", "streamerz-bridge-chromium.zip",
        "streamerz-bridge-firefox.zip", "manifest-checksums.json"].map(name => join(dist, name)));
      if (results.some(r => r.store === "firefox" && r.ok && !r.skipped)) {
        try {
          const xpi = join(dist, `streamerz-tiktok-${version}.xpi`);
          await writeFile(xpi, await publisher.stores.firefox.signed(version));
          files.push(xpi);
        } catch (error) {
          results.push({ store: "signed add-on", ok: false, detail: error.message });
        }
      }
      try {
        // Without a signature Streamerz never offers it: a release nobody would get is a failure.
        files = await describe(checksums, files, env.COMPONENT_SIGNING_KEY ?? "");
        results.push({ store: "GitHub release", ok: true, detail: await release(env, version, files, argv.includes("--latest")) });
      } catch (error) {
        results.push({ store: "GitHub release", ok: false, detail: redact(error.stderr || error.message, [env.GH_TOKEN]) });
      }
    }
  }

  const rows = ["| Target | Result |", "| --- | --- |",
    ...results.map(r => `| ${r.store} | ${r.ok ? "ok" : "FAILED"}: ${r.detail.replaceAll("|", "/")} |`)];
  console.log(rows.join("\n"));
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, rows.join("\n") + "\n");
  return results.every(r => r.ok) ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
