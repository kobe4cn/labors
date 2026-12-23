// /operator/workers/:id（#2015，Ban 1c-3）：运营后台的 Worker Ban 历史详情
// 页：按 seq 升序列出该 Worker 的全部下 Ban / 解除事件（workerBanHistory
// 一次查回，查库次数不随历史条数增长）。普通运营与财务都放行（ADR 0006）；
// 布局 loader 虽然也调了 requireOperator，但两个 loader 并行执行，本页必须
// 自己挡。id 形状非法、不存在或不是 Worker 时 core 都抛 invalid_worker，
// 页面统一转 404，不区分「不存在」与「不是 Worker」。姓名按 displayName →
// 种子预置名 → id 的口径一次批量取（loadUserNames），动作、时间、到期日都
// 在服务端按语言拼好；不下发手机号（ADR 0013）。到期日的显示口径同列表页：
// 到期时刻是「最后有效日次日的 NZ 00:00」，显示 Operator 定的那一天要往前
// 退 1 毫秒再取日期。页头有返回列表的链接（#1940），写法照 Claim 详情页。
// 页头旁显示 Worker 头像（#2522，ADR 0021）：Operator 不受 Requester 的
// 7 天窗口限制，有通过的核验就显示。页头与 Ban 历史表之间有只读的身份
// 核验区块（#2649，15b/15；#2683 并入）：状态、证件类型、有效期、最近一次
// 审核时间（按界面语言格式化）、被驳回过时的最近一次驳回理由，以及证件照
// 是否已删除、证件照与自拍。法定姓名与证件号码不在本页显示（用户
// 2026-12-23 拍板，ADR 0021）：loader 不解密，也不下发明文与任何 *Enc
// 密文。五个核验查询各一次、并行，次数不随记录条数与有无「调查中」标记
// 变化；标记的显示与操作由下一张子票接上。
import { Link, data, useLoaderData } from "react-router";
import type { Route } from "./+types/operator.workers.$id";

import { commandsFor } from "../auth/commands";
import { requireOperator } from "../auth/session.server";
import {
  identityStatusFromLatest,
  type IdentityVerification,
  type LatestRejection,
} from "../core/identity-verification";
import { isWorkerBanError } from "../core/marketplace";
import {
  getServerIdentityVerificationStore,
  getServerMarketplace,
} from "../core/marketplace.server";
import type { WorkerBanEvent } from "../core/worker-ban-state";
import { getServerRepository } from "../db/repository.server";
import { t, type Lang } from "../i18n";
import { formatDateTime, localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { fillTemplate } from "../i18n/template";
import {
  WorkerIdentitySection,
  type WorkerIdentityDetailsView,
  type WorkerIdentityView,
} from "../operator/worker-identity-section";
import { loadUserNames } from "../operator/user-names";
import { workerAvatarSrc } from "../photos/avatar-src";
import { isValidPhotoRef } from "../photos/photo-ref";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { PageHeader } from "../ui/page-header";
import { WorkerAvatar } from "../ui/worker-avatar";

/** 历史一行：动作、操作人姓名、时间、理由、到期日已在服务端按语言拼好。 */
type HistoryRow = {
  actionLabel: string;
  operatorName: string;
  at: string;
  reason: string;
  expiresLabel: string;
};

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能看（ADR 0006）。
  const user = await requireOperator(request);
  // user 已在手，经 opts 传入：getLang 不再重复读一次用户。
  const lang = await getLang(request, { user });
  // core 对 id 形状非法、不存在、不是 Worker 都抛 invalid_worker：统一
  // 404（不暴露目标是否存在），写法照 operator.warranty-claims.$claimId。
  let events: WorkerBanEvent[];
  try {
    events = await commandsFor(user, getServerMarketplace()).workerBanHistory(
      params.id,
    );
  } catch (error) {
    if (isWorkerBanError(error) && error.code === "invalid_worker") {
      throw data(null, { status: 404 });
    }
    throw error;
  }
  // 身份核验区块（#2649 / #2683）：五个核验查询并行、各一次，次数不随
  // 记录条数与有无「调查中」标记变化。latestVerifiedFor 取最新一条通过的
  // 记录（#2648），「当前通过」的判定与 verifiedWorkerIds 同口径（最新一条
  // verified 的有效期 >= 今天）；latestRejectedFor 复用审核页的批量查询
  //（#2664），只传本 Worker 一个 id。
  const identityStore = getServerIdentityVerificationStore();
  const [latest, latestVerified, latestRejections, hold, undeletedIdPhotos] =
    await Promise.all([
      identityStore.latestFor(params.id),
      identityStore.latestVerifiedFor(params.id),
      identityStore.latestRejectedFor([params.id]),
      identityStore.retentionHoldFor(params.id),
      identityStore.undeletedIdPhotosFor(params.id),
    ]);
  const today = localDayKey(new Date());
  const summary = identityStatusFromLatest(
    latest,
    latestVerified !== undefined && latestVerified.expiresOn >= today,
  );
  // Worker 本人 + 各事件的操作人 + 标记的操作人（hold.by 并进同一批，
  // 不单独查），去重后一次批量取（查库次数不随行数与人数增长，#1396）；
  // 名字的回落口径集中在 loadUserNames。
  const nameOf = await loadUserNames(
    getServerRepository(),
    [
      params.id,
      ...events.map((event) => event.operatorId),
      ...(hold === null ? [] : [hold.by]),
    ],
    lang,
  );
  // 头像在 404 门之后查（id 已确认是 Worker）；没有通过的核验时为 null。
  const avatarSrc = await workerAvatarSrc(identityStore, params.id);
  const identity: WorkerIdentityView = {
    status: summary.status,
    pendingResubmission: summary.pendingResubmission === true,
    details:
      latest === undefined
        ? null
        : identityDetailsOf(
            lang,
            latest,
            latestVerified,
            latestRejections.get(params.id),
            undeletedIdPhotos,
          ),
    hold:
      hold === null
        ? null
        : {
            reason: hold.reason,
            operatorName: nameOf(hold.by),
            atLabel: formatDateTime(hold.at, lang),
          },
  };
  // 逐行下发拼好的展示串：行里没有手机号，也没有 User 对象。
  return {
    lang,
    workerName: nameOf(params.id),
    avatarSrc,
    rows: events.map((event) => historyRowOf(lang, event, nameOf)),
    identity,
  };
}

