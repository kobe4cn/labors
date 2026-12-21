// 客户端包 suburb 表泄露检查（#2459）的测试：smoke:prod 用它扫 build/client。
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findSuburbTableLeaks } from "./client-bundle-leak";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "client-bundle-leak-"));
  await mkdir(join(dir, "assets", "nested"), { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("findSuburbTableLeaks", () => {
  it("干净的产物返回空列表", async () => {
    await writeFile(join(dir, "assets", "entry.js"), "console.log('Auckland')");
    await writeFile(join(dir, "assets", "root.css"), "body{}");
    expect(await findSuburbTableLeaks(dir)).toEqual([]);
  });

  it.each([
    ["assets/chunk.js", "Manukau Heads"],
    ["assets/nested/chunk.js", "Conifer Grove"],
    ["assets/chunk.js.map", "Manukau Heads"],
    ["assets/root.css", "Conifer Grove"],
    ["assets/data.json", "Manukau Heads"],
    ["favicon.txt", "Conifer Grove"],
  ])("任何类型的文件含特征串都报出来：%s", async (name, marker) => {
    await writeFile(join(dir, "assets", "clean.js"), "export {}");
    await writeFile(join(dir, name), `x="${marker}"`);
    expect(await findSuburbTableLeaks(dir)).toEqual([name]);
  });
});
