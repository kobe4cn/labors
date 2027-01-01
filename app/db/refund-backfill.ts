// db:refund-backfill 的写入层（#1826，父票 #1806）：把 docs/runbook.md
// 「恢复后的外部资金对账（事故切换）」第 1 类的手写补录 INSERT 模板变成
// 带校验的事务命令：按分录 id 与 Stripe 退款 id 补录 gateway_refunds，
// 部分退款（amount < 分录金额）同时写 gateway_refund_shortfalls。
//
// 事故切换的窗口里新库停在恢复点，恢复点之后退出去多少只有 Stripe 知
// 道，所以金额、退款 id、退款时间全部由参数给，不从库里或 now() 推。
// 待派发条件与 restore-check 的「待派发退款」一节、退款派发的待派发查询
// listPendingRefundEntries（#1014）的形状条件同一口径：job_id 非空、
// to_account 以 REQUESTER: 开头、
// from_account 以 SECURED: 开头或等于 FEE。restore-check 与派发规则还会
// 排除已处理过的分录（gateway_refunds 有未作废行或 shortfalls 有行，#2087
// 起未作废 parts 合计满额也算已处理；作废行不算，#2344）。补录以 Stripe 退款为准，补的是前两张表缺的行；
// 走按资金来源拆的路径（#2087）的分录直接拒绝——已有 gateway_refund_parts，
// 或分录产生前这单已有生效的 Top-up（第一笔就没落下记录时还没有
// parts）：每笔退款落在自己的 PaymentIntent 上，补录只能写首次付款的
// PI，而且写进 gateway_refunds 之后派发规则把整条分录当已处理，剩下没拆
// 完的来源就再也不退了。拆退缺的记录由派发规则用同一幂等键重放补上，
// 人工处理见 runbook「refund succeeded but record failed」。
// 校验全部在事务里、写之前逐
// 项做，任一不满足返回拒绝原因并回滚。写语句用普通 INSERT（不带
// ON CONFLICT DO NOTHING）：撞上未作废行的部分唯一索引说明补录前后有并发写入（派发调度
// 已经起来了），静默跳过会让值班以为补成了，冲突要报出来。
//
// 接口取最小结构类型（query / release / connect / end，照 restore-check）：
// pg 的 Pool 与 PoolClient 天然满足，测试用假实现也不用类型断言。
// recordGatewayRefund / recordGatewayRefundShortfall 不能复用：它们写
// new Date() 当 created_at、冲突静默跳过，都与补录语义相反。

/** 一次查询的最小接口（pg PoolClient 满足）。 */
export interface RefundBackfillClient {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Record<string, unknown>[] }>;
  release(): void;
}

/** 连接池的最小接口（pg Pool 满足）。 */
export interface RefundBackfillPool {
  connect(): Promise<RefundBackfillClient>;
  end(): Promise<void>;
}

/** 补录入参：amount 是分（正整数），refundedAt 是 Stripe 退款时间。 */
export interface RefundBackfillInput {
  ledgerEntryId: string;
  refundId: string;
  amount: number;
  refundedAt: Date;
}

/** 将写入 gateway_refunds 的一行（列名与表一致，amount 单位分）。 */
export interface RefundBackfillRefundRow {
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  amount: number;
  reference: string;
  createdAt: Date;
}

/** 部分退款时将写入 gateway_refund_shortfalls 的一行。 */
export interface RefundBackfillShortfallRow {
  ledgerEntryId: string;
  jobId: string;
  paymentIntentId: string;
  entryAmount: number;
  refundedAmount: number;
  shortfall: number;
  createdAt: Date;
}

/** 拒绝原因：逐项对应写入前校验，每项一条固定文案。 */
export type RefundBackfillRejection =
  | "entryNotFound"
  | "notRefundEntry"
  | "alreadyInGatewayRefunds"
  | "alreadyInShortfalls"
  | "alreadyInRefundParts"
  | "fundingSplitEntry"
  | "paymentMissing"
  | "paymentIntentMissing"
  | "amountOutOfRange";

/**
 * 每个拒绝原因的固定文案：不回显分录 id 等输入（参数未过校验前可能
 * 带控制字符，打进终端会被当成转义序列）。
 */
export const REFUND_BACKFILL_REJECTION_MESSAGES: Record<
  RefundBackfillRejection,
  string
