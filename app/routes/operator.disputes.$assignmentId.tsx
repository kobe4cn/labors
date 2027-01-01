// /operator/disputes/:assignmentId（#1211，Dispute 7b/10；#1212 加裁决
// 状态区块；#1293 加资金类裁决表单；#1294 加要求 Rework；#1295 加财务
// 确认）：运营后台的 Dispute 证据页，展示这单 Assignment 的裁决状态——
// 未裁决 / 待财务确认 / 已结案 / 已要求 Rework，有裁决的三种状态带提交
// 人与确认人——以及历史：完工证据、Check-in 与完工定位（#1523）、每次
// 打回（含打回时的完工照片快照）、
// 全部 Variation、Dispute 说明与照片、聊天记录（时间顺序，空时显示空
// 态）。历史区块只有本页：Dispute 说明与聊天按阅读者语言显示译文
//（#810），原文始终可展开查看。数据拼装在
// app/operator/dispute-evidence.ts；照片经 /photos/<ref> 放行（Operator
// 已在 photos 路由的授权分支里），全页统一按网格缩略图显示、点开新
// 标签页看原图（#1297）。
// 可提交状态（disputed 且未裁决）时裁决区块里有裁决表单：资金类裁决
//（全付 Worker / 全退 Requester / 按比例拆分）加「要求 Rework」（没下过
// 才显示，提交后 Assignment 立即退回返工）。提交只留痕、不动账本，两档
// Operator 都能提交（#22 决定 2A）。待财务确认时只有 finance 看得到
//「确认裁决」入口，确认才写账本、结案（ADR 0006：确认是资金操作，只归
// 财务）；确认前先过弹窗写明对象与金额（pages/operator.md「通用」）。
// 四眼原则（#1512，#1609）：资金类裁决的确认人不能是提交人本人——提交
// 人看到的「确认裁决」按钮禁用并写明原因，绕过页面直接 POST 由 core
// 拒绝（DisputeSelfConfirmationError）、这里映射成 403，不写账、不结案。
// Rework 后回到 disputed 的单子按来源区分两种提示（#1294、#2398，
// 都不新增字段，按 escalatedAt 有无互斥）：Requester 交终裁显示
//「Rework 后终裁」提示——#1349 起 escalate 写留痕 escalatedAt /
// escalatedBy，#1350 把交终裁的人与时间一并显示；Rework 满 48 小时
// 未重交被 autoDisputeDue 自动退回的单子不写 Dispute 记录，显示
//「返工期限已过，已退回 Operator 终裁」提示（#1349 之前没写留痕的
// 老 escalate 数据同形，已接受）。
// 普通运营和财务都放行（ADR 0006：非资金功能不区分档位）；布局 loader
// 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须自己挡。
import { useEffect, useRef, useState } from "react";
import {
  data,
  Form,
  Link,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  useSubmit,
} from "react-router";
import type { Route } from "./+types/operator.disputes.$assignmentId";

import { requireOperator } from "../auth/session.server";
import type {
  AuditAction,
  AuditEntry,
  AuditSubject,
} from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { MAX_REJECTION_REASON_LENGTH } from "../core/acceptance";
import { isBadFaithFlagActive } from "../core/bad-faith-flag";
import type { DisputeKind, DisputeVerdictKind } from "../core/dispute";
import { mapPointUrl } from "../core/map-link";
import type {
  AssignmentStatus,
  User,
  VariationStatus,
} from "../core/ports";
import { commandsFor } from "../auth/commands";
import {
  getServerDisputes,
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import { getServerChat } from "../core/chat.server";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatExactDistance } from "../i18n/distance-format";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { fillTemplate } from "../i18n/template";
import {
  loadDisputeEvidence,
  type LocationCheckView,
  type MapPoint,
} from "../operator/dispute-evidence";
import { loadUserNames } from "../operator/user-names";
import { workerAvatarSrc } from "../photos/avatar-src";
import {
  canOrderRework,
  canSubmitVerdict,
  escalatedAfterRework,
  parseWorkerPercent,
  reworkExpiredToOperator,
  rulingSettlement,
  splitPreview,
} from "../operator/dispute-verdict-form";
import { readFormData } from "../form.server";
import type { TextErrorCode } from "../form-text";
import { rejectCrossSitePost } from "../http.server";
import {
  badFaithReasonErrorKey,
  parseBadFaithReasonField,
} from "../operator/bad-faith-reason";
import { singleString } from "../operator/category-form";
import {
  parseVerdictRejectionReasonField,
  verdictRejectionReasonErrorKey,
  verdictRejectionReasonGate,
} from "../operator/verdict-rejection-reason";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { ConfirmDialog } from "../ui/dialog";
import { EmptyState } from "../ui/empty-state";
import { Field, Input, Textarea } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { WorkerAvatar } from "../ui/worker-avatar";
import { disputeBadgeStatus } from "../ui/dispute-badge";
import { StatusBadge } from "../ui/status-badge";
import { TextLabel } from "../ui/text-label";
import { TranslatedText } from "../ui/translated-text";

type PhotoView = { src: string };

/** loader 下发给组件的一次打回（日期已格式化成串，不下发 Date）。 */
type RejectionRow = {
  reason: string;
  photos: PhotoView[];
  evidencePhotos: PhotoView[];
  rejectedAt: string;
};

/** loader 下发给组件的一条 Variation（金额已格式化）。 */
type VariationRow = {
  amount: string;
  status: VariationStatus;
  note: string;
  proposedAt: string;
};

/** loader 下发给组件的一个定位点：坐标原样（页面按 4 位小数显示），地图
 *  链接已在服务端拼好；拼不出链接（坐标越界，脏数据兜底）时为 null。 */
type LocationPoint = MapPoint & { mapUrl: string | null };

/** loader 下发给组件的一条聊天消息（时刻与发送人已在服务端拼好）。 */
type ChatRow = {
  id: string;
  sender: string;
  /** 正文原文；有译文时页面显示译文、原文收进展开区（#810）。 */
  body: string;
  translated?: string;
  sentAt: string;
};

/** action 回显给表单的回填值（400 / 409 后保留用户输入，写法同 jobs/new）。
 *  badFaithChecked 回填「恶意发起」勾选框（#1323）：报错后勾选状态不丢。 */
type VerdictFormEcho = {
  intent: string;
  workerPercent: string;
  badFaithChecked: boolean;
};

/** action 的错误键：只有这几个字典键有对应文案，组件按键取文案。 */
type VerdictFormError =
  | "invalid_kind"
  | "invalid_percent"
  | "conflict"
  // 理由类字段的错误码（#2175），三处共用这三个值、各取各的文案：
  // 恶意发起理由（parseBadFaithReasonField → badFaithReasonErrorKey，
  // 撤销理由表单 #1324 拆 3/3 用同一组键）、驳回原因（#3814 →
  // verdictRejectionReasonErrorKey）。
  | TextErrorCode
  // 只留给 core 的兜底路径：理由的错误路由层已全部挡住，走不到。
  | "badFaithReasonInvalid"
  // 确认表单没带（或带了非法的）页面读到的提交时刻（#2397）：正常
  // 用户走不到（隐藏字段由页面渲染），只有手工构造的请求会撞上。
  | "invalidSubmittedAt"
  // 撤销表单的冲突键（#1324 拆 3/3）：当前不在标记状态（从未标记、已
  // 撤销过、并发撤销落败）。独立于裁决的 conflict——两个表单同页，
  // 提示不能混用。
  | "revokeConflict";

