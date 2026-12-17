// /worker/warranty-repairs/:claimId（#1593，质保 5a/6）：被另派的 Worker 打开
// 返修单并提交。财务 Operator 把返修申请另派给一名 Worker（#1546）后，这名
// Worker 在这里看到 Job 标题、所在城区、返修费、返修说明（按 Worker 的语言
// 翻译）；返修单还是 assigned 时可以提交（submitAssignedWarrantyRepair：
// 返修单变 submitted，等 Requester 确认；返修费在确认后才入账，提交不记账）。
// 门禁：只有返修单上的 Worker 能看、能提交——别的 Worker（含原 Worker）和
// Claim 不存在都是 404（不泄漏 Claim 是否存在）；Requester / Operator 403。
// 隐私（ADR 0009 / #40，#1596 / #1682 扩展见 ADR 0017「返修单被指派人」）：
// 门牌地址和送货类 Job 的送达地址只在返修单进行中（assigned / submitted）
// 下发给被指派的 Worker（返修要上门，「成交后给接单 Worker」扩展到返修单
// 的被指派人），结束后收回、只剩城区；地址已按保留期清除时只提示联系运营
// （送达地址一并不下发）。Job 查询放在归属校验之后，走仓库
// （commands.getJob 对本人无关的 Job 返回 undefined）。
// 提交表单带回页面看到的那张返修单 id，与当前最新一张不一致就 409：Worker
// 是按页面上的返修费提交的，不能替他提交没见过的返修单（取消后另派给同一
// 个人时会换一张，#1546 / #1586）。先例：抢单表单的 expectedPrice、财务取消
// 表单的 repairId。
// 列表入口是 /worker/assignments 的返修分组（#1594）。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/worker.warranty-repairs.$claimId";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import { isPlausibleId } from "../core/ids";
import { mapSearchUrl } from "../core/map-link";
import {
  getServerMarketplace,
  getServerWarrantyClaimStore,
  getServerWarrantyClaims,
} from "../core/marketplace.server";
import {
  repairAddressFor,
  repairDropoffFor,
} from "../core/warranty-repair-address";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { formatNzd } from "../i18n/money";
import { singleString } from "../operator/category-form";
import { getServerContentTranslator } from "../translate/translator.server";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { PageHeader } from "../ui/page-header";
import { TextLabel } from "../ui/text-label";
import { TranslatedText } from "../ui/translated-text";

const SUBMIT_INTENT = "submitAssignedWarrantyRepair";

/**
 * action 失败时下发给页面的错误键：conflict 是页面过期或返修单已不在
 * assigned（已提交 / 取消 / 超时）；invalid_intent 是拼不出合法表单的请求。
 * 成功是 302 回本页。
 */
type FormError = "conflict" | "invalid_intent";
type FormResult = { error: FormError };

function notFound(): never {
  throw data(null, { status: 404 });
}

/** 地址行：四字段滤掉 undefined / 空串后用 ", " 拼成一行。loader 拼地图
 *  链接和页面显示地址用同一个函数（写法照抄 worker.assignments.$assignmentId
 *  的私有同名函数，不抽公共组件：两边各自维护、少改一个文件）。 */
function addressLineOf(parts: Array<string | null | undefined>): string {
  return parts
    .filter((part) => part !== null && part !== undefined && part !== "")
    .join(", ");
}

/** 在地图中打开：地址行下方的 Google Maps 跳转链接（写法照抄
 *  worker.assignments.$assignmentId 的私有同名组件）。新标签页打开、
 *  noopener noreferrer；地址只在用户点击时发给 Google，服务端不调
 *  Google，也不把地址或链接写进日志。 */
function OpenInMapsLink({ href, lang }: { href: string; lang: Lang }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-1 -mb-3 flex w-fit min-h-11 items-center font-medium text-primary hover:underline"
    >
      {t(lang, "worker.assignment.openInMaps")}
    </a>
  );
}