> = {
  entryNotFound: "补录被拒：ledger_entries 里没有这条分录 id",
  notRefundEntry:
    "补录被拒：分录不是待派发退款分录（job_id 非空、to_account 以 REQUESTER: 开头、from_account 以 SECURED: 开头或等于 FEE，三者必须同时满足）",
  alreadyInGatewayRefunds: "补录被拒：gateway_refunds 已有这条分录的记录",
  alreadyInShortfalls: "补录被拒：gateway_refund_shortfalls 已有这条分录的记录",
  alreadyInRefundParts:
    "补录被拒：gateway_refund_parts 已有这条分录的记录（按资金来源拆退的分录不用补录命令，见 runbook「refund succeeded but record failed」）",
  fundingSplitEntry:
    "补录被拒：分录产生前这单已有生效的 Top-up，走按资金来源拆的路径，不用补录命令（见 runbook「路径按分录定」）",
  paymentMissing: "补录被拒：job_payments 没有这单的付款记录",
  paymentIntentMissing:
    "补录被拒：付款记录还没有 payment_intent_id（还没拿到网关 PaymentIntent，派发调度本来就会跳过它）",
  amountOutOfRange: "补录被拒：金额必须大于 0 且不超过分录金额",
};

/** backfillRefund 的结果：成功（含预演标记与将写入的行）或拒绝原因。 */
export type BackfillResult =
  | {
      ok: true;
      /** 预演（未 confirm）时为 true：事务已回滚，两表行数不变。 */
      dryRun: boolean;
      refund: RefundBackfillRefundRow;
      /** amount 等于分录金额（全额）时没有 shortfall 行。 */
      shortfall: RefundBackfillShortfallRow | undefined;
    }
  | { ok: false; reason: RefundBackfillRejection };

/** 拒绝结果的小 helper：避免每个 return 都写完整对象。 */
function rejected(reason: RefundBackfillRejection): BackfillResult {
  return { ok: false, reason };
}

/**
 * 事务里的校验与写入，按 runbook 第 1 类补录模板：先 SELECT … FOR UPDATE
 * 锁住分录（并发补录 / 调度派发串行化），逐项校验后普通 INSERT。返回
 * 结果不抛错——拒绝是业务结果；查询本身出错（连接断开、约束意外拒绝）
 * 才上抛，由调用方打固定兜底文案。
 */
