// 运营后台 Job 详情的数据拼装（#706，运营人工核对 2/3）：从 Repository
// 逐字段拼出只读详情，供运营打电话人工核对。电话与账号姓名（ADR 0013，
// #1031：姓名只对 Operator 和本人可见）是隐私数据：只进本模块的返回值
// （Operator 详情 loader 用），不放进任何共享 loader 或命令，也不做
// 模块级缓存（Web 多实例约定）。
import type { DisputeRecord, Disputes } from "../core/dispute";
import type {
  WarrantyClaim,
  WarrantyClaimStore,
  WarrantyRepair,
} from "../core/warranty-claim";
import type {
  Assignment,
  AssignmentStatus,
  JobStatus,
  Repository,
  Tier,
  TimeWindow,
} from "../core/ports";
import type { Cents } from "../core/money";
import { tierForWorker } from "../core/tier";
import { disputeAwareStatus } from "./display-status";
import {
  jobEventTimeline,
  type AssignmentLocationViews,
  type OperatorJobEvent,
} from "./job-event-timeline";
import { locationCheckView, mapPointOf } from "./dispute-evidence";

/** loadOperatorJobDetail 需要的仓库方法（含 tierForWorker 的三个）。 */
export type OperatorJobDetailRepo = Pick<
  Repository,
  | "getJob"
  // Assignment 只读本 Job（#3539）：任何状态（含 withdrawn、放弃旧行与
  // No-show 行）都在，seq 升序，一条查询不随全表增长（#1101）。
  | "listAssignmentsForJobs"
  | "getUser"
  | "getOrganization"
  | "listTierRules"
  | "workerTierStats"
  | "listWorkerCredentials"
  // 取消事件（#2824）从账本推导：按单读一次（#3572），下游的取消金额
  // 与 memo 匹配本就都按 entry.jobId 过滤，结果与整表读一致。
  | "listLedgerEntriesForJobs"
  // 取消行的退款状态（#3327）：网关退款记录 / 拆分 / 线下转账登记按
  // Job 各一次，网关外事件一次全表——与资金流水页同一套查询，只在
  // Job 已取消时查。
  | "listGatewayRefundOutcomes"
  | "listGatewayRefundParts"
  | "listGatewayRefundEvents"
  | "listGuaranteeOfflineTransfers"
>;

/**
 * Job 当前的 Assignment：abandonedAt 为空且状态不是 withdrawn（#706 验收
 * 标准 3）。比 app/operator/job-rows.ts 私有的同名函数多了「排除
 * withdrawn」：#402 免责退出的 withdrawn 不写 abandonedAt（#963 起退出
 * 时 Job 同事务转 cancelled），运营核对时不算「当前 Worker」；
 * Abandonment 的旧记录（#629 之后一张 Job 可能有多
 * 条 Assignment）靠 abandonedAt 排除。不要改用 core 的
 * getAssignmentForJob（#774：对没有 abandonedAt 的 withdrawn 仍会返回）。
 */
export function currentAssignment(
  jobId: string,
  assignments: readonly Assignment[],
): Assignment | undefined {
  return assignments.find(
    (a) =>
      a.jobId === jobId &&
      a.abandonedAt === undefined &&
      a.status !== "withdrawn",
  );
}

/**
 * 地址四列拼成一行（「12 Main Street, Parnell, Auckland 1010」）。写入侧
 * 保证四列要么都有、要么都没有（app/core/ports/job.ts），以 street 判断
 * 整组是否存在；个别列缺失时跳过该列，不留下悬空逗号。
 */
function joinedAddress(address: {
  street?: string;
  suburb?: string;
  city?: string;
  postcode?: string;
}): string | undefined {
  if (address.street === undefined) {
    return undefined;
  }
  const cityLine = [address.city, address.postcode].filter(Boolean).join(" ");
  return [address.street, address.suburb, cityLine].filter(Boolean).join(", ");
}

/** 下单人：个人发布是 Requester 本人；Organization 名下是下单 Member。 */
export interface OperatorJobPlacedBy {
  userId: string;
  /** 用户表里的手机号；用户记录缺失（脏数据）时为空串，页面显示占位。 */
  phone: string;
  /** 账号姓名（ADR 0013，#1031）：只对 Operator 下发；没有姓名时没有该键。 */
  displayName?: string;
  /** Organization 名称；个人发布的 Job 没有该键。 */
  organizationName?: string;
}

