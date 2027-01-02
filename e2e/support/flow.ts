// 主链路 e2e 的业务夹具（#231）：UI 走不通的步骤由测试进程直调真实
// Marketplace 命令补数据。发布走 publishJob（真实扣款经 fake 网关、真实
// 账本 SECURED + FEE 两条），不直接写 jobs 表——列表页 / 详情页的
// Service Fee 取账本里的 FEE 条目，绕过 publishJob 的单查不到费。发布页
// 的 UI 发布要等在线支付网关（spec 里是 test.fixme），主链路的 Job 都从
// 这里来。#232 起本文件还代 Worker / Requester 推进 Assignment（Grab、
// Check-in、提交 / 重交 Completion Evidence、验收、打回）：这些页面的
// UI 由 #235 / #238 / #239 补，落地后这里的推进函数逐步退役。
import { randomUUID } from "node:crypto";

import type {
  Assignment,
  Clock,
  GeoFix,
  Job,
  LocalizedText,
  Organization,
  WorkerCredential,
} from "../../app/core/ports";

import { commandsFor } from "../../app/auth/commands";
import type { MoneyVerdictKind } from "../../app/core/dispute";
import type { PhotoUpload } from "../../app/core/marketplace/context";
import { assertCents } from "../../app/core/money";
import type { WarrantyClaim } from "../../app/core/warranty-claim";
import {
  disputes,
  e2ePhotoStore,
  marketplace,
  marketplaceWithInbox,
  moveJobStartToSoon,
  pool,
  repo,
  warrantyClaims,
} from "./db";

/** 1×1 灰色 PNG，充当 Before Photo / 完工照片 / 打回照片（写法同 seed-demo）。 */
const PLACEHOLDER_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

/**
 * UI 上传用的同一张占位图（#320 的 Worker 表单用例）：setInputFiles 的
 * buffer 形式，与命令侧夹具同一张图，省得 spec 里再抄一份 base64。
 */
export const PLACEHOLDER_PHOTO = {
  name: "placeholder.png",
  mimeType: "image/png",
  buffer: Buffer.from(PLACEHOLDER_PNG),
};

/**
 * 1×1 灰色 JPEG（#320 Browser check：签到上传 jpg，/photos/:ref 回
 * image/jpeg）。由 ImageMagick `convert -size 1x1 xc:gray -strip` 生成。
 */
export const PLACEHOLDER_JPEG_PHOTO = {
  name: "placeholder.jpg",
  mimeType: "image/jpeg",
  buffer: Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AH//Z",
    "base64",
  ),
};

/** 夹具里的完工说明 / 打回理由都存英文原文（用户内容保存原文，GLOSSARY）。 */
const en = (text: string): LocalizedText => ({ text, lang: "en" });

/** publishE2eJob 的错开序号（#479）：进程内自增，见 publishE2eJob 注释。 */
let nextJobSlot = 0;

/**
 * 以 requesterId 发布主链路用的 Job：价格 NZ$120.00，Service Fee 按
 * general-repair 预置 Category 的 生效全局费率 5% + $0 是 NZ$6.00。时间窗 start
 * 取明天（再按发布序号错开 3 小时，#479）、end 再过 2 小时——
 * publishJob 要求 start 不早于现在、不晚于 60 天后（app/core/marketplace.ts
 * 的 MAX_PUBLISH_LEAD_MS）。title 默认
 * 第一张 Job 的标题；Dispute 支线的第二张 Job 要换标题，否则列表页按
 * 标题断言会命中两行。Category 用 general-repair（不要换 plumbing：
 * Operator 用例（main-flow.spec.ts）会改它的参数）；categoryId 参数只给
 * 需要别的快照的用例传（#329 质保用 delivery 覆盖 N = 0）。
 * requiredCredentials 只给要验 Credential 拦截的用例传（#501）：Core 的
 * publishJob 会校验类型 id（须启用中），预置类型见 drizzle 迁移。
 */
