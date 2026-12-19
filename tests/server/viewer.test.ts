import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ViewerError, ViewerFiles } from "../../server/viewer.ts";
import { tempDir } from "../helpers.ts";

let dir: string;
beforeEach(async () => {
  dir = await tempDir("notes-viewer-");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const put = (rel: string, bytes: string | Buffer = "x"): void => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), bytes);
};

describe("viewer files", () => {
  const viewer = () => new ViewerFiles({ notesRoot: () => path.join(dir, "notes") });

  test("a folder lists its sub-folders and only the mode's files, in file-manager order", async () => {
    put("img10.png", "ten bytes!");
    put("img2.PNG");
    put("Img1.jpg");
    put("anim.gif");
    put("paper.pdf", "%PDF-1.4");
    put("notes.md");
    put("archive.zip");
    put(".hidden.png");
    put("b-sub/inner.png");
    put("A-sub/x.txt");
    put(".git/config");
    const images = await viewer().list(dir, "images");
    assert.equal(images.path, dir);
    assert.equal(images.parent, path.dirname(dir));
    assert.equal(images.sep, path.sep);
    assert.deepEqual(images.dirs, ["A-sub", "b-sub"]);
    assert.deepEqual(images.files.map((f) => f.name), ["anim.gif", "Img1.jpg", "img2.PNG", "img10.png"]);
    assert.equal(images.files[3].size, 10);
    assert.ok(images.files[3].mtimeMs > 0 && Number.isInteger(images.files[3].mtimeMs));
    assert.equal(images.more, false);
    assert.equal(images.select, null);
    assert.ok(images.places.some((p) => p.name === "Home"));
    assert.ok(images.places.some((p) => p.name === "Notes folder" && p.path === path.join(dir, "notes")));
    const tree = await viewer().list(dir, "images", true);
    assert.deepEqual(tree.dirs, ["A-sub", "b-sub"]);
    assert.deepEqual(tree.files, [], "folders only, for the tree");
    const pdfs = await viewer().list(dir, "pdf");
    assert.deepEqual(pdfs.files.map((f) => f.name), ["paper.pdf"]);
    assert.deepEqual(pdfs.dirs, ["A-sub", "b-sub"]);
  });

  test("a file's path lists its folder and selects the file; the wrong kind of file is refused", async () => {
    put("docs/paper.pdf");
    put("docs/scan.png");
    const l = await viewer().list(path.join(dir, "docs", "paper.pdf"), "pdf");
    assert.equal(l.path, path.join(dir, "docs"));
    assert.equal(l.select, "paper.pdf");
    await assert.rejects(viewer().list(path.join(dir, "docs", "scan.png"), "pdf"), (e: ViewerError) => e.status === 400 && /isn't a PDF/.test(e.message));
    // Quotes from "Copy as path" come off.
    assert.equal((await viewer().list(`"${path.join(dir, "docs")}"`, "images")).path, path.join(dir, "docs"));
  });

  test("paths must be absolute and exist", async () => {
    await assert.rejects(viewer().list("pictures/holiday", "images"), (e: ViewerError) => e.status === 400);
    await assert.rejects(viewer().list(path.join(dir, "nope"), "images"), (e: ViewerError) => e.status === 404);
    // No path: somewhere sensible that exists (Pictures or Documents, else home).
    const start = await viewer().list(null, "images");
    assert.ok(path.isAbsolute(start.path));
  });

  test("links are what they point at; broken ones are left out", { skip: process.platform === "win32" }, async () => {
    put("real/a.png");
    put("elsewhere/b.jpg");
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(dir, "real", "linked-folder"));
    fs.symlinkSync(path.join(dir, "elsewhere", "b.jpg"), path.join(dir, "real", "linked.jpg"));
    fs.symlinkSync(path.join(dir, "gone.png"), path.join(dir, "real", "broken.png"));
    const l = await viewer().list(path.join(dir, "real"), "images");
    assert.deepEqual(l.dirs, ["linked-folder"]);
    assert.deepEqual(l.files.map((f) => f.name), ["a.png", "linked.jpg"]);
  });

  test("file(): pictures and PDFs only, by absolute path", async () => {
    put("a.png");
    put("b.pdf");
    put("secret.txt");
    put("id_rsa");
    assert.deepEqual(await viewer().file(path.join(dir, "a.png")), { file: path.join(dir, "a.png"), type: "image/png" });
    assert.equal((await viewer().file(path.join(dir, "b.pdf"))).type, "application/pdf");
    for (const bad of ["secret.txt", "id_rsa"]) await assert.rejects(viewer().file(path.join(dir, bad)), (e: ViewerError) => e.status === 400, bad);
    await assert.rejects(viewer().file(path.join(dir, "missing.png")), (e: ViewerError) => e.status === 404);
    await assert.rejects(viewer().file(dir), (e: ViewerError) => e.status === 400, "a folder isn't a file");
    await assert.rejects(viewer().file("a.png"), (e: ViewerError) => e.status === 400, "relative");
    await assert.rejects(viewer().file(""), (e: ViewerError) => e.status === 400);
    fs.mkdirSync(path.join(dir, "folder.png"));
    await assert.rejects(viewer().file(path.join(dir, "folder.png")), (e: ViewerError) => e.status === 404, "a folder named like a picture");
  });
});
