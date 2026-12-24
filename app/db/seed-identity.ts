// 种子 / e2e 的核验记录写入（#2518）：把种子与 e2e 自建的 Worker 置成
// 「已核验」（#2756 起并带上工作权利公民），#2519 / #2756 的抢单门槛
// 上线后现有 e2e 与本地演示照常能用。只给
// db:seed、e2e 编排（run.ts）与 e2e 测试进程（support/db.ts）用，不在
// Store 端口上加方法——删证件照的正式接口是 #2532 的范围（本票
// sandcastle:decided 评论的决定），这里在 seed 专用模块里直接更新那一列。
// 正式代码约束：不引用 core/fakes，也不引用 *-contract.ts（测试代码）。
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";

import type { IdentityVerificationStore } from "../core/identity-verification";
import { localDayKey } from "../i18n/datetime";

import { PostgresIdentityVerificationStore } from "./postgres-identity-verification-store";
import * as schema from "./schema";

/**
 * 写种子核验记录所需的依赖：store 走正式端口，markIdPhotoDeleted 只在
 * seed 路径用（置 id_photo_deleted_at——占位照片指向不存在的对象，#2524
 * 的保留语义上算已删）。内存版传记录调用的函数，PG 版见 pgSeedIdentity。
 */
export type SeedIdentity = {
  store: IdentityVerificationStore;
  markIdPhotoDeleted(recordId: string, at: Date): Promise<void>;
};

// 两项假密文（不是真实姓名 / 证件号）：形状对齐 bank-account-crypto 的
// `v<版本>:<iv>:<tag>:<data>`（#2531 起 review 缺形状会拒），但不 import
// identity-verification-contract.ts——它属于测试代码，正式代码不能引用。
const SEED_LEGAL_NAME_ENC =
  "v1:AAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBB==:U2VlZExlZ2FsTmFtZUNpcGhlcnRleHQ=";
const SEED_ID_NUMBER_ENC =
  "v2:CCCCCCCCCCCCCCCC:DDDDDDDDDDDDDDDDDDDDDD==:U2VlZElkTnVtYmVyQ2lwaGVydGV4dA==";

/** 核验人写 operator-1：reviewed_by 没有指向 users 的外键，seed 里 Worker
 * 先于 operator-1 建（ACCOUNTS 顺序）也不受限。 */
const SEED_REVIEWER_ID = "operator-1";

// 占位 photo ref 用非 UUID 的固定值且每个 Worker 不同：UUID 形状的 ref
// 会被 findByPhotoRef / currentAvatarRef 当成真实照片（#2515 的 /photos
// 访问控制会去取一个不存在的对象）。
export function seedIdPhotoRef(workerId: string): string {
  return `seed-id-photo-${workerId}`;
}

export function seedSelfieRef(workerId: string): string {
  return `seed-selfie-${workerId}`;
}

/** 今天（新西兰当地日）加整年后的到期日：加年只动年份，2/29 收拢到 2/28。 */
function seedExpiresOn(today: string, years: number): string {
  const [year, month, day] = today.split("-");
  const targetYear = Number(year) + years;
  const lastDay = new Date(Date.UTC(targetYear, Number(month), 0)).getUTCDate();
  return `${targetYear}-${month}-${String(Math.min(Number(day), lastDay)).padStart(2, "0")}`;
}

/**
 * 确保 Worker 有一条 verified 且未过期、带工作权利的核验记录（幂等，
 * #2756 起工作权利并入抢单门槛）：最新记录已是 verified、带工作权利类型
 * 且 expiresOn >= today 就跳过；否则提交（新西兰公民）、通过审核、置
 * 证件照已删——身份已通过但工作权利为空的存量记录也走这里补上。已有
 * pending 记录时 submit 返回 already-pending——开发库不应出现这种情况，
 * 直接抛错（错误信息带 Worker id，便于定位是哪个账号）。
 */
export async function ensureSeedVerified(
  identity: SeedIdentity,
  workerId: string,
  now: Date,
): Promise<void> {
  const today = localDayKey(now);
  const latest = await identity.store.latestFor(workerId);
  if (
    latest !== undefined &&
    latest.status === "verified" &&
    latest.workRightsType !== undefined &&
    latest.expiresOn >= today
  ) {
    return;
  }
  const id = crypto.randomUUID();
  const submitted = await identity.store.submit({
    id,
    workerId,
    documentType: "nz_driver_licence",
    expiresOn: seedExpiresOn(today, 5),
    idPhotoRef: seedIdPhotoRef(workerId),
    selfieRef: seedSelfieRef(workerId),
    submittedAt: now,
    workRightsType: "citizen",
  });
  if (!submitted.ok) {
    throw new Error(
      `seed 核验记录提交失败：worker=${workerId} error=${submitted.error}`,
    );
  }
  const reviewed = await identity.store.review(id, {
    verified: true,
    reviewerId: SEED_REVIEWER_ID,
    at: now,
    legalNameEnc: SEED_LEGAL_NAME_ENC,
    idNumberEnc: SEED_ID_NUMBER_ENC,
  });
  if (!reviewed.ok) {
    throw new Error(
      `seed 核验审核失败：worker=${workerId} error=${reviewed.error}`,
    );
  }
  await identity.markIdPhotoDeleted(id, now);
}

/**
 * PostgreSQL 版 SeedIdentity（#2518）：store 走正式适配器；置证件照已删
 * 在这里直接更新列（同上，正式接口留给 #2532）。pool 与调用方共用同一个
 * （db:seed 的 getServerPool、e2e 的测试进程池），不另建连接池。
 */
export function pgSeedIdentity(pool: Pool): SeedIdentity {
  const db = drizzle(pool, { schema });
  return {
    store: new PostgresIdentityVerificationStore(pool),
    async markIdPhotoDeleted(recordId: string, at: Date): Promise<void> {
      await db
        .update(schema.workerIdentityVerifications)
        .set({ idPhotoDeletedAt: at })
        .where(eq(schema.workerIdentityVerifications.id, recordId));
    },
  };
}
