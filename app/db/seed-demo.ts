// 本地演示数据：给 requester-1 造几张处在不同状态的 Job，让列表页、详情页
// 在本地有东西可看。和 seed 一样只在开发环境跑，生产环境直接拒绝。
// 全程走 Marketplace 的真实命令（publishJob → grab → checkIn →
// submitCompletionEvidence → reject / accept），状态与账本都与真实流程一致，
// 不直接写表。付款、通知、短信用 fake，不会产生真实扣款或外发。
// 依赖 seed 建好的账号（requester-1、worker-1、worker-2），先跑 npm run db:seed。
import type { EquipmentId } from "../core/equipment";
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  FakeSmsSender,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import { createMarketplace, type Marketplace } from "../core/marketplace";
import type { Cents } from "../core/money";
import type {
  LocalizedText,
  PhotoStore,
  Repository,
  WorkerBankAccountInput,
} from "../core/ports";
import { isProduction } from "../env.server";

const REQUESTER = "requester-1";
const WORKER_1 = "worker-1";
const WORKER_2 = "worker-2";

/**
 * 演示用的 worker-1 收款账户（#1308）：虚构的户名与新西兰格式的账号，
 * 只为让演示的 Payout 能建出批次；不是真人的银行信息。
 */
const DEMO_BANK_ACCOUNT: WorkerBankAccountInput = {
  userId: WORKER_1,
  accountName: "Demo Worker",
  accountNumber: "12-3456-0000000-001",
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** 1×1 灰色 PNG，充当 Before Photo / 完工照片 / 打回照片。 */
const PLACEHOLDER_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

type DemoStage =
  | "open"
  | "grabbed"
  | "checkedIn"
  | "evidenceSubmitted"
  | "rejected"
  | "accepted"
  | "disputed";

interface DemoJob {
  title: string;
  description: LocalizedText;
  price: Cents;
  /** 预置 Category id：Service Fee 按它的快照费率算（#316 Core 必填）。 */
  categoryId: string;
  stage: DemoStage;
  worker?: string;
  /**
   * 地址（#381）：suburb 都取自 nz-suburbs 表、city 为 Auckland——
   * Service Area 可见性过滤上线后，suburb 查不到的 Job 对所有 Worker
   * 不可见，演示数据必须查得到。
   */
  address: {
    street: string;
    suburb: string;
    city: string;
    postcode: string;
  };
  /** 所需 Equipment（#381）：语义是「全部都要有」，只在确有要求时给。 */
  requiredEquipment?: EquipmentId[];
  /**
   * 送货字段（#474）：delivery 类必填（含 dropoff / pickupReference /
   * cargoSize / cargoWeightKg），别的 Category 传了不保存。取值是演示
   * 数据，经 publishJob 在扣款前照常校验。
   */
  delivery?: unknown;
  /** 发布时刻距现在（负数为过去）。 */
  publishedOffset: number;
  /** Time Window 开始距发布时刻，以及持续时长。 */
  startAfterPublish: number;
  duration: number;
  /**
   * Payout 之后才走 Acceptance 的演示单（#911）：seedDemo 先跑完没有
   * 标记的单、触发一次 Payout，再跑这些单——worker-1 的收入页于是同时
   * 有锁定中、待打款和 Payout 记录。证据与 Acceptance 的时刻也放在
   * Payout 之后（runDemoJob），页面上不会出现 Acceptance 早于 Payout。
   */
  afterPayout?: true;
}

const en = (text: string): LocalizedText => ({ text, lang: "en" });

export const DEMO_JOBS: DemoJob[] = [
  {
    title: "Pick up timber from PlaceMakers",
    description: en(
      "12 lengths of 90x45 framing timber, about 4.8 m each. Ute or trailer needed. Drop off at the side gate.",
    ),
    price: 8500,
    categoryId: "delivery",
    stage: "open",
    // 描述写「Ute or trailer needed」：Equipment 语义是全部都要有，
    // 只要求 ute（#381）。地址是取货的 PlaceMakers Penrose（#474 起
    // delivery 类必选取货地址），送达地址在 delivery 里。
    address: {
      street: "12 Penrose Road",
      suburb: "Mount Wellington",
      city: "Auckland",
      postcode: "1060",
    },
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
    requiredEquipment: ["ute"],
    publishedOffset: -2 * HOUR,
    startAfterPublish: 1 * DAY,
    duration: 4 * HOUR,
  },
  {
    title: "End-of-tenancy clean, 2-bedroom unit",
    description: en(
      "Full clean before handover: kitchen, bathroom, windows inside, vacuum and mop. Supplies provided on site.",
    ),
    price: 32000,
    categoryId: "end-of-tenancy-cleaning",
    stage: "open",
    address: {
      street: "12 Surrey Crescent",
      suburb: "Grey Lynn",
      city: "Auckland",
      postcode: "1021",
    },
    publishedOffset: -30 * 60 * 1000,
    startAfterPublish: 3 * DAY,
    duration: 6 * HOUR,
  },
  {
    // #1828 验收：worker-1（常驻 Ōtāhuhu）可抢列表里要有一张 Mount
    // Wellington 的普通单，现场看「约 N km」（不带「到取货点」）。
    // rubbish-removal 不要 Credential、不要 Equipment。
    title: "Clear garage rubbish to the tip",
    description: en(
      "Old shelving, paint tins and about six bags of household rubbish in a single garage. Tip fees included in the price.",
    ),
    price: 16000,
    categoryId: "rubbish-removal",
    stage: "open",
    address: {
      street: "30 Penrose Road",
      suburb: "Mount Wellington",
      city: "Auckland",
      postcode: "1060",
    },
    publishedOffset: -1 * HOUR,
    startAfterPublish: 2 * DAY,
    duration: 3 * HOUR,
  },
  {
    title: "花园修剪与绿植垃圾清运",
    description: {
      text: "前院树篱修剪到 1.5 米高，后院草坪修剪，枝叶装袋运走。",
      lang: "zh",
    },
    price: 18000,
    categoryId: "gardening",
    stage: "grabbed",
    worker: WORKER_1,
    address: {
      street: "40 Normanby Road",
      suburb: "Mount Eden",
      city: "Auckland",
      postcode: "1024",
    },
    publishedOffset: -1 * DAY,
    startAfterPublish: 2 * DAY,
    duration: 5 * HOUR,
  },
  {
    title: "Assemble two flat-pack wardrobes",
    description: en(
      "Two 3-door wardrobes, boxes are in the garage. Please anchor both to the wall.",
    ),
    price: 15000,
    categoryId: "assembly-install",
    stage: "checkedIn",
    worker: WORKER_2,
    address: {
      street: "25 Onehunga Mall",
      suburb: "Onehunga",
      city: "Auckland",
      postcode: "1061",
    },
    publishedOffset: -2 * DAY,
    startAfterPublish: 2 * DAY - 2 * HOUR,
    duration: 6 * HOUR,
  },
  {
    title: "Fix leaking bathroom tap",
    description: en(
      "Hot tap on the basin drips constantly. Replace washer or cartridge as needed.",
    ),
    price: 12000,
    categoryId: "plumbing",
    stage: "evidenceSubmitted",
    worker: WORKER_1,
    address: {
      street: "112 Remuera Road",
      suburb: "Remuera",
      city: "Auckland",
      postcode: "1050",
    },
    publishedOffset: -3 * DAY,
    startAfterPublish: 1 * DAY,
    duration: 3 * HOUR,
  },
  {
    title: "Water-blast exterior walls",
    description: en(
      "Single-storey weatherboard house, all four sides. Avoid the garden beds on the north side.",
    ),
    price: 45000,
    categoryId: "exterior-washing",
    stage: "rejected",
    worker: WORKER_2,
    address: {
      street: "18 St Stephens Avenue",
      suburb: "Parnell",
      city: "Auckland",
      postcode: "1052",
    },
    publishedOffset: -5 * DAY,
    startAfterPublish: 1 * DAY,
    duration: 8 * HOUR,
  },
  {
    title: "Move a three-seater sofa to the upstairs lounge",
    description: en(
      "Two people needed. Narrow staircase, please bring straps.",
    ),
    price: 9000,
    categoryId: "moving",
    stage: "accepted",
    worker: WORKER_1,
    address: {
      street: "64 Lincoln Road",
      suburb: "Henderson",
      city: "Auckland",
      postcode: "0610",
    },
    publishedOffset: -10 * DAY,
    startAfterPublish: 2 * DAY,
    duration: 2 * HOUR,
  },
  {
    // #911：Acceptance 放在 Payout 之后的演示单——sofa 先被打款成
    // 「已打款累计」，这单再给 worker-1 留下一笔「待打款」。moving 不需要
    // Credential；Time Window 放在过去且不与 worker-1 的 plumbing（约
    // now−2d）、gardening（约 now+1d）重叠，sofa Acceptance 之后才 Grab，
    // 不超 newcomer 的并发上限。
    title: "Move packed boxes to a storage unit",
    description: en(
      "About 20 sealed boxes, ground floor to ground floor. Trolley needed.",
    ),
    price: 14000,
    categoryId: "moving",
    stage: "accepted",
    worker: WORKER_1,
    afterPayout: true,
    address: {
      street: "8 Mentor Avenue",
      suburb: "New Lynn",
      city: "Auckland",
      postcode: "0600",
    },
    publishedOffset: -6 * DAY,
    startAfterPublish: 2 * DAY,
    duration: 3 * HOUR,
  },
  {
    title: "Steam-clean lounge carpet",
    description: en(
      "Lounge carpet about 25 m². Wine stain near the fireplace.",
    ),
    price: 22000,
    categoryId: "carpet-cleaning",
    stage: "disputed",
    worker: WORKER_2,
    address: {
      street: "14 High Street",
      suburb: "Ōtāhuhu",
      city: "Auckland",
      postcode: "1062",
    },
    publishedOffset: -8 * DAY,
    startAfterPublish: 1 * DAY,
    duration: 4 * HOUR,
  },
];

const STAGE_ORDER: DemoStage[] = [
  "open",
  "grabbed",
  "checkedIn",
  "evidenceSubmitted",
  "rejected",
  "disputed",
];

/** 该 stage 是否需要先走到 target 这一步。 */
function reaches(stage: DemoStage, target: DemoStage): boolean {
  if (stage === "accepted") {
    return ["grabbed", "checkedIn", "evidenceSubmitted"].includes(target);
  }
  return STAGE_ORDER.indexOf(stage) >= STAGE_ORDER.indexOf(target);
}

export interface SeedDemoResult {
  created: number;
  skipped: boolean;
}

export async function seedDemo(
  repo: Repository,
  photos: PhotoStore,
  now: Date = new Date(),
): Promise<SeedDemoResult> {
  if (isProduction()) {
    throw new Error("生产环境禁止运行演示数据脚本：会写入虚构的 Job 和账本");
  }
  // operator-1：runPayout 的执行人（payouts.operator_id 无外键，缺了不会报错）
  for (const id of [REQUESTER, WORKER_1, WORKER_2, "operator-1"]) {
    if ((await repo.getUser(id)) === undefined) {
      throw new Error(`缺少种子账号 ${id}：请先运行 npm run db:seed`);
    }
  }
  // 幂等：requester-1 名下已有任何一张演示标题的 Job 就整批跳过。
  const titles = new Set(DEMO_JOBS.map((job) => job.title));
  const existing = await repo.listJobs();
  if (
    existing.some(
      (job) => job.requesterId === REQUESTER && titles.has(job.title),
    )
  ) {
    return { created: 0, skipped: true };
  }

  const clock = new FakeClock(now);
  // WORKER_1 要 Grab plumbing 的演示 Job（Fix leaking bathroom tap），
  // plumbing 预置要求 plumber（#717）：先造一张有效的演示 Credential。
  // 幂等靠上面的跳过检查：已有演示 Job 时整批跳过、不会重复插入；id 带
  // 时间戳（写法同 e2e/support/flow.ts），上次中途失败后重跑不会撞唯一
  // 约束。
  await repo.createWorkerCredential({
    id: `wc-demo-plumber-${now.getTime().toString(36)}`,
    workerId: WORKER_1,
    typeId: "plumber",
    licenceNumber: "PL-DEMO-1",
    photoRef: await photos.put(PLACEHOLDER_PNG, "image/png"),
    status: "verified",
    expiresAt: new Date(now.getTime() + 365 * 24 * 3600_000),
    reviewedBy: "operator-1",
    reviewedAt: now,
    submittedAt: now,
  });
  // #693：Fake 网关下模拟支付 webhook，发布后立即确认支付。
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier: new FakeNotifier(),
    photos,
    sms: new FakeSmsSender(),
  }));

  // #911：分三段——先跑完没有标记的单（sofa 走到 Acceptance，PAYABLE 有
  // 余额；worker-1 的进行中数量也降回 2，新单才抢得进来），触发一次
  // Payout 留下一个批次，再跑 afterPayout 的单把新的 Secured Amount
  // 转成「待打款」。Payout.at（now−15min）早于这些单的证据与
  // Acceptance（now−10min / now−5min）。
  // #1308（ADR 0015）：runPayout 建的是「待转账」批次，没有银行账户的
  // Worker 不入批——演示里只有 worker-1 有应付，所以先给 worker-1 存一个
  // 演示用的收款账户（虚构的账号，新西兰格式），否则整批不入、抛
  // NothingToPayError。开发者已经在页面上给 worker-1 存过账户时沿用
  // 那一份，不覆盖。批次行的户名 / 账号快照取自它。
  for (const demo of DEMO_JOBS) {
    if (demo.afterPayout) continue;
    await runDemoJob(marketplace, clock, now, demo);
  }
  clock.set(new Date(now.getTime() - 15 * 60 * 1000));
  if ((await repo.getWorkerBankAccount(WORKER_1)) === undefined) {
    await repo.saveWorkerBankAccount(DEMO_BANK_ACCOUNT, clock.now());
  }
  await marketplace.runPayout("operator-1");
  for (const demo of DEMO_JOBS) {
    if (!demo.afterPayout) continue;
    await runDemoJob(marketplace, clock, now, demo);
  }
  return { created: DEMO_JOBS.length, skipped: false };
}