export async function publishE2eJob(
  requesterId: string,
  title = "E2E main flow job",
  categoryId = "general-repair",
  requiredCredentials?: string[],
  // 内容翻译（#807）：中文标题 / 描述的单走这里（描述 lang 标 zh-CN，
  // 英文界面的阅读者打开时语言不同）；不传时用默认英文描述。
  description?: LocalizedText,
  // 取货地址的 suburb / city（#1829）：默认仍是 Mount Wellington（离
  // 种子 Worker 的常驻 Ōtāhuhu 约 3.5 km）；排序用例传 Ōtāhuhu 发一张
  // 更近的单。street / postcode 固定——Grab 前不进 Worker 视图（#164）。
  address?: { suburb: string; city: string },
  // 取货/送达坐标（#1903）：可选，透传给 publishJob（生产里只由服务端
  // 按 AddressFinder 地址 id 回查写入）。#1903 的 Worker 提示用例造带
  // 精确坐标的施工单 / 送货单。
  coordinates?: {
    addressLat?: number;
    addressLng?: number;
    dropoffLat?: number;
    dropoffLng?: number;
  },
  // Job 发布照片（#2269，#1492 拆 6/6）：可选，透传给 publishJob 的
  // photos——走真实的 validateJobPhotos 校验与 PhotoStore.put（e2e 的
  // S3 桩，服务端 /photos/:ref 读得到），refs 落 job_photos。发布页 UI
  // 在 e2e 的生产构建里发布不了（无支付网关 503），带照片的 Job 都从
  // 这里来；测试图用 PLACEHOLDER_JPEG_PHOTO（写法同
  // raiseE2eDisputeWithPhoto）。
  photos?: readonly PhotoUpload[],
): Promise<Job> {
  // #479：同一 Worker 抢两张 Time Window 重叠的单会被 Core 拦截，每张
  // 发布的单按序号错开 3 小时（每张 2 小时，首尾不相接），主链路里
  // worker-1 抢多张就互不冲突。仍在「明天」、离 60 天上限很远。
  const slot = nextJobSlot++;
  const start = new Date(
    Date.now() + 24 * 60 * 60 * 1000 + slot * 3 * 60 * 60 * 1000,
  );
  return publishMainFlowJob(
    requesterId,
    title,
    categoryId,
    {
      start,
      end: new Date(start.getTime() + 2 * 60 * 60 * 1000),
    },
    requiredCredentials,
    description,
    address,
    coordinates,
    photos,
  );
}

/**
 * 发布一张与 reference 的 Time Window 完全重叠的单（#483 的
 * timeWindowOverlap 用）：其余字段同 publishE2eJob。并发上限不在 e2e 验
 *（e2e/run.ts 把 newcomer 上限放宽到 10，见 #482），交给路由测试。
 */
export function publishE2eOverlappingJob(
  requesterId: string,
  reference: Job,
  title = "E2E overlapping job",
): Promise<Job> {
  return publishMainFlowJob(
    requesterId,
    title,
    "general-repair",
    reference.timeWindow,
  );
}

/**
 * 发布一张指定 Category 与 Time Window 的单（#2079 自动抢单场景 e2e 用）：
 * 其余字段同 publishE2eJob（价格 NZ$120、默认 Mount Wellington 地址）。
 * 起止时间由调用方保证在同一个 Pacific/Auckland 本地日（自动抢单规则的
 * 时段条件要求，app/core/auto-grab-match.ts）且 start 不早于现在
 * （publishJob 校验）。走 marketplace()：包了 withInstantPayment，发布后
 * 同步 confirmJobPayment，返回时 Job 已 open、不用另外调付款 helper。
 */
export function publishE2eJobInWindow(
  requesterId: string,
  title: string,
  categoryId: string,
  timeWindow: { start: Date; end: Date },
  // 取货地址的 suburb / city（#1829），可选：默认仍是 Mount Wellington。
  address?: { suburb: string; city: string },
): Promise<Job> {
  return publishMainFlowJob(
    requesterId,
    title,
    categoryId,
    timeWindow,
    undefined,
    undefined,
    address,
  );
}

/** publishE2eJobStartingSoon 上一张的开始时间（毫秒），保证逐张递增。 */
let lastSoonStartMs = 0;

/**
 * 发布一张开始时间临近（约 1 小时后）的单（#3089）：抢单页分页后一页
 * 30 张、默认按开始时间升序（距离排序时距离相同也按开始时间），
 * publishE2eJob 的「明天 + 序号 × 3 小时」在共用库里会被早发的单挤出
 * 第 1 页。必须停在列表第 1 页断言的用例（实时更新不刷新、本页按距离
 * 重排、地图只画当前页、loader 整页数据）用这个发单，排到第 1 页。
 * 逐张至少错开 1 分钟，同一用例里先发的排在前面；每张 2 小时，同一
 * Worker 抢其中两张会时间窗重叠，这类用例别用它。其余字段同
 * publishE2eJob。
 */
