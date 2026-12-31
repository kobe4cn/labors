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
import { refundDispatchRule } from "../core/refund-dispatch";
import type { Cents } from "../core/money";
import type {
  LocalizedText,
  PhotoStore,
  Repository,
  WorkerBankAccountInput,
} from "../core/ports";
import { isProduction } from "../env.server";
import { DEMO_ORGANIZATION } from "./seed";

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

/**
 * Organization 演示段的 Member 账号（#1836）：requester-1 之外的第二个人，
 * 加进 seed.ts 建好的演示组织，浏览器验收才能用 Member 账号验证「组织的
 * 其他 Member 也能看到和操作这张单」。账号放这里不放 seed.ts（#1559 的
 * 决定），手机号接着 seed.ts 占用的 0001–0005 用 0006；导出给 CLI 的
 * 提示语带上登录用的号码。
 */
export const DEMO_MEMBER = {
  id: "requester-2",
  phone: "+64210000006",
  displayName: "Demo Member",
} as const;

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

/**
 * Organization 演示单：gardening 不要求 Credential；地址的 suburb 取
 * 表里查得到的 Ellerslie（Ōtāhuhu 50km 内，同 DEMO_JOBS 的约定），
 * Time Window 在 seedDemoOrganization 里放未来、不与 worker-1 已接的
 * 演示单重叠。
 */
export const DEMO_ORG_JOB = {
  title: "Office garden tidy-up before client visit",
  description: en(
    "Trim the hedges along the office car park and bag the clippings for green waste. Keep the entrance clear, we have a client visit that day.",
  ),
  price: 21000,
  categoryId: "gardening",
  address: {
    street: "8 Grove Road",
    suburb: "Ellerslie",
    city: "Auckland",
    postcode: "1051",
  },
};

/**
 * 只剩已放弃 Assignment 的演示单（#1837）：worker-2 Grab 后在 Time Window
 * 开始后经 marketplace.abandon 放弃（#1559 的决定——开始后放弃 Job 才会
 * 停在 expired，沙箱用它验收「没有在岗 Assignment 时不显示聊天等依赖
 * Worker 的入口」和重新发布入口）。rubbish-removal 不要求 Credential；
 * suburb 与 DEMO_ORG_JOB 同一约定取表里查得到的 Onehunga。不放进
 * DEMO_JOBS：整批跳过只认 DEMO_JOBS 的标题，这张单由 seedDemoAbandoned
 * 单独判断是否已存在、单独补建，标题也不能和它们重复。
 */
export const DEMO_ABANDONED_JOB = {
  title: "Clear fallen branches after the storm",
  description: en(
    "Several large branches came down across the backyard in last night's storm. Cut them up and take everything to the tip.",
  ),
  price: 12000,
  categoryId: "rubbish-removal",
  address: {
    street: "71 Trafalgar Street",
    suburb: "Onehunga",
    city: "Auckland",
    postcode: "1061",
  },
};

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
  /**
   * Organization 演示段（#1836）本次有没有新建 Organization 单。这段
   * 不靠下面的整批开关：Member / 成员关系 / Organization 单每一步单独
   * 判断，老库（只有 requester-1 名下的演示 Job）重跑也补建。
   */
  orgJobCreated: boolean;
  /**
   * 只剩已放弃 Assignment 的演示单（#1837）本次有没有新建。与
   * Organization 段一样不受整批开关控制，老库重跑也补建；中断恢复时
   * 只补缺的那一步，不算「新建」。
   */
  abandonedJobCreated: boolean;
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
  const clock = new FakeClock(now);
  // 放弃单段要用同一个网关实例派发退款（#1837），所以单独留引用。
  const payments = new FakePaymentGateway();
  // #693：Fake 网关下模拟支付 webhook，发布后立即确认支付。
  const marketplace = withInstantPayment(createMarketplace({
    clock,
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos,
    sms: new FakeSmsSender(),
  }));

  // 幂等：requester-1 名下已有任何一张演示标题的 Job 就整批跳过。开关
  // 只管 requester-1 名下的 DEMO_JOBS，管不到 Organization 段。
  const titles = new Set(DEMO_JOBS.map((job) => job.title));
  const existing = await repo.listJobs();
  const skipped = existing.some(
    (job) => job.requesterId === REQUESTER && titles.has(job.title),
  );
  let created = 0;
  if (!skipped) {
    // WORKER_1 要 Grab plumbing 的演示 Job（Fix leaking bathroom tap），
    // plumbing 预置要求 plumber（#717）：先造一张有效的演示 Credential。
    // 幂等靠上面的跳过检查：已有演示 Job 时整批跳过、不会重复插入；id
    // 带时间戳（写法同 e2e/support/flow.ts），上次中途失败后重跑不会撞
    // 唯一约束。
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
    created = DEMO_JOBS.length;
  }
  const orgJobCreated = await seedDemoOrganization(
    repo,
    marketplace,
    clock,
    now,
  );
  // 放弃单排在所有 Grab 之后：不占 worker-2 的并发名额，也不改变其他
  // 演示单 Grab 时的 Reliability。
  const abandonedJobCreated = await seedDemoAbandoned(
    repo,
    marketplace,
    payments,
    clock,
    now,
  );
  return { created, skipped, orgJobCreated, abandonedJobCreated };
}

