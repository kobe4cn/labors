// Worker 路由测试（#235）共用的夹具：mock 的共享状态与工厂、种子账号 /
// Job、loader 抛出值捕获。vi.mock 只在各测试文件里声明（vitest 只提升
// 测试文件自己的 vi.mock），但工厂体、beforeEach 重置与种子数据都从
// 这里来——worker.jobs / worker.jobs.$jobId / worker.assignments.$assignmentId
// 三个测试文件不各抄一份（写法源自 app/routes/requester.jobs.new.test.ts）。
import {
  FakeClock,
  FakeNotifier,
  FakePaymentGateway,
  InMemoryRepository,
} from "../core/fakes";
import { withInstantPayment } from "../core/fakes/instant-payment";
import { PRESET_CATEGORIES, snapshotOf } from "../core/category";
import {
  createDisputes,
  type Disputes,
  type DisputeStore,
  InMemoryDisputeStore,
} from "../core/dispute";
import {
  createWarrantyClaims,
  InMemoryWarrantyClaimStore,
  type WarrantyClaimStore,
  type WarrantyClaims,
} from "../core/warranty-claim";
import { normalizeDeliveryFields } from "../core/delivery-job";
import { InMemoryIdentityVerificationStore } from "../core/identity-verification";
import {
  ID_NUMBER_ENC,
  LEGAL_NAME_ENC,
} from "../core/identity-verification-contract";
import {
  IDENTITY_VALID_UNTIL,
  seedIdentityRecord,
  type SeedWorkRights,
} from "./identity-fixtures";
import { EQUIPMENT_IDS, type EquipmentId } from "../core/equipment";
import {
  createOrganizations,
  type Organizations,
} from "../core/organization";
import {
  InMemoryTranslationCache,
  RecordingTranslator,
} from "../core/fakes/translation";
import type { TranslateContent, TranslateContentMany } from "../core/translation";
import type {
  Assignment,
  CategorySnapshot,
  Job,
  JobStatus,
  Organization,
  PhotoStore,
  Repository,
  TimeWindow,
  Translator,
  WorkerBankAccount,
} from "../core/ports";
import { checkInOpensAt } from "../core/check-in-rejected";

