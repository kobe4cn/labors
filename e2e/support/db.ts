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
import { createWarrantyClaims } from "../../app/core/warranty-claim";
import { autoGrabRule } from "../../app/core/auto-grab-rule";
import { jobExpiryRule } from "../../app/core/job-expiry";
import { noShowAutoCancelRule } from "../../app/core/no-show-auto-cancel-rule";
import { noShowRule } from "../../app/core/no-show-rule";
import { refundDispatchRule } from "../../app/core/refund-dispatch";
import type {
  Clock,
  Notifier,
  PaymentGateway,
  PhotoStore,
} from "../../app/core/ports";
import { createStripeGateway } from "../../app/payments/stripe-gateway.server";
import { createS3Client, S3PhotoStore } from "../../app/photos/s3-photo-store";
import { PostgresRepository } from "../../app/db/postgres-repository";
import { seed } from "../../app/db/seed";
import { ensureSeedVerified, pgSeedIdentity } from "../../app/db/seed-identity";
import { PostgresDisputeStore } from "../../app/db/postgres-dispute-store";
import { PostgresWarrantyClaimStore } from "../../app/db/postgres-warranty-claim-store";
import { PostgresNotifier } from "../../app/db/postgres-notifier";
import { SmsNotifier } from "../../app/core/sms-notifier";
import { truncateAllTables } from "../../scripts/reuse-db";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("e2e 缺少 DATABASE_URL：应由 npm run e2e（e2e/run.ts）注入");
}

/** 测试进程共用的连接池；进程退出时由 playwright 自动收尾。 */
export const pool = new Pool({ connectionString: databaseUrl });

/**
 * e2e 测试进程用的 Repository（ADR 0005：服务端不回退 fake）：建 Worker
 * 时附带一条 verified 且未过期的核验记录（#2518，写法与 seed 一致、幂
 * 等）——抢单门槛（#2519）上线后现有 e2e 照常能抢。建 Requester /
 * Operator 不写核验记录。
 */
class E2eRepository extends PostgresRepository {
  async createUser(
    input: Parameters<PostgresRepository["createUser"]>[0],
  ): ReturnType<PostgresRepository["createUser"]> {
    const user = await super.createUser(input);
    if (input.role === "worker") {
      await ensureSeedVerified(pgSeedIdentity(pool), user.id, new Date());
    }
    return user;
  }
}

export const repo = new E2eRepository(pool);

/**
 * 不写核验记录的直连出口：给要造「未核验」Worker 的场景 e2e 用（#2526）
 * ——从这里建用户，别让 repo 的自动核验把场景前提覆盖掉。
 */
export const rawRepo = new PostgresRepository(pool);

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
 * S3PhotoStore 传到 run.ts 起的 S3 桩（e2ePhotoStore），时钟默认用真实
 * 墙钟。
 *
 * clock 只在夹具需要严格递增的时刻时传（#3934：flow.ts 的单调时钟给
 * 提交凭证 / 验收 / 打回用）。这三个之外的夹具保持真实墙钟：会调
 * advanceToNow 的必须用真实墙钟——system_state 是共享的，注入超前的
 * 时间会让之后的推进抛 clock moved backwards（见下面 advanceRefunds）。
 */
export function marketplace(clock: Clock = { now: () => new Date() }) {
  // #693：withInstantPayment 在 Fake 网关下模拟支付 webhook。
  return withInstantPayment(
    createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier: new FakeNotifier(),
      photos: e2ePhotoStore(),
      sms: new FakeSmsSender(),
    }),
  );
}

// 站内通知照生产组装（app/core/marketplace.server.ts）：SmsNotifier 包
// PostgresNotifier，通知写进同一个库，Worker 的通知页读得到；短信出口是
// FakeSmsSender。clock 与 marketplace 共用同一个，所以一并返回。
function inboxNotifier() {
  const clock = { now: () => new Date() };
  const sms = new FakeSmsSender();
  const notifier = new SmsNotifier({
    inner: new PostgresNotifier(pool),
    sms,
    users: repo,
    clock,
  });
  return { clock, sms, notifier };
}