/** 当前 Worker；没有（含已 withdrawn）时详情不带该键，页面整块不渲染。 */
export interface OperatorJobWorker {
  userId: string;
  phone: string;
  /** 账号姓名（ADR 0013，#1031）：只对 Operator 下发；没有姓名时没有该键。 */
  displayName?: string;
  tier: Tier;
  assignmentStatus: AssignmentStatus;
  /** Dispute 已结案（resolvedAt 有值，#22 决定 2A）；徽章口径见
   * disputeBadgeStatus。非 disputed 恒为 false。 */
  disputeResolved: boolean;
}

/** Job 上被判 No-show 的 Assignment（#2735）：时间线的两个时刻。 */
export interface OperatorJobNoShow {
  noShowAt: Date;
  /** 误判申诉成立的裁定时刻（DisputeRecord.resolvedAt，#2729）；维持
   * 裁定或未裁定没有该键。 */
  overturnedAt?: Date;
}

/** 逐字段拼好的运营详情：时间窗、金额由路由按语言格式化后再下发。 */
export interface OperatorJobDetail {
  title: string;
  /** 需求描述原文（description.text），不翻译。 */
  descriptionText: string;
  /** 完整地址，已拼成一行；没有地址的 Job 没有该键。 */
  address?: string;
  /** 送货类 Job 的送达地址，同样拼成一行；没有该键。 */
  dropoff?: string;
  timeWindow: TimeWindow;
  price: Cents;
  /**
   * Job 状态（#3319）：已验收的单显示 accepted——JobStatus 枚举没有
   * accepted（Job 停在 grabbed），验收落在当前 Assignment 上；当前
   * Assignment 是 accepted 时以它为准，其余状态照 Job。文案复用
   * common.status.accepted（Assignment 状态同一键）。
   * Dispute 口径（#3654，#3641 拆 4）：当前 Assignment 是 disputed 时
   * 不再显示 grabbed，按 dispute-badge.ts 同一口径显示 disputed /
   * disputeResolved（结案只看记录的 resolvedAt）。
   */
  status: JobStatus | "accepted" | "disputed" | "disputeResolved";
  placedBy: OperatorJobPlacedBy;
  worker?: OperatorJobWorker;
  /** 本 Job 带 noShowAt 的 Assignment 里判定时刻最新的一条；没有
   * No-show 单没有该键，页面整块不渲染（#2735）。 */
  noShow?: OperatorJobNoShow;
  /** 事件记录（#2821）：全部 Assignment 的事件与重新放出，按时间正序。
   * 只带 workerId 与距离档定位视图（ADR 0017），名字由路由 loader 批量取。 */
  events: OperatorJobEvent[];
}

/**
 * 误判成立的裁定时刻（fail-closed，#2729 口径）：kind 不是 noShow（拒收
 * 申诉等）、维持裁定或未裁定都不算撤销。No-show 区块（#2735）与事件记录
 * （#2821）共用同一口径。
 */
function noShowOverturnedAtOf(
  record: DisputeRecord | undefined,
): Date | undefined {
  return record?.kind === "noShow" &&
    record.noShowVerdict === "noShowOverturned" &&
    record.resolvedAt !== undefined
    ? record.resolvedAt
    : undefined;
}

/**
 * 拼运营详情。Job 不存在返回 undefined（路由据此 404）。只读查询，互相
 * 独立的四路并行读；Worker 一路要再查用户与 Tier，串在后面。disputes
 * 用于 No-show 申诉裁定（#2735）与 Dispute 事件行（#3024）：每条带
 * noShowAt 或 disputedAt 的 Assignment 一次 get（#2821 的事件记录要列出
 * 每条的撤销），条数受重新放出次数与 Dispute 次数限制，与全表数据量
 * 无关（#1101）。warrantyClaims 用于返修申请事件行（#3024）与另派返修单
 * 事件行（#3671）：传了才按本 Job 的 Assignment 逐条 listByAssignment、
 * 全部 claim id 摊平后只调一次 listRepairsByClaims（#3668 的批量端口，
 * 不随 Claim 数逐个查），不传不查（既有调用方不动）。
 */