/** repository.server / marketplace.server / translator.server 三个 mock 共享的状态。 */
export const workerRouteState = {
  repo: undefined as InMemoryRepository | undefined,
  // marketplace mock 是否包 withInstantPayment（#693，默认 true）：包上
  // 时 publishJob / changeJobPrice 到账即生效（模拟支付 webhook）。付款页
  // ?topUp= 分支的用例（#2123）要留一笔 pending 的 Top-up，先设 false 再
  // changeJobPrice；beforeEach 重置回 true，既有用例不受影响。
  instantPayment: true as boolean,
  clock: undefined as FakeClock | undefined,
  // 网关提到共享 state：需要断言「跨站 POST 不扣款」时读 paymentIntents。
  gateway: undefined as FakePaymentGateway | undefined,
  // Stripe 公钥开关（#1012）：付款页 loader 的 readStripePublishableKey
  // 从这取。默认 undefined（没配），要下发 client secret 的用例自己设。
  stripePublishableKey: undefined as string | undefined,
  // 收款开关（#1452）：付款页 loader 的 isPaymentCollectionAvailable 从这取。
  // 默认可用（Vitest 的 Fake 网关恒可用），测试收款关闭的用例自己设 false。
  paymentCollectionAvailable: true,
  // 收款开关的测试模式（#1874）：付款页 loader 的 paymentCollectionStatus
  // 从这取。默认 true（Vitest 的 Fake 网关恒是测试模式），要测「收款可用
  // 但不是测试模式」（生产 live 密钥）的用例自己设 false。
  paymentCollectionTestMode: true,
  // Disputes 单例（#426）：getServerDisputes 懒建在这，与 repo 同轮重置。
  disputes: undefined as Disputes | undefined,
  // Organizations 单例（#767 拆 2+3）：getServerOrganizations 懒建在这，
  // 与 repo 同轮重置——命令层 onBehalfOf 的成员关系实时查它（不缓存）。
  organizations: undefined as Organizations | undefined,
  // Dispute 记录 store（#587）：marketplace 的 rateAssignment 与
  // getServerDisputes 共用同一个（与生产同构），与 repo 同轮重置。
  disputeStore: undefined as InMemoryDisputeStore | undefined,
  // WarrantyClaim 记录 store（#1542）：getServerWarrantyClaims 与详情页
  // loader 的 findOpenByAssignment 共用同一个（与生产同构），与 repo 同轮重置。
  warrantyClaimStore: undefined as InMemoryWarrantyClaimStore | undefined,
  // WarrantyClaims 单例（#1542）：getServerWarrantyClaims 懒建在这，与 repo
  // 同轮重置——requester 详情页 action 的 commandsFor 从这里取。
  warrantyClaims: undefined as WarrantyClaims | undefined,
  // 身份核验记录 store（#2541）：getServerIdentityVerificationStore 的 mock
  // 懒建在这，用例往里 submit / review 造数据，与 repo 同轮重置。
  identityStore: undefined as InMemoryIdentityVerificationStore | undefined,
  // marketplace 的 disputes 依赖桩（#635）：设了就代替 disputeStore 传给
  // createMarketplace（getServerDisputes 不受影响，仍用完整 store）——
  // 只需要固定 lossEventsForWorker 的返回时用，写法照
  // app/core/marketplace.test.ts 的 lossEventsStub。
  disputesStub: undefined as Pick<
    DisputeStore,
    "get" | "lossEventsForWorker" | "listReworkExpiring"
  > | undefined,
  // Warranty Recovery 事件桩（#1048）：设了就传给 createMarketplace 的
  // recoveries——只需要固定 recoveryEventsForWorker 的返回时用，写法同
  // disputesStub。
  recoveriesStub: undefined as Pick<WarrantyClaimStore, "recoveryEventsForWorker"> | undefined,
  // 站内通知渠道（#654）：getServerNotifier 的 mock 从这里取——通知页
  // 测试往里 publish 造数据，marketplace 命令发的通知也落在这里；与
  // repo 同轮重建，用例之间不串数据。
  notifier: undefined as FakeNotifier | undefined,
  // marketplace 的照片仓库（#990）：设了就传给 createMarketplace——要核对
  // 存进去的字节、或用替身在 put 期间推进状态的用例自己设；默认
  // undefined，沿用每次 getServerMarketplace 新建 InMemoryPhotoStore 的
  // 旧行为（照片 ref 编号不受影响）。
  photos: undefined as PhotoStore | undefined,
  // 内容翻译（#806 / #808）：translator / cache 从这里取，组装出的
  // translateContent 也 memo 在这——与生产同构（懒加载单例，同一轮内
  // 多次 loader 调用共用同一份缓存）。默认 RecordingTranslator（多数
  // 用例只关心「没有译文」）；要断言调用 / 替换抛错实现的用例在
  // loader 第一次调用之前自己换 translator。
  translation: {
    translator: undefined as Translator | undefined,
    cache: undefined as InMemoryTranslationCache | undefined,
    content: undefined as TranslateContent | undefined,
    // 批量版（#2476）：与 content 共用同一份 translator / cache，
    // getManyCalls 才数得清「一页一次批量查」。
    contentMany: undefined as TranslateContentMany | undefined,
  },
};

/** beforeEach 用：换一套干净的 repo / 时钟 / 网关。 */
export function resetWorkerRouteState(): void {
  workerRouteState.repo = new InMemoryRepository();
  workerRouteState.instantPayment = true;
  // 时钟取明天开始的窗口附近：publishJob / grab 的校验都要求时间窗不早于现在。
  workerRouteState.clock = new FakeClock(new Date("2027-01-10T08:00:00Z"));
  workerRouteState.gateway = new FakePaymentGateway();
  workerRouteState.stripePublishableKey = undefined;
  workerRouteState.paymentCollectionAvailable = true;
  workerRouteState.paymentCollectionTestMode = true;
  workerRouteState.disputes = undefined;
  workerRouteState.organizations = undefined;
  workerRouteState.disputeStore = undefined;
  workerRouteState.warrantyClaimStore = undefined;
  workerRouteState.warrantyClaims = undefined;
  workerRouteState.identityStore = undefined;
  workerRouteState.disputesStub = undefined;
  workerRouteState.recoveriesStub = undefined;
  workerRouteState.notifier = new FakeNotifier();
  workerRouteState.photos = undefined;
  workerRouteState.translation.translator = new RecordingTranslator();
  workerRouteState.translation.cache = new InMemoryTranslationCache();
  workerRouteState.translation.content = undefined;
  workerRouteState.translation.contentMany = undefined;
}

/** repository.server 的 mock 工厂（各测试文件的 vi.mock 里包一层）。 */
export async function workerRouteRepositoryModule() {
  return {
    getServerRepository: () =>
      (workerRouteState.repo ??= new InMemoryRepository()),
    closeServerRepository: async () => {},
  };
}

/** translator.server 的 mock 工厂（各测试文件的 vi.mock 里包一层，
 * #806 / #808 / #2476）：createContentTranslator 与批量版都加内存缓存，
 * translator / cache 与 memo 都挂在 workerRouteState.translation 上。 */
