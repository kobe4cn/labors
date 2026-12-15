import { existsSync } from "node:fs";

import {
  configured,
  S3_REQUIRED_ENV_VARS,
  s3RequiredMessage,
} from "../config/external-services";
import type { PhotoStore } from "../core/ports";
import { createS3Client, S3PhotoStore } from "./s3-photo-store";

/**
 * 服务端照片存储单例（#79）：页面统一从这里拿 PhotoStore。
 * 开发和生产是同一条规则（#1357，#1302 的 D3）：4 个必填的 S3_*
 *（名单 S3_REQUIRED_ENV_VARS，启动判定在 app/config/external-services.ts）
 * 缺任何一个都抛错、点名缺的变量，没有存本地磁盘的退路（Web 服务多实例，
 * 照片不能落在某一台的本机盘）。S3_REGION 可选：没配（空串、只有空白）
 * 时客户端用默认 region。
 *
 * 顶层不读环境变量、不建 S3Client：路由模块在 `npm run build` 时会被静态
 * 执行（collect exports），建客户端的话没配 S3 连 build 都过不了（写法同
 * app/db/repository.server.ts）。
 */

const ALL_ENV_VARS = [...S3_REQUIRED_ENV_VARS, "S3_REGION"] as const;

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
  // 读值用启动判定同一个 configured()：空串和只有空白算「没配」，值前后
  // 带空白时用 trim 后的值构造（#795），启动放行的配置这里不会报缺。
  const endpoint = configured(process.env.S3_ENDPOINT);
  const bucket = configured(process.env.S3_BUCKET);
  const accessKeyId = configured(process.env.S3_ACCESS_KEY_ID);
  const secretAccessKey = configured(process.env.S3_SECRET_ACCESS_KEY);
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    // 报错只列变量名，不带任何变量的值（密钥、bucket、endpoint 都不进
    // 日志）；每个缺的变量一条，文案与启动判定逐字相同。
    const missing = S3_REQUIRED_ENV_VARS.filter(
      (name) => !configured(process.env[name]),
    );
    throw new Error(
      `照片存储配置不完整，无法组装 PhotoStore：\n${missing.map((name) => `- ${s3RequiredMessage(name)}`).join("\n")}`,
    );
  }
  singletonS3Client = createS3Client({
    endpoint,
    accessKeyId,
    secretAccessKey,
    region: configured(process.env.S3_REGION),
  });
  singleton = new S3PhotoStore({
    client: singletonS3Client,
    bucket,
  });
  return singleton;
}

export async function closeServerPhotoStore(): Promise<void> {
  const closingClient = singletonS3Client;
  // 先清单例引用，S3 客户端顺手销毁（断开连接）。
  singleton = undefined;
  singletonS3Client = undefined;
  await closingClient?.destroy();
}
