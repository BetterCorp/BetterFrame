import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolveStaticFile } from "../server/src/shared/static-files.ts";

test("static serving stays within its root and serves only regular files", t => {
  const dir = mkdtempSync(join(fileURLToPath(new URL("../", import.meta.url)), ".bf-static-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "web-static");
  const sibling = join(dir, "web-static-private");
  mkdirSync(root);
  mkdirSync(sibling);
  writeFileSync(join(root, "asset.js"), "fixture");
  writeFileSync(join(sibling, "fixture.txt"), "fixture");
  symlinkSync(sibling, join(root, "outside"));
  symlinkSync(join(root, "asset.js"), join(root, "inside.js"));
  assert.equal(resolveStaticFile(root, "asset.js"), join(root, "asset.js"));
  assert.equal(resolveStaticFile(root, "inside.js"), join(root, "asset.js"));
  for (const path of ["../web-static-private/fixture.txt", join(sibling, "fixture.txt"), "outside/fixture.txt", ".", "missing"]) {
    assert.equal(resolveStaticFile(root, path), null);
  }
});