export async function workerRouteTranslationModule() {
  const { createBatchContentTranslator, createContentTranslator } =
    await import("../core/translation");
  return {
    getServerContentTranslator: (): TranslateContent => {
      const { translation } = workerRouteState;
      translation.content ??= createContentTranslator(
        translation.translator ?? new RecordingTranslator(),
        translation.cache ?? new InMemoryTranslationCache(),
      );
      return translation.content;
    },
    getServerBatchContentTranslator: (): TranslateContentMany => {
      const { translation } = workerRouteState;
      translation.contentMany ??= createBatchContentTranslator(
        translation.translator ?? new RecordingTranslator(),
        translation.cache ?? new InMemoryTranslationCache(),
      );
      return translation.contentMany;
    },
  };
}

/** marketplace.server 的 mock 工厂：内存 fake 组 Marketplace，与生产里
 * commandsFor(user, getServerMarketplace()) 同构。 */
export async function workerRouteMarketplaceModule() {
  const { createMarketplace } = await import("../core/marketplace");
  const {
    FakeNotifier,
    FakePaymentGateway,
    FakeSmsSender,
    InMemoryPhotoStore,
    InMemoryRepository,
  } = await import("../core/fakes");
  return {
    getServerMarketplace: () => {
      const repo = (workerRouteState.repo ??= new InMemoryRepository());
      // #693：与服务端组装的 Fake 分支（Vitest 经 PAYMENT_GATEWAY=fake）同构，
      // 包上 withInstantPayment 模拟支付 webhook；#2123 起开关在 state 上
      //（默认包，付款页 Top-up 用例关掉它留 pending 的待补付）。
      const marketplace = createMarketplace({
        clock: (workerRouteState.clock ??= new FakeClock(new Date())),
        repo,
        payments: (workerRouteState.gateway ??= new FakePaymentGateway()),
        // 共享实例（#654）：通知页测试要读 marketplace 命令发的通知。
        notifier: (workerRouteState.notifier ??= new FakeNotifier()),
        photos: workerRouteState.photos ?? new InMemoryPhotoStore(),
        sms: new FakeSmsSender(),
        // #587：rateAssignment 读 Dispute 记录判断 disputed 的单是否
        // 结案；与 getServerDisputes 共用同一个 store（与生产同构）。
        // #635：disputesStub 设了就优先用它（固定败诉事件的用例）。
        disputes: workerRouteState.disputesStub ??
          (workerRouteState.disputeStore ??= new InMemoryDisputeStore(repo)),
        // #1048：recoveriesStub 设了就传（固定 Recovery 事件的用例），
        // 没设传 undefined，core 组装时兜底成空数组。
        recoveries: workerRouteState.recoveriesStub,
      });
      return workerRouteState.instantPayment
        ? withInstantPayment(marketplace)
        : marketplace;
    },
    // #1452 付款页 loader 先判收款开关，关着就不查公钥、不调网关。
    isPaymentCollectionAvailable: () => workerRouteState.paymentCollectionAvailable,
    // #1874 付款页 loader 的开关完整状态：与真实 paymentCollectionStatus
    // 同构——不可用时 testMode 一并是 false（生产实现的两条返回路径都
    // 这样），可用与否、测试模式与否都由 state 驱动。
    paymentCollectionStatus: () => ({
      available: workerRouteState.paymentCollectionAvailable,
      testMode:
        workerRouteState.paymentCollectionAvailable &&
        workerRouteState.paymentCollectionTestMode,
    }),
    // #1012 付款页 loader 的两个入口：公钥由用例设（默认没配，loader
    // 不该再调网关）；网关共享同一份 Fake（paymentIntents 可断言）。
    readStripePublishableKey: () => workerRouteState.stripePublishableKey,
    getServerPaymentGateway: () =>
      (workerRouteState.gateway ??= new FakePaymentGateway()),
    // 通知页（#654）从这里拿通知渠道：与 marketplace 共享同一个实例，
    // 造数据（publish）和页面读取（listFor / unreadCount / markRead）同源。
    getServerNotifier: () =>
      (workerRouteState.notifier ??= new FakeNotifier()),
    // #426 起 Worker 详情路由的 commandsFor 传 disputes（地址按 Dispute
    // 结案裁剪）；与生产同构：单例、与 marketplace 共享 clock、repo 和
    // Dispute store（#587）。#657 起 recordRaise 上传说明照片，mock 里
    // 与 marketplace 的照片一样按调用新建内存仓库（还没有路由走到它）。
    getServerDisputes: () => {
      const repo = (workerRouteState.repo ??= new InMemoryRepository());
      return (workerRouteState.disputes ??= createDisputes({
        clock: (workerRouteState.clock ??= new FakeClock(new Date())),
        repo,
        store: (workerRouteState.disputeStore ??= new InMemoryDisputeStore(repo)),
        photos: new InMemoryPhotoStore(),
      }));
    },
    // #1542：requester 详情页 action 的 commandsFor 传 warrantyClaims，loader
    // 从 getServerWarrantyClaimStore 读未结束的 Claim；与生产同构：单例、
    // 两个入口共用同一个 store（同 clock、repo）。
    getServerWarrantyClaims: () => {
      const repo = (workerRouteState.repo ??= new InMemoryRepository());
      return (workerRouteState.warrantyClaims ??= createWarrantyClaims({
        clock: (workerRouteState.clock ??= new FakeClock(new Date())),
        repo,
        store: (workerRouteState.warrantyClaimStore ??=
          new InMemoryWarrantyClaimStore(repo)),
        // 质保期 Dispute 的照片上传（#1334）；facade 已由 ??= 记住，
        // 内联新建的存储只会建一次。
        photos: new InMemoryPhotoStore(),
      }));
    },
    getServerWarrantyClaimStore: () =>
      (workerRouteState.warrantyClaimStore ??=
        new InMemoryWarrantyClaimStore(
          workerRouteState.repo ??= new InMemoryRepository(),
        )),
    // #2541：Worker 身份核验页 loader 读核验状态；正式内存实现（不在 core/fakes）。
    getServerIdentityVerificationStore: () =>
      (workerRouteState.identityStore ??= new InMemoryIdentityVerificationStore()),
    // #767 拆 2+3：requester 详情页 action 的 commandsFor 传 organizations
    //（onBehalfOf 实时查成员关系）；与生产同构：单例、与 marketplace
    // 共享 clock 和 repo。
    getServerOrganizations: () => {
      const repo = (workerRouteState.repo ??= new InMemoryRepository());
      return (workerRouteState.organizations ??= createOrganizations({
        clock: (workerRouteState.clock ??= new FakeClock(new Date())),
        repo,
        payments: (workerRouteState.gateway ??= new FakePaymentGateway()),
      }));
    },
  };
}

