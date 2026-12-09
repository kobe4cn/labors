import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { PhotoStore } from "../core/ports";

/**
 * 照片 ref 的形状：randomUUID() 的小写 36 位 UUID。
 * ref 直接当文件名用，先过这道校验再拼路径，把路径穿越挡在文件系统之外；
 * 读取路由（后续子票）也复用它校验用户传来的 ref。
 */
const PHOTO_REF_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidPhotoRef(ref: unknown): boolean {
  // 先判类型再跑正则：RegExp.test 会把 [uuid] 这样的数组强转成字符串
  // 放行，对 Symbol 直接抛 TypeError。
  return typeof ref === "string" && PHOTO_REF_PATTERN.test(ref);
}

/**
 * 本地磁盘的照片存储（#78）：数据写 `<dir>/<ref>`，
 * contentType 另存 `<dir>/<ref>.json`（没传就不写，读回 undefined）。
 * ref 用 randomUUID() 而不是计数器——重启后会撞号。
 * 构造函数不做 I/O（首次 put 才 mkdir），模块加载时建实例也安全。
 */
export class DiskPhotoStore implements PhotoStore {
  constructor(private readonly dir: string) {}

  async put(
    data: Uint8Array | string,
    contentType?: string,
  ): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const ref = randomUUID();
    const bytes =
      typeof data === "string" ? new TextEncoder().encode(data) : data;
    await Promise.all([
      writeFile(path.join(this.dir, ref), bytes),
      // 只在传了 contentType 时写 sidecar，读回时缺文件即 undefined。
      contentType === undefined
        ? Promise.resolve()
        : writeFile(
            path.join(this.dir, `${ref}.json`),
            JSON.stringify({ contentType }),
            "utf8",
          ),
    ]);
    return ref;
  }

  async get(
    ref: string,
  ): Promise<{ data: Uint8Array; contentType?: string } | undefined> {
    if (!isValidPhotoRef(ref)) {
      return undefined;
    }
    let buffer;
    try {
      buffer = await readFile(path.join(this.dir, ref));
    } catch (err) {
      if (isENOENT(err)) {
        return undefined;
      }
      throw err;
    }
    // sidecar 可以没有（put 时没传 contentType）
    const sidecar = await readFile(
      path.join(this.dir, `${ref}.json`),
      "utf8",
    ).catch(() => undefined);
    return {
      data: new Uint8Array(buffer),
      contentType: parseContentType(sidecar),
    };
  }
}

function isENOENT(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/** sidecar 损坏（不是合法 JSON 或没有字符串 contentType）时当作没存过。 */
function parseContentType(sidecar: string | undefined): string | undefined {
  if (sidecar === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(sidecar);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof (parsed as { contentType?: unknown }).contentType === "string"
    ) {
      return (parsed as { contentType: string }).contentType;
    }
  } catch {
    // 落到下面的 undefined
  }
  return undefined;
}