async function runDemoJob(
  marketplace: Marketplace,
  clock: FakeClock,
  now: Date,
  demo: DemoJob,
): Promise<void> {
  const publishedAt = new Date(now.getTime() + demo.publishedOffset);
  const start = new Date(publishedAt.getTime() + demo.startAfterPublish);
  const end = new Date(start.getTime() + demo.duration);

  clock.set(publishedAt);
  const job = await marketplace.publishJob({
    requesterId: REQUESTER,
    title: demo.title,
    description: demo.description,
    price: demo.price,
    categoryId: demo.categoryId,
    timeWindow: { start, end },
    address: demo.address,
    requiredEquipment: demo.requiredEquipment,
    delivery: demo.delivery,
  });
  if (demo.stage === "open" || demo.worker === undefined) {
    return;
  }
  const worker = demo.worker;

  // 后续每一步按 Time Window 依次往后排，但不超过现在：
  // 证据提交放在 1 天前以内，避免本地 advanceToNow 一跑就触发 72 小时自动验收。
  const step = (hoursAfterPublish: number) =>
    clock.set(
      new Date(
        Math.min(
          publishedAt.getTime() + hoursAfterPublish * HOUR,
          now.getTime() - 60 * 1000,
        ),
      ),
    );

  step(1);
  const assignment = await marketplace.grab(worker, job.id);
  if (!reaches(demo.stage, "checkedIn")) return;

  clock.set(
    new Date(Math.min(start.getTime(), now.getTime() - 50 * 60 * 1000)),
  );
  await marketplace.checkIn(worker, assignment.id, {
    // 照片带拍摄时间（#666）：取提交那一刻的 clock.now()，在核对窗口内
    beforePhotos: [{ data: PLACEHOLDER_PNG, capturedAt: clock.now() }],
  });
  if (!reaches(demo.stage, "evidenceSubmitted")) return;

  const evidenceAt = (minutesAgo: number) =>
    clock.set(new Date(now.getTime() - minutesAgo * 60 * 1000));

  // afterPayout 的单：证据与 Acceptance 都放在 Payout（now−15min）之后，
  // 否则收入页上 Acceptance 早于 Payout 记录，前后矛盾。
  if (demo.stage === "accepted") {
    evidenceAt(demo.afterPayout ? 10 : 40);
  } else {
    evidenceAt(30);
  }
  await marketplace.submitCompletionEvidence(worker, assignment.id, {
    photos: [
      { data: PLACEHOLDER_PNG, capturedAt: clock.now() },
      { data: PLACEHOLDER_PNG, capturedAt: clock.now() },
    ],
    note: en("All done, photos attached."),
  });

  if (demo.stage === "accepted") {
    evidenceAt(demo.afterPayout ? 5 : 20);
    await marketplace.accept(REQUESTER, assignment.id);
    return;
  }
  if (!reaches(demo.stage, "rejected")) return;

  evidenceAt(25);
  await marketplace.reject(REQUESTER, assignment.id, {
    reason: en("Part of the job is not finished as described, please redo it."),
    photos: [PLACEHOLDER_PNG],
  });
  if (!reaches(demo.stage, "disputed")) return;

  evidenceAt(15);
  await marketplace.submitCompletionEvidence(worker, assignment.id, {
    photos: [
      { data: PLACEHOLDER_PNG, capturedAt: clock.now() },
      { data: PLACEHOLDER_PNG, capturedAt: clock.now() },
    ],
    note: en("Redone as requested."),
  });
  evidenceAt(10);
  await marketplace.reject(REQUESTER, assignment.id, {
    reason: en("Still not right after the redo."),
    photos: [PLACEHOLDER_PNG],
  });
}