/**
 * Worker 资料样例（#387）：全部 Category / Equipment、常驻 Ōtāhuhu、半径
 * 50km——seedOpenJob 的 Mt Wellington 在半径内，可见。home 换成远处
 * （Christchurch）即不可见。与 npm run db:seed 的种子资料同形。
 */
export async function saveWorkerProfileFixture(
  repo: InMemoryRepository,
  workerId: string,
  home: { suburb: string; city: string } = {
    suburb: "Ōtāhuhu",
    city: "Auckland",
  },
): Promise<void> {
  await repo.saveWorkerProfile({
    userId: workerId,
    homeSuburb: home.suburb,
    homeCity: home.city,
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((c) => c.id),
    equipment: [...EQUIPMENT_IDS],
  });
}

/**
 * Worker 收款银行账户样例（#1308，ADR 0015）：runPayout 只给有银行账户
 * 的 Worker 建批，用到 runPayout 的用例先给 Worker 存一份。账号是合法的
 * 新西兰格式（虚构），户名 `Worker <workerId>`、账号 7 位那段是
 * `0000` + workerId 里的数字（左补 0 到 3 位，没有数字是 000），不同
 * Worker 互不相同。
 * 用户要先存在（两个仓库都会查）；幂等：已存过时沿用那一份，不覆盖。
 */
export async function saveWorkerBankAccountFixture(
  repo: Pick<Repository, "getWorkerBankAccount" | "saveWorkerBankAccount">,
  workerId: string,
  at: Date = new Date("2027-01-10T08:00:00Z"),
): Promise<WorkerBankAccount> {
  const existing = await repo.getWorkerBankAccount(workerId);
  if (existing !== undefined) {
    return existing;
  }
  const digits = workerId.replace(/\D/g, "").padStart(3, "0");
  return repo.saveWorkerBankAccount(
    {
      userId: workerId,
      accountName: `Worker ${workerId}`,
      accountNumber: `12-3456-0000${digits}-000`,
    },
    at,
  );
}

/** 四个测试账号：worker-1 / worker-2 / requester-1 / operator-1（财务）。
 * Worker 附带资料（#387）：命令层按可见性过滤，没资料的 Worker 什么
 * Job 都看不到，路由测试就没法测详情 / 抢单本身了。幂等：已存在的
 * 账号跳过（#767 拆 2+3 的 Organization 用例先建账号再造单，推进夹具
 * 内部还会再调一次，重复 create 会撞手机号唯一约束）。 */