/**
 * 站内通知真实落库的 Marketplace（#1780）：同 marketplace()，但 notifier
 * 照生产组装（app/core/marketplace.server.ts）用 SmsNotifier 包
 * PostgresNotifier——通知写进同一个库，Worker 的通知页读得到；短信出口
 * 是 FakeSmsSender，一并返回给调用方断言「没发短信」。用于批准 Variation
 * 这类要网关、UI 走不到、又要看站内通知的步骤。
 */
export function marketplaceWithInbox() {
  const { clock, sms, notifier } = inboxNotifier();
  const commands = withInstantPayment(
    createMarketplace({
      clock,
      repo,
      payments: new FakePaymentGateway(),
      notifier,
      photos: e2ePhotoStore(),
      sms,
    }),
  );
  return { commands, sms };
}

// 指向外部服务桩的 Stripe 网关（#1573）：advanceRefunds() 每次调用都取
// 同一个——各建一个的话每个都会留一条到桩的 keep-alive 连接到进程结束
//（同上面的 photoClient）。
let stubStripeGateway: PaymentGateway | undefined;

function refundGateway(): PaymentGateway {
  const stubUrl = process.env.EXTERNAL_API_STUB_URL;
  if (!stubUrl) {
    throw new Error(
      "e2e 缺少 EXTERNAL_API_STUB_URL：应由 npm run e2e（e2e/run.ts）注入，退款网关要指向进程内 Stripe 桩",
    );
  }
  stubStripeGateway ??= createStripeGateway("sk_test_e2e", {
    apiBase: new URL(stubUrl),
  });
  return stubStripeGateway;
}

/**
 * 推进一步并派发退款（#1573，#1501 拆 1/3）：Web 服务进程收款开关关着
 *（e2e/run.ts），也不会自己推进（推进在调度进程里），所以取消、过期后的
 * 退款分录要靠测试进程调这里才会发到 Stripe——网关是真实的
 * createStripeGateway，地址指向 run.ts 起的外部服务桩（退款路由见
 * scripts/external-api-stub.ts 的 routeStripeRefunds）。注入的到期规则照
 * 生产组装（app/core/marketplace.server.ts）里的过期与退款派发两条。
 *
 * 扫的是整个 e2e 库：前面用例留下的退款分录也会在这一轮派发。时钟只用
 * 真实墙钟（system_state 是共享的：注入未来时间会让之后的推进抛 clock
 * moved backwards），同一毫秒内的第二次调用直接返回、不执行规则——要测
 * 「再推进一次」先等时钟前进。
 */
export async function advanceRefunds(): Promise<void> {
  const payments = refundGateway();
  await createMarketplace({
    clock: { now: () => new Date() },
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos: e2ePhotoStore(),
    sms: new FakeSmsSender(),
    // Dispute 存储照生产组装（app/core/marketplace.server.ts）注入（#2398
    // 代理验收补充）：内置的 autoDisputeDue 靠 listReworkExpiring 找
    // Rework 满 48 小时未重交的候选，不注入时 context 兜底按「没有候选」
    // 空转（app/core/marketplace/context.ts），#2396 的自动退回在推进里
    // 永远不触发。其余用例不受影响：Rework 都在本轮内下达（48 小时内），
    // 只有显式 backdateReworkOrder 的单会被退回。
    disputes: new PostgresDisputeStore(pool),
    // 派发上限放大（#2361 代理验收补充）：e2e 共用一个库，前面用例留下的
    // 退款分录（没有付款记录等每轮都跳过的）一直占着生产默认的每轮 50
    // 条名额，用例一多，「推进一次两笔都发出」的断言就会把后面的分录挤到
    // 下一轮。生产上推进过的分录下一轮让出名额、只会晚一轮，不受影响
    dueRules: [
      // 过期通知（#3313）单独给一个实例：e2e 不断言它，也不混进上面
      // marketplace 渠道的通知里。
      jobExpiryRule({ repo, notifier: new FakeNotifier() }),
      refundDispatchRule({ repo, payments, limit: 5000 }),
    ],
  }).advanceToNow();
}