export function publishE2eJobStartingSoon(
  requesterId: string,
  title: string,
  categoryId = "general-repair",
  address?: { suburb: string; city: string },
): Promise<Job> {
  const startMs = Math.max(Date.now() + 60 * 60 * 1000, lastSoonStartMs + 60 * 1000);
  lastSoonStartMs = startMs;
  return publishE2eJobInWindow(
    requesterId,
    title,
    categoryId,
    { start: new Date(startMs), end: new Date(startMs + 2 * 60 * 60 * 1000) },
    address,
  );
}

/**
 * 发布一张 Time Window 现在就开着的单（#1065 的免责退出支线）：start 取
 * 3 秒后（publishJob 拒绝 start 早于现在，留 3 秒余量给发布请求本身），
 * end 再过 8 小时。免责退出要 Call-out Fee 就得在 [start, end] 内带定位
 * Check-in（callOutFeeFor），而 e2e 的时钟是真实墙钟，所以窗口必须把
 * 「现在」包进去。调用方要用 expect.poll 等 Date.now() 越过 start 再
 * Check-in（见 main-flow.spec.ts 的免责退出用例）；其余字段同
 * publishE2eJob。
 */
export function publishE2eJobWithOpenWindow(
  requesterId: string,
  title: string,
): Promise<Job> {
  const start = new Date(Date.now() + 3 * 1000);
  return publishMainFlowJob(requesterId, title, "general-repair", {
    start,
    end: new Date(start.getTime() + 8 * 60 * 60 * 1000),
  });
}

/** publishE2eJob / publishE2eOverlappingJob 共用的发布载荷：除时间窗外
 *  字段固定，各字段的约束见 publishE2eJob 的注释。requiredCredentials
 *  （#501）只在给了时才带上，不传则 Job 上没有这个键（Core 的
 *  normalizeRequiredCredentials 把 undefined 和 [] 同等对待）。 */
function publishMainFlowJob(
  requesterId: string,
  title: string,
  categoryId: string,
  timeWindow: { start: Date; end: Date },
  requiredCredentials?: string[],
  description: LocalizedText = en("Job published by the e2e main-flow fixture."),
  // 取货地址的 suburb / city（#1829），可选：默认仍是 Mount Wellington。
  address?: { suburb: string; city: string },
  // 取货/送达坐标（#1903），可选：逐字段透传（给了才写键，与
  // publishJob 的落库一致：两项都有才成对写入由调用方保证）。
  coordinates?: {
    addressLat?: number;
    addressLng?: number;
    dropoffLat?: number;
    dropoffLng?: number;
  },
  // Job 发布照片（#2269）：undefined 时整个键不带（与 requiredCredentials
  // 同一口径，publishJob 按 validateJobPhotos 的 undefined = 无照片）。
  photos?: readonly PhotoUpload[],
): Promise<Job> {
  return marketplace().publishJob({
    requesterId,
    title,
    description,
    price: 12000,
    categoryId,
    timeWindow,
    // 地址（#387）：Worker 命令按可见性过滤，没地址 / 查不到 suburb 的
    // Job 种子 Worker 看不到。默认 Mount Wellington 距种子资料的常驻
    // Ōtāhuhu 中心点约 3.5 km（suburb 中心点估算，#1828 列表距离的单测
    // 口径），半径 50km 内，全部可见；调用方可换 suburb / city（#1829，
    // 要在 50km 服务半径内）。street / postcode 不进 Worker 的
    // 抢单前视图（#164），取值无所谓。
    address: {
      street: "1 Smoke Test Lane",
      suburb: address?.suburb ?? "Mount Wellington",
      city: address?.city ?? "Auckland",
      postcode: "1060",
    },
    // 送货字段（#474）：delivery 类必填（#329 的 0 天质保用例经这里
    // 发 delivery 单），取值同 app/db/seed-demo.ts 的演示单。
    ...(categoryId === "delivery"
      ? {
          delivery: {
            dropoff: {
              street: "128 Ponsonby Road",
              suburb: "Ponsonby",
              city: "Auckland",
              postcode: "1011",
            },
            pickupReference: "PM-48213",
            cargoSize: "12 lengths of 4.8 m timber",
            cargoWeightKg: 180,
          },
        }
      : {}),
    // 所需 Credential（#501）：undefined 时整个键不带。
    ...(requiredCredentials !== undefined ? { requiredCredentials } : {}),
    // 坐标（#1903）：undefined 时整个键不带。
    ...(coordinates?.addressLat !== undefined
      ? { addressLat: coordinates.addressLat }
      : {}),
    ...(coordinates?.addressLng !== undefined
      ? { addressLng: coordinates.addressLng }
      : {}),
    ...(coordinates?.dropoffLat !== undefined
      ? { dropoffLat: coordinates.dropoffLat }
      : {}),
    ...(coordinates?.dropoffLng !== undefined
      ? { dropoffLng: coordinates.dropoffLng }
      : {}),
    // 照片（#2269）：undefined 时整个键不带。
    ...(photos !== undefined ? { photos } : {}),
  });
}

