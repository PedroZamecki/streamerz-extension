import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createPublisher, parseStores, amoToken, redact, isSigned } from "../scripts/publish.mjs";
import { zip } from "../scripts/zip.mjs";

const env = {
  CHROME_CLIENT_ID: "client", CHROME_CLIENT_SECRET: "chrome-secret", CHROME_REFRESH_TOKEN: "refresh-token",
  CHROME_PUBLISHER_ID: "pub", CHROME_EXTENSION_ID: "item",
  EDGE_CLIENT_ID: "edge-client", EDGE_API_KEY: "edge-key", EDGE_PRODUCT_ID: "product",
  AMO_JWT_ISSUER: "issuer", AMO_JWT_SECRET: "amo-secret",
};

// Answers by "METHOD url", in order for repeated calls.
function server(routes) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    const key = `${options.method ?? "GET"} ${url}`;
    calls.push({ key, options });
    const match = Object.keys(routes).find(route => key === route);
    assert.ok(match, "unexpected request " + key);
    const answer = Array.isArray(routes[match]) ? routes[match].shift() : routes[match];
    const { status = 200, body = {}, headers = {} } = answer;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  };
  return { fetch, calls };
}
const publisher = (routes, custom = env) => {
  const s = server(routes);
  return { ...s, p: createPublisher({ env: custom, fetch: s.fetch, wait: async () => {}, log: () => {} }) };
};

test("stores are chosen by name", () => {
  assert.deepEqual(parseStores(), ["chrome", "edge", "firefox"]);
  assert.deepEqual(parseStores("edge, chrome,edge"), ["edge", "chrome"]);
  assert.deepEqual(parseStores("all"), ["chrome", "edge", "firefox"]);
  assert.throws(() => parseStores("safari"), /unknown store/);
});

test("the AMO token is a signed short-lived JWT", () => {
  const [head, body, signature] = amoToken("issuer", "secret", 100).split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url"));
  assert.deepEqual([claims.iss, claims.iat, claims.exp], ["issuer", 100, 160]);
  assert.equal(signature, createHmac("sha256", "secret").update(`${head}.${body}`).digest("base64url"));
});

test("missing credentials never reach the network", async () => {
  const { p, calls } = publisher({}, {});
  for (const store of ["chrome", "edge", "firefox"]) {
    const result = await p.run(store, "publish", Buffer.from(""), "1.6.0");
    assert.equal(result.ok, false);
    assert.match(result.detail, /credentials not set/);
  }
  assert.equal(calls.length, 0);
});

test("errors carry no secret", async () => {
  const { p } = publisher({
    "POST https://oauth2.googleapis.com/token": { status: 400, body: "invalid_grant for refresh-token and chrome-secret" },
  });
  const result = await p.run("chrome", "publish", Buffer.from(""), "1.6.0");
  assert.equal(result.ok, false);
  assert.match(result.detail, /invalid_grant/);
  assert.doesNotMatch(result.detail, /refresh-token|chrome-secret/);
  assert.equal(redact("x".repeat(400), []).length, 303);
});

const item = "publishers/pub/items/item";
const store = "https://chromewebstore.googleapis.com";

test("Chrome uploads and publishes, waiting for an upload in progress", async () => {
  const { p, calls } = publisher({
    "POST https://oauth2.googleapis.com/token": { body: { access_token: "access" } },
    [`GET ${store}/v2/${item}:fetchStatus`]: [{ body: {} }, { body: { lastAsyncUploadState: "SUCCEEDED" } }],
    [`POST ${store}/upload/v2/${item}:upload`]: { body: { uploadState: "IN_PROGRESS" } },
    [`POST ${store}/v2/${item}:publish`]: { body: { state: "PENDING_REVIEW" } },
  });
  const result = await p.run("chrome", "publish", Buffer.from("zip"), "1.6.0");
  assert.deepEqual([result.ok, result.detail], [true, "1.6.0 submitted (PENDING_REVIEW)"]);
  assert.equal(calls.at(-1).options.headers.Authorization, "Bearer access");
});

test("Chrome skips a version that is already there", async () => {
  const { p, calls } = publisher({
    "POST https://oauth2.googleapis.com/token": { body: { access_token: "access" } },
    [`GET ${store}/v2/${item}:fetchStatus`]: { body: { publishedItemRevisionStatus: { distributionChannels: [{ crxVersion: "1.6.0" }] } } },
  });
  assert.match((await p.run("chrome", "publish", Buffer.from("zip"), "1.6.0")).detail, /already/);
  assert.equal(calls.length, 2);
});

const edge = "https://api.addons.microsoftedge.microsoft.com/v1/products/product/submissions";

test("Edge follows both operations to their end", async () => {
  const { p } = publisher({
    [`POST ${edge}/draft/package`]: { status: 202, headers: { location: "op1" } },
    [`GET ${edge}/draft/package/operations/op1`]: [{ body: { status: "InProgress" } }, { body: { status: "Succeeded" } }],
    [`POST ${edge}`]: { status: 202, headers: { location: "op2" } },
    [`GET ${edge}/operations/op2`]: { body: { status: "Failed", message: "bad notes" } },
  });
  const result = await p.run("edge", "publish", Buffer.from("zip"), "1.6.0");
  assert.equal(result.ok, false);
  assert.match(result.detail, /submit: Failed bad notes/);
});

const amo = "https://addons.mozilla.org/api/v5/addons";
const addon = `${amo}/addon/tiktok-bridge%40streamerz.app`;

test("AMO uploads a new version unlisted and waits for validation", async () => {
  const { p, calls } = publisher({
    [`GET ${addon}/versions/v1.6.0/`]: { status: 404 },
    [`POST ${amo}/upload/`]: { body: { uuid: "u1" } },
    [`GET ${amo}/upload/u1/`]: [{ body: { processed: false } }, { body: { processed: true, valid: true } }],
    [`POST ${addon}/versions/`]: { status: 201 },
  });
  assert.equal((await p.run("firefox", "publish", Buffer.from("zip"), "1.6.0")).ok, true);
  assert.equal(calls[1].options.body.get("channel"), "unlisted");
});

test("only the signed add-on of this version is released", () => {
  const manifest = Buffer.from(JSON.stringify({ version: "1.6.0", browser_specific_settings: { gecko: { id: "tiktok-bridge@streamerz.app" } } }));
  const signed = new Map([["manifest.json", manifest], ["META-INF/mozilla.rsa", Buffer.from("s")]]);
  assert.equal(isSigned(zip(signed), "1.6.0"), true);
  assert.equal(isSigned(zip(signed), "1.7.0"), false);
  assert.equal(isSigned(zip(new Map([["manifest.json", manifest]])), "1.6.0"), false);
  assert.equal(isSigned(Buffer.from("nope"), "1.6.0"), false);
});