async function runBackfill(
  client: RefundBackfillClient,
  input: RefundBackfillInput,
): Promise<BackfillResult> {
  const entry = await client.query(
    "SELECT id, job_id, amount, from_account, to_account FROM ledger_entries WHERE id = $1 FOR UPDATE",
    [input.ledgerEntryId],
  );
  if (entry.rows.length === 0) return rejected("entryNotFound");
  const entryRow = entry.rows[0];
  // 待派发退款分录的三个条件（LIKE 前缀按 startsWith 等价判断）。
  const jobId = entryRow.job_id;
  const toAccount = String(entryRow.to_account ?? "");
  const fromAccount = String(entryRow.from_account ?? "");
  if (
    typeof jobId !== "string" ||
    jobId.length === 0 ||
    !toAccount.startsWith("REQUESTER:") ||
    !(fromAccount.startsWith("SECURED:") || fromAccount === "FEE")
  ) {
    return rejected("notRefundEntry");
  }

  const existingRefund = await client.query(
    "SELECT 1 FROM gateway_refunds WHERE ledger_entry_id = $1 AND voided_at IS NULL",
    [input.ledgerEntryId],
  );
  if (existingRefund.rows.length > 0) return rejected("alreadyInGatewayRefunds");
  const existingShortfall = await client.query(
    "SELECT 1 FROM gateway_refund_shortfalls WHERE ledger_entry_id = $1",
    [input.ledgerEntryId],
  );
  if (existingShortfall.rows.length > 0) return rejected("alreadyInShortfalls");
  const existingParts = await client.query(
    "SELECT 1 FROM gateway_refund_parts WHERE ledger_entry_id = $1 AND voided_at IS NULL LIMIT 1",
    [input.ledgerEntryId],
  );
  if (existingParts.rows.length > 0) return rejected("alreadyInRefundParts");
  // 路径口径同 refund-dispatch：分录 at 之前已生效、带 PI 的 Top-up 存在
  // 即走拆分路径。拆分路径的第一笔没落下记录时还没有 parts，只查 parts
  // 挡不住。「已生效」的口径同 isEffectiveTopUp（app/core/refund-ledger.ts，
  // #3780）：applied_at 不为空且状态是 applied 或 refunded——生效后退满
  // 标成 refunded 的 Top-up 仍是资金来源，按它收过钱的分录照样走拆分路径；
  // 生效时间读 applied_at，不读 updated_at（退满时它被改成当前时间）。本
  // 文件不带 import，状态列表照 EFFECTIVE_TOP_UP_STATUSES 写在这里，
  // 改一处要同时改另一处。
  const splitSource = await client.query(
    "SELECT 1 FROM top_ups t JOIN ledger_entries e ON e.job_id = t.job_id WHERE e.id = $1 AND t.applied_at IS NOT NULL AND t.status IN ('applied', 'refunded') AND t.payment_intent_id IS NOT NULL AND t.applied_at <= e.at LIMIT 1",
    [input.ledgerEntryId],
  );
  if (splitSource.rows.length > 0) return rejected("fundingSplitEntry");

  const payment = await client.query(
    "SELECT payment_intent_id FROM job_payments WHERE job_id = $1",
    [jobId],
  );
  if (payment.rows.length === 0) return rejected("paymentMissing");
  const paymentIntentId = payment.rows[0].payment_intent_id;
  if (typeof paymentIntentId !== "string" || paymentIntentId.length === 0) {
    return rejected("paymentIntentMissing");
  }

  // pg 对 bigint 列返回字符串，先转成数再比；金额损坏（非正整数）不是
  // 参数问题，上抛走兜底文案，不静默按 0 处理。
  const entryAmount = Number(entryRow.amount);
  if (!Number.isSafeInteger(entryAmount) || entryAmount <= 0) {
    throw new Error("ledger_entries.amount 不是正的 safe 整数");
  }
  if (
    !Number.isSafeInteger(input.amount) ||
    input.amount <= 0 ||
    input.amount > entryAmount
  ) {
    return rejected("amountOutOfRange");
  }

  const refundRow: RefundBackfillRefundRow = {
    ledgerEntryId: input.ledgerEntryId,
    jobId,
    paymentIntentId,
    amount: input.amount,
    reference: input.refundId,
    createdAt: input.refundedAt,
  };
  await client.query(
    "INSERT INTO gateway_refunds (ledger_entry_id, job_id, payment_intent_id, amount, reference, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [
      refundRow.ledgerEntryId,
      refundRow.jobId,
      refundRow.paymentIntentId,
      refundRow.amount,
      refundRow.reference,
      refundRow.createdAt,
    ],
  );

  let shortfallRow: RefundBackfillShortfallRow | undefined;
  if (input.amount < entryAmount) {
    shortfallRow = {
      ledgerEntryId: input.ledgerEntryId,
      jobId,
      paymentIntentId,
      entryAmount,
      refundedAmount: input.amount,
      shortfall: entryAmount - input.amount,
      createdAt: input.refundedAt,
    };
    await client.query(
      "INSERT INTO gateway_refund_shortfalls (ledger_entry_id, job_id, payment_intent_id, entry_amount, refunded_amount, shortfall, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [
        shortfallRow.ledgerEntryId,
        shortfallRow.jobId,
        shortfallRow.paymentIntentId,
        shortfallRow.entryAmount,
        shortfallRow.refundedAmount,
        shortfallRow.shortfall,
        shortfallRow.createdAt,
      ],
    );
  }
  return { ok: true, dryRun: false, refund: refundRow, shortfall: shortfallRow };
}

/**
 * 一次补录：BEGIN → 校验并写入 → confirm 且校验全过才 COMMIT，其余一律
 * ROLLBACK（预演或被拒，两表行数不变）。查询出错也先回滚再上抛——
 * 连接池不回收停在事务里的连接，不回滚会把池里的连接留在 aborted
 * 状态。连接用完即归还。
 */
export async function backfillRefund(
  pool: RefundBackfillPool,
  input: RefundBackfillInput,
  options: { confirm: boolean },
): Promise<BackfillResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let result: BackfillResult;
    try {
      result = await runBackfill(client, input);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    await client.query(options.confirm && result.ok ? "COMMIT" : "ROLLBACK");
    if (!result.ok) return result;
    return { ...result, dryRun: !options.confirm };
  } finally {
    client.release();
  }
}