/**
 * 给 Worker 写一条已通过的身份核验记录（#2519：详情页接上手动 Grab 的
 * 身份核验门槛后，Grab 用例要先种这条）。不放进 seedWorkerRouteUsers：
 * worker.identity.test.tsx 也用它，并断言默认状态为未提交。
 */
export async function seedVerifiedIdentity(
  workerId: string,
  expiresOn: string = IDENTITY_VALID_UNTIL,
  // 工作权利类型（#2757）：缺省公民；开放工签传 { type: "open_work_visa",
  // visaExpiresOn }（到期日由 Operator 审核录入）。
  workRights: SeedWorkRights = { type: "citizen" },
): Promise<void> {
  workerRouteState.identityStore ??= new InMemoryIdentityVerificationStore();
  await seedIdentityRecord(
    workerRouteState.identityStore,
    workerId,
    "verified",
    expiresOn,
    workRights,
  );
}

export async function seedWorkerRouteUsers(
  repo: InMemoryRepository,
): Promise<void> {
  for (const input of [
    { id: "worker-1", phone: "+64210000002", role: "worker" },
    { id: "worker-2", phone: "+64210000003", role: "worker" },
    { id: "requester-1", phone: "+64210000001", role: "requester" },
    {
      id: "operator-1",
      phone: "+64210000004",
      role: "operator",
      operatorPermission: "finance",
    },
  ] as const) {
    if (await repo.getUser(input.id)) {
      continue;
    }
    await repo.createUser({ ...input });
  }
  await saveWorkerProfileFixture(repo, "worker-1");
  await saveWorkerProfileFixture(repo, "worker-2");
}

/**
 * 一个 Organization（#748）：requester-1 是它的 admin Member（单事务建，
 * #247）。Organization 名义发布的 Job：requesterId 是 orgId（ADR 0007），
 * publishedBy 是 Member 的 user id（restricted，#203 的 JOB_FIELD_ACCESS）。
 */
// organizations_nzbn_unique（#3300）后同一 NZBN 不能建两家：夹具每次
// 调用生成不同的 13 位 NZBN（计数器拼前缀，9429035681 起步避开 UI
// 注册用的 9429041… 段）。
let seedOrganizationNzbnCounter = 0;

export async function seedOrganization(
  repo: InMemoryRepository,
  name = "Kiwi Plumbing Ltd",
): Promise<Organization> {
  const nzbn = `9429035681${String(200 + (seedOrganizationNzbnCounter++ % 800)).padStart(3, "0")}`;
  return repo.createOrganizationWithAdmin(
    {
      name,
      nzbn,
      createdAt: new Date("2026-01-05T08:00:00Z"),
    },
    "requester-1",
  );
}

/**
 * 在「该 Job 开放签到之后」的时钟下执行 fn，结束后把钟拨回（#1617：为
 * #1618 的「最早在 Time Window 开始前 1 小时签到」打前站，写法同 #1615
 * 在 warranty-claim.test.ts 里的「拨过去、签完拨回」）。时钟已在开放时刻
 * 之后的用例不动——既有流程把时钟推得更晚（自动验收、Rework 窗口），
 * 不能拨回去；只在 now 早于开放时刻时往前拨。
 */
export async function atCheckInOpen<T>(
  clock: FakeClock,
  job: { timeWindow: TimeWindow },
  fn: () => Promise<T>,
): Promise<T> {
  const before = clock.now();
  const opensAt = checkInOpensAt(job.timeWindow);
  if (before.getTime() < opensAt.getTime()) {
    clock.set(opensAt);
  }
  try {
    return await fn();
  } finally {
    clock.set(before);
  }
}

/**
 * 把 Worker 路由夹具的时钟拨到该 Job 开放签到的时间（#1617）。只向前拨、
 * 不拨回：给 POST intent=checkIn 的用例用——表单里的照片拍摄时间取
 * clock.now()，拨钟要放在生成表单之前（写法同 app/auth/commands.test.ts
 * 的本地同名函数）。
 */
export function openCheckInClock(job: { timeWindow: TimeWindow }): void {
  const opensAt = checkInOpensAt(job.timeWindow);
  const clock = workerRouteState.clock!;
  if (clock.now().getTime() < opensAt.getTime()) {
    clock.set(opensAt);
  }
}

/**
 * 一张可抢的 Job（默认 requester-1 个人发布）：时间窗 2027-01-11T20:00–22:00Z
 * （新西兰本地 12 Jan 2027, 9:00 am – 11:00 am，NZDT +13）。地址四字段
 * 齐全——Street / Postcode 是受限字段，Worker 视角不该见到。默认带
 * general-repair 的 Category 快照（#387：没有快照的 Job 对 Worker 不可见，
 * 路由测试默认要能看见）；legacy: true 时模拟 #173 之前的旧 Job（没有
 * 该键），只用于「旧 Job 对 Worker 不可见」一类用例。Organization 名义
 * 发布（#748）用 requesterId 传 orgId、publishedBy 传 Member 的 user id。
 */
