import { test } from "node:test";
import assert from "node:assert/strict";
import { bump, nextVersion } from "../scripts/version.mjs";

test("commit types pick the next version", () => {
  assert.equal(nextVersion("1.6.0", ["fix(popup): keep the queue", "docs: readme"]), "1.6.1");
  assert.equal(nextVersion("1.6.3", ["perf: less work", "feat(bridge): pin messages"]), "1.7.0");
  assert.equal(nextVersion("1.6.3", ["feat!: protocol 3"]), "2.0.0");
  assert.equal(nextVersion("1.6.3", ["refactor(api)!: rename"]), "2.0.0");
  assert.equal(nextVersion("1.6.3", ["chore: tidy", "ci: cache", "test: more", "Merge pull request #2"]), null);
  assert.throws(() => nextVersion("v1", ["fix: x"]), /not a version/);
});

test("only the strongest change counts", () => {
  assert.equal(bump([]), 0);
  assert.equal(bump(["fix: a", "fix: b"]), 1);
  assert.equal(bump(["fix: a", "feat: b", "fix: c"]), 2);
});