/** action 返回给组件的数据：错误键加可回填的用户输入。 */
type VerdictFormResult = {
  error: VerdictFormError;
  echo?: VerdictFormEcho;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  const viewer = await requireOperator(request);
  const lang = await getLang(request);
  // 撤销成功的提示参数（#1324 拆 3/3）：撤销 action PRG 回本页时带上，
  // 组件据此显示成功提示（严格相等，别的值不算；写法同
  // worker.me.auto-grab 的 ?saved=1）。
  const badFaithRevoked =
    new URL(request.url).searchParams.get("badFaithRevoked") === "1";
  const disputes = getServerDisputes();
  const evidence = await loadDisputeEvidence(
    {
      repo: getServerRepository(),
      disputes,
      chat: getServerChat(),
    },
    viewer,
    params.assignmentId,
  );
  if (evidence === undefined) {
    throw data(null, { status: 404 });
  }
  // No-show 误判申诉（#2694，GLOSSARY「No-show」）：记录的 kind 与裁定
  // 在 DisputeRecord 上（rulingView 不带这两个字段，不为这里多改
  // dispute-evidence），固定再读一次：一次查库，不随数据量增长。
  const record = await disputes.get(params.assignmentId);
  // Bad-faith Flag 记录（#2174，GLOSSARY「Bad-faith Flag」）：这单
  // Requester（组织单就是 orgId，ADR 0007）的全部标记 / 撤销事件按
  // (requester_id, seq) 索引一次查出，不随全表数据量增长；每次请求现查，
  // 不做进程内缓存（多实例约束）。当前状态由 isBadFaithFlagActive 按 seq
  // 最大事件算。理由是审计内容，只进本 Operator 页的 loader，Worker /
  // Requester 的 loader 不带（#439 在 Grab 前只给中性提示）。
  const badFaithEvents = await disputes.badFaithFlagEventsFor(
    evidence.requesterId,
  );
  // 裁决驳回留痕（#3645 拆 1/2，GLOSSARY「Dispute」）：这单被驳回的
  // 裁决提交连同驳回动作，按 (assignment_id, seq) 索引一次查出，不随
  // 全表数据量增长；#433 决定的「只存不显示」由 #3645 放开，只进本
  // Operator 页的 loader，Worker / Requester 的 loader 不带。每次请求
  // 现查，不做进程内缓存（多实例约束）。
  const verdictRejections = await disputes.verdictRejectionsFor(
    params.assignmentId,
  );
  // 名字口径（#1536 2/3，#1689 同口径）：裁决的提交 / 确认人、交终裁人
  //（#1350）、Bad-faith Flag 的操作人与聊天发送人按 displayName → 种子
  // 预置名 → id 本身取。提交 / 确认人可能缺省（未裁决、Rework），交终裁
  // 人可能没留痕（老数据），undefined 不进集合；聊天发送人可能是 Worker、
  // Requester 或组织 Member，三类 id 都进同一次批量集合。本单 Worker
  // 的名字（头像 alt，#2522）也并进这一次，不另查。
  const nameOf = await loadUserNames(
    getServerRepository(),
    [
      evidence.workerId,
      ...(evidence.ruling.submittedBy === undefined
        ? []
        : [evidence.ruling.submittedBy]),
      ...(evidence.ruling.confirmedBy === undefined
        ? []
        : [evidence.ruling.confirmedBy]),
      ...(evidence.ruling.escalatedBy === undefined
        ? []
        : [evidence.ruling.escalatedBy]),
      ...badFaithEvents.map((event) => event.operatorId),
      // 驳回留痕的两边（驳回人与被驳回那次提交的提交人，#3645）也进
      // 同一次批量集合，不新增查库。
      ...verdictRejections.flatMap((rejection) => [
        rejection.rejectedBy,
        rejection.submittedBy,
      ]),
      ...evidence.chat.map((message) => message.senderId),
    ],
    lang,
  );
  // 逐区块下发；日期与金额在服务端按语言拼好，loader 返回值里没有 Date。
  // 照片只下发 /photos/<ref> 的 src，不带单张照片的定位（水印用的定位是
  // 隐私数据，本页没有按照片拆分的定位可下发）。Check-in 与完工的坐标
  // 按 #40 决定 2 下发（本单 Requester、Worker 与 Operator 可见，见下面
  // 的 location），只在这个 loader 里给，不加到 Dispute 列表等别的 loader。
  const photosOf = (refs: string[]): PhotoView[] =>
    refs.map((ref) => ({ src: `/photos/${ref}` }));
  // 裁决区块里没有的人 / 时间下发 null（页面显示「—」或不渲染）。
  const personName = (id: string | undefined): string | null =>
    id === undefined ? null : nameOf(id);
  const formattedAt = (at: Date | undefined): string | null =>
    at === undefined ? null : formatDateTime(at, lang);
  // 地图链接在服务端拼好、页面只渲染：首发只做跳转，坐标在 Operator
  // 点击时才发给 Google，服务端不调 Google。
  const pointView = (point: MapPoint | null): LocationPoint | null =>
    point === null
      ? null
      : { ...point, mapUrl: mapPointUrl(point.lat, point.lng) };
  // 表单只在「disputed 且未裁决」时出现；拆分基数读不到（脏数据）时
  // 也不出（不拿 undefined 算账），页面其余区块照常。Rework 选项只在
  // 没下过 Rework 时出现（#1294：escalate 回 disputed 后 status 也是
  // none，只能靠 reworkOrdered 挡第二次）。
  const canSubmit = canSubmitVerdict(evidence.status, evidence.ruling.status);
  const canRework = canOrderRework(
    evidence.status,
    evidence.ruling.status,
    evidence.ruling.reworkOrdered,
  );
  // Dispute 说明与聊天正文按阅读者语言取译文（#810）：逐条串行 await
  //（#806 的决定；#2475 起翻译不再占数据库连接，串行仍保留）。同语言、翻译失败（记 `console.error`）都返回 undefined，
  // 页面照常只显示原文（#28 人的决定）；没有说明（dispute 为 undefined）
  // 时不调翻译。
  const translateContent = getServerContentTranslator();
  const translatedStatement =
    evidence.dispute === undefined
      ? undefined
      : await translateContent(evidence.dispute.statement, lang);
  // 本单 Worker 头像（#2522，ADR 0021）：Operator 不受 Requester 的 7 天
  // 窗口限制，有通过的核验就显示；链接直接由核验记录的 selfieRef 拼成，
  // 不把 ref 复制进 Dispute 的照片字段。
  const workerAvatar = await workerAvatarSrc(
    getServerIdentityVerificationStore(),
    evidence.workerId,
  );
  const chatTranslated: Array<string | undefined> = [];
  for (const message of evidence.chat) {
    chatTranslated.push(await translateContent(message.body, lang));
  }
  return {
    lang,
    assignmentId: evidence.assignmentId,
    title: evidence.title,
    status: evidence.status,
    // 没有通过的核验时为 null，页面不渲染头像。
    workerAvatarSrc: workerAvatar,
    workerName: nameOf(evidence.workerId),
    ruling: {
      status: evidence.ruling.status,
      reworkOrdered: evidence.ruling.reworkOrdered,
      submittedBy: personName(evidence.ruling.submittedBy),
      submittedAt: formattedAt(evidence.ruling.submittedAt),
      // 确认表单带回的提交时刻（#2397，防确认一个自己没看到的重新提交）：
      // 只在待财务确认时下发。reworkOrdered 状态下 submittedAt 装的是
      // Rework 留痕（见 app/operator/dispute-evidence.ts 的 rulingView），
      // 不能拿来当裁决的提交时刻；下面的 submittedAt 是 formatDateTime
      // 拼好的显示串，不能拿来回传。
      submittedAtIso:
        evidence.ruling.status === "pendingFinance" &&
        evidence.ruling.submittedAt !== undefined
          ? evidence.ruling.submittedAt.toISOString()
          : null,
      confirmedBy: personName(evidence.ruling.confirmedBy),
      confirmedAt: formattedAt(evidence.ruling.confirmedAt),
      // 交终裁留痕（#1350）：没留痕（含老数据）两项下发 null，页面整块
      // 不渲染（不占「—」空位，#1293 的空位计数断言不受影响）。
      escalatedBy: personName(evidence.ruling.escalatedBy),
      escalatedAt: formattedAt(evidence.ruling.escalatedAt),
      verdictKind: evidence.ruling.verdictKind ?? null,
      workerBps: evidence.ruling.workerBps ?? null,
    },
    // Bad-faith Flag（#2174）：当前状态与发生顺序的全部事件（存储按 seq
    // 排好返回）。操作人在服务端翻成显示名（照 ruling 区块的 submittedBy，
    // 批量的同一次取名），时间已按语言格式化；理由是操作员写入的审计
    // 原文，页面只读展示。不下发 seq（#2213）：行 key 用事件内容拼
    // （见 badFaithColumns 的调用处），seq 是库里的自增序号，下发它反而
    // 给「按行号定位审计记录」留口子。
    badFaithRevoked,
    badFaithActive: isBadFaithFlagActive(badFaithEvents),
    badFaithEvents: badFaithEvents.map((event) => ({
      action: event.action,
      operator: personName(event.operatorId),
      at: formatDateTime(event.at, lang),
      reason: event.reason,
    })),
    // 裁决驳回留痕（#3645）：被驳回的那次提交（种类、拆分比例、提交
    // 人与时刻）连同驳回人与驳回时刻，按发生顺序（seq 升序）。名字走
    // 上面的人名口径并进同一次批量取名，时间已按语言格式化；非 split
    // 的裁决没有拆分比例，workerBps 下发 null（同 ruling 区块的写法）。
    // 不下发 seq（同 badFaithEvents：库里的自增序号不下发，行 key 用
    // 条目内容拼）。字段名与下面的 rejections（Worker 打回记录）区分。
    verdictRejections: verdictRejections.map((rejection) => ({
      rejectedByName: nameOf(rejection.rejectedBy),
      rejectedAt: formatDateTime(rejection.rejectedAt, lang),
      verdictKind: rejection.verdictKind,
      workerBps: rejection.workerBps ?? null,
      submittedByName: nameOf(rejection.submittedBy),
      submittedAt: formatDateTime(rejection.submittedAt, lang),
      // 驳回原因（#3815）：core 里是可选键，没有原因的留痕不带它，这里
      // 统一下发 null（同 workerBps），页面按固定的空值文案显示。
      reason: rejection.reason ?? null,
    })),
    canSubmitVerdict: canSubmit,
    canOrderRework: canRework,
    // No-show 误判申诉（#2694）：kind = noShow 的记录只出两个裁定选项
    //（canResolveNoShow，未裁定才为真），结案区按 noShowVerdict 显示
    // 裁定结果；No-show 单的 Assignment 已 withdrawn，资金类表单与财务
    // 确认入口本来就不出现（canSubmit 为 false）。
    disputeKind: record?.kind ?? null,
    noShowVerdict: record?.noShowVerdict ?? null,
    canResolveNoShow:
      record?.kind === "noShow" && record.noShowVerdict === undefined,
    // 确认裁决的入口只对财务下发（ADR 0006）。严格相等：权限列是脏值
    //（大小写、空白）或没设时都是 false，命令层同样按非财务拒绝（403）。
    isFinance: viewer.operatorPermission === "finance",
    // 四眼原则（#1609）：待财务确认的裁决是本人提交的。比原始 id（上面
    // 下发的 ruling.submittedBy 已翻成显示名，不能拿来比）；带状态条件——
    // 已结案后页面按已结案显示、没有确认入口，未裁决时没有提交人可比。
    selfSubmitted:
      evidence.ruling.status === "pendingFinance" &&
      evidence.ruling.submittedBy === viewer.id,
    splitBase: evidence.splitBase ?? null,
    location: {
      checkIn: pointView(evidence.checkInLocation),
      completion: pointView(evidence.evidenceLocation),
    },
    // 定位核对（#1902）：距离与 Mismatch 判定已在 dispute-evidence 算好
    //（对比点送货类完工是送达地址），不透传原始浮点与坐标；与上面的
    // location（坐标与地图链接）分开下发，路由测试用 toEqual / Object.keys
    // 锁了 location 两行各自的形状。
    locationCheck: {
      checkIn: evidence.checkInCheck,
      completion: evidence.evidenceCheck,
    },
    evidence:
      evidence.evidence === undefined
        ? null
        : {
            photos: photosOf(evidence.evidence.photos),
            note: evidence.evidence.note,
            submittedAt: formatDateTime(evidence.evidence.submittedAt, lang),
          },
    rejections: evidence.rejections.map((rejection) => ({
      reason: rejection.reason,
      photos: photosOf(rejection.photos),
      evidencePhotos: photosOf(rejection.evidencePhotos),
      rejectedAt: formatDateTime(rejection.rejectedAt, lang),
    })),
    variations: evidence.variations.map((variation) => ({
      amount: formatNzd(variation.amount, lang),
      status: variation.status,
      note: variation.note,
      proposedAt: formatDateTime(variation.proposedAt, lang),
    })),
    // 没有记录、或记录还没有说明且不是两次打回，都是 null（页面显示
    // 同一个空态）。source 标明说明来自记录还是 Requester 打回时填的
    //（#2805，页面据此出标注）。statement 下发原文 text，译文缺失时
    // 省掉键（序列化后同形）——回落的原因也是 LocalizedText，按阅读者
    // 语言翻译的这段不用改。
    dispute:
      evidence.dispute === undefined
        ? null
        : {
            statement: evidence.dispute.statement.text,
            source: evidence.dispute.source,
            ...(translatedStatement === undefined
              ? {}
              : { translatedStatement }),
            photos: photosOf(evidence.dispute.photos),
          },
    chat: evidence.chat.map((message, index) => {
      const translated = chatTranslated[index];
      return {
        id: message.id,
        sender: nameOf(message.senderId),
        body: message.body.text,
        ...(translated === undefined ? {} : { translated }),
        sentAt: formatDateTime(message.sentAt, lang),
      };
    }),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.disputeEvidence.metaTitle") },
  ];
}

/** 资金类裁决的三个选项（Rework 单独一个值）。 */
const MONEY_KINDS = ["payWorker", "refundRequester", "split"] as const;

/** Bad-faith Flag 卡片的记录行（#2174）：时间与操作人已在 loader 拼好。
 *  不带 seq（#2213）：行 key 用事件内容拼，不按库里的行号定位记录。 */
type BadFaithEventRow = {
  action: "flag" | "revoke";
  operator: string | null;
  at: string;
  reason: string;
};

/** 记录表的四列（动作、操作人、时间、理由）：表头与动作名按语言取。 */
function badFaithColumns(lang: Lang): DataTableColumn<BadFaithEventRow>[] {
  return [
    {
      key: "action",
      header: t(lang, "operator.disputeEvidence.badFaith.column.action"),
      render: (event) =>
        t(lang, `operator.disputeEvidence.badFaith.action.${event.action}`),
    },
    {
      key: "operator",
      header: t(lang, "operator.disputeEvidence.badFaith.column.operator"),
      render: (event) => event.operator,
    },
    {
      key: "at",
      header: t(lang, "operator.disputeEvidence.badFaith.column.at"),
      render: (event) => event.at,
    },
    {
      key: "reason",
      header: t(lang, "operator.disputeEvidence.badFaith.column.reason"),
      render: (event) => event.reason,
    },
  ];
}

/** 驳回记录卡片的行（#3670，DSP-012）：名字与时间已在 loader 拼好；
 *  非 split 的裁决没有拆分比例，workerBps 为 null；没有原因的留痕
 *  （加列之前的旧记录）reason 为 null。 */
type VerdictRejectionRow = {
  rejectedByName: string;
  rejectedAt: string;
  verdictKind: DisputeVerdictKind;
  submittedByName: string;
  submittedAt: string;
  workerBps: number | null;
  reason: string | null;
};

