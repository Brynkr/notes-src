import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isHiddenPath, isTextFile, languageName } from "../../shared/files.ts";

describe("which files the app opens", () => {
  test("build files known by name", () => {
    for (const p of ["Makefile", "src/makefile", "GNUmakefile", "Dockerfile", "deploy/Dockerfile.dev", "CMakeLists.txt", "LICENSE"]) assert.ok(isTextFile(p), p);
    assert.equal(languageName("deploy/Dockerfile.dev"), "Dockerfile");
    assert.equal(languageName("Makefile"), "Makefile");
    assert.equal(languageName("CMakeLists.txt"), "CMake");
    assert.equal(languageName("notes.txt"), "Plain text");
  });

  test("a few dot files are shown; other hidden files and folders aren't", () => {
    for (const p of [".gitignore", "web/.editorconfig", ".dockerignore", ".gitattributes"]) {
      assert.ok(isTextFile(p), p);
      assert.ok(!isHiddenPath(p), p);
    }
    for (const p of [".env", ".git/config", ".vscode/settings.json", "a/.cache/x.ts", ".hidden.md", ".git/.gitignore"]) assert.ok(isHiddenPath(p), p);
    assert.ok(!isHiddenPath("src/main.ts"));
  });
});
