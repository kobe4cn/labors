// 按查看者裁剪 Job 地址（#164，#40 人的决定 1-A）：
// - Operator、本单 Requester：完整地址；
// - 本单 Worker：Acceptance（acceptedAt 已设置）、Dispute 结案
//   （dispute.resolvedAt 已设置，#426）或免责退出（withdrawn，#402）
//   前完整（要去干活），之后只剩 Suburb 和城市。免责退出的单 Job 也
//   已转 cancelled（#963），但判定只看 Assignment，不看 Job 状态；
// - 其他所有人（含别的 Worker、别的 Requester）：只剩 Suburb 和城市。
// 例外只有一档：Worker 浏览开放中的 Job 时另可看到送达 suburb / 城市
//（jobViewForOpenJobBrowsing，ADR 0019），其余送达字段照旧 restricted。
// 纯函数：不改入参，裁剪是删键（不是赋 undefined），让调用方用
// hasProperty 就能判断字段是否可见。
import type { DisputeRecord } from "./dispute";
import type { Assignment, Job, User } from "./ports";

/**
 * Job 字段分级（#203）：restricted 字段只给有权限的查看者（权限判断见
 * jobViewFor），public 字段所有人可见。白名单方式——只有标成 public 的键
 * 对无权限查看者可见，未分级的键（运行时多出的属性、类型加了字段但表里
 * 漏分级）一律按受限处理。以后加字段（经纬度、联系电话……）必须在这里
 * 分级，漏掉的键会让 job-view.test.ts 的键覆盖用例失败（vitest 不做类型
 * 检查，编译失败挡不住 npm test）。
 */
export const JOB_FIELD_ACCESS: Record<keyof Job, "public" | "restricted"> = {
  id: "public",
  requesterId: "public",
  title: "public",
  description: "public",
  price: "public",
  timeWindow: "public",
  status: "public",
  publishedAt: "public",
  addressStreet: "restricted",
  addressSuburb: "public",
  addressCity: "public",
  addressPostcode: "restricted",
  // 送货类字段（#473，#12 决定 5）：Pickup Reference 和送达地址的街道
  // 门牌、邮编 Grab 前对 Worker 不下发，与取货地址的分级无关；尺寸和
  // 重量公开，Worker 靠它们判断能不能拉。suburb、city 在「Worker 浏览
  // 开放中的 Job」时对 Worker 可见（jobViewForOpenJobBrowsing，ADR
  // 0019），其余档位仍按 restricted。
  dropoffStreet: "restricted",
  dropoffSuburb: "restricted",
  dropoffCity: "restricted",
  dropoffPostcode: "restricted",
  // 取货/送达坐标（#1830，ADR 0017）：门牌级定位是隐私数据，与地址
  // 同级按受限处理（谁能看到完整地址才看得到坐标）。
  addressLat: "restricted",
  addressLng: "restricted",
  dropoffLat: "restricted",
  dropoffLng: "restricted",
  pickupReference: "restricted",
  cargoSize: "public",
  cargoWeightKg: "public",
  category: "public",
  // Organization 名义发布时的经办 Member（#184）。先按受限处理，是否公开由 #185 决定。
  publishedBy: "restricted",
  // Job 要求的 Equipment（#380）：Worker 要在 Grab 前看到要求才能判断
  // 能不能干这单，对所有人公开。
  requiredEquipment: "public",
  // Job 要求的 Credential 类型（#498）：与 requiredEquipment 同理，
  // Worker 要在 Grab 前看到要求，内容只是类型 id，不含个人隐私。
  requiredCredentials: "public",
  // 过期前 24 小时加价提醒已发送的时间（#392）：平台运营内部数据，
  // 与查看者无关，不对外。
  expiryReminderSentAt: "restricted",
  // 过期提醒已尝试的轮数（#1533）：平台运营内部数据，同上不对外。
  expiryReminderAttempts: "restricted",
  // 过期提醒上次尝试的时间（#3756）：平台运营内部数据，同上不对外。
  expiryReminderLastAttemptAt: "restricted",
  // 新 Job 短信推送已执行的时间（#825）：平台运营内部数据，同上不对外。
  newJobPushedAt: "restricted",
  // 支付失败的单被 Requester 隐藏的时间（#1409）：发布者自己的操作记录，
  // 只对本单 Requester 与 Operator 有意义，对其他查看者不对外。
  hiddenAt: "restricted",
  // 重新放出两列（#2554）：平台运营内部数据，同 newJobPushedAt 不对外。
  reopenedAt: "restricted",
  originalTimeWindowEnd: "restricted",
};
/**
 * 返回按查看者裁剪过地址的 Job。可见时原样返回同一个对象，
 * 不可见时返回只含 public 字段的副本：未分级的键一律按受限处理（遍历
 * job 自己的键，不是表的键：旧单可能没有 category，裁剪后也不该多出键）。
 * 判断用 job.requesterId（open 单没有 Assignment）。
 */
