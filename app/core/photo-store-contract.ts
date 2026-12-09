import { beforeEach, describe, expect, it } from "vitest";

import type { PhotoStore } from "./ports";

/**
 * PhotoStore 契约用例：同一套用例分别跑 InMemoryPhotoStore
 * （app/core/fakes.test.ts）和 DiskPhotoStore
 * （app/photos/disk-photo-store.test.ts），证明两个实现行为一致
 * （#78、ADR 0005 的思路：契约同时覆盖 fake 与真实适配器）。
 * 本文件不是测试文件（名字不带 .test.），由各实现的测试文件调用。
 *
 * 契约对非法 ref 的约定：get 一律返回 undefined（不抛错），读取路由
 * 可以放心把用户传的 ref 直接交给 store；两个实现都必须遵守。
 */

/** 每个用例拿一个干净的存储：make 建实例，reset 清掉上一条用例留下的数据。 */
export interface PhotoStoreHandle {
  store: PhotoStore;
  reset: () => Promise<void>;
}

export function photoStoreContract(
  name: string,
  make: () => Promise<PhotoStoreHandle>,
): void {
  describe(name, () => {
    let store: PhotoStore;

    beforeEach(async () => {
      const handle = await make();
      store = handle.store;
      await handle.reset();
    });

    it("put 存 Uint8Array，get 原样（逐字节）读回", async () => {
      const data = new Uint8Array([0, 1, 2, 253, 254, 255]);
      const ref = await store.put(data);
      const got = await store.get(ref);
      expect(got?.data).toEqual(data);
    });

    it("put 存字符串，get 按 UTF-8 字节读回", async () => {
      const ref = await store.put("完工证据 hyvää");
      const got = await store.get(ref);
      expect(got?.data).toEqual(
        new TextEncoder().encode("完工证据 hyvää"),
      );
    });

    it("contentType 读回；put 没传时是 undefined", async () => {
      const withType = await store.put(new Uint8Array([1]), "image/jpeg");
      expect((await store.get(withType))?.contentType).toBe("image/jpeg");

      const withoutType = await store.put(new Uint8Array([2]));
      expect((await store.get(withoutType))?.contentType).toBeUndefined();
    });

    it("连续两次 put 返回不同的 ref", async () => {
      const first = await store.put(new Uint8Array([1]));
      const second = await store.put(new Uint8Array([2]));
      expect(first).not.toBe(second);
    });

    it("未知 ref 返回 undefined", async () => {
      expect(await store.get("00000000-0000-4000-8000-000000000000")).toBeUndefined();
    });

    it("非法 ref（路径穿越等）返回 undefined，不抛错", async () => {
      expect(await store.get("../x")).toBeUndefined();
      expect(await store.get("photo-1/../../etc/passwd")).toBeUndefined();
    });
  });
}
