// Worker 的 Assignment 详情（#235 最小版 + #320 操作）：抢单成功后 302 跳
// 到这里，显示工单标题、状态徽章、5 节点 Timeline（#301）与时间窗口；
// 本票加两个操作表单——到场签到（开工前照片）与提交完工凭证（照片 +
// 说明，返工 rejected 时同样显示）。两个表单都在提交前用浏览器
// getCurrentPosition 采集定位：成功回调里才写 location.* 隐藏字段，拿不到
// 就不带定位照常提交（#40 人工确认）。已上传的照片用
// PhotoWatermark 展示（Check-in 照片两列合并 beforePhotoRefsOf，#407；
// showNoLocation=false：按 #40 决定 2-A，「未提供定位」只给对查看方看，
// Worker 自己的照片不渲染文字层）。定位是隐私数据：错误响应只带固定
// 错误码、不回填提交值、不进日志。getAssignment 对所有登录用户开放
// （只按查看者裁剪隐私数据，#236），不校验本人——「不是本人的
// Assignment」由本路由挡成 404，与不存在的 id 走同一个 404（响应不带该
// 单内容）。Assignment 上没有标题，要用 jobId 经查询门面取 Job（地址同
// 样按查看者裁剪）。
import { useRef, useState, type FormEvent } from "react";
import {
  Form,
  data,
  redirect,
  useActionData,
  useLoaderData,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import type { Route } from "./+types/worker.assignments.$assignmentId";

import { commandsFor, type Commands } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  isEvidenceRejectedError,
  type EvidenceRejectedCode,
} from "../core/evidence-rejected";
import { beforePhotoRefsOf } from "../core/before-photos";
import type { GeoFix } from "../core/ports";
import {
  getServerDisputes,
  getServerMarketplace,
} from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { warrantyEndsAt } from "../core/warranty";
import { t } from "../i18n";
import { formatTimeWindow } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, Input, Textarea } from "../ui/field";
import { PageHeader } from "../ui/page-header";
import { PhotoWatermark } from "../ui/photo-watermark";
import { StatusBadge } from "../ui/status-badge";
import { Timeline } from "../ui/timeline";
import { assignmentTimeline } from "../worker/assignment-timeline";
import {
  parseCheckInForm,
  parseEvidenceForm,
  type EvidenceFieldErrors,
} from "../worker/evidence-form";

/** GeoFix 下发前的串行化：capturedAt 转 ISO 字符串，组件里 new Date 还原。 */
type SerializedGeoFix = {
  lat: number;
  lng: number;
  accuracyM: number;
  capturedAt: string;
};

function geoFixData(location: GeoFix | undefined): SerializedGeoFix | undefined {
  return location === undefined
    ? undefined
    : {
        lat: location.lat,
        lng: location.lng,
        accuracyM: location.accuracyM,
        capturedAt: location.capturedAt.toISOString(),
      };
}

/** 组件侧还原 GeoFix（PhotoWatermark 要 Date 形式的 capturedAt）。 */
function toGeoFix(
  serialized: SerializedGeoFix | undefined,
): GeoFix | undefined {
  if (serialized === undefined) {
    return undefined;
  }
  return { ...serialized, capturedAt: new Date(serialized.capturedAt) };
}