export async function seedOpenJob(
  repo: InMemoryRepository,
  category?: CategorySnapshot,
  options: {
    legacy?: boolean;
    slot?: number;
    status?: JobStatus;
    /** 发布者（#748）：默认个人发布（requester-1），Organization 单传
     * orgId（ADR 0007：Job 的 requesterId 就是 orgId）。 */
    requesterId?: string;
    /** Organization 名义发布时的经办 Member（#184）：restricted 字段，
     * 用来验「loader 不下发 publishedBy」。 */
    publishedBy?: string;
    /** 标题与描述的原文（#808 验收补测原文语言）：默认英文的
     * "Garden tidy-up" / "Mow the lawn"。 */
    content?: { title: string; text: string; lang: Job["description"]["lang"] };
    /** 送货字段（#689）：形状照 publishJob 的 delivery 入参（dropoff 嵌套，
     *  取值照 app/db/seed-demo.ts 的演示单），用 normalizeDeliveryFields
     *  规范化成 Job 的平铺送货列后并入 saveJob。 */
    delivery?: {
      dropoff: { street: string; suburb: string; city: string; postcode: string };
      pickupReference: string;
      cargoSize: string;
      cargoWeightKg: number;
    };
    /** 取货/送达坐标（#1903 测试种子）：形状同 publishJob 的可选坐标
     *  字段（生产里只由服务端按地址 id 回查写入），给了才写键，供
     *  loader 测试造带精确坐标的施工单 / 送货单。 */
    coords?: {
      addressLat?: number;
      addressLng?: number;
      dropoffLat?: number;
      dropoffLng?: number;
    };
    /** Job 要求的 Equipment（#2808）：给了才写键，供「只缺 Equipment
     * 的直链说明卡」用例造数。 */
    requiredEquipment?: EquipmentId[];
    /** 显式时间窗（#3116）：给了整体替换默认窗（slot 只平移默认窗，
     *  锁不住任意日期 / 时段的用例，如可工作时间过滤）。「下周一」等
     *  本地时刻换算成 UTC 写在这里，注释里带上本地时刻。 */
    timeWindow?: TimeWindow;
  } = {},
): Promise<Job> {
  // #479 起同一 Worker 抢多张单会被 Time Window 重叠拦截：同一用例里
  // 要抢多张时用 slot 按 3 小时错开时间段（每张 2 小时，首尾不相接）。
  const slotOffset = (options.slot ?? 0) * 3 * 3_600_000;
  return repo.saveJob({
    requesterId: options.requesterId ?? "requester-1",
    ...(options.publishedBy === undefined
      ? {}
      : { publishedBy: options.publishedBy }),
    title: options.content?.title ?? "Garden tidy-up",
    description: options.content
      ? { text: options.content.text, lang: options.content.lang }
      : { text: "Mow the lawn", lang: "en" },
    price: 12000,
    timeWindow: options.timeWindow ?? {
      start: new Date(new Date("2027-01-11T20:00:00Z").getTime() + slotOffset),
      end: new Date(new Date("2027-01-11T22:00:00Z").getTime() + slotOffset),
    },
    // #581 的用例存待付款 / 支付失败的单（地址仍是 Worker 可见的
    // Mt Wellington，测状态过滤而不是 Service Area 过滤）。
    status: options.status ?? "open",
    publishedAt: new Date("2027-01-10T08:00:00Z"),
    addressStreet: "12 Main Street",
    addressSuburb: "Mt Wellington",
    addressCity: "Auckland",
    addressPostcode: "1060",
    ...(options.legacy
      ? {}
      : { category: category ?? snapshotOfPreset("general-repair") }),
    // 送货列只在给了 delivery 时写入（#474：别的 Category 不带这些键）；
    // 规范化复用发布命令的同一份校验，测试值与生产形状不漂移。
    ...(options.delivery === undefined
      ? {}
      : normalizeDeliveryFields("delivery", options.delivery)),
    // 坐标只在给了时写键（#1903）：与 publishJob 的写入一致（成对由
    // 调用方保证，存储层不校验）。
    ...(options.coords?.addressLat === undefined
      ? {}
      : { addressLat: options.coords.addressLat }),
    ...(options.coords?.addressLng === undefined
      ? {}
      : { addressLng: options.coords.addressLng }),
    ...(options.coords?.dropoffLat === undefined
      ? {}
      : { dropoffLat: options.coords.dropoffLat }),
    ...(options.coords?.dropoffLng === undefined
      ? {}
      : { dropoffLng: options.coords.dropoffLng }),
    ...(options.requiredEquipment === undefined
      ? {}
      : { requiredEquipment: [...options.requiredEquipment] }),
  });
}

