import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { photoStoreContract } from "../core/photo-store-contract";
import { DiskPhotoStore, isValidPhotoRef } from "./disk-photo-store";

// 契约用例（app/core/photo-store-contract.ts）：每个用例一个全新的临时目录，
// reset 直接删目录（下一次 put 会重新 mkdir），顺带覆盖「首次 put 建目录」。
let tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "labors-disk-photo-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  tempDirs = [];
});

photoStoreContract("DiskPhotoStore", async () => {
  const dir = await makeTempDir();
  return {
    store: new DiskPhotoStore(dir),
    reset: async () => {
      await rm(dir, { recursive: true, force: true });
    },
  };
});

describe("DiskPhotoStore 持久化", () => {
  it("同一目录上新建实例（相当于重启后）仍能读到之前 put 的 ref", async () => {
    const dir = await makeTempDir();
    try {
      const data = new Uint8Array([9, 8, 7, 6]);
      const ref = await new DiskPhotoStore(dir).put(data, "image/png");
      // 不用计数器 ref，重启（新实例）后 UUID 也不会撞号。
      const restarted = new DiskPhotoStore(dir);
      expect(await restarted.get(ref)).toEqual({
        data,
        contentType: "image/png",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("isValidPhotoRef", () => {
  it("randomUUID 生成的 ref 合法；路径穿越、旧格式、大写都不合法", () => {
    expect(isValidPhotoRef(crypto.randomUUID())).toBe(true);
    expect(isValidPhotoRef("../x")).toBe(false);
    expect(isValidPhotoRef("photo-1")).toBe(false);
    expect(isValidPhotoRef(crypto.randomUUID().toUpperCase())).toBe(false);
    // 长度对但不是十六进制：也不合法（只挡形状，不查内容）
    expect(isValidPhotoRef("zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz")).toBe(false);
  });
});