/**
 * 取号段里下一个没用过的 NZBN（#3917 问题 1）：prefix 10 位、尾号 3 位，
 * 范围 [first, last]。号从库里现查——号段内最大的尾号 + 1，库里没有或
 * 都低于 first 就取 first——进程里不留计数器：整个 e2e 共用一个库、只在
 * 开跑时 TRUNCATE 一次，用例失败后 Playwright 换新 worker 进程，模块级
 * 计数器归零重来，会撞上一轮已建的 organizations_nzbn_unique。
 *
 * 取号和随后的插入不在同一个事务里：e2e 固定 workers: 1，没有并发取号；
 * 唯一约束仍是兜底，不加重试。号段用完直接抛写明号段的 Error，不去撞
 * 唯一约束（OrganizationNzbnTakenError 看不出是号段满了）。
 */
export async function nextUnusedNzbn(
  prefix: string,
  first: number,
  last: number,
): Promise<string> {
  const { rows } = await pool.query<{ max: string | null }>(
    "select max(nzbn) from organizations where nzbn like $1 || '%'",
    [prefix],
  );
  const max = rows[0]?.max ?? null;
  // 号段内的 NZBN 等长，文本序就是数值序。
  const tail = (n: number) => String(n).padStart(13 - prefix.length, "0");
  const next = Math.max(
    max === null ? first : Number(max.slice(prefix.length)) + 1,
    first,
  );
  if (next > last) {
    throw new Error(
      `NZBN 号段 ${prefix}${tail(first)}–${prefix}${tail(last)} 已用完`,
    );
  }
  return `${prefix}${tail(next)}`;
}

/**
 * 造一个 Organization（#748）：requester-1 当 admin Member，走真实仓库的
 * 单事务创建（#247）。种子里没有 Organization，主链路要自己造。以其名义
 * 发布 Job 用 publishE2eJob(org.id, …)：Organization 单的 requesterId 就是
 * orgId（ADR 0007），publishJob 不校验 requester 是不是用户、jobs 表也无
 * 该外键（app/auth/commands.test.ts 的 #490 用例同款写法）。
 */
// organizations_nzbn_unique（#3300）后同一 NZBN 不能建两家：整个 e2e
// 跑共享一个库（只在开跑时 TRUNCATE 一次），夹具每次调用取不同的 13 位
// NZBN，号段 9429035681200–999 避开 UI 注册用的 9429041… 段与 spec 里
// 写死的 9429039… 段。查库取号，worker 重启不归零（#3917）。
export async function seedE2eOrganization(
  name = "E2E Organization Ltd",
): Promise<Organization> {
  const nzbn = await nextUnusedNzbn("9429035681", 200, 999);
  return repo.createOrganizationWithAdmin(
    {
      name,
      nzbn,
      createdAt: new Date(),
    },
    "requester-1",
  );
}

/** Requester 在 Grab 前改价（#855 的 priceChanged 用例）：走真实
 *  changeJobPrice，不直接写 jobs 表。加价在 core 里只记待补付
 *  （#2041），e2e 夹具包了 withInstantPayment，加价立即到账生效、
 *  返回 changed。newPriceCents 是整数分。 */
export async function changeE2eJobPrice(
  requesterId: string,
  jobId: string,
  newPriceCents: number,
): Promise<Job> {
  const result = await marketplace().changeJobPrice(
    requesterId,
    jobId,
    assertCents(newPriceCents),
  );
  if (result.kind !== "changed") {
    throw new Error(
      `changeE2eJobPrice: job ${jobId} top-up still pending; e2e marketplace must be wrapped with withInstantPayment`,
    );
  }
  return result.job;
}

/** Requester 在 Grab 前取消 Job（#1415 的「无法抢单」用例）：走真实
 *  cancelJob（open → cancelled，退款经 fake 网关、账本补记），不直接写
 *  jobs 表。 */
export function cancelE2eJob(
  requesterId: string,
  jobId: string,
): Promise<Job> {
  return marketplace().cancelJob(requesterId, jobId);
}