export async function loadOperatorJobDetail(
  repo: OperatorJobDetailRepo,
  jobId: string,
  now: Date,
  disputes: Pick<Disputes, "get">,
  warrantyClaims?: Pick<
    WarrantyClaimStore,
    "listByAssignment" | "listRepairsByClaims"
  >,
): Promise<OperatorJobDetail | undefined> {
  const job = await repo.getJob(jobId);
  if (job === undefined) {
    return undefined;
  }
  // Organization 名下的 Job 的 requesterId 是 orgId（ADR 0007），下单
  // Member 存在 publishedBy：先看它（写法同 getJobContactPhone）。
  const placedById = job.publishedBy ?? job.requesterId;
  // 取消行 / 过期退款行的退款状态（#3327、#3795）：只在已取消或已过期
  // 的单查这四路（其余状态这两行不渲染，不多查）；查询与口径照资金流水
  // 页（app/routes/operator.jobs.$jobId.ledger.tsx）。
  const [placedByUser, assignments, organization, ledger, refundReads] =
    await Promise.all([
      repo.getUser(placedById),
      repo.listAssignmentsForJobs([jobId]),
      job.publishedBy === undefined
        ? undefined
        : repo.getOrganization(job.requesterId),
      repo.listLedgerEntriesForJobs([jobId]),
      job.status === "cancelled" || job.status === "expired"
        ? Promise.all([
            repo.listGatewayRefundOutcomes([jobId]),
            repo.listGatewayRefundParts([jobId]),
            repo.listGatewayRefundEvents(),
            repo.listGuaranteeOfflineTransfers([jobId]),
          ])
        : undefined,
    ]);
  const assignment = currentAssignment(jobId, assignments);
  // No-show（#2735）：重新放出的 Job 可能有多条带 noShowAt 的
  // Assignment，区块只取判定时刻最新的一条；事件记录（#2821）要每条的
  // 撤销裁定，所以其余的也各查一次（撤销按单记）。没有 No-show 单不调
  // disputes.get。
  const noShowAssignments = assignments
    .filter(
      (a): a is Assignment & { noShowAt: Date } =>
        a.jobId === jobId && a.noShowAt !== undefined,
    )
    .sort((a, b) => a.noShowAt.getTime() - b.noShowAt.getTime());
  const latestNoShow = noShowAssignments.at(-1);
  // Dispute 记录（#2735/#3024）：撤销裁定与 Dispute 事件行都按单记，每条
  // 带 noShowAt 或 disputedAt 的 Assignment 一次 get。两类单不重叠（申诉
  // 单已 withdrawn），同一 Assignment 至多一条记录；同一 id 只取一次。
  const disputeFetchIds = [
    ...new Set(
      assignments
        .filter(
          (a) =>
            a.jobId === jobId &&
            (a.noShowAt !== undefined || a.disputedAt !== undefined),
        )
        .map((a) => a.id),
    ),
  ];
  const [workerUser, disputeRecords] = await Promise.all([
    assignment === undefined
      ? undefined
      : repo.getUser(assignment.workerId),
    Promise.all(disputeFetchIds.map((id) => disputes.get(id))),
  ]);
  const disputeRecordById = new Map<string, DisputeRecord>();
  for (const [index, record] of disputeRecords.entries()) {
    if (record !== undefined) {
      disputeRecordById.set(disputeFetchIds[index]!, record);
    }
  }
  const noShowRecord =
    latestNoShow === undefined
      ? undefined
      : disputeRecordById.get(latestNoShow.id);
  const noShowOverturnedAt = noShowOverturnedAtOf(noShowRecord);
  // 事件记录（#2821/#3024）：按 Assignment 归并——撤销时刻（误判成立只认
  // noShowOverturnedAtOf 的口径，fail-closed，#2729）与 Dispute 记录本身
  //（noShow 申诉不算 Dispute 事件行，它的判定与撤销已由 noShow /
  // noShowOverturned 事件表达）。
  const overturnedAtById = new Map<string, Date>();
  const disputeById = new Map<string, DisputeRecord>();
  for (const record of disputeRecordById.values()) {
    const at = noShowOverturnedAtOf(record);
    if (at !== undefined) {
      overturnedAtById.set(record.assignmentId, at);
    }
    if (record.kind !== "noShow") {
      disputeById.set(record.assignmentId, record);
    }
  }
  const noShow: OperatorJobNoShow | undefined =
    latestNoShow === undefined
      ? undefined
      : {
          noShowAt: latestNoShow.noShowAt,
          ...(noShowOverturnedAt === undefined
            ? {}
            : { overturnedAt: noShowOverturnedAt }),
        };
  // 结案只看 Dispute 记录的 resolvedAt（#22 决定 2A）；orderRework 退回
  // 后记录仍在，必须带 status === "disputed" 条件。没有当前 Assignment
  // 取 false；Worker 徽章（#3128）与 Status 行（#3654）共用这一判定。
  const disputeResolved =
    assignment !== undefined &&
    assignment.status === "disputed" &&
    disputeRecordById.get(assignment.id)?.resolvedAt !== undefined;
  const worker =
    assignment === undefined
      ? undefined
      : {
          userId: assignment.workerId,
          phone: workerUser?.phone ?? "",
          ...(workerUser?.displayName === undefined
            ? {}
            : { displayName: workerUser.displayName }),
          tier: (await tierForWorker(repo, assignment.workerId, now)).tier,
          assignmentStatus: assignment.status,
          disputeResolved,
        };
  // 事件记录（#2821）：定位核对视图在这里算（async、可能懒加载 suburb
  // 数据）；原始坐标只在本函数内流转，返回值里只有距离档（ADR 0017）。
  const jobAssignments = assignments.filter((a) => a.jobId === jobId);
  const locationViews = new Map<string, AssignmentLocationViews>();
  for (const a of jobAssignments) {
    const views: AssignmentLocationViews = {};
    if (a.checkedInAt !== undefined) {
      views.checkIn = await locationCheckView(
        job,
        "checkIn",
        mapPointOf(a.checkInLocation),
        a.checkInDistanceBand,
      );
    }
    if (a.evidence !== undefined) {
      views.evidence = await locationCheckView(
        job,
        "evidence",
        mapPointOf(a.evidence.location),
        a.evidenceDistanceBand,
      );
    }
    if (views.checkIn !== undefined || views.evidence !== undefined) {
      locationViews.set(a.id, views);
    }
  }
  // 返修申请（#3024）：每条本 Job 的 Assignment 一次 listByAssignment
  //（一张单至多几条）；另派返修单（#3671）：全部 claim id 摊平后只调
  // 一次 listRepairsByClaims（#3668 的批量端口，含已取消 / 被替换的旧
  // 单，空数组不查库）。没传 warrantyClaims 就都不查，时间线按空表拼。
  let claimsById: ReadonlyMap<string, readonly WarrantyClaim[]> | undefined;
  let repairs: readonly WarrantyRepair[] = [];
  if (warrantyClaims !== undefined) {
    const claims = await Promise.all(
      jobAssignments.map(
        async (a) =>
          [a.id, await warrantyClaims.listByAssignment(a.id)] as const,
      ),
    );
    claimsById = new Map(claims);
    repairs = await warrantyClaims.listRepairsByClaims(
      claims.flatMap(([, list]) => list.map((claim) => claim.id)),
    );
  }
  // 取消行的网关退款读数（#3327）：合并成 JobLedgerOutcomes、网关外退款
  // 号集合的口径照资金流水页（origin="external" 的事件是网关外退款的
  // 唯一信号）；取消行的状态由 jobEventTimeline 用同一函数
  //（refundStatusFor）从这份读数算，金额不得与资金流水的
  // 「退款失败合计」口径不一致。
  const refundOutcomes =
    refundReads === undefined
      ? undefined
      : {
          outcomes: {
            ...refundReads[0],
            parts: refundReads[1],
            offlineTransfers: refundReads[3],
          },
          externalRefundIds: new Set(
            refundReads[2]
              .filter((event) => event.origin === "external")
              .map((event) => event.refundId),
          ),
        };
  const events = jobEventTimeline(
    job,
    jobAssignments,
    ledger,
    overturnedAtById,
    locationViews,
    disputeById,
    claimsById,
    refundOutcomes,
    repairs,
  );
  const address = joinedAddress({
    street: job.addressStreet,
    suburb: job.addressSuburb,
    city: job.addressCity,
    postcode: job.addressPostcode,
  });
  const dropoff = joinedAddress({
    street: job.dropoffStreet,
    suburb: job.dropoffSuburb,
    city: job.dropoffCity,
    postcode: job.dropoffPostcode,
  });
  return {
    title: job.title,
    descriptionText: job.description.text,
    ...(address === undefined ? {} : { address }),
    ...(dropoff === undefined ? {} : { dropoff }),
    timeWindow: job.timeWindow,
    price: job.price,
    // Status 行接 Dispute 口径（#3654）：当前 Assignment 是 disputed 时
    // 显示 disputed / disputeResolved，不再显示 Job 停留的 grabbed；
    // accepted 与其余状态维持原判断（原样返回 base）。
    status: disputeAwareStatus(
      assignment?.status === "accepted" ? "accepted" : job.status,
      assignment?.status,
      disputeResolved,
    ),
    placedBy: {
      userId: placedById,
      phone: placedByUser?.phone ?? "",
      ...(placedByUser?.displayName === undefined
        ? {}
        : { displayName: placedByUser.displayName }),
      ...(organization === undefined ? {} : { organizationName: organization.name }),
    },
    ...(worker === undefined ? {} : { worker }),
    ...(noShow === undefined ? {} : { noShow }),
    events,
  };
}