/** 记录表的六列（驳回人、驳回时间、被驳回的裁决、提交人、提交时间、
 *  原因）：裁决列复用裁决文案（种类 + 拆分比例，写法同裁决区块）。表头
 *  不沿用 Bad-faith 表的「By / Time」——两表同页，e2e 定位与否定断言要
 *  先限定在卡片内，不同词少踩坑；「原因 / Reason」两表同名，只能靠限定
 *  卡片区分。 */
function verdictRejectionColumns(
  lang: Lang,
): DataTableColumn<VerdictRejectionRow>[] {
  return [
    {
      key: "rejectedBy",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.rejectedBy",
      ),
      render: (rejection) => rejection.rejectedByName,
    },
    {
      key: "rejectedAt",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.rejectedAt",
      ),
      render: (rejection) => rejection.rejectedAt,
    },
    {
      key: "verdict",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.verdict",
      ),
      render: (rejection) =>
        verdictLabel(lang, rejection.verdictKind, rejection.workerBps),
    },
    {
      key: "submittedBy",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.submittedBy",
      ),
      render: (rejection) => rejection.submittedByName,
    },
    {
      key: "submittedAt",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.submittedAt",
      ),
      render: (rejection) => rejection.submittedAt,
    },
    {
      key: "reason",
      header: t(
        lang,
        "operator.disputeEvidence.verdictRejections.column.reason",
      ),
      // 原因最多 500 字：单行截断，完整原文放 title 悬停看（写法同审计
      // 表的操作人列）。没有原因的留痕（#3673「决定：A」）显示固定的
      // 空值文案，不加 title——悬停只会重复同一段文字。
      truncate: true,
      title: (rejection) => rejection.reason ?? undefined,
      render: (rejection) =>
        rejection.reason ??
        t(lang, "operator.disputeEvidence.verdictRejections.reason.none"),
    },
  ];
}

/**
 * No-show 误判裁定的两个 intent（#2694，GLOSSARY「No-show」）：只对
 * kind = noShow 的记录出现，提交走 resolveNoShowAppeal。不进
 * FORM_KINDS——那是资金类裁决表单渲染 radio 的清单，两边不能混。
 */
const NO_SHOW_KINDS = ["noShowOverturned", "noShowUpheld"] as const;

/**
 * 裁决表单的 intent 全集：三种资金类裁决 + 要求 Rework（#1294）。Rework
 * 不动钱、走 orderDisputeRework，所以 action 里与资金类分开处理。
 */
const FORM_KINDS = [...MONEY_KINDS, "rework"] as const;

/**
 * action 接受的 intent 全集：裁决表单的四种加财务确认（#1295）加驳回
 * 待确认裁决（#2397）加撤销标记（#1324 拆 3/3）加 No-show 裁定
 *（#2694）。confirm、rejectVerdict、revokeBadFaith 与 No-show 的两个
 * 不进 FORM_KINDS——那同时也是裁决表单渲染 radio 的清单。
 */
const FORM_INTENTS = [
  ...FORM_KINDS,
  "confirm",
  "rejectVerdict",
  "revokeBadFaith",
  ...NO_SHOW_KINDS,
] as const;

/** action 的错误键全集（组件按 includes 防御序列化后的 actionData）。 */
const FORM_ERRORS: readonly VerdictFormError[] = [
  "invalid_kind",
  "invalid_percent",
  "conflict",
  "required",
  "invalidCharacters",
  "tooLong",
  "badFaithReasonInvalid",
  "invalidSubmittedAt",
  "revokeConflict",
];

/** actionData 过了序列化，防御性读取：键外值回落到无提示，不让页面 500（同 operator.recoveries #226）。 */
function verdictFormResultOf(actionData: unknown): VerdictFormResult | undefined {
  if (typeof actionData !== "object" || actionData === null) {
    return undefined;
  }
  if (!("error" in actionData) || typeof actionData.error !== "string") {
    return undefined;
  }
  const raw = actionData as { error: string; echo?: unknown };
  if (!(FORM_ERRORS as readonly string[]).includes(raw.error)) {
    return undefined;
  }
  let echo: VerdictFormEcho | undefined;
  if ("echo" in raw && typeof raw.echo === "object" && raw.echo !== null) {
    const candidate = raw.echo as {
      intent?: unknown;
      workerPercent?: unknown;
      badFaithChecked?: unknown;
    };
    if (
      typeof candidate.intent === "string" &&
      typeof candidate.workerPercent === "string"
    ) {
      echo = {
        intent: candidate.intent,
        workerPercent: candidate.workerPercent,
        // 缺键或非布尔（旧形状、序列化意外）一律按未勾选回显。
        badFaithChecked: candidate.badFaithChecked === true,
      };
    }
  }
  return { error: raw.error as VerdictFormError, echo };
}

/** 撤销表单的字段错误码：与裁决理由框共用的一组（文案键同一份）加
 *  core 兜底的笼统键。 */
const REVOKE_FIELD_ERRORS: readonly VerdictFormError[] = [
  "required",
  "invalidCharacters",
  "tooLong",
  "badFaithReasonInvalid",
];

/**
 * 错误归属（#1324 拆 3/3）：撤销表单与裁决表单同页，错误不能串门——
 * 撤销特有的冲突提示，或 echo.intent 标明来自撤销表单的字段错误，归
 * Bad-faith 卡片；其余（含不带 echo 的裁决类错误）归裁决卡片。
 */
function isRevokeFormResult(result: VerdictFormResult): boolean {
  if (result.error === "revokeConflict") {
    return true;
  }
  return (
    result.echo?.intent === "revokeBadFaith" &&
    (REVOKE_FIELD_ERRORS as readonly string[]).includes(result.error)
  );
}

/**
 * 本页 6 个运营命令的审计条目（#3238，ADR 0027）：操作人是当前
 * Operator，范围固定平台（scopeOrganizationId: null），对象是本
 * Assignment。只有带理由的命令（撤销 Bad-faith、驳回待确认裁决
 * #3814）给 reason，其余用 null——理由是命令自己的输入，不复制裁决
 * 内容。
 */
function disputeAuditEntry(
  user: User,
  action: AuditAction,
  subject: AuditSubject,
  assignmentId: string,
  reason?: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: user.id },
    action,
    subject,
    object: { type: "assignment", id: assignmentId },
    scopeOrganizationId: null,
    reason: reason ?? null,
  };
}

/** 取本单 Assignment，查不到 404（写法同撤销分支原有的取数，#1324）。 */
async function assignmentOrNotFound(assignmentId: string) {
  const assignment = await getServerRepository().getAssignment(assignmentId);
  if (assignment === undefined) {
    throw data(null, { status: 404 });
  }
  return assignment;
}