export async function loader({ request, params }: Route.LoaderArgs) {
  const user = await requireRole(request, "worker");
  // isPlausibleId 挡控制字符、斜杠、非 ASCII 近形字符、空串、超长串。
  if (!isPlausibleId(params.claimId)) {
    notFound();
  }
  const claimId = params.claimId;
  const store = getServerWarrantyClaimStore();
  const [claim, repair] = await Promise.all([
    store.get(claimId),
    // 只取最新一张：取消后另派了新的一张时，旧页面上的 Worker 不该再看到旧的。
    store.getRepairByClaim(claimId),
  ]);
  // Claim 不存在、没有返修单、返修单不是派给本人的：同一个 404。
  if (claim === undefined || repair === undefined || repair.workerId !== user.id) {
    notFound();
  }
  // 归属校验之后才读 Job；Job 没了也按 404。
  const job = await getServerRepository().getJob(claim.jobId);
  if (job === undefined) {
    notFound();
  }
  const lang = await getLang(request, { user });
  const translated = await getServerContentTranslator()(
    claim.description,
    lang,
  );
  // 门牌地址（#1596，ADR 0017「返修单被指派人」）：判定在
  // repairAddressFor——进行中（assigned / submitted）下发主地址，结束
  // （completed / timedOut / cancelled）收回、返回值里没有 address /
  // mapUrl 键（.data 就是 loader 返回值，不带键才是不下发），已按保留期
  // 清除时只带 addressPurged。地址行与地图链接的 query 用同一串
  // （addressLineOf）；mapSearchUrl 拼不出（旧数据带控制字符等）时是
  // null，页面只少一个链接、地址照常显示。
  const repairAddress = repairAddressFor(repair, user.id, job);
  const addressLine =
    repairAddress === null || repairAddress === "purged"
      ? null
      : addressLineOf([
          repairAddress.street,
          repairAddress.suburb,
          repairAddress.city,
          repairAddress.postcode,
        ]);
  let addressKeys: {
    address?: string;
    mapUrl?: string | null;
    addressPurged?: true;
  } = {};
  if (repairAddress === "purged") {
    addressKeys = { addressPurged: true };
  } else if (addressLine !== null) {
    addressKeys = { address: addressLine, mapUrl: mapSearchUrl(addressLine) };
  }
  // 送达地址（#1682，ADR 0017「返修单被指派人」）：送货类 Job 与主地址
  // 同一条规则——进行中下发、结束收回（repairDropoffFor 返回 null，键
  // 就不存在）；主地址已清除时一并不下发（addressPurged 已提示联系运营）。
  // 地址行与地图链接的 query 用同一串，写法照上面的主地址。
  const repairDropoff = repairDropoffFor(repair, user.id, job);
  const dropoffLine =
    repairDropoff === null
      ? null
      : addressLineOf([
          repairDropoff.street,
          repairDropoff.suburb,
          repairDropoff.city,
          repairDropoff.postcode,
        ]);
  let dropoffKeys: {
    dropoffAddress?: string;
    dropoffMapUrl?: string | null;
  } = {};
  if (dropoffLine !== null) {
    dropoffKeys = {
      dropoffAddress: dropoffLine,
      dropoffMapUrl: mapSearchUrl(dropoffLine),
    };
  }
  return {
    lang,
    claimId,
    repairId: repair.id,
    // 标题和城区谁都给；street / postcode 只在上面地址规则放行时经
    // addressKeys / dropoffKeys 下发，不单独下发。
    title: job.title,
    suburb: job.addressSuburb,
    ...addressKeys,
    ...dropoffKeys,
    fee: formatNzd(repair.fee, lang),
    status: repair.status,
    statusLabel: t(lang, `worker.warrantyRepair.status.${repair.status}`),
    canSubmit: repair.status === "assigned",
    description: claim.description.text,
    translated,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: t(loaderData?.lang ?? "en", "worker.warrantyRepair.metaTitle") },
  ];
}

export async function action({ request, params }: Route.ActionArgs) {
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  if (!isPlausibleId(params.claimId)) {
    notFound();
  }
  const claimId = params.claimId;
  const form = await readFormData(request);
  if (singleString(form, "intent") !== SUBMIT_INTENT) {
    return data({ error: "invalid_intent" } satisfies FormResult, {
      status: 400,
    });
  }
  // 先判归属再比 id：不是本人的返修单一律 404，不让人拿 409 探出 Claim 存在。
  const repair = await getServerWarrantyClaimStore().getRepairByClaim(claimId);
  if (repair === undefined || repair.workerId !== user.id) {
    notFound();
  }
  // 页面过期保护：表单带回打开页面时看到的那张返修单 id，与当前最新的一张
  // 不一致（取消后又另派了新的一张、字段缺失或不是字符串）就是按过期页面
  // 提交的，不提交 Worker 没见过的返修单。
  const shownRepairId = singleString(form, "repairId");
  if (shownRepairId === null || repair.id !== shownRepairId) {
    return data({ error: "conflict" } satisfies FormResult, {
      status: 409,
    });
  }
  try {
    await commandsFor(
      user,
      getServerMarketplace(),
      undefined,
      getServerWarrantyClaims(),
    ).submitAssignedWarrantyRepair(claimId);
  } catch (error) {
    const name = error instanceof Error ? error.name : undefined;
    if (name === "WarrantyClaimAccessError") {
      notFound();
    }
    // 返修单已不在 assigned（并发提交、刚被取消或超时）：按名字判断，不回显
    // Core 的英文 message。
    if (name === "WarrantyClaimStateError") {
      return data({ error: "conflict" } satisfies FormResult, {
        status: 409,
      });
    }
    throw error;
  }
  return redirect(`/worker/warranty-repairs/${encodeURIComponent(claimId)}`);
}

