// 照片存储端口（#466 从 ports.ts 拆出）。

/** 照片存储：返回引用（ref），内容不进 Core。 */
export interface PhotoStore {
  put(data: Uint8Array | string, contentType?: string): Promise<string>;
  /**
   * 按 ref 读回内容；未知 ref（含非法格式，如路径穿越）返回 undefined，
   * 不抛错（app/core/photo-store-contract.ts 的契约约定）。
   */
  get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined>;
}