/**
 * Organization 演示段（#1836）：补 Member 账号（requester-2）、把它加进
 * seed.ts 建的演示组织（requester-1 是 admin），再以组织名义发一张已被
 * worker-1 接单的 Job。返回本次是否新建了这张单。每一步单独判断是否已
 * 存在：老库整批跳过时这一段照样补建。seed 直调 core，不经命令层的
 * 成员校验与「没绑付款方式就 409」，也不传 customer /
 * paymentLimitCents——付款照 publishJob 的个人路径走 Fake 网关。
 */
async function seedDemoOrganization(
  repo: Repository,
  marketplace: Marketplace,
  clock: FakeClock,
  now: Date,
): Promise<boolean> {
  const org = (await repo.listOrganizationsForUser(REQUESTER)).find(
    (candidate) => candidate.name === DEMO_ORGANIZATION.name,
  );
  if (org === undefined) {
    throw new Error(
      `缺少演示 Organization ${DEMO_ORGANIZATION.name}：请先运行 npm run db:seed`,
    );
  }
  // Member 账号：已存在就不动（本地可能已改过语言、姓名等资料）。
  if ((await repo.getUser(DEMO_MEMBER.id)) === undefined) {
    await repo.createUser({
      id: DEMO_MEMBER.id,
      phone: DEMO_MEMBER.phone,
      role: "requester",
      displayName: DEMO_MEMBER.displayName,
    });
  }
  // 成员关系：先查再加，已是成员时 addOrganizationMember 会抛
  // OrganizationMemberExistsError。
  if (
    (await repo.getOrganizationMember(org.id, DEMO_MEMBER.id)) === undefined
  ) {
    await repo.addOrganizationMember({
      orgId: org.id,
      userId: DEMO_MEMBER.id,
      role: "member",
    });
  }
  // Organization 单按 requesterId + 标题判断是否已存在（演示账号的
  // 个人单不在组织名下，不会误判）。
  const orgJob = (await repo.listJobs()).find(
    (job) => job.requesterId === org.id && job.title === DEMO_ORG_JOB.title,
  );
  if (orgJob !== undefined) {
    // 单已在：只在缺 worker-1 的 Assignment（上次在发布与 Grab 之间中断）
    // 时补一次 Grab，其余原样跳过。
    const assigned = (await repo.listAssignments()).some(
      (assignment) =>
        assignment.jobId === orgJob.id && assignment.workerId === WORKER_1,
    );
    if (assigned || orgJob.status !== "open") {
      return false;
    }
    clock.set(new Date(orgJob.publishedAt.getTime() + HOUR));
    await marketplace.grab(WORKER_1, orgJob.id);
    return false;
  }
  // 发布时刻放 now−10min（列表最上面是这张最新的组织单）；Time Window
  // 放发布后 3 天起的 4 小时：worker-1 此时已有 gardening、plumbing 两张
  // 进行中的演示单（时间都在 now+2d 之前），这是第 3 张，不超 newcomer
  // 的并发上限 3（app/core/tier.ts），窗口也不与它们重叠。
  clock.set(new Date(now.getTime() - 10 * 60 * 1000));
  const publishedAt = clock.now();
  const start = new Date(publishedAt.getTime() + 3 * DAY);
  const job = await marketplace.publishJob({
    requesterId: org.id,
    // publishedBy 记发布 Member（ADR 0007）：这里是演示的 requester-1。
    publishedBy: REQUESTER,
    title: DEMO_ORG_JOB.title,
    description: DEMO_ORG_JOB.description,
    price: DEMO_ORG_JOB.price,
    categoryId: DEMO_ORG_JOB.categoryId,
    timeWindow: { start, end: new Date(start.getTime() + 4 * HOUR) },
    address: DEMO_ORG_JOB.address,
  });
  clock.set(new Date(publishedAt.getTime() + HOUR));
  await marketplace.grab(WORKER_1, job.id);
  return true;
}