/** Worker 按一口价 Grab（先到先得）：Job open → Assignment grabbed。 */
export function grab(workerId: string, jobId: string): Promise<Assignment> {
  return marketplace().grab(workerId, jobId);
}

/** Worker 放弃履约（Abandonment，#631）：grabbed / checkedIn → withdrawn
 *  并写 abandonedAt；开工前放弃 Job 回 open、扣 Reliability（#898 的
 *  暂停用例靠它连造三次放弃）。 */
export function abandon(
  workerId: string,
  assignmentId: string,
): Promise<Assignment> {
  return marketplace().abandon(workerId, assignmentId);
}

/** Worker 到场 Check-in（附 Before Photo）：grabbed → checkedIn。location
 *  给设备定位（#1065 的免责退出支线要靠它拿 Call-out Fee），不传同「未
 *  提供定位」——callOutFeeFor 按 0 算。 */
export async function checkIn(
  workerId: string,
  assignmentId: string,
  location?: GeoFix,
): Promise<Assignment> {
  // 签到前把 Time Window 开始时间挪近（#1616，#1541 拆 2/6）：publishE2eJob
  // 把 start 设在 24 小时以后，#1618 上线「最早在 Time Window 开始前 1 小时
  // 签到」后签到会被拒；开放窗口单（publishE2eJobWithOpenWindow）已够近，
  // helper 自己跳过。走到这里本单已 Grab，挪窗不会再撞时间重叠检查。
  const assignment = await repo.getAssignment(assignmentId);
  if (assignment !== undefined) {
    await moveJobStartToSoon(assignment.jobId);
  }
  return marketplace().checkIn(workerId, assignmentId, {
    // 照片带拍摄时间（#666）：e2e 用真实墙钟，取当前时刻在核对窗口内
    beforePhotos: [{ data: PLACEHOLDER_PNG, capturedAt: new Date() }],
    ...(location !== undefined ? { location } : {}),
  });
}

/** Grab 后紧接着 Check-in：不需要中间断言「Grabbed」的支线一步到位。 */
export async function grabAndCheckIn(
  workerId: string,
  jobId: string,
): Promise<Assignment> {
  const assignment = await grab(workerId, jobId);
  return checkIn(workerId, assignment.id);
}

/**
 * 提交凭证 / 验收 / 打回三个夹具共用的单调时钟（#3934，#3917 拆 2）：
 * 连续调用时记下的时刻严格递增——同一毫秒内的下一次调用挪到后 1 毫秒，
 * 两次调用之间不需要等待。只看真实墙钟时，测试进程里背靠背的几次命令会
 * 落在同一毫秒：提交、打回、重交三者同刻时，上一版凭证会被
 * jobEventTimeline 当成重复行吞掉，同刻排序（#3934）也管不到这一种。
 * 夹具记下的时刻各不相同，运营事件记录才按真实先后、一行不少。
 *
 * 只给这三个夹具用：它们不读写 system_state，时钟超前几毫秒无害。会调
 * advanceToNow 的夹具（advanceRefunds 等）必须用真实墙钟——system_state
 * 是共享的，见 db.ts 的 marketplace()。照片 capturedAt 仍取真实墙钟，在
 * 核对窗口（grabbedAt 到 now 的 ±10 分钟）内。
 */
let monotonicLastMs = 0;
const monotonicClock: Clock = {
  now(): Date {
    monotonicLastMs = Math.max(Date.now(), monotonicLastMs + 1);
    return new Date(monotonicLastMs);
  },
};

/**
 * Worker 提交（或 Rework 后重交）Completion Evidence：
 * checkedIn / rejected → evidenceSubmitted。note 可换（#807：中文完工
 * 说明的单走这里，lang 标 zh-CN），不传用默认英文。location 给设备定位
 * （#1523 的证据页定位用例），不传同「未提供定位」——别的用例靠这个默认。
 */
export function submitEvidence(
  workerId: string,
  assignmentId: string,
  note: LocalizedText = en("All done, photos attached."),
  location?: GeoFix,
): Promise<Assignment> {
  return marketplace(monotonicClock).submitCompletionEvidence(workerId, assignmentId, {
    photos: [
      { data: PLACEHOLDER_PNG, capturedAt: new Date() },
      { data: PLACEHOLDER_PNG, capturedAt: new Date() },
    ],
    note,
    ...(location !== undefined ? { location } : {}),
  });
}