/**
 * 最新一条核验记录的详情（记录只追加），逐字段挑、不展开记录对象（记录上
 * 带 legalNameEnc / idNumberEnc，不能下发）：证件类型、有效期与照片取
 * 最新一条。最近一次审核时间取最新一条通过与最近一次驳回两者 reviewedAt
 * 中较晚的那个（审核过的记录只会是这两种）；只要被驳回过就带最近一次驳回
 * 理由，当前已通过或待审核时也带（#2683 定的口径）。证件照删除时刻在记录
 * 上（#2524 只写时间戳、不清 ref），undeletedIdPhotosFor 不含这条记录即
 * 已删；ref 形状不合格（如种子数据的占位 ref）按没有照片处理，不拼
 * /photos 链接。
 */
function identityDetailsOf(
  lang: Lang,
  latest: IdentityVerification,
  latestVerified: IdentityVerification | undefined,
  latestRejection: LatestRejection | undefined,
  undeletedIdPhotos: readonly { id: string; idPhotoRef: string }[],
): WorkerIdentityDetailsView {
  const idPhotoDeleted = !undeletedIdPhotos.some((photo) => photo.id === latest.id);
  const reviewedAt = laterOf(latestVerified?.reviewedAt, latestRejection?.reviewedAt);
  return {
    documentType: latest.documentType,
    expiresOn: latest.expiresOn,
    reviewedAtLabel: reviewedAt === undefined ? null : formatDateTime(reviewedAt, lang),
    rejectReason: latestRejection?.rejectReason ?? null,
    idPhotoDeleted,
    idPhotoSrc:
      !idPhotoDeleted && isValidPhotoRef(latest.idPhotoRef)
        ? `/photos/${latest.idPhotoRef}`
        : null,
    selfieSrc: isValidPhotoRef(latest.selfieRef)
      ? `/photos/${latest.selfieRef}`
      : null,
  };
}

/** 两个可选时刻中较晚的一个；都没有时为 undefined。 */
function laterOf(a: Date | undefined, b: Date | undefined): Date | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

function historyRowOf(
  lang: Lang,
  event: WorkerBanEvent,
  nameOf: (id: string) => string,
): HistoryRow {
  return {
    actionLabel:
      event.action === "ban"
        ? t(lang, "operator.workers.detail.action.ban")
        : t(lang, "operator.workers.detail.action.unban"),
    operatorName: nameOf(event.operatorId),
    at: formatDateTime(event.at, lang),
    reason: event.reason,
    // 到期日的显示口径同列表页 expiresLabelOf：不设到期（解除事件固定
    // 没有）显示「无到期日」；有值退 1 毫秒取 Operator 定的那一天。
    expiresLabel:
      event.expiresAt === null
        ? t(lang, "operator.workers.noExpiry")
        : localDayKey(new Date(event.expiresAt.getTime() - 1)),
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 / 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.workers.detail.metaTitle") },
  ];
}

export default function OperatorWorkerBanHistoryPage() {
  const { lang, workerName, avatarSrc, rows, identity } =
    useLoaderData<typeof loader>();
  // seq 是全平台共用序号，不下发；行 key 在组件里按位置生成。
  const keyedRows = rows.map((row, index) => ({ ...row, key: index }));
  const columns: DataTableColumn<(typeof keyedRows)[number]>[] = [
    {
      key: "action",
      header: t(lang, "operator.workers.detail.column.action"),
      render: (row) => row.actionLabel,
    },
    {
      key: "operator",
      header: t(lang, "operator.workers.detail.column.operator"),
      render: (row) => row.operatorName,
    },
    {
      key: "at",
      header: t(lang, "operator.workers.detail.column.at"),
      render: (row) => (
        <span className="whitespace-nowrap tabular-nums">{row.at}</span>
      ),
    },
    {
      key: "reason",
      header: t(lang, "operator.workers.detail.column.reason"),
      render: (row) => row.reason,
    },
    {
      key: "expires",
      header: t(lang, "operator.workers.detail.column.expires"),
      render: (row) => row.expiresLabel,
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-start gap-4">
        {avatarSrc !== null && (
          <WorkerAvatar
            src={avatarSrc}
            alt={fillTemplate(t(lang, "identity.avatar.alt"), {
              name: workerName,
            })}
          />
        )}
        <div className="min-w-0 flex-1">
          <PageHeader
            title={t(lang, "operator.workers.detail.title")}
            // Worker 名给运营对照（照 Claim 详情页把 Claim id 放在标题旁）。
            description={workerName}
            actions={
              <Link
                to="/operator/workers"
                className="inline-flex min-h-11 items-center font-medium text-primary hover:underline"
              >
                {t(lang, "operator.workers.detail.back")}
              </Link>
            }
          />
        </div>
      </div>
      {/* 只读身份核验区块（#2649）：在页头与 Ban 历史表之间。 */}
      <WorkerIdentitySection lang={lang} identity={identity} />
      <DataTable
        columns={columns}
        rows={keyedRows}
        getRowKey={(row) => String(row.key)}
        empty={t(lang, "operator.workers.detail.empty")}
      />
    </div>
  );
}
