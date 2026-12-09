import { existsSync } from "node:fs";

import type { PhotoStore } from "../core/ports";
import { DiskPhotoStore } from "./disk-photo-store";
import { createS3Client, S3PhotoStore } from "./s3-photo-store";

/**
 * 服务端照片存储单例（#79）：页面统一从这里拿 PhotoStore。
 * 4 个 S3_* 变量都配了用 S3PhotoStore，全不配用 DiskPhotoStore（PHOTO_DIR，
 * 默认 .data/photos）；只配一部分直接报错，不让「配了一半静默落到磁盘」溜过去。
 *
 * 顶层不读环境变量、不建 S3Client：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建客户端的话没配 S3 连 build 都过不了（写法同
 * app/db/repository.server.ts）。
 */

// 空字符串按「没配」算；S3_REGION 可选，不参与「全配 / 全不配」判断。
const S3_ENV_VARS = [
  "S3_ENDPOINT",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;

const ALL_ENV_VARS = [...S3_ENV_VARS, "S3_REGION", "PHOTO_DIR"] as const;

let singleton: PhotoStore | undefined;
let singletonS3Client: ReturnType<typeof createS3Client> | undefined;

export function getServerPhotoStore(): PhotoStore {
  if (singleton) {
    return singleton;
  }
  // Vite dev 不把非 VITE_ 前缀的变量放进 process.env，本地开发从 .env 读
  //（写法同 repository.server.ts）。只在 undefined 时读：测试把值 stub 成
  // "" 时不能被本地 .env 覆盖。
  if (
    ALL_ENV_VARS.some((name) => process.env[name] === undefined) &&
    existsSync(".env")
  ) {
    process.loadEnvFile(".env");
  }
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
  if (endpoint && bucket && accessKeyId && secretAccessKey) {
    singletonS3Client = createS3Client({
      endpoint,
      accessKeyId,
      secretAccessKey,
      region: process.env.S3_REGION || undefined,
    });
    singleton = new S3PhotoStore({
      client: singletonS3Client,
      bucket,
    });
  } else if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) {
    singleton = new DiskPhotoStore(process.env.PHOTO_DIR || ".data/photos");
  } else {
    const missing = S3_ENV_VARS.filter((name) => !process.env[name]);
    throw new Error(
      `S3_* 环境变量只配了一部分，缺：${missing.join(", ")}。4 个要么全配（S3_ENDPOINT、S3_BUCKET、S3_ACCESS_KEY_ID、S3_SECRET_ACCESS_KEY），要么全不配（不配时照片存磁盘，PHOTO_DIR 默认 .data/photos）`,
    );
  }
  return singleton;
}

export async function closeServerPhotoStore(): Promise<void> {
  const closingClient = singletonS3Client;
  // 先清单例引用，S3 客户端顺手销毁（断开连接）。
  singleton = undefined;
  singletonS3Client = undefined;
  await closingClient?.destroy();
}