/**
 * Requester 确认验收：evidenceSubmitted → accepted。actorId 是动手验收的
 * 操作成员的 userId（#3797 拆 2），写进 Assignment 的 acceptedBy；不传时
 * 不写键（同 72h 自动验收）。
 */
export function acceptAssignment(
  requesterId: string,
  assignmentId: string,
  actorId?: string,
): Promise<Assignment> {
  return marketplace(monotonicClock).accept(requesterId, assignmentId, actorId);
}

/**
 * Requester 对已验收的 Assignment 发起一张 Warranty Claim（#1543 的
 * 夹具）：走真实的命令门面——与服务端同一套校验、同一张 warranty_claims
 * 表。前提同命令本身：在质保期内、这张单没有未结束的 Claim。返回
 * Claim，调用方接着让 Worker 接受或拒绝（下面两个函数）。
 */
export function raiseWarrantyClaim(
  requesterId: string,
  assignmentId: string,
  description: string,
): Promise<WarrantyClaim> {
  return warrantyClaims().raise(requesterId, assignmentId, en(description));
}

/** 原 Worker 接受 Claim：open → accepted（返修中，仍是未结束的 Claim）。 */
export function acceptWarrantyClaim(
  workerId: string,
  claimId: string,
): Promise<WarrantyClaim> {
  return warrantyClaims().accept(workerId, claimId);
}

/** 原 Worker 拒绝 Claim：open → refused（已结束的 Claim，不挡再次发起）。 */
export function refuseWarrantyClaim(
  workerId: string,
  claimId: string,
): Promise<WarrantyClaim> {
  return warrantyClaims().refuse(workerId, claimId);
}

/** rejectOnce 的打回理由原文：运营事件记录的打回行详情列显示它（#3319）。 */
export const REJECT_ONCE_REASON =
  "Part of the job is not finished as described, please redo it.";

/**
 * Requester 打回一次：evidenceSubmitted → rejected；已有一次打回时再打回
 * 直接 → disputed（nextAfterRejection）。理由与照片走真实校验路径
 * （validateRejection：理由非空且无控制字符、照片至少一张）。照片故意
 * 传旧形式（裸字节，不带 contentType）：覆盖历史打回照片的读回路径
 * （#1402 起真实表单上传的打回照片带 contentType），不要改成对象形式。
 * actorId 是动手打回的操作成员的 userId（#3797 拆 1），写进打回记录的
 * rejectedBy；不传时不写键（同旧数据的读回）。
 */
export function rejectOnce(
  requesterId: string,
  assignmentId: string,
  actorId?: string,
): Promise<Assignment> {
  return marketplace(monotonicClock).reject(
    requesterId,
    assignmentId,
    { reason: en(REJECT_ONCE_REASON), photos: [PLACEHOLDER_PNG] },
    actorId,
  );
}

/**
 * Worker 提出待批准的 Variation（#403 拆 2/2 的免责退出支线）：直调真实
 * proposeVariation（金额与说明走真实校验）。UI 提出的路径已由 #399 的
 * 用例覆盖，这里只负责把单推到「有待批准项」。
 */
export function proposeVariation(
  workerId: string,
  assignmentId: string,
  input: { amount: number; note: string },
): Promise<Assignment> {
  return marketplace().proposeVariation(workerId, assignmentId, {
    amount: input.amount,
    note: en(input.note),
  });
}

/**
 * Worker 提出原文是 zh-CN、带英文版本的待批准 Variation（#809 拆 3/3）：
 * 直调真实 proposeVariation 并显式传 noteEn。e2e 的翻译上游是回 503 的桩
 * （#1359），UI 上用
 * 中文提出会被 #932 拒（拿不到英文版本），两页「以英文为准」的展示由
 * 这条支线覆盖（同 approveVariationE2e 的先例：测试进程直调、UI 只断言）。
 */
export function proposeVariationWithNoteEn(
  workerId: string,
  assignmentId: string,
  input: { amount: number; note: string; noteEn: string },
): Promise<Assignment> {
  return marketplace().proposeVariation(workerId, assignmentId, {
    amount: input.amount,
    note: { text: input.note, lang: "zh-CN" },
    noteEn: input.noteEn,
  });
}

/**
 * Requester 拒绝待批准的 Variation（#403 拆 2/2）：拒绝不动钱、不要
 * 网关，Requester 详情页也有「Reject」按钮（#602）；Worker 视角的支线
 * 由测试进程直调，省一次换登录。
 */
export function rejectVariation(
  requesterId: string,
  assignmentId: string,
): Promise<Assignment> {
  return marketplace().rejectVariation(requesterId, assignmentId);
}

