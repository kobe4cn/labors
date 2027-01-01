// Marketplace 各业务模块共用的依赖上下文、照片上传类型与 putPhoto（#466 从 marketplace.ts 拆出）。

import type { DisputeStore } from "../dispute";
import { safePhotoContentType } from "../photo-content-type";
import type { WarrantyClaimStore } from "../warranty-claim";
import type {
  Clock,
  Notifier,
  PaymentGateway,
  PhotoStore,
  Repository,
  SmsSender,
} from "../ports";

export interface MarketplaceDeps {
  clock: Clock;
  repo: Repository;
  payments: PaymentGateway;
  notifier: Notifier;
  photos: PhotoStore;
  /**
   * 短信渠道：72 小时窗口剩 12 小时的验收提醒发给 Requester（#104）。
   */
  sms: SmsSender;
  /**
   * 注入的到期规则（Time Window 过期退款等），advanceToNow 按注册顺序
   * 执行；规则由后续票加入。72 小时自动 Acceptance（autoAcceptDue）、
   * 48 小时自动 Dispute（autoDisputeDue）与剩 12 小时验收提醒
   * （remindDue）是内置规则，不在这里注入（#99、#103、#104）。
   */
  dueRules?: Array<(now: Date) => Promise<void>>;
  /**
   * Dispute 记录的读取（#587）：rateAssignment 判断 disputed 的单是否
   * 结案要读它；getReliability 读该 Worker 的败诉事件（#897）与误判
   * 成立的 No-show 撤销集合（#2692）；autoDisputeDue 用
   * listReworkExpiring 一次查出 Rework 到期的候选（#2396）。
   * overturnedNoShowAssignmentIds 可缺（Partial）——缺省按「没有撤销」
   * 处理（#2692 前的既有行为），旧桩不用跟着改。lossEventsForWorkers
   * 同样可缺（#3861）——缺了 getReliabilities 退回逐人
   * lossEventsForWorker，结果不变、只是查询多。可选——缺省兜底成
   * 「永远查不到记录、没有败诉事件、没有 Rework 到期的候选」，disputed
   * 的单一律视为未结案、不可评（fail-closed，口径同 #576 getJobContact：
   * 缺依赖就拒绝，不跳过检查；accepted 的单不读它，不受影响）。生产由
   * marketplace.server.ts 传 Postgres 适配器。
   */
  disputes?: Pick<DisputeStore, "get" | "lossEventsForWorker" | "listReworkExpiring"> &
    Partial<
      Pick<DisputeStore, "overturnedNoShowAssignmentIds" | "lossEventsForWorkers">
    >;
  /**
   * Recovery 事件的读取（#1047）：getReliability 与 grab 的 Reliability
   * 拦截读该 Worker 拒绝返修 / 返修超时的事件；getReliabilities 整批
   * 一次读全部候选人的（#3862）。recoveryEventsForWorkers 可缺
   * （Partial）——缺了 getReliabilities 退回逐人
   * recoveryEventsForWorker，结果不变、只是查询多，旧桩不用跟着改。
   * 可选——缺省兜底成「没有 Recovery 事件」，不抛错；只读查询，不参与
   * 写流程。生产由 marketplace.server.ts 传 Postgres 适配器（与
   * Warranty Claim 流程共用同一个 store 单例）。
   */
  recoveries?: Pick<WarrantyClaimStore, "recoveryEventsForWorker"> &
    Partial<Pick<WarrantyClaimStore, "recoveryEventsForWorkers">>;
}

/**
 * createMarketplace 时从 deps 取出一次的依赖（#466）：原来是大闭包里的
 * 局部常量，拆成模块后由各业务模块的工厂共享同一个对象。
 */
export interface MarketplaceContext {
  readonly clock: Clock;
  readonly repo: Repository;
  readonly payments: PaymentGateway;
  readonly notifier: Notifier;
  readonly sms: SmsSender;
  readonly photos: PhotoStore;
  readonly dueRules: ReadonlyArray<(now: Date) => Promise<void>>;
  /** 见 MarketplaceDeps.disputes（#587、#897、#2692）：必填，缺省已在组装时兜底。 */
  readonly disputes: Pick<DisputeStore, "get" | "lossEventsForWorker" | "listReworkExpiring"> &
    Partial<
      Pick<DisputeStore, "overturnedNoShowAssignmentIds" | "lossEventsForWorkers">
    >;
  /** 见 MarketplaceDeps.recoveries（#1047）：必填，缺省已在组装时兜底。 */
  readonly recoveries: Pick<WarrantyClaimStore, "recoveryEventsForWorker"> &
    Partial<Pick<WarrantyClaimStore, "recoveryEventsForWorkers">>;
}

/** 与原 createMarketplace 开头的解构一致：只在创建时读一次 deps。 */
export function createMarketplaceContext(
  deps: MarketplaceDeps,
): MarketplaceContext {
  const { clock, repo, payments, notifier, sms, photos } = deps;
  const dueRules = deps.dueRules ?? [];
  return {
    clock,
    repo,
    payments,
    notifier,
    sms,
    photos,
    dueRules,
    disputes:
      deps.disputes ?? {
        get: async () => undefined,
        // #897：没注入 Dispute 存储时按「没有败诉事件」处理，不抛错。
        lossEventsForWorker: async () => [],
        // #2396：没注入时按「没有 Rework 到期的候选」处理，自动退回
        // 空转（不抛错），已有的行为不变。
        listReworkExpiring: async () => [],
        // #2692：没注入时按「没有误判成立的 No-show」处理，扣分与计数
        // 照旧（#2692 前的行为）。
        overturnedNoShowAssignmentIds: async () => new Set<string>(),
      },
    recoveries:
      deps.recoveries ?? {
        // #1047：没注入 Recovery 存储时按「没有 Recovery 事件」处理，
        // 不抛错（已有的 Reliability 行为不变）。
        recoveryEventsForWorker: async () => [],
      },
  };
}

/**
 * 照片输入（#319）：字节 / 字符串是旧形式，contentType 缺省；对象形式带
 * 客户端 File.type 直通的 contentType——未校验的外部输入，put 前过
 * safePhotoContentType 白名单，白名单外一律不存（读回时按字节魔数识别
 * 类型，见 photoResponseContentType）。签到、完工证据与打回照片
 * （reject，#1402）都用对象形式。
 */
export type PhotoUpload =
  | Uint8Array
  | string
  | {
      data: Uint8Array;
      contentType?: unknown;
      /**
       * 客户端 File.lastModified，未校验的外部输入，由 checkCapturedAt
       * 核对（#409）：有效期间是 Grab 时刻到提交时刻 ±10 分钟；签到 /
       * 完工时缺拍摄时间（含 Uint8Array / string 原始形式）按
       * capturedAtMissing 整单拒绝（#667），越界按 capturedOutOfWindow
       * 整单拒绝。值可能是任何类型（字符串、数字……），不是 Date 就按
       * outOfWindow 拒。打回照片与 Credential 的照片不经这个核对
       * （credential.ts 也复用本类型），不是所有照片都必须带。
       */
      capturedAt?: unknown;
    };

/** put 单张照片（#319）：对象形式先过 contentType 白名单再交给存储。 */
export async function putPhoto(
  photos: PhotoStore,
  photo: PhotoUpload,
): Promise<string> {
  if (typeof photo === "string" || photo instanceof Uint8Array) {
    return photos.put(photo);
  }
  return photos.put(photo.data, safePhotoContentType(photo.contentType));
}
