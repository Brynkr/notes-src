import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileName, folderOf, formatBytes, joinPath, naturalCompare, needsImgElement, pathCrumbs, sortFiles, viewerKindOf, viewerType } from "../../shared/viewer.ts";

describe("viewer files: kinds, order, paths", () => {
  test("which files each mode opens", () => {
    assert.equal(viewerType("a.JPG", "images"), "image/jpeg");
    assert.equal(viewerType("a.svg", "images"), "image/svg+xml");
    assert.equal(viewerType("a.pdf", "images"), null);
    assert.equal(viewerType("Report.PDF", "pdf"), "application/pdf");
    assert.equal(viewerType("a.png", "pdf"), null);
    for (const no of ["a.md", "a.tiff", "a.heic", "png", ".png", "a.pdf.exe", "constructor"]) {
      assert.equal(viewerType(no, "images"), null, no);
      assert.equal(viewerType(no, "pdf"), null, no);
    }
    assert.equal(viewerKindOf("x.webp"), "images");
    assert.equal(viewerKindOf("x.pdf"), "pdf");
    assert.equal(viewerKindOf("x.txt"), null);
    assert.equal(needsImgElement("a.GIF"), true);
    assert.equal(needsImgElement("a.jpg"), false);
  });

  test("file-manager order, and sorting by date or size with the name breaking ties", () => {
    assert.deepEqual(["img10.png", "img2.png", "IMG1.png", "b.png", "A.png"].sort(naturalCompare), ["A.png", "b.png", "IMG1.png", "img2.png", "img10.png"]);
    const f = (name: string, size: number, mtimeMs: number) => ({ name, size, mtimeMs });
    const files = [f("b", 5, 300), f("a", 5, 100), f("c", 1, 200)];
    assert.deepEqual(sortFiles(files, "name", false).map((x) => x.name), ["a", "b", "c"]);
    assert.deepEqual(sortFiles(files, "name", true).map((x) => x.name), ["c", "b", "a"]);
    assert.deepEqual(sortFiles(files, "date", false).map((x) => x.name), ["a", "c", "b"]);
    assert.deepEqual(sortFiles(files, "date", true).map((x) => x.name), ["b", "c", "a"]);
    assert.deepEqual(sortFiles(files, "size", false).map((x) => x.name), ["c", "a", "b"]);
    assert.deepEqual(files.map((x) => x.name), ["b", "a", "c"], "the list given is left alone");
  });

  test("paths: joining, names, folders and crumbs, with either separator", () => {
    assert.equal(joinPath("/home/me", "a.png", "/"), "/home/me/a.png");
    assert.equal(joinPath("/", "a.png", "/"), "/a.png");
    assert.equal(joinPath("C:\\", "a.png", "\\"), "C:\\a.png");
    assert.equal(joinPath("C:\\pics", "a.png", "\\"), "C:\\pics\\a.png");
    assert.equal(fileName("/home/me/a.png"), "a.png");
    assert.equal(fileName("C:\\pics\\a b.pdf"), "a b.pdf");
    assert.equal(fileName("/home/me/"), "me");
    assert.equal(folderOf("/home/me/a.png", "/"), "/home/me");
    assert.equal(folderOf("/a.png", "/"), "/");
    assert.equal(folderOf("C:\\a.png", "\\"), "C:\\");
    assert.equal(folderOf("C:\\pics\\a.png", "\\"), "C:\\pics");
    assert.deepEqual(pathCrumbs("/home/me/Pictures", "/"), [
      { name: "/", path: "/" },
      { name: "home", path: "/home" },
      { name: "me", path: "/home/me" },
      { name: "Pictures", path: "/home/me/Pictures" },
    ]);
    assert.deepEqual(pathCrumbs("/", "/"), [{ name: "/", path: "/" }]);
    assert.deepEqual(pathCrumbs("C:\\Users\\me", "\\"), [
      { name: "C:", path: "C:\\" },
      { name: "Users", path: "C:\\Users" },
      { name: "me", path: "C:\\Users\\me" },
    ]);
  });

  test("sizes read like a file manager's", () => {
    assert.equal(formatBytes(12), "12 bytes");
    assert.equal(formatBytes(2048), "2 KB");
    assert.equal(formatBytes(1.5 * 1024 * 1024), "1.5 MB");
    assert.equal(formatBytes(340 * 1024 * 1024), "340 MB");
    assert.equal(formatBytes(3.25 * 1024 ** 3), "3.3 GB");
  });
});
