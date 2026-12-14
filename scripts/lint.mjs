// Checks the rules the extension must keep: strict CSP, no inline code, no markup from strings,
// matching catalogs and plain punctuation.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "./build.mjs";

const SKIP = new Set([".git", "dist", "node_modules"]);
const TEXT = /\.(js|mjs|json|html|css|svg|md|yml|yaml)$|(^|\/)(LICENSE|\.gitignore)$/;
// Built from code points so this file does not contain them.
const DASHES = new RegExp("[" + String.fromCharCode(0x2013, 0x2014) + "]");

async function walk(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await walk(path));
    else found.push(path);
  }
  return found;
}

export function checkText(path, content) {
  const problems = [];
  const fail = (when, what) => when && problems.push(`${path}: ${what}`);
  fail(DASHES.test(content), "em or en dash");
  if (/^src\/.*\.js$/.test(path)) {
    fail(/\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/.test(content), "markup built from a string");
    fail(/\beval\s*\(|\bnew Function\b/.test(content), "code built from a string");
    fail(/\.style\.[a-zA-Z]+\s*=|setAttribute\(\s*["']style["']/.test(content), "inline style");
  }
  if (/\.html$/.test(path)) {
    fail(/<script(?![^>]*\bsrc=)[^>]*>/i.test(content), "inline script");
    fail(/<style[\s>]/i.test(content), "style element");
    fail(/<[^>]*\sstyle\s*=/i.test(content), "style attribute");
    fail(/<[^>]*\son[a-z]+\s*=/i.test(content), "inline event handler");
    fail(/\b(src|href)\s*=\s*["']\s*(https?:|\/\/|data:|javascript:)/i.test(content), "remote or inline resource");
  }
  if (/\.css$/.test(path)) fail(/@import|url\(/.test(content), "external style resource");
  return problems;
}

export function checkManifest(path, manifest) {
  const csp = manifest.content_security_policy;
  const policy = typeof csp === "string" ? csp : csp?.extension_pages;
  return policy === "script-src 'self'; object-src 'none'" ? [] : [`${path}: content security policy is not strict`];
}

export function checkCatalogs(en, other, name) {
  const problems = [];
  const placeholders = entry => JSON.stringify(Object.keys(entry.placeholders ?? {}).sort());
  for (const key of Object.keys(en)) {
    if (!other[key]?.message) problems.push(`${name}: missing ${key}`);
    else if (placeholders(other[key]) !== placeholders(en[key])) problems.push(`${name}: ${key} has other placeholders`);
  }
  for (const key of Object.keys(other)) if (!en[key]) problems.push(`${name}: extra ${key}`);
  return problems;
}

export async function lint(root = ROOT) {
  const problems = [];
  const readJson = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  for (const full of await walk(root)) {
    const path = relative(root, full).replaceAll("\\", "/");
    if (!TEXT.test(path)) continue;
    problems.push(...checkText(path, await readFile(full, "utf8")));
  }
  for (const path of ["src/tiktok/manifest.chromium.json", "src/tiktok/manifest.firefox.json", "src/moderation/manifest.json"]) {
    problems.push(...checkManifest(path, await readJson(path)));
  }
  problems.push(...checkCatalogs(await readJson("_locales/en/messages.json"), await readJson("_locales/pt_BR/messages.json"), "pt_BR"));
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const problems = await lint();
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log("lint: ok");
}
