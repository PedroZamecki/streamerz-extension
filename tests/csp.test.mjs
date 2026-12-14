import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lint, checkText, checkManifest } from "../scripts/lint.mjs";

test("the repository keeps the CSP, markup and punctuation rules", async () => {
  assert.deepEqual(await lint(), []);
});

test("the lint catches what it is for", () => {
  const bad = (path, content) => assert.notDeepEqual(checkText(path, content), [], content);
  bad("README.md", "a " + String.fromCharCode(0x2014) + " b");
  bad("docs.md", String.fromCharCode(0x2013));
  bad("src/x.js", "el.innerHTML = value");
  bad("src/x.js", "eval (code)");
  bad("src/x.js", 'el.style.display = "none"');
  bad("src/x.html", "<script>boot()</script>");
  bad("src/x.html", '<div style="color:red"></div>');
  bad("src/x.html", '<button onclick="go()"></button>');
  bad("src/x.html", '<script src="https://cdn.example/x.js"></script>');
  bad("src/x.css", '@import url("x.css");');
  assert.deepEqual(checkText("src/x.html", '<script type="module" src="popup.js"></script>'), []);
  assert.notDeepEqual(checkManifest("m", { content_security_policy: { extension_pages: "script-src 'self' 'unsafe-eval'" } }), []);
  assert.notDeepEqual(checkManifest("m", {}), []);
});

test("the popup has its own stricter policy", () => {
  const html = readFileSync(new URL("../src/popup/popup.html", import.meta.url), "utf8");
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  for (const rule of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'"]) {
    assert.ok(policy.includes(rule), rule);
  }
  assert.doesNotMatch(policy, /unsafe/);
});

test("every element the popup script looks up is in the page", () => {
  const html = readFileSync(new URL("../src/popup/popup.html", import.meta.url), "utf8");
  const script = readFileSync(new URL("../src/popup/popup.js", import.meta.url), "utf8");
  for (const [, id] of script.matchAll(/\$\("([a-z-]+)"\)/g)) assert.ok(html.includes(`id="${id}"`), id);
  const sprite = readFileSync(new URL("../src/popup/icons.svg", import.meta.url), "utf8");
  const model = readFileSync(new URL("../src/popup/model.js", import.meta.url), "utf8");
  const used = [...html.matchAll(/href="#i-([a-z0-9-]+)"/g), ...(script + model).matchAll(/"((?:circle|loader|triangle)-[a-z]+|info)"/g)];
  for (const [, icon] of used) assert.ok(sprite.includes(`id="i-${icon}"`), icon);
});
