// 财务对账（#1313 第一片，#24 第 (d) 步）：把账本余额和 Payout 批次行逐项
// 对上，返回四组数据，每组都有账本值（ledger）、对照值（expected）和差异
// （diff = ledger − expected），全部是整数分。正常数据下四组差异都是 0；
// 不为 0 说明账和批次行、或者 Recovery 各分项之间对不上，页面上标出来
// （#1446）。这里只有纯函数：账本、批次行、批次、缺银行账户的 Worker 名单
// 由调用方查好传入，不碰 Repository。
// 四组之外另附一份清单「缺银行账户的待付」（#1448）：没有对照值、不参与
// 对账，只是让财务看得到进不了批次的这部分应付。
// 口径按账户方向判断，不靠 memo（账户语义见 ledger.ts 头注释）：
// - PAYOUT_PENDING：`PAYOUT_PENDING:<w>` 余额对这位 Worker 全部 pending 行的
//   金额之和。建批记 `PAYABLE:<w>` → `PAYOUT_PENDING:<w>`（payout-batch.ts），
//   登记已转账转到 `PAIDOUT:<w>`、登记失败退回 `PAYABLE:<w>`（payout-result.ts），
//   所以 paid / failed 行不进这一组。
// - PAIDOUT：`PAIDOUT:<w>` 余额合计对 paid 行金额之和，加上老批次（#1307
//   之前直接记 `PAYABLE:<w>` → `PAIDOUT:<w>`、只有 jsonb lines）的金额；
//   老批次按已转账计（#1313 代拍板）。
// - GUARANTEE：净额恒为 0（赔付、另派返修都配一条等额的 Recovery 记回）；
//   另附 paidToRequesters = Σ GUARANTEE → `REQUESTER:*`（#3039，已赔付给
//   发单方合计）：赔付和 Recovery 等额配对、余额恒为 0，财务从这一合计读
//   平台垫付退回了多少，和 Recovery 组的已扣回并排看。合计之内再按单条
//   赔付分录的退款状态分两列（#3403）：refundedToRequesters 已退成功
//   （网关 succeeded、财务已登记线下转账、#3035 之前的存量分录——存量
//   分录没有退款状态，对账上按已退读）、pendingToRequesters 处理中 /
//   失败（pending / requires_action / failed / canceled 待重派、派发器
//   还没跑、有差额记录——整条分录金额计入，不按差额拆）。两列之和恒等
//   于 paidToRequesters。状态口径复用发单方详情页的单条判断
//   （app/requester/guarantee-refund.ts），core 不 import requester，由
//   调用方把状态回调绑定进来。
// - Recovery：Guarantee 产生的 Recovery 总额 = 已扣回（扣回减去失败反记）
//   + Write-off + External receipt + 未结（ADR 0012）。未结是各 Worker 的
//   合计，守恒式之外还要逐个 Worker 看：`RECOVERY:<w>` 余额为正（未结
//   < 0）说明从这个 Worker 多扣了，列在 overRecovered（#1497）。
import { balances, type LedgerEntry } from "./ledger";
import type { Cents } from "./money";
import type { Payout, PayoutBatchLine } from "./ports/payout";
import { EXTERNAL_RECEIPT_ACCOUNT, WRITEOFF_ACCOUNT } from "./recovery-actions";

const PAYOUT_PENDING_PREFIX = "PAYOUT_PENDING:";
const PAIDOUT_PREFIX = "PAIDOUT:";
const PAYABLE_PREFIX = "PAYABLE:";
const RECOVERY_PREFIX = "RECOVERY:";
const REQUESTER_PREFIX = "REQUESTER:";
const GUARANTEE_ACCOUNT = "GUARANTEE";

/** 一组的对账结果，金额都是整数分。 */
export interface ReconRow {
  /** 账本值。 */
  ledger: Cents;
  /** 对照值：按批次行、老批次或 Recovery 各分项推出的应有金额。 */
  expected: Cents;
  /** 差异 = ledger − expected，0 表示对得上。 */
  diff: Cents;
}

