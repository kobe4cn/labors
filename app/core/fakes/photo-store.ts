// 内存照片存储（#466 从 fakes.ts 拆出）。

import type { PhotoStore } from "../ports";

/**
 * 内存照片存储，记录上传、返回递增 ref（`photo-${n}`，业务测试断言这个格式）。
 * 字符串按 UTF-8 编码成 Uint8Array 保存，读出一律是 Uint8Array，
 * 与 S3 适配器行为一致（app/core/photo-store-contract.ts）。
 */
export class InMemoryPhotoStore implements PhotoStore {
  readonly puts: { ref: string; contentType?: string }[] = [];
  private nextRef = 1;
  private entries = new Map<
    string,
    { data: Uint8Array; contentType?: string }
  >();

  async put(
    data: Uint8Array | string,
    contentType?: string,
  ): Promise<string> {
    const ref = `photo-${this.nextRef++}`;
    this.puts.push({ ref, contentType });
    this.entries.set(ref, {
      data: typeof data === "string" ? new TextEncoder().encode(data) : data,
      contentType,
    });
    return ref;
  }

  async get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined> {
    return this.entries.get(ref);
  }

  async delete(ref: string): Promise<void> {
    this.entries.delete(ref);
  }
}