/** 409 后重新读 loader：返修单状态已经变了，页面要显示当前状态。 */
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

function formErrorOf(raw: unknown): FormError | undefined {
  const error = (raw as { error?: unknown } | undefined)?.error;
  return error === "conflict" || error === "invalid_intent" ? error : undefined;
}

function DetailRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

export default function WorkerWarrantyRepairPage() {
  const {
    lang,
    repairId,
    title,
    suburb,
    address,
    mapUrl,
    addressPurged,
    dropoffAddress,
    dropoffMapUrl,
    fee,
    status,
    statusLabel,
    canSubmit,
    description,
    translated,
  } = useLoaderData<typeof loader>();
  const error = formErrorOf(useActionData<typeof action>());
  const submitting = useNavigation().state !== "idle";

  return (
    <div className="flex min-h-full flex-col gap-4">
      <PageHeader title={t(lang, "worker.warrantyRepair.title")} />
      {/* 错误提示放页面层：409 后 loader 重读，提交按钮可能已经消失。 */}
      {error ? (
        <Alert tone="destructive">
          {t(
            lang,
            error === "conflict"
              ? "worker.warrantyRepair.error.conflict"
              : "worker.warrantyRepair.error.invalid_intent",
          )}
        </Alert>
      ) : null}
      {status === "submitted" ? (
        <Alert tone="info">{t(lang, "worker.warrantyRepair.submittedHint")}</Alert>
      ) : null}
      <Card>
        <dl className="flex flex-col gap-3">
          <DetailRow label={t(lang, "worker.warrantyRepair.job")}>
            {title}
          </DetailRow>
          <DetailRow label={t(lang, "worker.warrantyRepair.suburb")}>
            {suburb}
          </DetailRow>
          {/* 门牌地址（#1596）：只在返修单进行中下发（地址行 + 在地图中
              打开）；已按保留期清除时只提示联系运营。结束态两个键都没有，
              这两行都不出现，页面只剩城区。 */}
          {address !== undefined ? (
            <DetailRow label={t(lang, "worker.warrantyRepair.address")}>
              <p>
                {address}
                {mapUrl !== null && mapUrl !== undefined ? (
                  <OpenInMapsLink href={mapUrl} lang={lang} />
                ) : null}
              </p>
            </DetailRow>
          ) : null}
          {addressPurged === true ? (
            <DetailRow label={t(lang, "worker.warrantyRepair.address")}>
              {t(lang, "worker.warrantyRepair.addressPurged")}
            </DetailRow>
          ) : null}
          {/* 送达地址（#1682）：送货类 Job 在返修单进行中下发，写法同
              主地址；结束态或非送货类两个键都没有，这一行不出现。 */}
          {dropoffAddress !== undefined ? (
            <DetailRow label={t(lang, "worker.warrantyRepair.dropoffAddress")}>
              <p>
                {dropoffAddress}
                {dropoffMapUrl !== null && dropoffMapUrl !== undefined ? (
                  <OpenInMapsLink href={dropoffMapUrl} lang={lang} />
                ) : null}
              </p>
            </DetailRow>
          ) : null}
          <DetailRow label={t(lang, "worker.warrantyRepair.fee")}>
            <span className="font-semibold tabular-nums">{fee}</span>
          </DetailRow>
          <DetailRow label={t(lang, "worker.warrantyRepair.status")}>
            <TextLabel label={statusLabel} />
          </DetailRow>
        </dl>
        {canSubmit ? (
          <p className="mt-3 text-sm text-muted-foreground">
            {t(lang, "worker.warrantyRepair.feeHelp")}
          </p>
        ) : null}
      </Card>
      <Card>
        <CardTitle>{t(lang, "worker.warrantyRepair.description")}</CardTitle>
        <div className="mt-2">
          <TranslatedText
            lang={lang}
            original={description}
            translated={translated}
          />
        </div>
      </Card>
      {/* 主操作放底部固定操作栏（MASTER.md 第 6 节）：整宽、48px。 */}
      {canSubmit ? (
        <div className="sticky bottom-0 -mx-4 -mb-4 mt-auto border-t border-border bg-background px-4 py-3">
          <Form method="post">
            <input type="hidden" name="intent" value={SUBMIT_INTENT} />
            <input type="hidden" name="repairId" value={repairId} />
            <Button
              type="submit"
              size="lg"
              className="w-full"
              loading={submitting}
              loadingLabel={t(lang, "worker.warrantyRepair.submitting")}
            >
              {t(lang, "worker.warrantyRepair.submit")}
            </Button>
          </Form>
        </div>
      ) : null}
    </div>
  );
}