export async function action({ request, params }: Route.ActionArgs) {
  // 检查顺序固定：跨站 → 权限 → 表单 → core，任何拒绝都发生在写库之前
  //（写法同 operator.recoveries）。403 要 throw 交给 root ErrorBoundary：
  // return 裸 Response 会变成 actionData，组件里取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  // general 和 finance 都能提交裁决（#22 决定 2A）；确认才归财务，由
  // 命令层判断（见下）。requireOperator 不传 permission：拿
  // requireOperator(request, "finance") 挡整个 action 会把提交裁决也挡
  // 成只有财务能做。真正的门禁是命令层与 core 的状态检查，不靠隐藏表单。
  const user = await requireOperator(request);
  const form = await readFormData(request);
  // intent 值严格相等且恰好一个：空串、大小写变体、File、重复键一律 400。
  const intents = form.getAll("intent");
  const rawIntent = intents.length === 1 ? intents[0] : undefined;
  const kind =
    typeof rawIntent === "string" &&
    (FORM_INTENTS as readonly string[]).includes(rawIntent)
      ? (rawIntent as (typeof FORM_INTENTS)[number])
      : undefined;
  if (kind === undefined) {
    return data(
      { error: "invalid_kind" } satisfies VerdictFormResult,
      { status: 400 },
    );
  }
  const commands = commandsFor(
    user,
    getServerMarketplace(),
    undefined,
    undefined,
    getServerDisputes(),
  );
  // 确认与驳回只归财务（PERM-015，#3304）：财务门禁提前到路由层，排在
  // noShow 409、submittedAt 400 与读库之前——无权限一律 403，不能靠缺
  // 字段把 403 换成 400（先前的顺序里字段校验先于命令层的
  // denyIfNotFinance）。判定写法同 denyIfNotFinance：operatorPermission
  // 不是 "finance"（含没设、脏值）都按普通运营对待。命令层的门禁保留。
  if (
    (kind === "confirm" || kind === "rejectVerdict") &&
    user.operatorPermission !== "finance"
  ) {
    throw data(null, { status: 403 });
  }
  // No-show 误判裁定（#2694，GLOSSARY「No-show」）：两个裁定 intent 一律
  // 走 resolveNoShowAppeal——记录不存在、kind 不是 noShow、已裁定都由
  // core 抛 DisputeStateError → 409，非法 verdict 由 core 抛
  // DisputeVerdictError → 400（表单的 intent 是白名单，400 只是防御），
  // 拒绝路径都不写库。读一次记录是为了挡反方向：noShow 申诉收到普通
  // 裁定 intent（资金类、rework、confirm、rejectVerdict）时在这里 409，
  // 不进 core、不写库——confirm 的 submittedAt 校验也在这个 409 之后，
  // 不能让缺键先落成 400（#3304 后 confirm / rejectVerdict 由 general
  // 提交时先走上面的财务门禁）。revokeBadFaith 不在拒绝清单里（Bad-faith
  // 卡片对 noShow 单照常出现），落回下面的分支。
  if (kind === "noShowOverturned" || kind === "noShowUpheld") {
    // 审计（#3238）：数据主体是该单 Worker（DisputeRecord 不带
    // workerId，经 Assignment 取）。命令被拒时 fn 抛错、事务回滚，
    // 不写审计；try/catch 留在 runAudited 外面照旧映射错误。
    const assignment = await assignmentOrNotFound(params.assignmentId);
    try {
      await getServerAuditLog().runAudited(
        [
          disputeAuditEntry(
            user,
            "noShowAppeal.resolve",
            { type: "user", id: assignment.workerId },
            params.assignmentId,
          ),
        ],
        () => commands.resolveNoShowAppeal(params.assignmentId, kind),
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "DisputeVerdictError") {
        return data(
          { error: "invalid_kind" } satisfies VerdictFormResult,
          { status: 400 },
        );
      }
      if (errorName === "DisputeStateError") {
        // 409 后不自动刷新（写法同上面 confirm 的冲突处理）。
        return data(
          { error: "conflict" } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      throw error;
    }
    // PRG：重定向回本页，loader 重跑后结案区显示裁定结果、表单消失。
    return redirect(`/operator/disputes/${params.assignmentId}`);
  }
  const disputeRecord = await getServerDisputes().get(params.assignmentId);
  if (disputeRecord?.kind === "noShow" && kind !== "revokeBadFaith") {
    // noShow 申诉不接普通裁定：409 的冲突提示在裁决卡片层（结案后没有
    // 资金表单也看得到）。
    return data(
      { error: "conflict" } satisfies VerdictFormResult,
      { status: 409 },
    );
  }
  // 财务确认（#1295）：确认即写账本、结案。门禁在命令层——
  // confirmDisputeVerdict 先 denyIfNotFinance，非财务（含权限列没设、
  // 脏值）抛 403，这里原样 throw 冒泡，不接成 actionData。四眼原则
  //（#1512，#1609）：确认人是提交人本人时 core 抛
  // DisputeSelfConfirmationError → 这里 throw 403（同样交给 root
  // ErrorBoundary），不写账、不结案；这个检查在 core 里排在「已确认」
  // 判断之前，所以提交人对已结案的裁决再 POST 也是 403。已结案、还没
  // 有可确认的裁决、页面读过之后裁决被驳回并重新提交（#2397：确认按
  // 页面读到的那次提交记账）或 Assignment 已不在 disputed 时 core 抛
  // DisputeStateError → 409（都按 error.name 判断，不用 instanceof：理由
  // 见下面提交裁决处的注释），不带 echo：确认表单没有可回填的输入。
  // 确认表单要带回页面读到的提交时刻（#2397，同安全与部署约定里「按
  // 页面所见提交要带回关键值」）：被驳回并重新提交后，裁决真的会变成
  // 另一笔，不带回就拦不住旧页面确认新裁决。缺失、重复键、非字符串或
  // 解析不出时刻都在进 core 之前 400，没有任何副作用。
  if (kind === "confirm") {
    const submittedAt = form.getAll("submittedAt");
    const rawSubmittedAt =
      submittedAt.length === 1 && typeof submittedAt[0] === "string"
        ? submittedAt[0]
        : undefined;
    const expectedSubmittedAt =
      rawSubmittedAt === undefined ? undefined : new Date(rawSubmittedAt);
    if (
      expectedSubmittedAt === undefined ||
      Number.isNaN(expectedSubmittedAt.getTime())
    ) {
      return data(
        { error: "invalidSubmittedAt" } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    // 审计（#3238）：数据主体是该单 Worker，写法同 noShow 分支；门禁
    // 拒绝（非财务 403）在 fn 里抛出，同样不写审计。
    const assignment = await assignmentOrNotFound(params.assignmentId);
    try {
      await getServerAuditLog().runAudited(
        [
          disputeAuditEntry(
            user,
            "dispute.confirmVerdict",
            { type: "user", id: assignment.workerId },
            params.assignmentId,
          ),
        ],
        () =>
          commands.confirmDisputeVerdict(
            params.assignmentId,
            expectedSubmittedAt,
          ),
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "DisputeSelfConfirmationError") {
        throw data(null, { status: 403 });
      }
      if (errorName === "DisputeStateError") {
        // 409 后不自动刷新（#2408 上人已拍板选 A）：保留旧页面和冲突
        // 提示，让财务先看清自己刚才对哪份裁决操作，再刷新处理新提交；
        // 与提交裁决的 409 处理一致（同样返回 conflict，不刷新）。
        return data(
          { error: "conflict" } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      throw error;
    }
    // PRG：重定向回本页，loader 重跑后裁决区块显示「已结案」与确认人。
    return redirect(`/operator/disputes/${params.assignmentId}`);
  }
  // 驳回待确认裁决（#2397）：不动钱，把 Dispute 打回未裁决，运营可以
  // 重新提交；被驳回的提交与驳回动作留痕（只存不显示，#433 的决定），
  // 驳回原因必填、随留痕与审计一起记（#3814）。
  // 错误映射照 confirm：命令层先 denyIfNotFinance（403 原样抛出）；
  // 驳回人是提交人本人时 core 抛 DisputeSelfConfirmationError → throw
  // 403；没有 Dispute、没提交过资金类裁决（含只下过 Rework）、已确认
  // 或已被别人驳回时 core 抛 DisputeStateError → 409。
  if (kind === "rejectVerdict") {
    // 带回页面读到的提交时刻（#2407，写法同 confirm）：页面打开后裁决
    // 被驳回并重新提交时，旧页面驳回不了自己没看到过的新裁决（core
    // 比对提交时刻，DisputeStateError → 409）。缺失、重复键、非字符串
    // 或解析不出时刻在进 core 之前 400，没有任何副作用。
    const submittedAt = form.getAll("submittedAt");
    const rawSubmittedAt =
      submittedAt.length === 1 && typeof submittedAt[0] === "string"
        ? submittedAt[0]
        : undefined;
    const expectedSubmittedAt =
      rawSubmittedAt === undefined ? undefined : new Date(rawSubmittedAt);
    if (
      expectedSubmittedAt === undefined ||
      Number.isNaN(expectedSubmittedAt.getTime())
    ) {
      return data(
        { error: "invalidSubmittedAt" } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    // 驳回原因必填（#3814）：在查单和 runAudited 之前校验完，不合法时
    // 400 字段错误并回显 intent，页面把提示放到财务确认卡片上。原因
    // 缺失、重复键、File 值都按 required 拒——core 把不带原因当作「不带
    // 原因的驳回」放行，必填只在这里成立。
    const reason = parseVerdictRejectionReasonField(
      singleString(form, "reason"),
    );
    if ("error" in reason) {
      return data(
        {
          error: reason.error,
          echo: { intent: kind, workerPercent: "", badFaithChecked: false },
        } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    // 审计（#3238）：数据主体是该单 Worker，写法同 confirm 分支；reason
    // 是财务填的驳回原因（#3814）。
    const assignment = await assignmentOrNotFound(params.assignmentId);
    try {
      await getServerAuditLog().runAudited(
        [
          disputeAuditEntry(
            user,
            "dispute.rejectVerdict",
            { type: "user", id: assignment.workerId },
            params.assignmentId,
            reason.text,
          ),
        ],
        () =>
          commands.rejectDisputeVerdict(
            params.assignmentId,
            expectedSubmittedAt,
            reason.text,
          ),
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "DisputeSelfConfirmationError") {
        throw data(null, { status: 403 });
      }
      if (errorName === "DisputeStateError") {
        // 409 后不自动刷新（#2408 上人已拍板选 A）：保留旧页面和冲突
        // 提示，让财务先看清自己刚才对哪份裁决操作，再刷新处理新提交；
        // 与提交裁决的 409 处理一致（同样返回 conflict，不刷新）。
        return data(
          { error: "conflict" } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      throw error;
    }
    // PRG：重定向回本页，loader 重跑后裁决回到未裁决、资金类裁决表单
    // 重新出现。
    return redirect(`/operator/disputes/${params.assignmentId}`);
  }
  // 要求 Rework（#1294）：不动钱，不读 workerPercent——在读百分比之前
  // 分流，避免把表单里残留的字段送进解析。每个 Dispute 只能一次，已下
  // 过（escalate 回 disputed 再提交）或 Assignment 不在 disputed 时由
  // core 抛 DisputeStateError → 409（门禁在命令层与 core，不靠隐藏表单）。
  if (kind === "rework") {
    // 审计（#3238）：数据主体是该单 Worker，写法同 confirm 分支。
    const assignment = await assignmentOrNotFound(params.assignmentId);
    try {
      await getServerAuditLog().runAudited(
        [
          disputeAuditEntry(
            user,
            "dispute.orderRework",
            { type: "user", id: assignment.workerId },
            params.assignmentId,
          ),
        ],
        () => commands.orderDisputeRework(params.assignmentId),
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "DisputeStateError") {
        return data(
          {
            error: "conflict",
            // Rework 没有勾选框：回填里固定未勾选。
            echo: { intent: kind, workerPercent: "", badFaithChecked: false },
          } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      throw error;
    }
    // PRG：重定向回本页，loader 重跑后 Assignment 已是 rejected、表单
    // 消失，裁决区块显示「已要求 Rework」。
    return redirect(`/operator/disputes/${params.assignmentId}`);
  }
  // 撤销标记（#1324 拆 3/3，GLOSSARY「Bad-faith Flag」）：general 与
  // finance 都能撤（不动钱，ADR 0006）。requesterId 由服务端从
  // Assignment 取（组织单是 orgId，ADR 0007），不从表单读；查不到回
  // 404。理由校验在路由层（与裁决理由同一组规则与文案键）、「当前是否
  // 标记中」由存储层在锁内判——不在标记状态（从未标记、已撤销过、
  // 并发撤销落败）抛 BadFaithFlagStateError → 409（都按 error.name
  // 判断，不用 instanceof：理由见下面提交裁决处的注释）。撤销是追加的
  // 审计事件，不删不改旧记录。
  if (kind === "revokeBadFaith") {
    const reason = parseBadFaithReasonField(
      singleString(form, "badFaithReason"),
    );
    if ("error" in reason) {
      // 撤销表单没有勾选框与裁决选项：echo 固定未勾选，intent 标明
      // 错误归撤销卡片（组件按 isRevokeFormResult 分流）。
      return data(
        {
          error: reason.error,
          echo: { intent: kind, workerPercent: "", badFaithChecked: false },
        } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    const assignment = await assignmentOrNotFound(params.assignmentId);
    // 数据主体按发单方实际类型（#3101 的 sandcastle:decided）：组织发布
    // 的 Job（publishedBy 有值，ADR 0007）里 assignment.requesterId 是
    // Organization id，写 organization；个人单写 user。Job 走命令门面
    // 读（路由不直接 repo.getJob，约定见 conventions.test.ts）；对
    // Operator 返回整个 Job，publishedBy 不在裁剪之列。缺了按个人单落
    // （Assignment 存在时 Job 不会缺，防御不 500）。
    const job = await commands.getJob(assignment.jobId);
    const subject: AuditSubject =
      job?.publishedBy === undefined
        ? { type: "user", id: assignment.requesterId }
        : { type: "organization", id: assignment.requesterId };
    try {
      await getServerAuditLog().runAudited(
        [
          disputeAuditEntry(
            user,
            "badFaithFlag.revoke",
            subject,
            params.assignmentId,
            reason.text,
          ),
        ],
        () => commands.revokeBadFaithFlag(assignment.requesterId, reason.text),
      );
    } catch (error) {
      const errorName = error instanceof Error ? error.name : undefined;
      if (errorName === "BadFaithFlagStateError") {
        return data(
          { error: "revokeConflict" } satisfies VerdictFormResult,
          { status: 409 },
        );
      }
      // DisputeVerdictError 是 core 对理由的兜底（路由层已挡同样的规则，
      // 正常走不到），回落笼统的理由错误提示，不 500。
      if (errorName === "DisputeVerdictError") {
        return data(
          {
            error: "badFaithReasonInvalid",
            echo: { intent: kind, workerPercent: "", badFaithChecked: false },
          } satisfies VerdictFormResult,
          { status: 400 },
        );
      }
      throw error;
    }
    // PRG：重定向回本页带成功提示参数（多实例约束下成功提示只能走
    // URL，写法同 worker.me.auto-grab 的 ?saved=1；组件见 Bad-faith 卡片）。
    return redirect(
      `/operator/disputes/${params.assignmentId}?badFaithRevoked=1`,
    );
  }
  // 拆分才读百分比：先在路由层解析成 bps（格式 + 范围，任何失败 400 且
  // 不进 core、不写库）；其余两种裁决不读这个字段，core 侧也忽略它。
  const workerPercent = singleString(form, "workerPercent") ?? "";
  // 「恶意发起」勾选框（#1323）：勾选时键恰好一个固定值 "on"；重复键、
  // File、其他值一律按未勾选处理——裁决照常提交、不写 flag（理由框有
  // 内容也一样）。checkbox 未勾选时浏览器不带这个键。rework / confirm
  // 分支在上面已经 return，不带 flag（core 只接资金类裁决的标记）。
  const badFaithValues = form.getAll("badFaith");
  const badFaithChecked =
    badFaithValues.length === 1 && badFaithValues[0] === "on";
  let workerBps: number | undefined;
  if (kind === "split") {
    const parsed = parseWorkerPercent(workerPercent);
    if (parsed === null) {
      return data(
        {
          error: "invalid_percent",
          echo: { intent: kind, workerPercent, badFaithChecked },
        } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    workerBps = parsed;
  }
  // 勾选了才读理由：先在路由层清洗（parseBadFaithReasonField，单行文本
  // 的 parseStrictText），只有空白 / 超长 / 含控制字符（含 TAB / LF /
  // CR）在这里按错误码 400 回显对应的字段错误，不进 core、不写任何
  // 东西。非字符串（键缺失、重复键或 File）按 required 处理。
  let badFaithReason: string | undefined;
  if (badFaithChecked) {
    const parsed = parseBadFaithReasonField(
      singleString(form, "badFaithReason"),
    );
    if ("error" in parsed) {
      return data(
        {
          error: parsed.error,
          echo: { intent: kind, workerPercent, badFaithChecked: true },
        } satisfies VerdictFormResult,
        { status: 400 },
      );
    }
    badFaithReason = parsed.text;
  }
  // 审计（#3238）：数据主体是该单 Worker；带 badFaith 勾选时 core 在
  // 同一步里打 Flag，审计仍只写 submitVerdict 一条（不新增动作码）。
  const assignment = await assignmentOrNotFound(params.assignmentId);
  try {
    await getServerAuditLog().runAudited(
      [
        disputeAuditEntry(
          user,
          "dispute.submitVerdict",
          { type: "user", id: assignment.workerId },
          params.assignmentId,
        ),
      ],
      () =>
        commands.submitDisputeVerdict(params.assignmentId, {
          kind,
          workerBps,
          // 勾选才带标记：core 在同一步里写裁决与 flag 事件，理由再校验一次
          //（同一上限；路由层的 parseStrictText 已先挡一遍），不合法时不写
          // 任何东西。
          ...(badFaithReason === undefined
            ? {}
            : { badFaith: { reason: badFaithReason } }),
        }),
    );
  } catch (error) {
    // 映射按 error.name 判断、不用 instanceof：测试 resetModules 后 class
    // 不是同一个（写法同 requester.jobs.$jobId）。DisputeVerdictError 是
    // core 的兜底校验（#2175 起理由的错误路由层已全部挡住，带勾选时这
    // 条走不到，只作防御）→ 400，仍按理由的笼统错误回显；状态不符 /
    // 已提交过（终局）或并发落败 → 409，不回显 core 的英文 message。
    const errorName = error instanceof Error ? error.name : undefined;
    if (errorName === "DisputeVerdictError") {
      const result: VerdictFormResult = badFaithChecked
        ? {
            error: "badFaithReasonInvalid",
            echo: { intent: kind, workerPercent, badFaithChecked: true },
          }
        : { error: "invalid_percent" };
      return data(result, { status: 400 });
    }
    if (errorName === "DisputeStateError") {
      return data(
        {
          error: "conflict",
          echo: { intent: kind, workerPercent, badFaithChecked },
        } satisfies VerdictFormResult,
        { status: 409 },
      );
    }
    throw error;
  }
  // PRG：重定向回本页，loader 重跑后表单消失、裁决区块显示待财务确认。
  return redirect(`/operator/disputes/${params.assignmentId}`);
}

/** bps → 百分比文案（ASCII，最多两位小数）：3000 → "30%"、1234 → "12.34%"。 */
function bpsToPercent(bps: number): string {
  return `${bps / 100}%`;
}

/**
 * 裁决内容的文案（#1293）：三种资金类裁决；"split" 附 Worker 份额。
 * "rework" 代码从不写入（类型与 DB 约束允许），回落到「已要求
 * Rework」的状态文案，不崩。
 */
function verdictLabel(
  lang: Lang,
  kind: DisputeVerdictKind,
  workerBps: number | null,
): string {
  if (kind === "payWorker" || kind === "refundRequester") {
    return t(lang, `operator.disputeEvidence.form.kind.${kind}`);
  }
  if (kind === "split") {
    const label = t(lang, "operator.disputeEvidence.form.kind.split");
    if (workerBps === null) {
      return label;
    }
    return `${label} · ${t(lang, "operator.disputeEvidence.ruling.workerShare")} ${bpsToPercent(workerBps)}`;
  }
  return t(lang, "operator.disputeEvidence.ruling.status.reworkOrdered");
}

/** 「恶意发起」理由的字段错误文案：三个错误码经共用的
 * badFaithReasonErrorKey 取文案（撤销表单同一组键）；badFaithReasonInvalid
 * 只留给 core 兜底的走不到路径，不写嵌套三元。 */
function badFaithReasonError(
  lang: Lang,
  error: VerdictFormError | undefined,
): string | undefined {
  switch (error) {
    case "required":
    case "invalidCharacters":
    case "tooLong":
      return t(lang, badFaithReasonErrorKey(error));
    case "badFaithReasonInvalid":
      return t(
        lang,
        "operator.disputeEvidence.form.error.badFaithReasonInvalid",
      );
    default:
      return undefined;
  }
}

/** 驳回原因的字段错误码（#3814）：只认 echo.intent 标明来自驳回表单的
 *  三个字段错误码。同样的错误码也可能来自裁决表单的理由框（不带 echo）
 *  或撤销表单（echo.intent=revokeBadFaith），各归各的卡片；文案经
 *  verdictRejectionReasonErrorKey 取，提示放裁决卡片层。 */
function rejectReasonErrorCode(
  result: VerdictFormResult | undefined,
): TextErrorCode | undefined {
  if (result?.echo?.intent !== "rejectVerdict") {
    return undefined;
  }
  switch (result.error) {
    case "required":
    case "invalidCharacters":
    case "tooLong":
      return result.error;
    default:
      return undefined;
  }
}

/**
 * No-show 误判裁定表单（#2694，GLOSSARY「No-show」）：kind = noShow 的
 * 记录只有「误判成立 / 误判不成立」两个选项，提交走 resolveNoShowAppeal、
 * 一步结案——没有资金拆分、理由框与财务确认步骤。出现条件由 loader
 * 下发（canResolveNoShow，未裁定才出现）；真正的门禁是 action 与 core
 * 的状态检查，不靠隐藏表单。409 冲突提示在裁决卡片层共用；400 的
 * invalid_kind（表单外的畸形 intent）在这里报。
 */
function NoShowVerdictForm({
  lang,
  result,
}: {
  lang: Lang;
  result: VerdictFormResult | undefined;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state !== "idle";
  return (
    <Form
      method="post"
      className="mt-3 flex flex-col gap-3 border-t border-border pt-3"
    >
      {result?.error === "invalid_kind" && (
        <Alert tone="destructive">
          {t(lang, "operator.disputeEvidence.form.error.invalid_kind")}
        </Alert>
      )}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1.5 text-sm font-medium">
          {t(lang, "operator.disputeEvidence.noShow.form.kindLabel")}
        </legend>
        {NO_SHOW_KINDS.map((value) => (
          <label
            key={value}
            className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground"
          >
            <input
              type="radio"
              name="intent"
              value={value}
              required
              disabled={submitting}
              className="size-4 accent-primary"
            />
            <span>
              {t(lang, `operator.disputeEvidence.noShow.kind.${value}`)}
            </span>
          </label>
        ))}
      </fieldset>
      <div>
        <Button
          type="submit"
          loading={submitting}
          loadingLabel={t(lang, "operator.disputeEvidence.noShow.form.saving")}
        >
          {t(lang, "operator.disputeEvidence.noShow.form.submit")}
        </Button>
      </div>
    </Form>
  );
}

/**
 * 裁决表单（#1293 资金类；#1294 加要求 Rework；#1323 加「恶意发起」
 * 勾选框与理由框）：资金类三个选项，选「按比例拆分」时输入 Worker
 * 份额并按输入实时预览两边金额（与确认时落账本同一条拆法，见
 * dispute-verdict-form.ts）；canOrderRework 为真时多一个「要求
 * Rework」选项。出现条件由 loader 判定并在下发前算好；真正的门禁是
 * action 与 core 的状态检查，不靠隐藏表单。400 / 409 后经 actionData
 * 回填用户输入（写法同 jobs/new）。actionData 由页面组件解析后传入
 *（#1295）：409 冲突提示在裁决卡片层——提交裁决与财务确认共用，结案
 * 后没有本表单也要看得到——这里只留 invalid_kind 与理由错误。
 */
function VerdictForm({
  lang,
  splitBase,
  canOrderRework,
  result,
}: {
  lang: Lang;
  splitBase: number;
  canOrderRework: boolean;
  result: VerdictFormResult | undefined;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state !== "idle";
  // 400 / 409 后回填：保留用户选的裁决与输入的百分比（键外的 echo 回落
  // 到未选择，不给攻击者注入的字符串当值）。
  const echoKind =
    result?.echo !== undefined &&
    (FORM_KINDS as readonly string[]).includes(result.echo.intent)
      ? (result.echo.intent as (typeof FORM_KINDS)[number])
      : null;
  const [kind, setKind] = useState<(typeof FORM_KINDS)[number] | null>(
    echoKind,
  );
  const [workerPercent, setWorkerPercent] = useState(
    result?.echo?.workerPercent ?? "",
  );
  // 「恶意发起」勾选框（#1323）：报错回填后勾选状态不丢。理由文本不回填
  //（留在服务器侧的只有不合法输入，让操作员重新输入）。
  const [badFaith, setBadFaith] = useState(
    result?.echo?.badFaithChecked === true,
  );
  const [badFaithReason, setBadFaithReason] = useState("");
  // 勾选框只在选了资金类裁决时出现：flag 只随资金类裁决写（core 不接
  // rework 的标记），选 Rework 时连同理由框一起隐藏，避免勾了又被静默
  // 丢掉。
  const moneyKindSelected =
    kind !== null && (MONEY_KINDS as readonly string[]).includes(kind);
  // 只在输入能解析成合法 bps 时预览；解析失败保持安静，等提交时由
  // action 给出同一套文案的错误（预览不重复报错）。
  const previewBps = parseWorkerPercent(workerPercent);
  const preview = previewBps === null ? null : splitPreview(splitBase, previewBps);
  const percentError =
    result?.error === "invalid_percent"
      ? t(lang, "operator.disputeEvidence.form.error.invalid_percent")
      : undefined;

  return (
    <Form
      method="post"
      className="mt-3 flex flex-col gap-3 border-t border-border pt-3"
    >
      {result?.error === "invalid_kind" && (
        <Alert tone="destructive">
          {t(lang, "operator.disputeEvidence.form.error.invalid_kind")}
        </Alert>
      )}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1.5 text-sm font-medium">
          {t(lang, "operator.disputeEvidence.form.kindLabel")}
        </legend>
        {/* Rework 只在没下过时出现（#1294）：每个 Dispute 只能下一次，
            escalate 回 disputed 后只剩资金类选项。 */}
        {(canOrderRework ? FORM_KINDS : MONEY_KINDS).map((value) => (
          <label
            key={value}
            className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground"
          >
            <input
              type="radio"
              name="intent"
              value={value}
              checked={kind === value}
              onChange={() => setKind(value)}
              required
              disabled={submitting}
              className="size-4 accent-primary"
            />
            <span>
              {t(lang, `operator.disputeEvidence.form.kind.${value}`)}
            </span>
          </label>
        ))}
      </fieldset>
      {kind === "split" && (
        <div className="flex flex-col gap-2">
          <Field
            label={t(lang, "operator.disputeEvidence.form.workerPercent")}
            help={t(lang, "operator.disputeEvidence.form.workerPercentHelp")}
            error={percentError}
            disabled={submitting}
          >
            {(control) => (
              <Input
                {...control}
                name="workerPercent"
                inputMode="decimal"
                autoComplete="off"
                maxLength={8}
                value={workerPercent}
                onChange={(event) => setWorkerPercent(event.target.value)}
                required
              />
            )}
          </Field>
          {preview !== null && (
            <SettlementRows
              lang={lang}
              baseCents={splitBase}
              settlement={preview}
            />
          )}
        </div>
      )}
      {moneyKindSelected && (
        <div className="flex flex-col gap-2">
          <label className="flex min-h-11 items-center gap-2 rounded-control border border-input bg-card px-3 text-sm text-foreground">
            <input
              type="checkbox"
              name="badFaith"
              value="on"
              checked={badFaith}
              onChange={(event) => setBadFaith(event.target.checked)}
              disabled={submitting}
              className="size-4 accent-primary"
            />
            <span>
              {t(lang, "operator.disputeEvidence.form.badFaith.label")}
            </span>
          </label>
          <p className="text-[13px] text-muted-foreground">
            {t(lang, "operator.disputeEvidence.form.badFaith.help")}
          </p>
          {badFaith && (
            // 不加 required：理由为空时让 action 回 400 的表单级报错
            //（勾选状态与裁决选项一并回填），不用浏览器原生提示拦下。
            <Field
              label={t(lang, "operator.disputeEvidence.form.badFaith.reason")}
              help={t(
                lang,
                "operator.disputeEvidence.form.badFaith.reasonHelp",
              )}
              error={badFaithReasonError(lang, result?.error)}
              disabled={submitting}
            >
              {(control) => (
                // 单行 Input（#2175）：理由是单行文本，路由层的
                // parseStrictText 拒 TAB / LF / CR，textarea 会引着用户
                // 填进换行再被打回。
                <Input
                  {...control}
                  name="badFaithReason"
                  maxLength={MAX_REJECTION_REASON_LENGTH}
                  autoComplete="off"
                  value={badFaithReason}
                  onChange={(event) => setBadFaithReason(event.target.value)}
                />
              )}
            </Field>
          )}
        </div>
      )}
      <div>
        <Button
          type="submit"
          loading={submitting}
          loadingLabel={t(lang, "operator.disputeEvidence.form.saving")}
        >
          {t(lang, "operator.disputeEvidence.form.submit")}
        </Button>
      </div>
    </Form>
  );
}

/**
 * 撤销表单（#1324 拆 3/3，GLOSSARY「Bad-faith Flag」）：被标记时出现在
 * Bad-faith 卡片里，单行理由（#2175 同一规则：parseStrictText 拒制表符
 * 与换行，超长拒，Input 不加 required——理由为空让 action 回 400 的表
 * 单级报错）。理由不回填：不合法输入不留服务端，同裁决理由框。字段错
 * 误与冲突提示都归这张卡片（见页面的错误分流）。
 */
function RevokeBadFaithForm({
  lang,
  result,
}: {
  lang: Lang;
  result: VerdictFormResult | undefined;
}) {
  const navigation = useNavigation();
  const submitting = navigation.state !== "idle";
  return (
    <Form method="post" className="flex flex-col gap-2">
      <input type="hidden" name="intent" value="revokeBadFaith" />
      <p className="text-sm font-medium text-foreground">
        {t(lang, "operator.disputeEvidence.badFaith.revoke.title")}
      </p>
      <Field
        label={t(lang, "operator.disputeEvidence.badFaith.revoke.reason")}
        help={t(lang, "operator.disputeEvidence.form.badFaith.reasonHelp")}
        error={badFaithReasonError(lang, result?.error)}
        disabled={submitting}
      >
        {(control) => (
          <Input
            {...control}
            name="badFaithReason"
            maxLength={MAX_REJECTION_REASON_LENGTH}
            autoComplete="off"
          />
        )}
      </Field>
      <div>
        <Button
          type="submit"
          loading={submitting}
          loadingLabel={t(
            lang,
            "operator.disputeEvidence.badFaith.revoke.saving",
          )}
        >
          {t(lang, "operator.disputeEvidence.badFaith.revoke.submit")}
        </Button>
      </div>
    </Form>
  );
}

/**
 * 资金去向行（<dl>）：拆分预览（带基数行）与财务确认入口 / 弹窗（#1295，
 * 基数就是裁决本身、只列去向两行）共用，金额按阅读者语言格式化。
 */
function SettlementRows({
  lang,
  baseCents,
  settlement,
}: {
  lang: Lang;
  baseCents?: number;
  settlement: { workerCents: number; requesterCents: number };
}) {
  return (
    <dl className="flex flex-col gap-1 rounded-control bg-muted p-3 text-sm">
      {baseCents !== undefined && (
        <div className="flex gap-3">
          <dt className="shrink-0 text-muted-foreground">
            {t(lang, "operator.disputeEvidence.form.preview.base")}
          </dt>
          <dd className="tabular-nums">{formatNzd(baseCents, lang)}</dd>
        </div>
      )}
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.disputeEvidence.form.preview.worker")}
        </dt>
        <dd className="tabular-nums">
          {formatNzd(settlement.workerCents, lang)}
        </dd>
      </div>
      <div className="flex gap-3">
        <dt className="shrink-0 text-muted-foreground">
          {t(lang, "operator.disputeEvidence.form.preview.requester")}
        </dt>
        <dd className="tabular-nums">
          {formatNzd(settlement.requesterCents, lang)}
        </dd>
      </div>
    </dl>
  );
}

/**
 * 财务确认入口（#1295）：只在「待财务确认 + finance」且算得出金额时由
 * 页面组件渲染。确认即写账本、结案，是改动资金的操作——按
 * pages/operator.md「通用」先过确认弹窗，写明工单、裁决内容与两行金额
 *（与落账本的 disputeSettlementEntries 同一条算法，见
 * dispute-verdict-form.ts 的 rulingSettlement），弹窗里点「确认结案」才
 * 提交 intent=confirm，并带回页面读到的提交时刻（#2397：读之后被驳回
 * 并重新提交的旧页面确认不了，core 判 409）。门禁不在这里：非财务直接
 * POST 由命令层 403。四眼原则（#1512，#1609）：selfSubmitted（裁决是
 * 本人提交的）时入口禁用、按钮旁写明要由另一位财务确认，也不渲染确认
 * 弹窗（禁用的入口打不开它）。提交人绕过页面直接 POST 同样被拒：core
 * 抛 DisputeSelfConfirmationError，action 映射成 403。「驳回」（#2397）
 * 与确认并排：不动钱（不打确认弹窗），把裁决打回未裁决由运营重新提交；
 * 同受四眼原则约束，selfSubmitted 时一并禁用。两个按钮各认各的提交：
 * loading 只点亮发起本次导航的那个 intent（navigation.formData 带
 * intent），不沾另一个的提交中状态。驳回原因必填（#3814）：输入框与
 * 计数只在驳回入口可用时出现（提交人驳回不了，不给填了也提交不了的输入
 * 框）；原因为空或超限时「驳回裁决」禁用，规则同服务端一份
 *（verdict-rejection-reason.ts）。不设原生 maxLength：浏览器会把超长输入
 * 静默截断（#3643）。原因照输入原样提交、由服务端 trim；校验没过时
 * action 回 400，组件不卸载，已填的原因不丢，提示在裁决卡片层。
 */
function ConfirmRuling({
  lang,
  title,
  verdictKind,
  workerBps,
  settlement,
  selfSubmitted,
  submittedAtIso,
}: {
  lang: Lang;
  title: string;
  verdictKind: DisputeVerdictKind;
  workerBps: number | null;
  settlement: { workerCents: number; requesterCents: number };
  selfSubmitted: boolean;
  submittedAtIso: string | null;
}) {
  const [open, setOpen] = useState(false);
  // 驳回原因是受控输入（#3814）：计数与按钮禁用都按 trim 后的长度。
  const [reason, setReason] = useState("");
  const navigation = useNavigation();
  const submit = useSubmit();
  const submittingIntent =
    navigation.state !== "idle" && navigation.formData instanceof FormData
      ? navigation.formData.get("intent")
      : null;
  // 双击防重（#3643）：React Router 把导航状态更新包在 startTransition
  // 里，双击的第二次点击可能赶在按钮变 disabled 的重渲染之前进来，
  // disabled 挡不住。ref 在事件里同步置位，第二次点击直接返回；导航回
  // 到 idle（成功或失败）后复位。浏览器端状态，不违反多实例约定；
  // 服务端 409 兜底保留。
  const submittedRef = useRef(false);
  useEffect(() => {
    if (navigation.state === "idle") {
      submittedRef.current = false;
    }
  }, [navigation.state]);
  const gate = verdictRejectionReasonGate(reason);
  const maxReasonLength = String(MAX_REJECTION_REASON_LENGTH);
  // 计数跟在帮助文字后面，同一段帮助文字（aria-describedby 一并带上）。
  const reasonHelp = `${t(lang, "operator.disputeEvidence.confirm.rejectReasonHelp")} ${fillTemplate(
    t(lang, "operator.disputeEvidence.confirm.rejectReasonCount"),
    { count: String(gate.count), max: maxReasonLength },
  )}`;
  const tooLongHint =
    gate.blockedBy === "tooLong"
      ? fillTemplate(
          t(lang, "operator.disputeEvidence.confirm.rejectReasonTooLongHint"),
          { max: maxReasonLength },
        )
      : undefined;

  function handleReject() {
    if (submittedRef.current || gate.blockedBy !== undefined) {
      return;
    }
    submittedRef.current = true;
    // action 要显式给 "."（提交到本路由）：原因同 operator.payouts
    //（不指定 action 时解析不出目标，POST 发不出去）。
    submit(
      // submittedAt 同确认表单（#2407）：页面读到的那次提交；null
      //（不该发生）给空串，由 action 判 400。
      { intent: "rejectVerdict", submittedAt: submittedAtIso ?? "", reason },
      { method: "post", action: "." },
    );
  }
  return (
    <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
      <SettlementRows lang={lang} settlement={settlement} />
      <p className="text-xs text-muted-foreground">
        {t(lang, "operator.disputeEvidence.confirm.hint")}
      </p>
      <div className="flex flex-col items-start gap-2">
        <Button
          type="button"
          disabled={selfSubmitted}
          onClick={() => setOpen(true)}
          loading={submittingIntent === "confirm"}
          loadingLabel={t(lang, "operator.disputeEvidence.confirm.saving")}
        >
          {t(lang, "operator.disputeEvidence.confirm.submit")}
        </Button>
        {/* 驳回带页面所见的 submittedAtIso（#2407）：读之后被驳回并重
            新提交 → 409。原因必填（#3814）：为空或超限时禁用。 */}
        <Button
          type="button"
          variant="secondary"
          disabled={selfSubmitted || gate.blockedBy !== undefined}
          onClick={handleReject}
          loading={submittingIntent === "rejectVerdict"}
          loadingLabel={t(lang, "operator.disputeEvidence.confirm.rejecting")}
        >
          {t(lang, "operator.disputeEvidence.confirm.reject")}
        </Button>
        {selfSubmitted && (
          <p className="text-xs text-muted-foreground">
            {t(lang, "operator.disputeEvidence.confirm.selfSubmitted")}
          </p>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        {t(lang, "operator.disputeEvidence.confirm.rejectHint")}
      </p>
      {!selfSubmitted && (
        // textarea 会让用户想按回车：帮助文字先写明只能写一行，换行由
        // 服务端拒（400，提示在裁决卡片层）。
        <Field
          label={t(lang, "operator.disputeEvidence.confirm.rejectReason")}
          help={reasonHelp}
          error={tooLongHint}
        >
          {(control) => (
            <Textarea
              {...control}
              name="reason"
              autoComplete="off"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          )}
        </Field>
      )}
      {!selfSubmitted && (
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={t(lang, "operator.disputeEvidence.confirm.title")}
          confirmLabel={t(lang, "operator.disputeEvidence.confirm.button")}
          cancelLabel={t(lang, "common.ui.cancel")}
          onConfirm={() =>
            // action 要显式给 "."（提交到本路由）：原因同 operator.payouts
            //（不指定 action 时解析不出目标，POST 发不出去）。submittedAt
            // 正常渲染态必有值；null（不该发生）给空串，由 action 判 400。
            submit(
              { intent: "confirm", submittedAt: submittedAtIso ?? "" },
              { method: "post", action: "." },
            )
          }
        >
          <p>
            {t(lang, "operator.disputeEvidence.confirm.object")}
            <span className="font-semibold text-foreground">{title}</span>
          </p>
          <p>
            {t(lang, "operator.disputeEvidence.confirm.verdict")}
            <span className="font-semibold text-foreground">
              {verdictLabel(lang, verdictKind, workerBps)}
            </span>
          </p>
          <SettlementRows lang={lang} settlement={settlement} />
        </ConfirmDialog>
      )}
    </div>
  );
}

/** 用户内容（说明 / 理由 / 聊天正文）段落：显示原文，保留换行。 */
function UserText({ text }: { text: string }) {
  return <p className="whitespace-pre-line text-sm">{text}</p>;
}

/**
 * 照片网格缩略图（#1297）：src 已是 /photos/<ref>（原图，路由只有原图，
 * 缩略图靠 CSS 缩小）；alt 用区块标题（同 Worker 详情页）。每张缩略图是
 * 指向原图的普通 <a>，新标签页打开，看完不丢本页滚动位置。不能用
 * <Link>：/photos/ 不是页面路由，会被当成客户端导航去取 .data。
 */
function PhotoList({ photos, alt }: { photos: PhotoView[]; alt: string }) {
  if (photos.length === 0) {
    return null;
  }
  return (
    <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-2">
      {photos.map((photo) => (
        <a
          key={photo.src}
          href={photo.src}
          target="_blank"
          rel="noopener noreferrer"
        >
          <img
            src={photo.src}
            alt={alt}
            className="aspect-square w-full object-cover rounded-control border border-border"
          />
        </a>
      ))}
    </div>
  );
}

/**
 * 一行定位的核对结果（#1902，ADR 0017）：有精确坐标显示精确距离，超过
 * 500 米（500 米整不算）加 Location Mismatch 标记（徽章样式照 Requester
 * 验收区，#1901）；没有精确坐标显示按 suburb 中心点的估算、不判定。
 * 坐标没了时上面那一行已经按口径显示了文字（「未提供定位」或已清理的
 * 档位文案，#3325 第 7 项），本行不渲染；连中心点都查不到（unknown）
 * 时没有可展示的距离，也不渲染。精确距离文字与 Worker 弹窗、Requester
 * 验收页共用 formatExactDistance（米数满 1 km 换算成一位小数的公里，
 * loader 已把米取整，#2847）。写法同 Requester 验收页的
 * AcceptanceDistanceRow（#1901），距离行不提对比点是什么。
 */
function CheckDistanceLine({
  lang,
  check,
}: {
  lang: Lang;
  check: LocationCheckView;
}) {
  if (check.kind === "exact") {
    const distance = formatExactDistance(check.meters, {
      meters: t(lang, "operator.disputeEvidence.location.exactMeters"),
      km: t(lang, "operator.disputeEvidence.location.exactKm"),
    });
    return (
      <p className="text-sm text-muted-foreground">
        {distance}
        {check.mismatch && (
          <span className="ml-2 rounded-control bg-warning-soft px-2 py-0.5 text-xs font-medium text-warning">
            {t(lang, "operator.disputeEvidence.location.mismatch")}
          </span>
        )}
      </p>
    );
  }
  if (check.kind === "estimate") {
    return (
      <p className="text-sm text-muted-foreground">
        {t(lang, "operator.disputeEvidence.location.estimate")
          .split("{km}")
          .join(String(check.km))}
      </p>
    );
  }
  return null;
}

/**
 * 定位区块的一行 <dt>/<dd>（#1523；#1902 加核对结果；#3325 第 7 项加
 * 已清理口径）：有定位显示坐标（4 位小数，与照片水印同格式）、核对距离
 * 与「在地图中打开」链接；定位已按保留期清理时显示距离档文案或
 * 「定位已按保留期清理」；Worker 从未提供定位才显示「未提供定位」。
 * 链接是普通 <a>、新标签页、noopener noreferrer：目的地是站外的
 * Google Maps，不能用 <Link>（会被当成站内导航）。拼不出链接时只显示
 * 坐标。点击区按 MASTER.md 做 44px 高，下边的负外边距抵掉多出来的高度
 *（写法同 Worker 详情页的地图链接）。
 */
function LocationRow({
  label,
  point,
  none,
  check,
  lang,
}: {
  label: string;
  point: LocationPoint | null;
  none: string;
  check: LocationCheckView;
  lang: Lang;
}) {
  // 坐标没了时的文案（#3325 第 7 项）：清理过的按距离档分开——有档位
  // 显示档位、unavailable 显示「定位已按保留期清理」；档位都没有
  //（未清理或这相本来就没定位）才是「未提供定位」。
  let purgedText: string | null = null;
  if (point === null) {
    if (check.kind === "purgedBand") {
      purgedText = t(lang, `common.location.band.${check.band}`);
    } else if (check.kind === "purged") {
      purgedText = t(lang, "common.location.purged");
    }
  }
  return (
    <div className="flex flex-col">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>
        {point === null ? (
          <p>{purgedText ?? none}</p>
        ) : (
          <>
            <p className="tabular-nums">
              {point.lat.toFixed(4)}, {point.lng.toFixed(4)}
            </p>
            <CheckDistanceLine lang={lang} check={check} />
            {point.mapUrl !== null && (
              <a
                href={point.mapUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-1 -mb-3 flex w-fit min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.disputeEvidence.location.openInMaps")}
              </a>
            )}
          </>
        )}
      </dd>
    </div>
  );
}

/** 裁决区块的一行 <dt>/<dd>：值已由调用方补好空位，时间列对齐用 tabular-nums。 */
function RulingDetail({
  label,
  value,
  time = false,
}: {
  label: string;
  value: string;
  time?: boolean;
}) {
  return (
    <div className="flex gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className={time ? "tabular-nums" : undefined}>{value}</dd>
    </div>
  );
}

export default function OperatorDisputeEvidencePage() {
  const {
    lang,
    assignmentId,
    title,
    status,
    workerAvatarSrc,
    workerName,
    ruling,
    badFaithRevoked,
    badFaithActive,
    badFaithEvents,
    // 裁决驳回留痕（#3670）：驳回记录卡片的数据，loader 已按发生顺序排好。
    verdictRejections,
    // 字段名与本模块导入的 canSubmitVerdict / canOrderRework 同名，改名
    // 避免遮蔽。
    canSubmitVerdict: canSubmitRuling,
    canOrderRework: canRework,
    // No-show 误判申诉（#2694）：kind = noShow 时裁决区块只出两个裁定
    // 选项，结案区按 noShowVerdict 显示裁定结果。
    disputeKind,
    noShowVerdict,
    canResolveNoShow,
    splitBase,
    isFinance,
    selfSubmitted,
    evidence,
    location,
    locationCheck,
    rejections,
    variations,
    dispute,
    chat,
  } = useLoaderData<typeof loader>();
  // 确认还没有的值显示「—」（裁决区块共用一个空位文案）。
  const empty = t(lang, "operator.disputeEvidence.ruling.empty");
  // actionData 在裁决卡片层解析一次（#1295）：409 冲突提示对提交裁决与
  // 财务确认共用，放这里只显示一遍——结案后没有提交表单，提示不能留在
  // 表单里。
  const result = verdictFormResultOf(useActionData<typeof action>());
  // 错误分流（#1324 拆 3/3）：撤销表单与裁决表单同页，字段错误与冲突
  // 提示各归各的卡片（isRevokeFormResult），不能让撤销的报错出现在裁决
  // 表单里、反之亦然。
  const rejectReasonError = rejectReasonErrorCode(result);
  const revokeResult =
    result !== undefined && isRevokeFormResult(result) ? result : undefined;
  // 驳回原因的字段错误（#3814）也只留在卡片层（rejectReasonErrorCode）：
  // 不进裁决表单——它的理由框用同一组错误码，会当成自己的错误来报。
  const verdictResult =
    result !== undefined &&
    !isRevokeFormResult(result) &&
    rejectReasonError === undefined
      ? result
      : undefined;
  // 财务确认入口展示的资金去向：待财务确认、有资金类裁决、拆分基数读得
  // 到且（拆分时）带比例才有值；算不出金额就不出确认入口。
  const settlement =
    ruling.status === "pendingFinance" &&
    ruling.verdictKind !== null &&
    splitBase !== null
      ? rulingSettlement(ruling.verdictKind, ruling.workerBps, splitBase)
      : undefined;
  const badgeStatus = disputeBadgeStatus(status, ruling.status === "resolved");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={title}
        description={t(lang, "operator.disputeEvidence.description")}
        actions={
          <Link
            to="/operator/disputes"
            className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
          >
            {t(lang, "operator.disputeEvidence.backToList")}
          </Link>
        }
      />
      {/* Assignment 当前状态：只读展示，帮助运营定位这单走到哪一步。结案后
          Assignment 仍是 disputed（#22 决定 2A），徽章看裁决记录的
          resolvedAt（ruling.status）换成共用的 disputeResolved（#2165）。 */}
      <div className="flex items-center gap-2">
        {/* 本单 Worker 头像（#2522）：有通过的核验才显示。 */}
        {workerAvatarSrc !== null && (
          <WorkerAvatar
            src={workerAvatarSrc}
            alt={fillTemplate(t(lang, "identity.avatar.alt"), {
              name: workerName,
            })}
          />
        )}
        <StatusBadge
          status={badgeStatus}
          label={t(lang, `common.status.${badgeStatus}`)}
        />
        <span className="text-xs text-muted-foreground">{assignmentId}</span>
      </div>

      {/* 裁决状态区块（#1212 只读区块；#1293 加裁决内容与表单；#1294
          区分 Rework 后终裁；#1350 加交终裁人与时间；#2398 区分提示的
          来源）：状态名；有裁决的三种状态带裁决内容与提交 / 确认留痕，
          还没有的值显示「—」。未裁决时记录里没有裁决留痕，不渲染这些行；
          「disputed + 下过 Rework」时两条提示按 escalatedAt 有无互斥——
          有留痕是 Requester 交终裁（「Rework 后终裁」提示），没留痕是
          返工超时退回（「返工期限已过」提示，含老数据）；资金裁决提交后
          待确认期间提示也不消失。交终裁的人与时间只在 escalate 写过
          留痕（#1349）时单独渲染，没留痕整块不出现。表单只在 disputed
          且未裁决且拆分基数可读时出现；待财务确认时 finance 另有确认入口
          （#1295），提交与确认的 409 冲突提示在这里只显示一遍。 */}
      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.ruling")}</CardTitle>
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-sm font-medium">
            {t(lang, `operator.disputeEvidence.ruling.status.${ruling.status}`)}
          </p>
          {escalatedAfterRework(status, ruling.reworkOrdered, ruling.escalatedAt) && (
            <p className="text-xs text-muted-foreground">
              {t(lang, "operator.disputeEvidence.ruling.reworkHint")}
            </p>
          )}
          {reworkExpiredToOperator(status, ruling.reworkOrdered, ruling.escalatedAt) && (
            <p className="text-xs text-muted-foreground">
              {t(lang, "operator.disputeEvidence.ruling.reworkExpiredHint")}
            </p>
          )}
          {/* 交终裁人与时间（#1350）：单独一个 <dl>——下面的 <dl> 只在
              status !== "none" 时出现，而 escalate 之后状态正是 none。 */}
          {ruling.escalatedAt !== null && (
            <dl className="flex flex-col gap-1 text-sm">
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.escalatedBy")}
                value={ruling.escalatedBy ?? empty}
              />
              <RulingDetail
                label={t(lang, "operator.disputeEvidence.ruling.escalatedAt")}
                value={ruling.escalatedAt}
                time
              />
            </dl>
          )}
          {ruling.status !== "none" &&
            (disputeKind === "noShow" ? (
              // No-show 申诉的结案区（#2694）：裁定标签读 noShowVerdict
              //（不读 verdictKind——noShow 记录不写它），只有裁定人 /
              // 裁定时间两行留痕；没有财务确认步骤，「确认人」「确认
              // 时间」两行不渲染（否则空结案会显示两个「—」）。
              <dl className="flex flex-col gap-1 text-sm">
                {noShowVerdict !== null && (
                  <RulingDetail
                    label={t(lang, "operator.disputeEvidence.ruling.verdict")}
                    value={t(
                      lang,
                      `operator.disputeEvidence.noShow.verdict.${noShowVerdict}`,
                    )}
                  />
                )}
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.submittedBy")}
                  value={ruling.submittedBy ?? empty}
                />
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.submittedAt")}
                  value={ruling.submittedAt ?? empty}
                  time
                />
              </dl>
            ) : (
              <dl className="flex flex-col gap-1 text-sm">
                {ruling.verdictKind !== null && (
                  <RulingDetail
                    label={t(lang, "operator.disputeEvidence.ruling.verdict")}
                    value={verdictLabel(lang, ruling.verdictKind, ruling.workerBps)}
                  />
                )}
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.submittedBy")}
                  value={ruling.submittedBy ?? empty}
                />
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.submittedAt")}
                  value={ruling.submittedAt ?? empty}
                  time
                />
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.confirmedBy")}
                  value={ruling.confirmedBy ?? empty}
                />
                <RulingDetail
                  label={t(lang, "operator.disputeEvidence.ruling.confirmedAt")}
                  value={ruling.confirmedAt ?? empty}
                  time
                />
              </dl>
            ))}
          {result?.error === "conflict" && (
            <Alert tone="warning">
              {t(lang, "operator.disputeEvidence.form.error.conflict")}
            </Alert>
          )}
          {result?.error === "invalidSubmittedAt" && (
            <Alert tone="warning">
              {t(lang, "operator.disputeEvidence.confirm.invalidSubmittedAt")}
            </Alert>
          )}
          {/* 驳回原因没过校验（#3814，400）：提示在卡片层，输入框照常在，
              已填的原因留在输入框里（组件未卸载）。 */}
          {rejectReasonError !== undefined && (
            <Alert tone="warning">
              {fillTemplate(
                t(lang, verdictRejectionReasonErrorKey(rejectReasonError)),
                { max: String(MAX_REJECTION_REASON_LENGTH) },
              )}
            </Alert>
          )}
          {canResolveNoShow && (
            <NoShowVerdictForm lang={lang} result={verdictResult} />
          )}
          {canSubmitRuling && splitBase !== null && (
            <VerdictForm
              lang={lang}
              splitBase={splitBase}
              canOrderRework={canRework}
              result={verdictResult}
            />
          )}
          {isFinance && settlement !== undefined && ruling.verdictKind !== null && (
            <ConfirmRuling
              lang={lang}
              title={title}
              verdictKind={ruling.verdictKind}
              workerBps={ruling.workerBps}
              settlement={settlement}
              selfSubmitted={selfSubmitted}
              submittedAtIso={ruling.submittedAtIso}
            />
          )}
        </div>
      </Card>

      {/* Bad-faith Flag 卡片（#2174，GLOSSARY「Bad-faith Flag」）：这单
          Requester（组织单就是 orgId）的当前状态与全部标记 / 撤销记录，
          理由是操作员写入的审计原文，只在本页出现。被标记时出撤销表单
         （#1324 拆 3/3，general 与 finance 都能撤）；没有记录时只出
          「未标记」状态与空态文案，不出表格（DataTable 不带空态行）。 */}
      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.badFaith")}</CardTitle>
        <div className="mt-2 flex flex-col gap-2">
          {/* self-start：不被 flex-col 默认的 stretch 拉成整行宽，保持和页首
              状态徽章一样的胶囊宽度（MASTER.md）；不给整个容器加 items-start，
              否则记录表也会缩到内容宽。 */}
          <div className="self-start">
            <StatusBadge
              status={badFaithActive ? "badFaithFlagged" : "badFaithClear"}
              label={t(
                lang,
                badFaithActive
                  ? "operator.disputeEvidence.badFaith.status.flagged"
                  : "operator.disputeEvidence.badFaith.status.clear",
              )}
            />
          </div>
          {/* 撤销成功的提示（#1324 拆 3/3）：PRG 后经 URL 参数带回
             （多实例约束下成功提示只能走 URL）。页面上还有别的表单提交
              400 时 actionData 在，成功提示让位给字段错误（写法同
              worker.me.auto-grab）。 */}
          {/* 仍处于标记状态时不出（代理验收）：手拼的 ?badFaithRevoked=1、
              或撤销后又被重新标记，都不能和「已标记」并排出现。 */}
          {badFaithRevoked && !badFaithActive && result === undefined && (
            <p role="status" className="text-sm text-muted-foreground">
              {t(lang, "operator.disputeEvidence.badFaith.revoke.success")}
            </p>
          )}
          {/* 冲突提示放卡片层（写法同裁决卡片的 conflict）：页面过期
              （已被别人撤销）时表单已不渲染，提示也得看得到。 */}
          {revokeResult?.error === "revokeConflict" && (
            <Alert tone="warning">
              {t(lang, "operator.disputeEvidence.form.error.revokeConflict")}
            </Alert>
          )}
          {badFaithEvents.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t(lang, "operator.disputeEvidence.badFaith.empty")}
            </p>
          ) : (
            <DataTable
              columns={badFaithColumns(lang)}
              rows={badFaithEvents}
              // 行 key 用事件内容拼（#2213）：不按库里的行号定位记录，
              // 表空时整块不渲染，也就没有走得到的空态。
              getRowKey={(event) =>
                `bf-${event.action}-${event.operator}-${event.at}-${event.reason}`
              }
            />
          )}
          {badFaithActive && (
            <RevokeBadFaithForm lang={lang} result={revokeResult} />
          )}
        </div>
      </Card>

      {/* 驳回记录卡片（#3670，DSP-012）：这单每次财务确认被驳回的留痕
          （#3667 loader 下发），按发生顺序排列，最后一列是驳回原因
          （#3815）；没有驳回时只出空态文案，不出表格（同 Bad-faith
          卡片的写法）。 */}
      <Card>
        <CardTitle>
          {t(lang, "operator.disputeEvidence.section.verdictRejections")}
        </CardTitle>
        {verdictRejections.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {t(lang, "operator.disputeEvidence.verdictRejections.empty")}
          </p>
        ) : (
          <div className="mt-2">
            <DataTable
              columns={verdictRejectionColumns(lang)}
              rows={verdictRejections}
              // 时间只精确到分钟：key 在内容上再拼 index，同一分钟内的
              // 两条驳回也不会撞（库里的 seq 不下发，见 loader 注释）。
              getRowKey={(rejection, index) =>
                `vr-${index}-${rejection.rejectedByName}-${rejection.rejectedAt}`
              }
            />
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.evidence")}</CardTitle>
        {evidence === null ? (
          <EmptyState
            title={t(lang, "operator.disputeEvidence.empty.evidence")}
          />
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            <PhotoList
              photos={evidence.photos}
              alt={t(lang, "operator.disputeEvidence.section.evidence")}
            />
            <UserText text={evidence.note} />
            <p className="text-xs text-muted-foreground tabular-nums">
              {evidence.submittedAt}
            </p>
          </div>
        )}
      </Card>

      {/* 定位区块（#1523，#40 决定 2；#1902 加核对结果；#3325 第 7 项
          加已清理口径）：Check-in 与完工时的设备定位。有定位显示坐标、
          核对距离与「在地图中打开」链接；已按保留期清理的显示距离档或
          「定位已按保留期清理」，Worker 从未提供定位的显示「未提供
          定位」。两行同在 <dl> 里，链接的可访问名相同，读屏软件靠同一
          组的标签区分。 */}
      <Card>
        <CardTitle>
          {t(lang, "operator.disputeEvidence.section.location")}
        </CardTitle>
        <dl className="mt-2 flex flex-col gap-4 text-sm">
          <LocationRow
            lang={lang}
            label={t(lang, "operator.disputeEvidence.location.checkIn")}
            point={location.checkIn}
            none={t(lang, "operator.disputeEvidence.location.none")}
            check={locationCheck.checkIn}
          />
          <LocationRow
            lang={lang}
            label={t(lang, "operator.disputeEvidence.location.completion")}
            point={location.completion}
            none={t(lang, "operator.disputeEvidence.location.none")}
            check={locationCheck.completion}
          />
        </dl>
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.rework")}</CardTitle>
        {rejections.length === 0 ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.rework")} />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {rejections.map((rejection, index) => (
              <li
                key={index}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <p className="text-xs text-muted-foreground tabular-nums">
                  {rejection.rejectedAt}
                </p>
                <div className="mt-1">
                  <UserText text={rejection.reason} />
                </div>
                <PhotoList
                  photos={rejection.photos}
                  alt={t(lang, "operator.disputeEvidence.section.rework")}
                />
                {/* 打回时那一版完工照片的快照（#321）：返工重交覆盖了
                    evidence，历史完工照片靠它保留；旧数据可能没有。 */}
                {rejection.evidencePhotos.length > 0 && (
                  <div className="mt-2">
                    <p className="text-xs text-muted-foreground">
                      {t(lang, "operator.disputeEvidence.rework.evidencePhotos")}
                    </p>
                    <PhotoList
                      photos={rejection.evidencePhotos}
                      alt={t(lang, "operator.disputeEvidence.rework.evidencePhotos")}
                    />
                  </div>
                )}
                {/* 列表按打回顺序（存储数组序），静态展示用序号作 key。 */}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle>
          {t(lang, "operator.disputeEvidence.section.variations")}
        </CardTitle>
        {variations.length === 0 ? (
          <EmptyState
            title={t(lang, "operator.disputeEvidence.empty.variations")}
          />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {variations.map((variation, index) => (
              <li
                key={index}
                className="border-t border-border pt-3 first:border-t-0 first:pt-0"
              >
                <div className="flex items-center justify-between gap-4">
                  <span className="whitespace-nowrap tabular-nums text-sm font-medium">
                    {variation.amount}
                  </span>
                  <TextLabel
                    label={t(
                      lang,
                      `operator.disputeEvidence.variationStatus.${variation.status}`,
                    )}
                  />
                </div>
                <div className="mt-1">
                  <UserText text={variation.note} />
                </div>
                <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                  {variation.proposedAt}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.dispute")}</CardTitle>
        {dispute === null ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.dispute")} />
        ) : (
          <div className="mt-2 flex flex-col gap-2">
            {/* 说明来自 Requester 第二次打回时填的原因（#2805，没有
                Dispute 记录）时先出标注，说明来源。 */}
            {dispute.source === "requesterRejection" && (
              <p className="text-xs text-muted-foreground">
                {t(
                  lang,
                  "operator.disputeEvidence.dispute.fromRequesterRejection",
                )}
              </p>
            )}
            <TranslatedText
              lang={lang}
              original={dispute.statement}
              translated={dispute.translatedStatement}
            />
            <PhotoList
              photos={dispute.photos}
              alt={t(lang, "operator.disputeEvidence.section.dispute")}
            />
          </div>
        )}
      </Card>

      <Card>
        <CardTitle>{t(lang, "operator.disputeEvidence.section.chat")}</CardTitle>
        {chat.length === 0 ? (
          <EmptyState title={t(lang, "operator.disputeEvidence.empty.chat")} />
        ) : (
          <ul className="mt-2 flex flex-col gap-4">
            {chat.map((message) => (
              <li key={message.id} className="flex flex-col items-start">
                <p className="text-xs text-muted-foreground">
                  {message.sender}
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  <span className="tabular-nums">{message.sentAt}</span>
                </p>
                <div className="mt-1 max-w-[80%] rounded-control bg-muted px-3 py-2 text-sm">
                  <TranslatedText
                    lang={lang}
                    original={message.body}
                    translated={message.translated}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
