// The next release version, from the conventional commits since the last release tag:
// `type!:` or a BREAKING CHANGE is major, feat is minor, fix and perf are patch, anything else
// releases nothing. With no tag yet, package.json's version is the first release.
//
//   node scripts/version.mjs     prints the version to release, or nothing
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ROOT } from "./build.mjs";

export const TAG_PREFIX = "tiktok-extension-v";
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function bump(subjects) {
  let level = 0;
  for (const subject of subjects) {
    const match = /^(\w+)(\([^)]*\))?(!)?:/.exec(subject);
    if (!match) continue;
    if (match[3] || /BREAKING CHANGE/.test(subject)) return 3;
    if (match[1] === "feat") level = Math.max(level, 2);
    else if (match[1] === "fix" || match[1] === "perf") level = Math.max(level, 1);
  }
  return level;
}

export function nextVersion(last, subjects) {
  const match = SEMVER.exec(last);
  if (!match) throw new Error(`not a version: ${last}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  switch (bump(subjects)) {
    case 3: return `${major + 1}.0.0`;
    case 2: return `${major}.${minor + 1}.0`;
    case 1: return `${major}.${minor}.${patch + 1}`;
    default: return null;
  }
}

async function main() {
  const git = async (...args) => (await promisify(execFile)("git", args, { cwd: ROOT })).stdout.trim();
  const tags = (await git("tag", "--list", `${TAG_PREFIX}*`, "--sort=-v:refname")).split("\n").filter(Boolean);
  const last = tags.find(tag => SEMVER.test(tag.slice(TAG_PREFIX.length)));
  if (!last) {
    const { version } = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
    console.log(version);
    return;
  }
  const subjects = (await git("log", "--format=%s", `${last}..HEAD`)).split("\n").filter(Boolean);
  console.log(nextVersion(last.slice(TAG_PREFIX.length), subjects) ?? "");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