/**
 * 造一条已 Grab 的 Assignment 供评分造数用（#975：saveRating 要求
 * assignmentId 指向真实存在的 Assignment，与 PG 外键一致）：另种一张
 * 可抢的单（slot 错开时间窗）并让 worker-2 直接走仓库层 Grab，不经
 * marketplace 的 Grab 校验（不需要 worker-2 的资料与可见性）。单被
 * claim 后状态是 grabbed，不会出现在可抢列表里。
 */
export async function seedClaimedAssignment(
  repo: InMemoryRepository,
  slot: number,
): Promise<Assignment> {
  const job = await seedOpenJob(repo, undefined, { slot });
  const claimed = await repo.claimJob(
    job.id,
    "worker-2",
    new Date("2027-01-10T09:00:00Z"),
  );
  if (claimed === undefined) {
    throw new Error(`claimJob(${job.id}, worker-2) 意外返回 undefined`);
  }
  return claimed;
}

/** seedReassignedRepair 默认的 Claim 说明（返修单页的文案用例按它断言）。 */
export const REASSIGNED_REPAIR_DESCRIPTION =
  "Tap is leaking again after the repair.";

/**
 * 财务 operator-1 另派给某个 Worker 的返修单（#1593 的返修单页、#1594 的
 * 列表返修分组共用）：插一张 refused 的 Claim（原 Worker 是 worker-1，
 * assignmentId 只是夹具占位，不对应真实的 Assignment；按 Job 区分，因为
 * 同一 Assignment 有 reassigned 的 Claim 时不许再插新 Claim，#1685），再经 store 的
 * assignRepair 派给被另派的 Worker，返修单状态 assigned。走 store 而不是
 * WarrantyClaims.assignRepair 命令：命令要真实的 Assignment 与额度，这里
 * 只需要一张 assigned 的返修单。要先挂好 workerRouteState.warrantyClaimStore
 *（路由里的 getServerWarrantyClaimStore() 拿到的就是同一个内存 store）；
 * 登录态在调用之后才签（造数先于被测的 loader）。同一用例里造多张时用
 * title 区分 Job。
 */
export async function seedReassignedRepair(
  options: {
    /** Claim 说明（返修单页显示的「需要返修的问题」），默认英文的一段。 */
    description?: { text: string; lang: "en" | "zh-CN" };
    /** Job 标题，默认 "Fix kitchen tap"。 */
    title?: string;
    /** 返修费（cents），默认 NZ$50。 */
    fee?: number;
    /** 被另派的 Worker，默认 worker-2。 */
    workerId?: string;
  } = {},
): Promise<{ job: Job; claimId: string; repairId: string }> {
  const repo = workerRouteState.repo!;
  const store = workerRouteState.warrantyClaimStore;
  if (store === undefined) {
    throw new Error(
      "seedReassignedRepair：先给 workerRouteState.warrantyClaimStore 挂一个 InMemoryWarrantyClaimStore",
    );
  }
  await seedWorkerRouteUsers(repo);
  const job = await seedOpenJob(repo, undefined, {
    content: {
      title: options.title ?? "Fix kitchen tap",
      text: "The kitchen tap drips.",
      lang: "en",
    },
  });
  const claim = await store.insert({
    assignmentId: `a-${job.id}`,
    jobId: job.id,
    requesterId: "requester-1",
    workerId: "worker-1",
    description: options.description ?? {
      text: REASSIGNED_REPAIR_DESCRIPTION,
      lang: "en",
    },
    status: "refused",
    raisedAt: new Date("2027-01-09T01:00:00.000Z"),
    respondedAt: new Date("2027-01-09T02:00:00.000Z"),
  });
  await store.assignRepair(
    claim.id,
    ["refused"],
    { status: "reassigned" },
    {
      claimId: claim.id,
      jobId: job.id,
      workerId: options.workerId ?? "worker-2",
      fee: options.fee ?? 5000,
      status: "assigned",
      assignedBy: "operator-1",
      assignedAt: new Date("2027-01-09T06:00:00.000Z"),
    },
    // 额度上限给足：同一个 Job 上会连派几张返修单（上限算法在 core 测）。
    { jobId: job.id, limit: 1_000_000 },
  );
  return {
    job,
    claimId: claim.id,
    repairId: (await store.getRepairByClaim(claim.id))!.id,
  };
}

/**
 * 与返修单无关的第三个 Worker（#1593 的门禁用例、#1594 的「别人的列表
 * 里没有」用例）：worker-3。seedWorkerRouteUsers 的种子里没有它。不幂等
 *（createUser 会撞手机号唯一约束），一个用例只调一次。
 */
