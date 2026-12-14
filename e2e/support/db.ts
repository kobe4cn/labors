// e2e 测试进程用的数据库入口（#194）：指向 run.ts 建好（已迁移、已 seed）
// 的库，连接串由 run.ts 通过 DATABASE_URL 注入——测试自己不读 .env、
// 不跑迁移，避免 drizzle.config.ts 把本地 .env 混进来。
//
// 注意：本文件会被 playwright 测试进程 import，进程环境里必须已经设好
// 与服务端相同的 SESSION_SECRET 和 S3_*（run.ts 负责）：前者不一致时
// app/auth 侧算出的验证码哈希与服务端对不上；后者不一致时预置的照片
// 服务端读不到（见 e2ePhotoStore）。
import { Pool } from "pg";

import {
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
} from "../../app/core/fakes";
import { withInstantPayment } from "../../app/core/fakes/instant-payment";
import { createMarketplace } from "../../app/core/marketplace";
import { createDisputes } from "../../app/core/dispute";
import type { PhotoStore } from "../../app/core/ports";
import { createS3Client, S3PhotoStore } from "../../app/photos/s3-photo-store";
import { PostgresRepository } from "../../app/db/postgres-repository";
import { PostgresDisputeStore } from "../../app/db/postgres-dispute-store";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("e2e 缺少 DATABASE_URL：应由 npm run e2e（e2e/run.ts）注入");
}

/** 测试进程共用的连接池；进程退出时由 playwright 自动收尾。 */
export const pool = new Pool({ connectionString: databaseUrl });

/** 走真实 PostgreSQL 适配器的 Repository（ADR 0005：服务端不回退 fake）。 */
export const repo = new PostgresRepository(pool);

// 测试进程共用的 S3 客户端：marketplace() / disputes() 每次调用都取一份
// 照片存储，各建客户端的话每个都会留一条到桩的 keep-alive 连接到进程结束。
// 测试进程不是 Web 进程，不受「Web 进程不保存跨请求状态」的约束。
let photoClient: ReturnType<typeof createS3Client> | undefined;

/**
 * 测试进程的照片存储（#1356）：与服务端同一个 S3 桩、同一个 bucket——
 * S3_* 由 run.ts 注入，服务端的生产组装（photo-store.server.ts）读的是
 * 同一组变量。缺任何一个直接抛错，不回落磁盘：回落了预置的照片服务端
 * 读不到，页面上只是莫名其妙的 404。
 */
export function e2ePhotoStore(): PhotoStore {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "e2e 缺少 S3_*：应由 npm run e2e（e2e/run.ts）注入，指向进程内 S3 桩",
    );
  }
  photoClient ??= createS3Client({
    endpoint,
    accessKeyId,
    secretAccessKey,
    region: process.env.S3_REGION || undefined,
  });
  return new S3PhotoStore({ client: photoClient, bucket });
}

/**
 * 组装走真实命令的 Marketplace（后续主链路步骤用，#194 只做登录）：
 * 依赖注入与 app/db/seed-demo.ts 的工厂一致——repo 是同一个库，付款 /
 * 通知 / 翻译 / 短信用 fake（e2e 不产生真实外发），照片走真实的
 * S3PhotoStore 传到 run.ts 起的 S3 桩（e2ePhotoStore），时钟用真实墙钟。
 */
export function marketplace() {
  // #693：withInstantPayment 在 Fake 网关下模拟支付 webhook。
  return withInstantPayment(
    createMarketplace({
      clock: { now: () => new Date() },
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: e2ePhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
}

/**
 * 组装走真实命令的 Disputes 门面（#824 的 Rework 支线夹具用）：依赖注入
 * 与 marketplace() 同一套（repo、真实墙钟、同一个 S3 桩），store 用
 * PostgresDisputeStore——与服务端 getServerDisputes 同一个表。
 */
export function disputes() {
  return createDisputes({
    clock: { now: () => new Date() },
    repo,
    store: new PostgresDisputeStore(pool),
    photos: e2ePhotoStore(),
  });
}