/**
 * Worker 免责退出（#1065 的 e2e 支线）：最后一个 Variation 被拒后
 * withdrawn，Job 同事务转 cancelled（#963 起）。退出把 Call-out Fee
 * 结给 Worker（窗口内带定位 Check-in 过才有）并退回余款，账本由
 * callOutSettlement 落库；退出页还没落地，走测试进程直调（写法同
 * rejectVariation：Worker 视角的支线由夹具代做，省一次换登录）。
 */
export function withdrawAfterRejectedVariation(
  workerId: string,
  assignmentId: string,
): Promise<Assignment> {
  return marketplace().withdrawAfterRejectedVariation(
    workerId,
    assignmentId,
  );
}

/**
 * Operator 对 disputed 单下 Rework 裁决（#549，#824 的支线）：disputed →
 * rejected（保留 disputedAt），Dispute 记录写 reworkOrderedAt，不动钱。
 * Worker 随后 submitEvidence 重交即成 reworkSubmitted。
 */
export function orderRework(operatorId: string, assignmentId: string) {
  return disputes().orderRework(operatorId, assignmentId);
}

/**
 * Operator 对 disputed 单提交资金类裁决（#1295 财务确认用例的支线）：
 * 写待财务确认的裁决留痕、不动账本，后续由 finance Operator 在页面确认。
 */
export function submitMoneyVerdict(
  operatorId: string,
  assignmentId: string,
  verdict: { kind: MoneyVerdictKind; workerBps?: number },
) {
  return disputes().submitMoneyVerdict(operatorId, assignmentId, verdict);
}

/**
 * 另一位 finance Operator 确认已提交的资金类裁决（四眼原则，#1608）：
 * 分录与 resolvedAt 同一事务落库，Assignment 保持 disputed 但已结案，
 * Operator Dispute 列表不再选中这一行。确认人不能是提交人本人。给
 * 排在 main-flow 前面的独立 spec 结案用（#1904）：不结案的单会留在
 * 不按人过滤的 Dispute 列表里，改坏 #1210 写死行数的断言。
 */
export function confirmMoneyVerdict(
  financeOperatorId: string,
  assignmentId: string,
) {
  return disputes().confirmVerdict(financeOperatorId, assignmentId);
}

/**
 * finance Operator 驳回待确认的资金类裁决（#2407 的旧页面冲突支线）：
 * 走 core 门面，不带校验值，裁决回到未裁决、不动账本。驳回人不能是
 * 提交人本人（四眼原则）。
 */
export function rejectMoneyVerdict(
  financeOperatorId: string,
  assignmentId: string,
) {
  return disputes().rejectVerdict(financeOperatorId, assignmentId);
}

/**
 * Worker 带说明与一张照片发起 Dispute（#658 的 Dispute 照片门禁）：发起
 * Dispute 的页面还没有，走真实的命令层 commandsFor(worker).raiseDispute
 * ——与服务端同一套校验、同一个 S3 桩上传（e2ePhotoStore）、同一张
 * disputes 表。
 * 前提同命令本身：单是 rejected、本人、没进过 Dispute。照片用 JPEG
 * （带 contentType），/photos/:ref 回的 Content-Type 才有得比。返回
 * disputes.photo_refs 里这张照片的 ref（只在 Dispute 记录里，任何
 * Assignment 都不引用）。
 */
export async function raiseE2eDisputeWithPhoto(
  workerId: string,
  assignmentId: string,
): Promise<string> {
  const worker = await repo.getUser(workerId);
  if (worker === undefined) {
    throw new Error(`种子里没有 ${workerId}`);
  }
  const facade = disputes();
  await commandsFor(
    worker,
    marketplace(),
    undefined,
    undefined,
    facade,
  ).raiseDispute(assignmentId, {
    statement: en("The job was finished as described, see the photo."),
    photos: [
      {
        data: Uint8Array.from(PLACEHOLDER_JPEG_PHOTO.buffer),
        contentType: PLACEHOLDER_JPEG_PHOTO.mimeType,
      },
    ],
  });
  const ref = (await facade.get(assignmentId))?.photoRefs[0];
  if (ref === undefined) {
    throw new Error(`Dispute 记录里没有照片 ref：${assignmentId}`);
  }
  return ref;
}