export async function seedOtherWorker(): Promise<void> {
  await workerRouteState.repo!.createUser({
    id: "worker-3",
    phone: "+64210000009",
    role: "worker",
  });
}

/** loader / action 抛出的重定向与 403 / 404 捕下来，返回抛出的值。 */
export async function catchThrown(fn: () => Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  return caught;
}

/**
 * 预置 Category 的快照（#329）：saveJob 会校验 categoryId 存在
 * （InMemoryRepository 构造时已装入全部预置），所以快照要用真预置生成。
 */
export function snapshotOfPreset(id: string): CategorySnapshot {
  const preset = PRESET_CATEGORIES.find((category) => category.id === id);
  if (preset === undefined) {
    throw new Error(`missing preset category ${id}`);
  }
  return snapshotOf(preset);
}

/**
 * 给 requesterId 打一条 Bad-faith Flag（#439 的 loader / 页面测试用）：
 * 直接在共享的 InMemoryDisputeStore 上建一条 Dispute 记录并提交带标记的
 * 裁决——与门面 submitMoneyVerdict 落 flag 事件的是同一个存储方法，省掉
 * 抢单、验收、发起 Dispute 的整条前置流程。assignmentId 只是事件的来源
 * 标识，不要求真有这张 Assignment；同一 Requester 再标记一次换个 id。
 */
export async function seedBadFaithFlag(
  requesterId: string,
  reason: string,
  assignmentId = "assignment-bad-faith-1",
): Promise<void> {
  const repo = (workerRouteState.repo ??= new InMemoryRepository());
  const store = (workerRouteState.disputeStore ??= new InMemoryDisputeStore(
    repo,
  ));
  await store.recordRaise(assignmentId, {
    jobId: "job-bad-faith-1",
    raisedBy: "worker-1",
    statement: { text: "Statement", lang: "en" },
    photoRefs: [],
  });
  const submitted = await store.submitVerdict(
    assignmentId,
    {
      verdictKind: "payWorker",
      submittedBy: "operator-1",
      submittedAt: new Date("2027-01-09T08:00:00Z"),
    },
    { requesterId, reason },
  );
  if (submitted === undefined) {
    throw new Error(
      `seedBadFaithFlag: verdict on ${assignmentId} not submitted`,
    );
  }
}

/**
 * 按「页面上看到的核验状态」造核验记录（#2520 抢单列表横幅、「我的」页
 * 入口的测试共用）：走 store 的 submit / review，与真实流程同口径。
 * verifiedPendingResubmission 是先通过、再重新提交待审核；expired 是证件
 * 有效期早于今天的通过。none 不写任何记录。
 */
export type SeededIdentityState =
  | "none"
  | "pending"
  | "rejected"
  | "verified"
  | "verifiedPendingResubmission"
  | "expired";

export async function seedIdentityState(
  state: SeededIdentityState,
  workerId = "worker-1",
): Promise<void> {
  const store = (workerRouteState.identityStore ??=
    new InMemoryIdentityVerificationStore());
  let seq = 0;
  const submit = async (expiresOn: string) => {
    seq += 1;
    const id = `iv-${workerId}-${seq}`;
    const result = await store.submit({
      id,
      workerId,
      documentType: "nz_driver_licence",
      expiresOn,
      idPhotoRef: `identity/${id}-id.jpg`,
      selfieRef: `identity/${id}-selfie.jpg`,
      submittedAt: new Date("2027-01-01T00:00:00Z"),
    });
    if (!result.ok) throw new Error(`seedIdentityState: submit ${id} failed`);
    return id;
  };
  const review = async (id: string, verified: boolean) => {
    const result = await store.review(id, {
      verified,
      reviewerId: "operator-1",
      at: new Date("2027-01-02T00:00:00Z"),
      ...(verified
        ? { legalNameEnc: LEGAL_NAME_ENC, idNumberEnc: ID_NUMBER_ENC }
        : { reason: "Photo is too blurry" }),
    });
    if (!result.ok) throw new Error(`seedIdentityState: review ${id} failed`);
  };
  const VALID_UNTIL = "2099-12-31";
  switch (state) {
    case "none":
      return;
    case "pending":
      await submit(VALID_UNTIL);
      return;
    case "rejected":
      await review(await submit(VALID_UNTIL), false);
      return;
    case "verified":
      await review(await submit(VALID_UNTIL), true);
      return;
    case "verifiedPendingResubmission":
      await review(await submit(VALID_UNTIL), true);
      await submit(VALID_UNTIL);
      return;
    case "expired":
      await review(await submit("2020-01-01"), true);
      return;
  }
}