export async function loader({ request, params }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  // disputes 接进 getJob（#426）：下面取 Job 时 Dispute 结案后地址只剩
  // Suburb 和城市。action 不调 getJob，不用接。
  const commands = commandsFor(
    user,
    marketplace,
    undefined,
    undefined,
    getServerDisputes(),
  );
  const assignment = await commands.getAssignment(params.assignmentId);
  if (assignment === undefined || assignment.workerId !== user.id) {
    throw data(null, { status: 404 });
  }
  const job = await commands.getJob(assignment.jobId);
  if (job === undefined) {
    throw data(null, { status: 404 });
  }
  // 字段逐个列（conventions：不整体下发 Job）；时间窗口在服务端格式化。
  // Timeline 同样：纯函数在服务端算好 5 个节点并把时间格式化成串——
  // loader 只下发 { label, time?, state }，不下发 assignment / evidence /
  // 定位（组件里也不格式化 Date，app/ui/timeline.tsx 头注释）。已上传的
  // 照片只下发 /photos/<ref> 的 src；定位（如有）经 geoFixData 串行化。
  // 质保到期日（#329）同样在服务端算好：只在已验收（accepted）时下发，
  // 天数取自 Job 发布时的 Category 快照，无质保时为 null（页面不显示）。
  const warrantyEndDate =
    assignment.status === "accepted" && assignment.acceptedAt !== undefined
      ? warrantyEndsAt(assignment.acceptedAt, job.category?.warrantyDays)
      : null;
  return {
    lang,
    title: job.title,
    status: assignment.status,
    timeline: assignmentTimeline(assignment, lang),
    timeWindowText: formatTimeWindow(job.timeWindow, lang),
    // Check-in 照片两列合并（#407）：Assignment 上没有按照片区分的
    // 定位，全部共用同一个 checkInLocation；都没有时为 []。
    beforePhotos: beforePhotoRefsOf(assignment).map((ref) => ({
      src: `/photos/${ref}`,
      location: geoFixData(assignment.checkInLocation),
    })),
    evidence:
      assignment.evidence === undefined
        ? null
        : {
            photos: assignment.evidence.photoRefs.map((ref) => ({
              src: `/photos/${ref}`,
            })),
            note: assignment.evidence.note.text,
            location: geoFixData(assignment.evidence.location),
          },
    warrantyEndDate,
  };
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 404 时框架不走本模块的 meta（root ErrorBoundary 渲染），loaderData 是
  // undefined：回退默认语言 en（写法同 requester.jobs.$jobId.tsx）。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.assignment.metaTitle") },
  ];
}

/**
 * Core 对「状态不对」「定位不合法」抛的都是普通 Error（app/core/
 * marketplace.ts），没有错误类可以判断——定位已在解析模块里先校验成
 * 400，所以 catch 后重读 Assignment：状态确实不允许这个操作 → 409 +
 * 字典文案（组件渲染，不匹配、不回显 Core 的英文 message）；状态仍允许
 * （错误另有原因）→ 原样抛出。写法同 worker.jobs.$jobId.tsx 的 grab。
 */
async function conflictOrRethrow(
  commands: Commands,
  assignmentId: string,
  intent: "checkIn" | "evidence",
  error: unknown,
) {
  const latest = await commands.getAssignment(assignmentId);
  const allowed =
    intent === "checkIn" ? ["grabbed"] : ["checkedIn", "rejected"];
  if (latest !== undefined && !allowed.includes(latest.status)) {
    return data({ conflict: true }, { status: 409 });
  }
  throw error;
}

/**
 * Core 的照片证据被拒错误码 → 表单字段错误码（#404）：tooFewPhotos 在
 * 表单层叫 tooFew（与张数上限 tooMany 相对），拍摄时间两类同名直传。
 * 后续错误码加进 EvidenceRejectedCode 时，类型会在这里兜住漏改。
 */
function photoFieldError(code: EvidenceRejectedCode): EvidenceFieldErrors["photo"] {
  if (code === "tooFewPhotos") {
    return "tooFew";
  }
  return code;
}

/**
 * Core 拒绝照片证据（张数下限、拍摄时间核对，#372 规则）：400 照片字段
 * 错误，形状与表单校验错误一致（组件按同一 key 渲染字典文案）。要在
 * conflictOrRethrow 之前判断，否则会被当成 500 抛出。
 */
function evidenceRejected(error: unknown) {
  if (!isEvidenceRejectedError(error)) {
    return undefined;
  }
  // 显式标 EvidenceFieldErrors：让 actionData 的联合成员形状与表单校验
  // 错误一致（note / location 是可选键，内联字面量会把它们收窄掉）。
  const fieldErrors: EvidenceFieldErrors = {
    photo: photoFieldError(error.code),
  };
  return data({ fieldErrors }, { status: 400 });
}