/**
 * 只剩已放弃 Assignment 的演示段（#1837）：以 requester-1 名义发
 * DEMO_ABANDONED_JOB，worker-2 Grab 后在 Time Window 开始后经
 * marketplace.abandon 放弃——Job 转 expired、SECURED 净额退回、
 * Reliability 扣 30。返回本次是否新建了这张单。与 Organization 段一样
 * 不受整批开关控制：老库（整批跳过）重跑时这张单也要补出来。中断恢复
 * 按「单已存在就只补缺的那一步」走，已经放弃过就不再动，不会重复放弃、
 * 重复扣分。
 */
async function seedDemoAbandoned(
  repo: Repository,
  marketplace: Marketplace,
  payments: FakePaymentGateway,
  clock: FakeClock,
  now: Date,
): Promise<boolean> {
  const existing = (await repo.listJobs()).find(
    (job) =>
      job.requesterId === REQUESTER &&
      job.title === DEMO_ABANDONED_JOB.title,
  );
  if (existing === undefined) {
    // 时点（相对 now）：发布 −4d、窗口 −3d 起 4h、Grab −4d+1h、放弃
    // −3d+1h。窗口要避开 worker-2 在岗的两张单——water-blast（rejected
    // 仍占时间段，−4d 起 8h）和 wardrobes（checkedIn，−2h 起 6h），
    // carpet 是 disputed 不算「进行中」，并发上限 3 也够
    //（app/core/grab-limits.ts 的 IN_PROGRESS_STATUSES）。
    clock.set(new Date(now.getTime() - 4 * DAY));
    const publishedAt = clock.now();
    const start = new Date(publishedAt.getTime() + DAY);
    const job = await marketplace.publishJob({
      requesterId: REQUESTER,
      title: DEMO_ABANDONED_JOB.title,
      description: DEMO_ABANDONED_JOB.description,
      price: DEMO_ABANDONED_JOB.price,
      categoryId: DEMO_ABANDONED_JOB.categoryId,
      timeWindow: { start, end: new Date(start.getTime() + 4 * HOUR) },
      address: DEMO_ABANDONED_JOB.address,
    });
    clock.set(new Date(publishedAt.getTime() + HOUR));
    const assignment = await marketplace.grab(WORKER_2, job.id);
    // 放弃时刻在窗口开始后 1 小时：abandonmentSeverity 按「≥ 窗口开始」
    // 记 afterStart（app/core/reliability.ts），Job 转 expired。
    clock.set(new Date(start.getTime() + HOUR));
    await marketplace.abandon(WORKER_2, assignment.id);
    await dispatchAbandonedRefund(repo, payments, job.id, clock.now());
    return true;
  }
  // 上次中断留下的单：只补缺的那一步，其余原样跳过。
  const assignments = (await repo.listAssignments()).filter(
    (assignment) => assignment.jobId === existing.id,
  );
  const unfinished = assignments.find(
    (assignment) =>
      assignment.workerId === WORKER_2 &&
      assignment.abandonedAt === undefined,
  );
  if (
    unfinished !== undefined &&
    (unfinished.status === "grabbed" || unfinished.status === "checkedIn")
  ) {
    // Grab 与放弃之间中断：补放弃（拨到窗口开始后，等价首次跑的时点）。
    clock.set(new Date(existing.timeWindow.start.getTime() + HOUR));
    await marketplace.abandon(WORKER_2, unfinished.id);
    await dispatchAbandonedRefund(repo, payments, existing.id, clock.now());
  } else if (assignments.length === 0 && existing.status === "open") {
    // 发布与 Grab 之间中断：先补 Grab 再补放弃。
    clock.set(new Date(existing.publishedAt.getTime() + HOUR));
    const assignment = await marketplace.grab(WORKER_2, existing.id);
    clock.set(new Date(existing.timeWindow.start.getTime() + HOUR));
    await marketplace.abandon(WORKER_2, assignment.id);
    await dispatchAbandonedRefund(repo, payments, existing.id, clock.now());
  }
  return false;
}

