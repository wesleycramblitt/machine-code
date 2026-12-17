/**
 * Documentation sources are discovered by extension anywhere in the tree, not
 * by a `docs/` directory. Generated and vendored directories are skipped.
 *
 * No network or provider calls. Run with: npm test
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isDocPath } from "../dist/docs.js";

describe("isDocPath", () => {
  it("accepts text documentation anywhere in the tree", () => {
    for (const path of [
      "docs/capars.md",
      "README.md",
      "src/module/notes.txt",
      "data/points.csv",
      "docs/index.MD",
    ]) {
      assert.equal(isDocPath(path), true, path);
    }
  });

  it("rejects non-documentation files and binary formats", () => {
    for (const path of [
      "src/tui.ts",
      "scripts/build.sh",
      "docs/spec.pdf",
      "docs/old.doc",
      "docs/old.docx",
      "package.json",
    ]) {
      assert.equal(isDocPath(path), false, path);
    }
  });

  it("skips generated and vendored directories even for doc extensions", () => {
    for (const path of [
      "node_modules/pkg/README.md",
      "dist/notes.md",
      "build/docs/spec.txt",
      "vendor/lib/readme.md",
      ".machine_code/issues/_template.md",
    ]) {
      assert.equal(isDocPath(path), false, path);
    }
  });
});