export async function action({ request, params }: Route.ActionArgs) {
  // 跨站 POST 不能动状态：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary：return 裸 Response 会变成 actionData（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const marketplace = getServerMarketplace();
  const commands = commandsFor(user, marketplace);
  // 与 loader 同一个 404 门：不是本人的 Assignment 与不存在的 id 同响应。
  const assignment = await commands.getAssignment(params.assignmentId);
  if (assignment === undefined || assignment.workerId !== user.id) {
    throw data(null, { status: 404 });
  }
  // 畸形请求体（boundary 不符等）由 readFormData 统一收口成 400（#347）。
  const fd = await readFormData(request);
  const intent = fd.get("intent");

  if (intent === "checkIn") {
    const parsed = await parseCheckInForm(fd, new Date());
    if (!parsed.ok) {
      // 不回填任何提交值（定位是隐私数据，#40 决定 2-A）。
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    try {
      await commands.checkIn(params.assignmentId, parsed.input);
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 照片证据被拒先收口成 400，其余照旧按状态判 409 或重抛。
      return (
        evidenceRejected(error) ??
        conflictOrRethrow(commands, params.assignmentId, "checkIn", error)
      );
    }
  }

  if (intent === "evidence") {
    const parsed = await parseEvidenceForm(fd, lang, new Date());
    if (!parsed.ok) {
      return data({ fieldErrors: parsed.fieldErrors }, { status: 400 });
    }
    try {
      await commands.submitCompletionEvidence(
        params.assignmentId,
        parsed.input,
      );
      return redirect(`/worker/assignments/${params.assignmentId}`);
    } catch (error) {
      // 照片证据被拒先收口成 400，其余照旧按状态判 409 或重抛。
      return (
        evidenceRejected(error) ??
        conflictOrRethrow(
          commands,
          params.assignmentId,
          "evidence",
          error,
        )
      );
    }
  }

  // 既不是 checkIn 也不是 evidence 的 intent：只可能是手工构造的请求体。
  return data({ intentError: true }, { status: 400 });
}

// action 返回 409 时 React Router 默认不重跑 loader：状态已推进（比如
// 手机上重复提交）页面还停在旧状态。409 时强制重读（写法同
// worker.jobs.$jobId.tsx）；400 不重读——表单留在原地显示字段错误。
export function shouldRevalidate({
  actionStatus,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (actionStatus === 409) {
    return true;
  }
  return defaultShouldRevalidate;
}

const LOCATION_FIELDS = [
  "location.lat",
  "location.lng",
  "location.accuracyM",
  "location.capturedAt",
] as const;

/** 把四个隐藏定位字段清成空串（解析模块视同未提供）。 */
function clearLocationFields(form: HTMLFormElement) {
  for (const name of LOCATION_FIELDS) {
    const field = form.elements.namedItem(name);
    if (field instanceof HTMLInputElement) {
      field.value = "";
    }
  }
}

/**
 * 提交前在浏览器采集定位（#320 验收 2）：只有 getCurrentPosition 成功
 * 回调里才把 location.* 写进隐藏字段再提交；拿不到（拒绝、失败、浏览器
 * 不支持）时不写、照常提交（#40 人工确认：视为「未提供定位」）。隐藏
 * 字段不预填默认值，每次采集前先清空（防 400 重交带上次的旧坐标）。
 * 采集期间禁用提交按钮，防双击。
 *
 * 采集完用 requestSubmit 重发：它同样会走本组件的 onSubmit——没有标记的
 * 话会再次 preventDefault、再次采集，死循环卡在「采集中」。resubmitRef
 * 只放行我们自己触发的这一次（用户下次提交重新采集，比如 400 改完重交）。
 */
function GeoLocatingForm({
  intent,
  submitLabel,
  locatingLabel,
  children,
}: {
  intent: "checkIn" | "evidence";
  submitLabel: string;
  locatingLabel: string;
  children: React.ReactNode;
}) {
  const [locating, setLocating] = useState(false);
  const resubmitRef = useRef(false);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    if (resubmitRef.current) {
      // 采集回调里 requestSubmit 触发的重发：放行给 React Router 提交。
      resubmitRef.current = false;
      return;
    }
    event.preventDefault();
    // currentTarget 在异步回调里会失效，先同步取住表单元素。
    const form = event.currentTarget;
    // 每次采集前清空上一次写入的定位：400 打回后重交时如果这次拿不到
    // 定位，不能把上次的旧坐标一起提交。
    clearLocationFields(form);
    const geolocation = navigator.geolocation;
    if (geolocation === undefined) {
      resubmitRef.current = true;
      form.requestSubmit();
      return;
    }
    setLocating(true);
    geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude, accuracy } = position.coords;
        if (
          typeof latitude === "number" &&
          typeof longitude === "number" &&
          typeof accuracy === "number"
        ) {
          const values: Record<string, string> = {
            "location.lat": String(latitude),
            "location.lng": String(longitude),
            "location.accuracyM": String(accuracy),
            // position.timestamp 是毫秒数，解析模块按纯数字串还原成 Date。
            "location.capturedAt": String(position.timestamp),
          };
          for (const [name, value] of Object.entries(values)) {
            const field = form.elements.namedItem(name);
            if (field instanceof HTMLInputElement) {
              field.value = value;
            }
          }
        }
        setLocating(false);
        resubmitRef.current = true;
        form.requestSubmit();
      },
      () => {
        setLocating(false);
        resubmitRef.current = true;
        form.requestSubmit();
      },
    );
  };

  return (
    <Form
      method="post"
      encType="multipart/form-data"
      onSubmit={handleSubmit}
      className="flex flex-col gap-4"
    >
      <input type="hidden" name="intent" value={intent} />
      {/* 隐藏定位字段：成功回调里才写值，默认空串视同未提供。 */}
      <input type="hidden" name="location.lat" />
      <input type="hidden" name="location.lng" />
      <input type="hidden" name="location.accuracyM" />
      <input type="hidden" name="location.capturedAt" />
      {children}
      <Button type="submit" disabled={locating}>
        {locating ? locatingLabel : submitLabel}
      </Button>
    </Form>
  );
}