/**
 * 放弃单的退款分录当场用 seed 自己的 Fake 网关派发一次（#1837）。不派发
 * 的话这条分录（演示数据里唯一的 SECURED → REQUESTER 分录）会一直留在
 * 「待派发」：开发、沙箱的调度进程每轮都拿 pi_fake_ 的 PaymentIntent 去
 * 真实或另一进程的网关退款，每轮都打「refund dispatch failed」。走真实的
 * refundDispatchRule（网关退款 + gateway_refunds 记录），不直接写表；只
 * 让它看到这张单的分录，库里别的待派发分录不碰。只有同一进程里建过
 * PaymentIntent 的网关认得它：中断后补放弃的路径（新进程）不认得，就不
 * 派发，留给调度进程按「refund dispatch failed」报出来、人工处理。
 * withInstantPayment 只做 confirmJobPayment、不改网关里的意图状态，
 * Fake 网关又只退 succeeded 的意图，所以派发前先把它标成 succeeded
 *（等价于真实网关上已扣款成功）。
 */
async function dispatchAbandonedRefund(
  repo: Repository,
  payments: FakePaymentGateway,
  jobId: string,
  now: Date,
): Promise<void> {
  const paymentIntentId = (await repo.getJobPayment(jobId))?.paymentIntentId;
  if (paymentIntentId === undefined) return;
  try {
    await payments.succeed(paymentIntentId);
  } catch {
    return;
  }
  const scoped = new Proxy(repo, {
    get(target, property, receiver) {
      // 整表读账本再按单过滤：演示种子离线一次性跑，只让退款派发规则看到本单分录。
      if (property === "listLedgerEntries") {
        return async () =>
          (await target.listLedgerEntries()).filter(
            (entry) => entry.jobId === jobId,
          );
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await refundDispatchRule({ repo: scoped, payments })(now);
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
    // 照片带拍摄时间（#666）：取提交那一刻的 clock.now()，在核对窗口内；
    // contentType 进白名单才随字节一起存储（#1406），读回时按 PNG 返回
    beforePhotos: [
      {
        data: PLACEHOLDER_PNG,
        contentType: "image/png",
        capturedAt: clock.now(),
      },
    ],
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
      {
        data: PLACEHOLDER_PNG,
        contentType: "image/png",
        capturedAt: clock.now(),
      },
      {
        data: PLACEHOLDER_PNG,
        contentType: "image/png",
        capturedAt: clock.now(),
      },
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
    photos: [{ data: PLACEHOLDER_PNG, contentType: "image/png" }],
  });
  if (!reaches(demo.stage, "disputed")) return;

  evidenceAt(15);
  await marketplace.submitCompletionEvidence(worker, assignment.id, {
    photos: [
      {
        data: PLACEHOLDER_PNG,
        contentType: "image/png",
        capturedAt: clock.now(),
      },
      {
        data: PLACEHOLDER_PNG,
        contentType: "image/png",
        capturedAt: clock.now(),
      },
    ],
    note: en("Redone as requested."),
  });
  evidenceAt(10);
  await marketplace.reject(REQUESTER, assignment.id, {
    reason: en("Still not right after the redo."),
    photos: [{ data: PLACEHOLDER_PNG, contentType: "image/png" }],
  });
}