/**
 * Requester 对 refused / timedOut 的 Warranty Claim 发起质保期 Dispute，
 * 附说明和一张照片（#1334）。发起入口的页面由后续子票接，这里走真实的
 * 命令层 commandsFor(requester).raiseWarrantyDispute——与服务端同一套
 * 门禁、输入校验和照片上传，写同一张 warranty_disputes 表。返回 Dispute。
 */
export async function raiseE2eWarrantyDisputeWithPhoto(
  requesterId: string,
  claimId: string,
  statement: string,
) {
  const requester = await repo.getUser(requesterId);
  if (requester === undefined) {
    throw new Error(`种子里没有 ${requesterId}`);
  }
  return commandsFor(
    requester,
    marketplace(),
    undefined,
    warrantyClaims(),
  ).raiseWarrantyDispute(claimId, {
    statement: en(statement),
    photos: [
      {
        data: Uint8Array.from(PLACEHOLDER_JPEG_PHOTO.buffer),
        contentType: PLACEHOLDER_JPEG_PHOTO.mimeType,
      },
    ],
  });
}

/**
 * Requester 批准待批准的 Variation（#602）：批准要经支付网关补付，e2e
 * 服务跑在生产构建上、只配了测试 Stripe key 且不放行（收款开关关着，
 * 动钱入口也按它放行，#2365），详情页不渲染「Approve」按钮（loader 的
 * paymentAvailable），所以由测试进程直调真实 approveVariation（fake 网关
 * 补付、真实账本落库），UI 只
 * 断言批准后的展示；拒绝不需要网关，仍走页面按钮。批准只记待补付
 *（#2186，ADR 0018），e2e 夹具包了 withInstantPayment：补付立即到账
 * 生效、返回 approved（Variation 当场被批准、Worker 收到一次批准通知）。
 */
export async function approveVariationE2e(
  requesterId: string,
  assignmentId: string,
): Promise<Assignment> {
  const result = await marketplace().approveVariation(
    requesterId,
    assignmentId,
  );
  if (result.kind !== "approved") {
    throw new Error(
      `approveVariationE2e: assignment ${assignmentId} top-up still pending; e2e marketplace must be wrapped with withInstantPayment`,
    );
  }
  return result.assignment;
}

/**
 * 批准 Variation 并把站内通知真实落库（#1780）：同 approveVariationE2e
 * 直调真实 approveVariation（UI 的「Approve」要网关），但通知渠道照生产
 * 组装写进 PostgreSQL，Worker 通知页能看到 variationResponded（#2186 起
 * 通知由 confirmTopUp 在到账时发）；返回短信出口记下的条数，供断言
 * 「批准不发短信」。
 */
export async function approveVariationWithInboxE2e(
  requesterId: string,
  assignmentId: string,
): Promise<{ assignment: Assignment; smsSent: number }> {
  const { commands, sms } = marketplaceWithInbox();
  const result = await commands.approveVariation(requesterId, assignmentId);
  if (result.kind !== "approved") {
    throw new Error(
      `approveVariationWithInboxE2e: assignment ${assignmentId} top-up still pending; e2e marketplace must be wrapped with withInstantPayment`,
    );
  }
  return { assignment: result.assignment, smsSent: sms.sent.length };
}

/**
 * 造一条待审核的 Worker Credential（#497 的 Operator 审核页）：Worker
 * 申请页是 #495、还没落地，主链路由测试进程经真实仓库直接插入 pending
 * 申请；证件照片走与 Marketplace 同一个 S3 桩（e2ePhotoStore），
 * /photos/:ref（#496 的 Operator 分支）读同一个桩。许可号由调用方给
 * （带唯一后缀，断言按整串匹配：同一轮里别的 spec 文件也往这张表造行，
 * 表里不是只有本 spec 的数据）。id 用随机 UUID、不看墙钟：同一个 spec
 * 里背靠背造两条时，两次调用只隔一次 put 和一次 insert，落在同一毫秒就
 * 撞主键（#3967，守卫见 credential-id-same-millisecond.spec.ts）；开跑时
 * 清表拦不住这种同一轮里的相撞。前缀 cred-e2e- 不改：审计记录显示的是
 * id 的前 8 位，用例按它断言。
 */
export async function submitE2eCredential(
  workerId: string,
  typeId: string,
  licenceNumber: string,
): Promise<WorkerCredential> {
  const photoRef = await e2ePhotoStore().put(PLACEHOLDER_PNG, "image/png");
  return repo.createWorkerCredential({
    id: `cred-e2e-${randomUUID()}`,
    workerId,
    typeId,
    licenceNumber,
    photoRef,
    status: "pending",
    submittedAt: new Date(),
  });
}