export default function WorkerAssignmentPage() {
  const { lang, title, status, timeline, timeWindowText, warrantyEndDate, beforePhotos, evidence } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const fieldErrors =
    actionData !== undefined && "fieldErrors" in actionData
      ? actionData.fieldErrors
      : undefined;

  // 字段错误文案：错误码是固定集合，字典 key 直接拼（同发布页的写法）。
  const photoError =
    fieldErrors?.photo !== undefined
      ? t(lang, `worker.assignment.error.photo.${fieldErrors.photo}`)
      : undefined;
  const noteError =
    fieldErrors?.note !== undefined
      ? t(lang, `worker.assignment.error.note.${fieldErrors.note}`)
      : undefined;
  const locationHint = t(lang, "worker.assignment.location.hint");
  const locatingLabel = t(lang, "worker.assignment.location.locating");
  const locationError =
    fieldErrors?.location !== undefined
      ? t(lang, "worker.assignment.error.location.invalid")
      : undefined;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-3">
            {title}
            <StatusBadge
              status={status}
              label={t(lang, `common.status.${status}`)}
            />
          </span>
        }
        actions={
          <Button as="link" variant="secondary" to="/worker/jobs">
            {t(lang, "worker.assignment.backToJobs")}
          </Button>
        }
      />
      {/* 设计稿「Assignment 详情」：顶部 Timeline（PageHeader 之后、
          时间窗口 Card 之前）。 */}
      <Card>
        <Timeline items={timeline} />
      </Card>
      <Card>
        <p className="text-sm text-muted-foreground">
          {t(lang, "common.term.timeWindow")}
          <span className="ml-2 text-foreground tabular-nums">
            {timeWindowText}
          </span>
        </p>
      </Card>
      {/* 质保到期日（#329）：Acceptance 之后才有；没有质保（快照 N = 0 /
          旧 Job 没有快照）时 loader 下发 null，整块不渲染。 */}
      {warrantyEndDate !== null && (
        <Card>
          <p className="text-sm text-muted-foreground">
            {t(lang, "worker.assignment.warrantyEndsAt")}
            <span className="ml-2 text-foreground tabular-nums">
              {warrantyEndDate}
            </span>
          </p>
        </Card>
      )}
      {/* 409 / 未知 intent：表单外的整单级提示。 */}
      {actionData !== undefined && "conflict" in actionData && (
        <p className="text-sm text-destructive">
          {t(lang, "worker.assignment.error.conflict")}
        </p>
      )}
      {actionData !== undefined && "intentError" in actionData && (
        <p className="text-sm text-destructive">
          {t(lang, "worker.assignment.error.intent")}
        </p>
      )}
      {beforePhotos.length > 0 && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.beforePhoto.title")}
          </h3>
          <div className="mt-2 flex flex-col gap-2">
            {beforePhotos.map((photo) => (
              <PhotoWatermark
                key={photo.src}
                src={photo.src}
                alt={t(lang, "worker.assignment.beforePhoto.title")}
                location={toGeoFix(photo.location)}
                lang={lang}
                showNoLocation={false}
              />
            ))}
          </div>
        </Card>
      )}
      {evidence !== null && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.submittedEvidence.title")}
          </h3>
          <div className="mt-2 flex flex-col gap-2">
            {evidence.photos.map((photo) => (
              <PhotoWatermark
                key={photo.src}
                src={photo.src}
                alt={t(lang, "worker.assignment.submittedEvidence.title")}
                location={toGeoFix(evidence.location)}
                lang={lang}
                showNoLocation={false}
              />
            ))}
          </div>
          {/* 说明按原文显示（用户内容保存原文与原文语言，#5）。 */}
          <p className="mt-3 whitespace-pre-line text-sm">{evidence.note}</p>
        </Card>
      )}
      {status === "grabbed" && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.checkIn.title")}
          </h3>
          <div className="mt-2">
            <GeoLocatingForm
              intent="checkIn"
              submitLabel={t(lang, "worker.assignment.checkIn.submit")}
              locatingLabel={locatingLabel}
            >
              <Field
                label={t(lang, "worker.assignment.checkIn.photoLabel")}
                error={photoError}
              >
                {(control) => (
                  <Input type="file" name="photo" accept="image/*" multiple required {...control} />
                )}
              </Field>
              {locationError !== undefined && (
                <p className="text-[13px] text-destructive">{locationError}</p>
              )}
              <p className="text-[13px] text-muted-foreground">{locationHint}</p>
            </GeoLocatingForm>
          </div>
        </Card>
      )}
      {(status === "checkedIn" || status === "rejected") && (
        <Card>
          <h3 className="text-base font-semibold">
            {t(lang, "worker.assignment.evidence.title")}
          </h3>
          <div className="mt-2">
            <GeoLocatingForm
              intent="evidence"
              submitLabel={t(lang, "worker.assignment.evidence.submit")}
              locatingLabel={locatingLabel}
            >
              <Field
                label={t(lang, "worker.assignment.evidence.photoLabel")}
                error={photoError}
              >
                {(control) => (
                  <Input
                    type="file"
                    name="photos"
                    accept="image/*"
                    multiple
                    required
                    {...control}
                  />
                )}
              </Field>
              <Field
                label={t(lang, "worker.assignment.evidence.noteLabel")}
                error={noteError}
              >
                {(control) => <Textarea name="note" required {...control} />}
              </Field>
              {locationError !== undefined && (
                <p className="text-[13px] text-destructive">{locationError}</p>
              )}
              <p className="text-[13px] text-muted-foreground">{locationHint}</p>
            </GeoLocatingForm>
          </div>
        </Card>
      )}
    </div>
  );
}
