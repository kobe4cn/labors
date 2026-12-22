import { beforeEach, describe, expect, it } from "vitest";

import { safePhotoContentType } from "./photo-content-type";
import type { PhotoStore } from "./ports";

/**
 * PhotoStore 契约用例：同一套用例分别跑 InMemoryPhotoStore
 * （app/core/fakes.test.ts）和 S3PhotoStore（对进程内 S3 桩，
 * scripts/s3-stub.test.ts），证明两个实现行为一致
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
  /**
   * put 没传 contentType 时 get 读回的值；不声明就是 undefined（内存实现）。
   * 对象存储总会给对象一个 Content-Type——SDK 在 PUT 不带 ContentType 时
   * 填 application/octet-stream（#1357 把契约挪到 S3 桩上时才发现）——
   * S3PhotoStore 原样返回存储值。不管存储填的是什么，都不能是白名单里的
   * 图片类型：读取路由只采信白名单值，类型以字节魔数为准
   * （app/core/photo-content-type.ts 的 photoResponseContentType）。
   */
  unsetContentType?: string;
}

export function photoStoreContract(
  name: string,
  make: () => Promise<PhotoStoreHandle>,
): void {
  describe(name, () => {
    let handle: PhotoStoreHandle;
    let store: PhotoStore;

    beforeEach(async () => {
      handle = await make();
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

    it("contentType 读回；put 没传时读回 unsetContentType（没声明就是 undefined），不会冒出图片类型", async () => {
      const withType = await store.put(new Uint8Array([1]), "image/jpeg");
      expect((await store.get(withType))?.contentType).toBe("image/jpeg");

      const withoutType = await store.put(new Uint8Array([2]));
      const readBack = (await store.get(withoutType))?.contentType;
      expect(readBack).toBe(handle.unsetContentType);
      expect(safePhotoContentType(readBack)).toBeUndefined();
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

    it("delete 之后 get 返回 undefined", async () => {
      const ref = await store.put(new Uint8Array([3]));
      // 先确认确实存进去了，下面的 undefined 不是本来就没存上。
      expect(await store.get(ref)).toBeDefined();

      await store.delete(ref);

      expect(await store.get(ref)).toBeUndefined();
    });

    it("delete 不存在的 ref 不报错（幂等）：删两次、删未知 ref 都照常 resolve", async () => {
      await expect(
        store.delete("00000000-0000-4000-8000-000000000000"),
      ).resolves.toBeUndefined();

      const ref = await store.put(new Uint8Array([4]));
      await store.delete(ref);
      await expect(store.delete(ref)).resolves.toBeUndefined();
      expect(await store.get(ref)).toBeUndefined();
    });

    it("delete 非法 ref（路径穿越等）不抛错", async () => {
      await expect(store.delete("../x")).resolves.toBeUndefined();
      await expect(
        store.delete("photo-1/../../etc/passwd"),
      ).resolves.toBeUndefined();
    });
  });
}