/**
 * 推进一步并派发退款，jobRefunded 站内通知只落本 Job 的（#2887，#2826
 * 拆 3/3）：写法照上面的 advanceRefunds，只是 refundDispatchRule 多传
 * notifier——照生产组装（inboxNotifier 的 SmsNotifier 包
 * PostgresNotifier），通知写进同一个库，Requester 的通知页看得到。
 * 外面再包一层只转发 event.jobId === jobId 的事件：advanceRefunds 扫的
 * 是整个 e2e 库，这一轮会把前面用例遗留的待派发退款一起派掉，不过滤的
 * 话那些 Job 的 jobRefunded 也会写进 requester-1 的收件箱（main-flow 的
 * 翻页用例按 requester-1 的通知总数计数）。时钟只用真实墙钟，同一毫秒
 * 内的第二次调用直接返回、不执行规则。
 */
export async function advanceRefundsWithInbox(jobId: string): Promise<void> {
  const payments = refundGateway();
  const { notifier: inbox } = inboxNotifier();
  // SmsNotifier 的方法在原型上，展开拷贝不到：逐个转交，只有 publish
  // 换成过滤版。
  const notifier: Notifier = {
    publish: (userId, event) =>
      "jobId" in event && event.jobId === jobId
        ? inbox.publish(userId, event)
        : Promise.resolve(),
    listFor: (userId, page) => inbox.listFor(userId, page),
    listPageFor: (userId, page) => inbox.listPageFor(userId, page),
    unreadCount: (userId) => inbox.unreadCount(userId),
    markRead: (userId, id) => inbox.markRead(userId, id),
    findFor: (userId, id) => inbox.findFor(userId, id),
  };
  await createMarketplace({
    clock: { now: () => new Date() },
    repo,
    payments,
    notifier: new FakeNotifier(),
    photos: e2ePhotoStore(),
    sms: new FakeSmsSender(),
    // Dispute 存储照 advanceRefunds 注入：不注入时 autoDisputeDue 按
    // 「没有候选」空转，行为一致，这里显式写出来与它对齐。
    disputes: new PostgresDisputeStore(pool),
    dueRules: [
      // 过期通知（#3313）单独给一个实例，不写进过滤后的 inbox 渠道。
      jobExpiryRule({ repo, notifier: new FakeNotifier() }),
      refundDispatchRule({ repo, payments, limit: 5000, notifier }),
    ],
  }).advanceToNow();
}

/**
 * 推进一步自动抢单（#2079，#1957 拆 4/4）：e2e 的 Web 进程不推进（run.ts），
 * 自动成交只能靠测试进程调这里。到期规则照生产组装（app/core/
 * marketplace.server.ts）只注入 autoGrabRule 一条：成交走手动 Grab 同一个
 * grab；notifier 照上面 marketplaceWithInbox 用 SmsNotifier 包
 * PostgresNotifier——autoGrabbed 站内通知写进同一个库，Worker 的通知页才
 * 看得到；短信出口是 FakeSmsSender。settle 用 let 闭包引用组装结果本身
 * （写法照 app/core/auto-grab-rule.ts 对 settle 的说明）。时钟只用真实墙
 * 钟（system_state 是共享的：注入未来时间会让之后的推进抛 clock moved
 * backwards），同一毫秒内的第二次调用直接返回、不执行规则。
 */
export async function advanceAutoGrab(): Promise<void> {
  const { clock, sms, notifier } = inboxNotifier();
  let m: ReturnType<typeof createMarketplace>;
  m = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    photos: e2ePhotoStore(),
    sms,
    dueRules: [autoGrabRule({ repo, notifier, settle: () => m })],
  });
  await m.advanceToNow();
}