/** 一位 Worker 的对账结果（PAYOUT_PENDING 按 Worker 逐个比）。 */
export interface ReconWorkerRow extends ReconRow {
  workerId: string;
}

/**
 * 一条 Guarantee 赔付分录的退款状态（#3403）：口径与发单方详情页的
 * GuaranteeRefundView["status"] 相同（refunded 网关已退成功；
 * offlineTransferred 财务已登记线下转账；processing 处理中 / 失败；
 * null 是 #3035 之前的存量分录，没有退款状态）。core 不 import
 * requester，这里按结构重复声明，两边漂移时由对账测试抓住。
 */
export type GuaranteePayoutStatus =
  | "refunded"
  | "offlineTransferred"
  | "processing"
  | null;

/** 四组对账结果，外加一份缺银行账户的待付清单；页面只读它，不再自己查库算（#1446）。 */
export interface Reconciliation {
  payoutPending: {
    total: ReconRow;
    /**
     * 按 workerId 排序（码点顺序，与 locale 无关），输出稳定。取两边
     * workerId 的并集：有待转账行的 Worker，和 `PAYOUT_PENDING:<w>` 余额
     * 不为 0 的 Worker——只在一边出现的也列出来（余额 0 对对照值 > 0，
     * 或反过来），差异一眼能看出在谁身上。登记结果后余额清零、又没有
     * 待转账行的 Worker 没有可比的，不列。
     */
    byWorker: ReconWorkerRow[];
  };
  paidOut: ReconRow;
  /** GUARANTEE 余额对 0：expected 恒为 0。 */
  guarantee: ReconRow & {
    /**
     * 已赔付给发单方合计（#3039）：Σ GUARANTEE → `REQUESTER:*` 的金额。
     * 赔付和 Recovery 等额配对记账，GUARANTEE 余额恒为 0，财务看不出垫付
     * 退回了多少；这一合计（和 Recovery 组的已扣回并排）补上这个口径。
     * 取全部 GUARANTEE → `REQUESTER:*` 分录，不看 memo——含旧格式 memo 的
     * 存量分录；另派返修走 GUARANTEE → `PAYABLE:<w>`，不计。
     */
    paidToRequesters: Cents;
    /**
     * 已退成功合计（#3403）：上面合计之内按单条赔付分录的退款状态分出的
     * 一列——网关退款 succeeded、财务已登记线下转账，以及 #3035 之前的
     * 存量分录（回调返回 null，存量分录没有退款状态，对账上按已退读）。
     * 与 pendingToRequesters 之和恒等于 paidToRequesters。
     */
    refundedToRequesters: Cents;
    /**
     * 处理中 / 失败合计（#3403）：pending / requires_action / failed /
     * canceled 待重派、派发器还没跑（新格式分录没有网关记录）、有差额
     * 记录（整条分录金额计入，不按差额拆）的赔付。有差额时整条金额进
     * 这一列、不把已退出去的部分拆到 refundedToRequesters——两列读的是
     * 分录条数上的状态，不是金额进度。
     */
    pendingToRequesters: Cents;
  };
  /** ledger 是 Guarantee 产生的 Recovery 总额；expected 是四项之和。 */
  recovery: ReconRow & {
    /** 已扣回：扣回减去登记失败时反记回去的。 */
    recovered: Cents;
    /** 核销（ADR 0012）。 */
    writeOff: Cents;
    /** 平台外收款（ADR 0012）。 */
    externalReceipt: Cents;
    /** 未结：各 Worker 还欠着的合计。 */
    outstanding: Cents;
    /**
     * 未结 < 0 的 Worker：`RECOVERY:<w>` 余额为正，说明从这个 Worker 多扣
     * 了。未结是各 Worker 的合计，一个人的多扣会抵掉另一个人的欠款，
     * 守恒式照样对得上，所以要逐个 Worker 看。amount 是这个正余额，按
     * workerId 的码点顺序排（和 byWorker 同一种）；没有时是空数组。
     */
    overRecovered: { workerId: string; amount: Cents }[];
  };
  /**
   * 缺银行账户的待付（#1448，ADR 0015）：没有银行账户、`PAYABLE:<w>` 余额
   * > 0 的 Worker 各一行，钱留在 PAYABLE、进不了打款批次，打款页的统计
   * 卡也不计（#1309），财务只在这里看得到。这一组只是清单：没有对照值，
   * 不参与标红。名单由调用方查好传入（谁缺账户），金额取这份账本快照
   * 里的 PAYABLE 余额——和其他四组同一份快照。
   */
  missingBankAccount: {
    /** 按 workerId 的码点顺序排（同 byWorker）；名单为空或都没有应付时是空数组。 */
    byWorker: { workerId: string; amount: Cents }[];
    /** 各行金额之和。 */
    total: Cents;
  };
}