export function jobViewFor(
  viewer: User,
  job: Job,
  assignment: Assignment | undefined,
  dispute?: Pick<DisputeRecord, "resolvedAt">,
): Job {
  if (viewer.role === "operator") {
    return job;
  }
  if (viewer.id === job.requesterId) {
    return job;
  }
  // 本单 Worker 在 Acceptance 前、Dispute 未结案（#426）、未免责退出
  // （#402 / #616）时拿完整地址：结案 = 资金类裁决经财务确认（resolvedAt
  // 已设）；Rework 与 escalate 后仍没有 resolvedAt，不影响。免责退出后
  // Assignment 停在 withdrawn、Job 同事务转 cancelled（#963），完整地址
  // 与电话一并收回；判定仍按 Assignment 的 status，不看 Job 状态。
  if (
    assignment?.workerId === viewer.id &&
    assignment.status !== "withdrawn" &&
    assignment.acceptedAt === undefined &&
    dispute?.resolvedAt === undefined
  ) {
    return job;
  }
  // 从 job 自己的键里只保留表中标成 public 的：键按 string 查表（运行时
  // 可能有表外的键），查不到或不是 public 的都不进副本，不改入参。断言
  // 安全：副本的键值都取自 Job，只少了键、没加没改，形状仍是（少了受限
  // 字段的）Job。
  const view = Object.fromEntries(
    Object.entries(job).filter(([key]) => isPublicJobField(key)),
  );
  return view as Job;
}

/** 键在 JOB_FIELD_ACCESS 里自有且标成 public；表外的键（含原型链上的）一律 false。 */
function isPublicJobField(key: string): boolean {
  const access: Readonly<Record<string, string>> = JOB_FIELD_ACCESS;
  return Object.hasOwn(access, key) && access[key] === "public";
}

/**
 * 「Worker 浏览开放中的 Job」视图（ADR 0019，#2428，用户 2026-12-21
 * 拍板见 #2427）：在 jobViewFor 的裁剪之上，对被裁剪过的视图补回送达
 * suburb / 城市——Worker 抢单前就要判断这单顺不顺路，只有区域级信息
 * 可见（ADR 0017）。只放宽这一档：街道门牌、邮编、Pickup Reference、
 * 坐标仍按分级表 restricted；Acceptance、Dispute 结案、免责退出、
 * 取消之后的档位不变（Job 已不是 open 就不补，#473 其余口径不变）。
 * 「放弃」不属于这批状态：放弃后 Job 回到 open，放弃的 Worker 再看
 * 这单拿不到 assignment——派单页（worker.assignments.$assignmentId）
 * 调的是默认 getJob（不带 openJobBrowsing，走 jobViewFor），而
 * visibleJobAndAssignment 里的 getAssignmentForJob 跳过已放弃的记录
 *（#892），于是按「别的 Worker」裁剪，看到的正是本视图的档位。
 * 非 Worker（含别的 Requester）与 jobViewFor 相同；本单在岗 Worker 等
 * 拿到完整视图的查看者原样返回（jobViewFor 返回同一对象，没有要补的
 * 键）。补回用条件展开：Job 本身没有的键（非送货单）不补 undefined，
 * 保持「删键不是赋 undefined」的形状约定。
 */
export function jobViewForOpenJobBrowsing(
  viewer: User,
  job: Job,
  assignment: Assignment | undefined,
  dispute?: Pick<DisputeRecord, "resolvedAt">,
): Job {
  const view = jobViewFor(viewer, job, assignment, dispute);
  // 只放宽 Worker 的浏览：非 Worker（含别的 Requester）与 jobViewFor
  // 相同；完整视图（本单在岗 Worker 等同一个对象）没有要补的键；
  // Job 不是开放状态不补（Acceptance、退出、结案、取消之后不下发
  // 送达字段，#473 其余口径不变）。「放弃」不算这一类：放弃后 Job
  // 回到 open，派单页走默认 getJob、getAssignmentForJob 又跳过已放弃
  // 的记录（#892），放弃的 Worker 拿不到 assignment，按「别的
  // Worker」裁剪——本视图就是它看到的档位。
  if (viewer.role !== "worker" || view === job || job.status !== "open") {
    return view;
  }
  return {
    ...view,
    ...(job.dropoffSuburb === undefined
      ? {}
      : { dropoffSuburb: job.dropoffSuburb }),
    ...(job.dropoffCity === undefined ? {} : { dropoffCity: job.dropoffCity }),
  };
}