/**
 * 推进一步 No-show 判定（#2562，接法照 advanceAutoGrab）：e2e 的 Web 进程
 * 不推进（run.ts），判定只能靠测试进程调这里。到期规则照生产组装
 *（app/core/marketplace.server.ts）只注入 noShowRule 一条；notifier 照
 * 上面 marketplaceWithInbox 用 SmsNotifier 包 PostgresNotifier——
 * assignmentNoShow / assignmentNoShowWorker 站内通知写进同一个库，Worker
 * 与 Requester 的通知页才看得到（直接调 noShowRule 用 FakeNotifier 的
 * 现有 spec，通知页是空的）；短信出口是 FakeSmsSender。时钟只用真实墙
 * 钟（system_state 是共享的：注入未来时间会让之后的推进抛 clock moved
 * backwards），同一毫秒内的第二次调用直接返回、不执行规则。判定扫的是
 * 整个 e2e 库：前面用例留下的过期未签到 Assignment 也会在这一轮被判掉。
 */
export async function advanceNoShow(): Promise<void> {
  const { clock, sms, notifier } = inboxNotifier();
  let m: ReturnType<typeof createMarketplace>;
  m = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    photos: e2ePhotoStore(),
    sms,
    dueRules: [noShowRule({ repo, notifier })],
  });
  await m.advanceToNow();
}

/**
 * 推进一步 No-show 自动取消（#2899，#2828 拆 3/3，接法照 advanceNoShow）：
 * e2e 的 Web 进程不推进（run.ts），自动取消只能靠测试进程调这里。到期规则
 * 照生产组装（app/core/marketplace.server.ts）只注入 noShowAutoCancelRule
 * 一条；notifier 必须传（#2916 后不传时照常取消但不发通知），照上面
 * marketplaceWithInbox 用 SmsNotifier 包 PostgresNotifier——
 * jobNoShowAutoCancelled 站内通知写进同一个库，Requester 的通知页才看
 * 得到；短信出口是 FakeSmsSender。时钟只用真实墙钟（system_state 是共享
 * 的：注入未来时间会让之后的推进抛 clock moved backwards），同一毫秒内
 * 的第二次调用直接返回、不执行规则。规则的候选只留 jobId 这一单，别的
 * spec 留下的已到期 No-show 单不受影响。
 */