function reconRow(ledger: Cents, expected: Cents): ReconRow {
  return { ledger, expected, diff: ledger - expected };
}

/**
 * 按 workerId 的码点顺序排（按 UTF-16 码元比，BMP 以内就是码点顺序）。
 * 不用 localeCompare：它随运行环境的 locale 和排序数据变，同一份数据在
 * 不同机器上顺序可能不一样。
 */
function byCodePoint(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** PAYOUT_PENDING：按 Worker 逐个比，再给总计。 */
function reconcilePayoutPending(
  snapshot: Map<string, Cents>,
  lines: readonly PayoutBatchLine[],
): Reconciliation["payoutPending"] {
  const expectedByWorker = new Map<string, Cents>();
  let ledgerTotal: Cents = 0;
  let expectedTotal: Cents = 0;
  for (const line of lines) {
    if (line.status !== "pending") {
      continue;
    }
    const expected = (expectedByWorker.get(line.workerId) ?? 0) + line.amount;
    expectedByWorker.set(line.workerId, expected);
    expectedTotal += line.amount;
  }
  const ledgerByWorker = new Map<string, Cents>();
  for (const [account, balance] of snapshot) {
    if (!account.startsWith(PAYOUT_PENDING_PREFIX)) {
      continue;
    }
    ledgerTotal += balance;
    if (balance !== 0) {
      ledgerByWorker.set(account.slice(PAYOUT_PENDING_PREFIX.length), balance);
    }
  }
  const workerIds = [...new Set([...ledgerByWorker.keys(), ...expectedByWorker.keys()])];
  workerIds.sort(byCodePoint);
  const byWorker = workerIds.map((workerId) => ({
    workerId,
    ...reconRow(ledgerByWorker.get(workerId) ?? 0, expectedByWorker.get(workerId) ?? 0),
  }));
  return { total: reconRow(ledgerTotal, expectedTotal), byWorker };
}

/**
 * PAIDOUT：`PAIDOUT:<w>` 余额合计对 paid 行金额之和，加上老批次的金额
 * （#1307 之前 runPayout 调网关后直接记 `PAYABLE:<w>` → `PAIDOUT:<w>`，
 * 金额是行上扣回后的实付）。老批次只有 jsonb lines、没有批次行，所以
 * 按它识别：jsonb lines 不为空。#1308 起新批次的 jsonb lines 写空数组、
 * 明细在批次行里（上面已经计过），不重复计——调用方可以直接把
 * listPayouts() 的全部批次传进来。
 */
function reconcilePaidOut(
  snapshot: Map<string, Cents>,
  lines: readonly PayoutBatchLine[],
  legacyPayouts: readonly Payout[],
): ReconRow {
  let ledger: Cents = 0;
  for (const [account, balance] of snapshot) {
    if (account.startsWith(PAIDOUT_PREFIX)) {
      ledger += balance;
    }
  }
  let expected: Cents = 0;
  for (const line of lines) {
    if (line.status === "paid") {
      expected += line.amount;
    }
  }
  for (const payout of legacyPayouts) {
    for (const line of payout.lines) {
      expected += line.amount;
    }
  }
  return reconRow(ledger, expected);
}

/**
 * Guarantee 与 Recovery。两组共用一次遍历，各分项按账户方向取：
 * - GUARANTEE：赔付（→ `REQUESTER:<r>`）、另派返修（→ `PAYABLE:<w>`）时
 *   同时各记一条等额的 `RECOVERY:<原w>` → `GUARANTEE`（warranty-claim.ts），
 *   一出一进净额恒为 0（ADR 0004 边界 3：平台出资，不从 Worker 预扣），
 *   所以对照值恒为 0。
 * - Recovery：Guarantee 产生的 Recovery 总额（Σ `RECOVERY:<w>` → `GUARANTEE`）
 *   应等于下面四项之和，任何一个 `RECOVERY:<w>` 账户只能从扣回、核销、
 *   平台外收款转入，只能转向 GUARANTEE 或失败反记转出（ADR 0012）：
 *   已扣回 + Write-off + External receipt + 未结。记错科目的账会让它对不上。
 *   未结 = −Σ（`RECOVERY:<w>` 余额）：余额为负表示欠着（ledger.ts）；余额
 *   为正就是这位 Worker 未结 < 0，说明多扣了。合计里一个人的多扣会抵掉
 *   另一个人的欠款，守恒式对得上也发现不了，所以逐个 Worker 把余额为
 *   正的列进 overRecovered（#1497）。
 */
function reconcileGuaranteeAndRecovery(
  snapshot: Map<string, Cents>,
  entries: readonly LedgerEntry[],
  guaranteePayoutStatus: (entry: LedgerEntry) => GuaranteePayoutStatus,
): Pick<Reconciliation, "guarantee" | "recovery"> {
  let produced: Cents = 0;
  let recovered: Cents = 0;
  let writeOff: Cents = 0;
  let externalReceipt: Cents = 0;
  let paidToRequesters: Cents = 0;
  let refundedToRequesters: Cents = 0;
  let pendingToRequesters: Cents = 0;
  for (const entry of entries) {
    const fromRecovery = entry.from.startsWith(RECOVERY_PREFIX);
    const toRecovery = entry.to.startsWith(RECOVERY_PREFIX);
    if (fromRecovery && entry.to === GUARANTEE_ACCOUNT) {
      produced += entry.amount;
    }
    // 已赔付给发单方（#3039）：只看账户方向，赔付给发单方的分录按方向识别
    if (entry.from === GUARANTEE_ACCOUNT && entry.to.startsWith(REQUESTER_PREFIX)) {
      paidToRequesters += entry.amount;
      // 按单条分录的退款状态分两列（#3403）：只有 processing 进「处理中 /
      // 失败」，其余（refunded / offlineTransferred / 存量分录的 null）都
      // 进「已退成功」。回调是全函数，每条分录必落一边，两列之和恒等于
      // paidToRequesters。
      if (guaranteePayoutStatus(entry) === "processing") {
        pendingToRequesters += entry.amount;
      } else {
        refundedToRequesters += entry.amount;
      }
    }
    if (entry.from.startsWith(PAYABLE_PREFIX) && toRecovery) {
      recovered += entry.amount;
    }
    // 登记失败时把建批扣回的 Recovery 反记回 PAYABLE，从已扣回里减掉
    if (fromRecovery && entry.to.startsWith(PAYABLE_PREFIX)) {
      recovered -= entry.amount;
    }
    if (entry.from === WRITEOFF_ACCOUNT) {
      writeOff += entry.amount;
    }
    if (entry.from === EXTERNAL_RECEIPT_ACCOUNT) {
      externalReceipt += entry.amount;
    }
  }
  let recoveryBalance: Cents = 0;
  const overRecovered: Reconciliation["recovery"]["overRecovered"] = [];
  for (const [account, balance] of snapshot) {
    if (account.startsWith(RECOVERY_PREFIX)) {
      recoveryBalance += balance;
      // 余额为正就是未结 < 0；扣回后又反记回去的账户余额是 0，不算
      if (balance > 0) {
        overRecovered.push({
          workerId: account.slice(RECOVERY_PREFIX.length),
          amount: balance,
        });
      }
    }
  }
  overRecovered.sort((a, b) => byCodePoint(a.workerId, b.workerId));
  // 写成 0 − x 而不是 −x：余额合计为 0 时 −x 得到的是 −0，这里保证对得上时是 +0。
  const outstanding = 0 - recoveryBalance;
  return {
    guarantee: {
      ...reconRow(snapshot.get(GUARANTEE_ACCOUNT) ?? 0, 0),
      paidToRequesters,
      refundedToRequesters,
      pendingToRequesters,
    },
    recovery: {
      ...reconRow(produced, recovered + writeOff + externalReceipt + outstanding),
      recovered,
      writeOff,
      externalReceipt,
      outstanding,
      overRecovered,
    },
  };
}

/**
 * 缺银行账户的待付：遍历账本快照里的 PAYABLE 账户而不是名单——名单里
 * 重复的 id、余额 ≤ 0 的 Worker 都不会多出一行。余额 ≤ 0 不列：余额为 0
 * 是已经入批或刚付清，为负是多扣了（`PAYABLE:<w>` → `RECOVERY:<w>`），
 * 两种都不是待付。名单和快照来自两次查询（#1448 取舍），两次读之间
 * 刚好有入批的 Worker 余额已经是 0，这里过滤掉，不列出 0 的行。
 */
function reconcileMissingBankAccount(
  snapshot: Map<string, Cents>,
  missingBankAccount: readonly string[],
): Reconciliation["missingBankAccount"] {
  const missing = new Set(missingBankAccount);
  const byWorker: Reconciliation["missingBankAccount"]["byWorker"] = [];
  let total: Cents = 0;
  for (const [account, balance] of snapshot) {
    if (!account.startsWith(PAYABLE_PREFIX) || balance <= 0) {
      continue;
    }
    const workerId = account.slice(PAYABLE_PREFIX.length);
    if (!missing.has(workerId)) {
      continue;
    }
    byWorker.push({ workerId, amount: balance });
    total += balance;
  }
  byWorker.sort((a, b) => byCodePoint(a.workerId, b.workerId));
  return { byWorker, total };
}

/**
 * 对账（纯函数）：空账本、无批次行、无批次时四组都是 0。
 * `missingBankAccount` 是缺银行账户的 Worker id（调用方查好，通常取
 * previewPayout().missingBankAccount）；不传时这一组是空组。
 * `guaranteePayoutStatus` 给出一条 Guarantee 赔付分录的退款状态（#3403，
 * 调用方批量查好网关结果与线下转账后绑定 requester 侧的单条判断；core
 * 不 import requester）。全函数：每条分录都要有结论，null（存量分录）
 * 归「已退成功」，两列之和才恒等于 paidToRequesters。
 */
export function reconcile(
  entries: readonly LedgerEntry[],
  lines: readonly PayoutBatchLine[],
  legacyPayouts: readonly Payout[],
  missingBankAccount: readonly string[] = [],
  guaranteePayoutStatus: (entry: LedgerEntry) => GuaranteePayoutStatus,
): Reconciliation {
  const snapshot = balances(entries);
  return {
    payoutPending: reconcilePayoutPending(snapshot, lines),
    paidOut: reconcilePaidOut(snapshot, lines, legacyPayouts),
    ...reconcileGuaranteeAndRecovery(snapshot, entries, guaranteePayoutStatus),
    missingBankAccount: reconcileMissingBankAccount(snapshot, missingBankAccount),
  };
}
