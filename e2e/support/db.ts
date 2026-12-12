// e2e 测试进程用的数据库入口（#194）：指向 run.ts 建好（已迁移、已 seed）
// 的库，连接串由 run.ts 通过 DATABASE_URL 注入——测试自己不读 .env、
// 不跑迁移，避免 drizzle.config.ts 把本地 .env 混进来。
//
// 注意：本文件会被 playwright 测试进程 import，进程环境里必须已经设好
// 与服务端相同的 SESSION_SECRET（run.ts 负责），否则 app/auth 侧算出的
// 验证码哈希与服务端对不上。
import { Pool } from "pg";

import {
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
} from "../../app/core/fakes";
import { withInstantPayment } from "../../app/core/fakes/instant-payment";
import { createMarketplace } from "../../app/core/marketplace";
import { createDisputes } from "../../app/core/dispute";
import { DiskPhotoStore } from "../../app/photos/disk-photo-store";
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

/**
 * 组装走真实命令的 Marketplace（后续主链路步骤用，#194 只做登录）：
 * 依赖注入与 app/db/seed-demo.ts 的工厂一致——repo 是同一个库，付款 /
 * 通知 / 翻译 / 短信用 fake（e2e 不产生真实外发），照片落在 run.ts 给的
 * 临时 PHOTO_DIR，时钟用真实墙钟。
 */
export function marketplace() {
  // #693：withInstantPayment 在 Fake 网关下模拟支付 webhook。
  return withInstantPayment(
    createMarketplace({
      clock: { now: () => new Date() },
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: new DiskPhotoStore(process.env.PHOTO_DIR ?? ".data/photos"),
      sms: new FakeSmsSender(),
    }),
  );
}

/**
 * 组装走真实命令的 Disputes 门面（#824 的 Rework 支线夹具用）：依赖注入
 * 与 marketplace() 同一套（repo、真实墙钟、同一个照片目录），store 用
 * PostgresDisputeStore——与服务端 getServerDisputes 同一个表。
 */
export function disputes() {
  return createDisputes({
    clock: { now: () => new Date() },
    repo,
    store: new PostgresDisputeStore(pool),
    photos: new DiskPhotoStore(process.env.PHOTO_DIR ?? ".data/photos"),
  });
}