export async function advanceNoShowAutoCancel(jobId: string): Promise<void> {
  const { clock, sms, notifier } = inboxNotifier();
  // 只处理本 Job：候选列表过滤到 jobId，别的 spec 遗留的到期 No-show 单
  // 这一轮不动（不取消、不发通知）。其余方法原样转交给 repo。
  const scoped = new Proxy(repo, {
    get(target, prop, receiver) {
      if (prop === "listUnresolvedNoShows") {
        return async () =>
          (await target.listUnresolvedNoShows()).filter(
            (row) => row.job.id === jobId,
          );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const m = createMarketplace({
    clock,
    repo,
    payments: new FakePaymentGateway(),
    notifier,
    photos: e2ePhotoStore(),
    sms,
    dueRules: [noShowAutoCancelRule({ repo: scoped, notifier })],
  });
  await m.advanceToNow();
}

/**
 * 推进一步 72 小时自动验收（R5-02，#3022，接法照 advanceNoShowAutoCancel）：
 * e2e 的 Web 进程不推进（run.ts），自动验收只能靠测试进程调这里。自动验收
 * 是 advanceToNow 的内置规则（autoAcceptDue，不注入 dueRules），扫
 * repo.listAssignments——把候选过滤到 jobId 这一单，别的 spec 留下的到期单
 * 这一轮不动；同一轮其余内置规则（自动 Dispute、验收提醒、Variation 超时
 * 等）也只见这一单，它们的到期判定按时间算，漏掉的下轮别的推进照常命中。
 * notifier 必须传：工人 jobAccepted 与发单方 jobAutoAcceptedRequester 的站
 * 内通知都要写库，照 marketplaceWithInbox 用 SmsNotifier 包 PostgresNotifier，
 * 短信出口是 FakeSmsSender。时钟只用真实墙钟（system_state 全库共享），
 * 同一毫秒内的第二次调用直接返回、不执行规则。
 */
export async function advanceAutoAccept(jobId: string): Promise<void> {
  const { clock, sms, notifier } = inboxNotifier();
  const scoped = new Proxy(repo, {
    get(target, prop, receiver) {
      if (prop === "listAssignments") {
        return async () =>
          (await target.listAssignments()).filter((a) => a.jobId === jobId);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const m = createMarketplace({
    clock,
    repo: scoped,
    payments: new FakePaymentGateway(),
    notifier,
    photos: e2ePhotoStore(),
    sms,
  });
  await m.advanceToNow();
}

/**
 * Variation 补付场景共用的组装（#2188，#1989 拆 5/5）：网关用 refundGateway()
 * 指向的外部服务桩——推进里取消补付 PI、晚到到账的退回都要打到它（Fake
 * 网关的 refund 只认自己发的 intent id，对桩建的 pi_e2e_<n> 会抛错）；桩
 * 没有「取消 PI」的路由，推进的取消会失败、留 pending，属预期。notifier
 * 照 marketplaceWithInbox 用 SmsNotifier 包 PostgresNotifier——超时拒绝的
 * 站内通知要写库，Worker 的通知页才看得到。不包 withInstantPayment：这里
 * 只调推进与 confirmTopUp，不调 publishJob / approveVariation，包了反而
 * 会在别人复用时意外确认到账。
 */
function variationTopUpMarketplace() {
  const { clock, sms, notifier } = inboxNotifier();
  return createMarketplace({
    clock,
    repo,
    payments: refundGateway(),
    notifier,
    photos: e2ePhotoStore(),
    sms,
  });
}

/**
 * 推进一步，把超时的待批准 Variation 到期关闭（#2188）：已批准但没到账
 * 的写 expiredUnpaid 并通知双方（#3688），没批准的按拒绝处理。2 小时
 * 窗口的到期判定是 advanceToNow 内置的 autoRejectVariationDue，它随后
 * 经 cancelRejectedVariationTopUps 取消该笔补付的 PI 并作废。时钟只用真实
 * 墙钟（system_state 是共享的：注入未来时间会让之后的推进抛 clock moved
 * backwards），同一毫秒内的第二次调用直接返回、不执行规则。到期判定扫
 * 全库的 Assignment：超时的 pending Variation 只有本 spec 用
 * backdateLatestVariation 造，不会动到前面用例的单。
 */
export async function advanceVariationTimeout(): Promise<void> {
  await variationTopUpMarketplace().advanceToNow();
}

/**
 * 晚到到账（#2188，#2185）：补付的钱在不能生效时（Variation 已被超时
 * 拒绝 / 这笔已作废）由 confirmTopUp 全额退回——webhook 同一命令。退款
 * 不写账本分录、不发批准通知，Variation 状态与账本不动；Top-up 转
 * refunded，桩的退款号写进记录。
 */
export async function confirmLateTopUp(
  topUpId: string,
  paymentIntentId: string,
): Promise<void> {
  await variationTopUpMarketplace().confirmTopUp(topUpId, paymentIntentId);
}

/**
 * 把一张 Assignment 最后一条 Variation 的提出时刻挪到过去（#2188）：2
 * 小时回应窗口从 proposedAt 起算（isVariationExpired，比较用 >=），e2e
 * 的时钟是真实墙钟、不能把共享时钟推到未来（system_state 全库共享），
 * 只能挪提出时刻——ms 取 VARIATION_RESPONSE_WINDOW_MS 加余量。
 * variations jsonb 里 proposedAt 是 ISO 字符串（读回见
 * app/db/postgres-repository.ts 的 variationsFromJson），用 jsonb_set 只
 * 改最后一项。状态与待补付不碰——拒绝、作废与退回都留给推进规则和
 * confirmLateTopUp，用例才能断言它们是推进做出来的。行数按「Assignment
 * 是否存在且有 Variation」解释：没改到行抛错（写法照 moveJobStartToPast）。
 */
export async function backdateLatestVariation(
  assignmentId: string,
  ms: number,
): Promise<void> {
  const proposedAt = new Date(Date.now() - ms).toISOString();
  const result = await pool.query(
    `update assignments set variations = jsonb_set(
       variations,
       array[(jsonb_array_length(variations) - 1)::text, 'proposedAt'],
       to_jsonb($2::text),
       true
     )
     where id = $1 and jsonb_array_length(variations) > 0`,
    [assignmentId, proposedAt],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `backdateLatestVariation 没有改到 Variation（rowCount=${result.rowCount}）`,
    );
  }
}

/**
 * 把一张 Assignment 的 Rework 下达时刻挪到过去（#2398）：48 小时到期从
 * reworkOrderedAt 起算（isDisputeReworkExpired，比较用 >=），e2e 的时钟
 * 是真实墙钟、不能把共享时钟推到未来（system_state 全库共享），只能挪
 * 下达时刻——ms 取 REWORK_WINDOW_MS 加余量。disputes 表的
 * rework_ordered_at 是 timestamptz，只改本单这一列；Assignment 状态与
 * Dispute 记录的其余字段不碰——退回 disputed 留给推进里的
 * autoDisputeDue，用例才能断言退回与「escalatedAt 仍为空」是推进做出
 * 来的。行数按「Dispute 记录是否存在」解释：没改到行抛错（写法照
 * backdateLatestVariation）。
 */
export async function backdateReworkOrder(
  assignmentId: string,
  ms: number,
): Promise<void> {
  const orderedAt = new Date(Date.now() - ms);
  const result = await pool.query(
    "update disputes set rework_ordered_at = $2 where assignment_id = $1",
    [assignmentId, orderedAt],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `backdateReworkOrder 没有改到 Dispute 记录（rowCount=${result.rowCount}）`,
    );
  }
}

/**
 * 把一张 Job 的 Time Window 挪到过去（#1574，#1501 拆 2/3）：开工时间 2
 * 小时前、结束时间 1 小时前，下一次 advanceRefunds() 时过期规则判它到期
 *（条件：open 且 now >= start，app/core/job-expiry.ts）。publishJob 不接受
 * 过去的开工时间，jobs 表在时间窗上也没有约束，所以只能直接改库：只动
 * 本单的两列，状态和账本不碰——转 expired、写退款分录都留给推进规则，
 * 用例才能断言这些是推进做出来的。
 *
 * 造到期只改这一张单：不往 system_state 注入未来时间（那是共享的，之后
 * 的推进会抛 clock moved backwards）。
 */
export async function moveJobStartToPast(jobId: string): Promise<void> {
  const result = await pool.query(
    "update jobs set time_window_start = now() - interval '2 hours', time_window_end = now() - interval '1 hour' where id = $1",
    [jobId],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `moveJobStartToPast 没有改到 Job（rowCount=${result.rowCount}）`,
    );
  }
}

/**
 * 把一张 Job 的 Time Window 开始时间挪近（#1616，#1541 拆 2/6）：e2e 用
 * 真实墙钟，publishE2eJob 把 start 设在 24 小时以后，等 #1618 上线「最早
 * 在 Time Window 开始前 1 小时签到」后，签到会被拒。签到前调用本 helper
 * 把 start 挪到 now + minutesFromNow（默认 30 分钟——仍在窗口外，「早签 →
 * Call-out Fee 为 0」一类断言不受影响），end 减去同样的差值，保持原窗口
 * 长度。时间重叠只在 grab 时检查，所以一律在 grab 之后调用。
 *
 * 只把太远的 start 拉近：start 已不晚于 now + minutesFromNow 的单
 * （publishE2eJobWithOpenWindow 造的开放窗口单，要等墙钟越过 start 再签
 * 到才有 Call-out Fee，挪了反而破坏「签到在窗口内」）不动。行数按
 * 「Job 是否存在」解释：没改到行抛错，照 moveJobStartToPast 的写法。
 */
export async function moveJobStartToSoon(
  jobId: string,
  minutesFromNow = 30,
): Promise<void> {
  const result = await pool.query(
    `update jobs set
       time_window_start = time_window_start
         - greatest(time_window_start - now() - make_interval(mins => $2::int), interval '0'),
       time_window_end = time_window_end
         - greatest(time_window_start - now() - make_interval(mins => $2::int), interval '0')
     where id = $1`,
    [jobId, minutesFromNow],
  );
  if (result.rowCount !== 1) {
    throw new Error(
      `moveJobStartToSoon 没有改到 Job（rowCount=${result.rowCount}）`,
    );
  }
}

/**
 * 给一张 Job 补四个坐标（#1912）：发布夹具不带坐标（jobs 表四个坐标列
 * 可空），「页面与 .data 不出现坐标数值」一类断言要先补上坐标才有东西
 * 可锁。只给用例里不进抢单 / 签到流程的单补——带坐标的 Job 被签到时，
 * 定位核对（ADR 0017 / #1901）会拿坐标当目标，共用发布夹具不能动。
 * 行数按「Job 是否存在」解释：没改到行抛错，照 moveJobStartToSoon 的写法。
 */
export async function setJobCoords(
  jobId: string,
  coords: {
    addressLat: number;
    addressLng: number;
    dropoffLat: number;
    dropoffLng: number;
  },
): Promise<void> {
  const result = await pool.query(
    `update jobs set
       address_lat = $2, address_lng = $3, dropoff_lat = $4, dropoff_lng = $5
     where id = $1`,
    [
      jobId,
      coords.addressLat,
      coords.addressLng,
      coords.dropoffLat,
      coords.dropoffLng,
    ],
  );
  if (result.rowCount !== 1) {
    throw new Error(`setJobCoords 没有改到 Job（rowCount=${result.rowCount}）`);
  }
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

/**
 * 组装走真实命令的 WarrantyClaims 门面（#1543 的主链路夹具用）：依赖
 * 注入与 disputes() 同一套（真实墙钟、同一个库），store 用
 * PostgresWarrantyClaimStore——与服务端 getServerWarrantyClaimStore 同
 * 一个表。命令门面自己核对当事人身份（同 marketplace() 的做法）。
 */
export function warrantyClaims() {
  return createWarrantyClaims({
    clock: { now: () => new Date() },
    repo,
    store: new PostgresWarrantyClaimStore(pool),
    // 质保期 Dispute 说明所附照片的上传（#1334）：与 disputes() 同一套
    photos: e2ePhotoStore(),
  });
}

/**
 * 把库恢复成 run.ts 的起场状态（清表 + 重新 seed，#3934）：给
 * `--repeat-each` 的 spec 在第 2 遍起用。同一个 run 里各遍共用一个库、只在
 * 开跑时清一次，而每遍的 beforeAll 都会重跑——上一遍留下的进行中
 * Assignment（Grab 撞时间窗重叠）和同名 Job（按标题找行找到多行）会让
 * 下一遍在 beforeAll 就失败。
 *
 * 与 run.ts 的起场步骤一致，少三步：迁移已经跑过；tier_rules、
 * open_phase_config 不在清表范围内（reuse-db 的 PRESERVED_TABLES），起场
 * 时的放宽与默认值原样留着。只在 beforeAll 开头调：服务进程还在跑，
 * 清表期间不能有别的请求在用这些表。
 */
export async function resetE2eDb(): Promise<void> {
  await truncateAllTables(pool);
  await seed(new PostgresRepository(pool), undefined, pgSeedIdentity(pool));
}
