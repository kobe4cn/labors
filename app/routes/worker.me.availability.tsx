// Worker 的「我的可工作时间」设置页 /worker/me/availability（父议题
// #3111，GLOSSARY「Availability」）：从「我的」页进入。#3164 按周一…
// 周日列出七天，每天可加多个时间段、删时间段，保存是整份覆盖 weekly，
// 内容校验全部走 #3163 的 parseWeeklySlots，本页不另写规则。#3112 在同
// 一页加临时不可用日期：加 / 删单天，表单用 intent 字段区分两类保存，
// 日期校验走 unavailable-dates.ts 的纯函数；每次保存顺手丢掉已过去的
// 日期。两类保存互不覆盖：都先读原记录、只替换自己那一列再整行写回
// （saveWorkerAvailability 是整行 upsert，读改写之间没有锁，与另一类
// 保存并发时后写的赢，沿用已有模式，本页不加锁）。校验失败返回 400、
// 错误显示在对应位置、库里不变。保存成功提示靠 URL 参数（?saved=1，多
// 实例约束不能用进程内 flash，写法同 worker.me.auto-grab）；workerId
// 只取会话里的 user.id，绝不从表单读；不做任何进程内缓存（多实例）。
import { useState } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/worker.me.availability";

import { requireRole } from "../auth/session.server";
import { addDays } from "../core/warranty";
import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type MessageKey } from "../i18n";
import { localDayKey } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import {
  AVAILABILITY_ERROR,
  compareTime,
  MAX_SLOTS_PER_DAY,
  parseWeeklySlots,
  SLOT_FIELD,
} from "../worker/availability-form";
import {
  addUnavailableDate,
  formatUnavailableDate,
  parseUnavailableDate,
  parseUnavailableDateShape,
  pruneUnavailableDates,
  removeUnavailableDate,
  UNAVAILABLE_DATE_ERROR,
  UNAVAILABLE_DATE_HORIZON_DAYS,
} from "../worker/unavailable-dates";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** 一行时段输入的原样值（空串 = 没填）；两边都空的行 parser 会忽略。 */
interface SlotRow {
  start: string;
  end: string;
}

/** 下标超过每天上限的行不回填：页面一天最多渲染 MAX_SLOTS_PER_DAY 行，
 * 超出的下标只会来自恶意构造的表单，跳过即可（那天 parser 已判错）。 */
function collectRows(form: FormData): SlotRow[][] {
  const rows: SlotRow[][] = [[], [], [], [], [], [], []];
  for (const [name, value] of form.entries()) {
    const match = SLOT_FIELD.exec(name);
    if (match === null || typeof value !== "string") {
      continue;
    }
    const day = Number(match[1]);
    const index = Number(match[2]);
    if (day > 6 || index >= MAX_SLOTS_PER_DAY) {
      continue;
    }
    const side: "start" | "end" = match[3] === "start" ? "start" : "end";
    while (rows[day].length <= index) {
      rows[day].push({ start: "", end: "" });
    }
    rows[day][index][side] = value;
  }
  return rows;
}

/**
 * 已存的 weekly 转成按天的输入行：每天内按开始时间排（parser 保存的就是
 * 这个顺序，手工种的数据也按它回显）；没有时段的天补一行空行，无 JS 时
 * 也能直接填。day 越界的槽位跳过（仓库只兜底形状）。
 */
function rowsFromWeekly(weekly: WorkerAvailabilitySlot[]): SlotRow[][] {
  const rows: SlotRow[][] = [[], [], [], [], [], [], []];
  for (const slot of weekly) {
    if (slot.day < 0 || slot.day > 6) {
      continue;
    }
    rows[slot.day].push({ start: slot.start, end: slot.end });
  }
  for (const dayRows of rows) {
    dayRows.sort((a, b) => compareTime(a.start, b.start));
    if (dayRows.length === 0) {
      dayRows.push({ start: "", end: "" });
    }
  }
  return rows;
}

/** action 校验失败 400 返回的数据：errors / rows 是 weekly 分支的
 *（errors 的 key 是 day.<n>、值是完整 i18n key），dateError 是不可用
 * 日期分支的（单个完整 i18n key）。全字段可选——两个分支共用一个形状，
 * 组件按字段取；未知 intent 的 400 不带任何字段。 */
interface AvailabilityActionData {
  errors?: Record<string, string>;
  rows?: SlotRow[][];
  dateError?: string;
}

function validationData(payload: AvailabilityActionData) {
  return data(payload, { status: 400 });
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const availability = await getServerRepository().getWorkerAvailability(
    user.id,
  );
  // 今天的本地日只在服务端算一次（绝不信表单值）：既把已过去的日期挡
  // 在显示之外（库里不动，下次保存才真正删），也当日期输入框的 min；
  // max 是今天起 365 天（保存时仍按当时的时钟重新校验）。
  const today = localDayKey(new Date());
  const dates = pruneUnavailableDates(
    availability?.unavailableDates ?? [],
    today,
  );
  return {
    lang,
    // 保存成功的提示靠 URL 参数（多实例约束，写法同 worker.me.auto-grab）。
    saved: new URL(request.url).searchParams.get("saved") === "1",
    weekly: availability?.weekly ?? [],
    unavailableDates: dates.map((date) => ({
      date,
      label: formatUnavailableDate(date, lang),
    })),
    dateMin: today,
    dateMax: addDays(today, UNAVAILABLE_DATE_HORIZON_DAYS),
  };
}

/** 加一天不可用：服务端算今天 → 校验 → 读原记录 → 只改
 * unavailableDates、weekly 原样带回 → 整行写回。校验失败 400 不读不写。 */
async function addUnavailableAction(
  workerId: string,
  form: FormData,
): Promise<ReturnType<typeof validationData>> {
  const today = localDayKey(new Date());
  const parsed = parseUnavailableDate(form.get("date"), today);
  if (!parsed.ok) {
    return validationData({ dateError: UNAVAILABLE_DATE_ERROR[parsed.error] });
  }
  const repo = getServerRepository();
  const existing = await repo.getWorkerAvailability(workerId);
  const added = addUnavailableDate(
    existing?.unavailableDates ?? [],
    parsed.date,
    today,
  );
  if (!added.ok) {
    return validationData({ dateError: UNAVAILABLE_DATE_ERROR[added.error] });
  }
  await repo.saveWorkerAvailability({
    workerId,
    weekly: existing?.weekly ?? [],
    unavailableDates: added.dates,
  });
  throw redirect("/worker/me/availability?saved=1");
}

/** 删一天不可用：删除只查形状不查范围（允许删任何格式合法的日期，含
 * 已过期——写回时的 prune 反正会把它丢掉）；不存在的日期是 no-op，
 * 照常 redirect（结果一致）。 */
async function removeUnavailableAction(
  workerId: string,
  form: FormData,
): Promise<ReturnType<typeof validationData>> {
  const parsed = parseUnavailableDateShape(form.get("date"));
  if (!parsed.ok) {
    return validationData({ dateError: UNAVAILABLE_DATE_ERROR[parsed.error] });
  }
  const today = localDayKey(new Date());
  const repo = getServerRepository();
  const existing = await repo.getWorkerAvailability(workerId);
  await repo.saveWorkerAvailability({
    workerId,
    weekly: existing?.weekly ?? [],
    unavailableDates: removeUnavailableDate(
      existing?.unavailableDates ?? [],
      parsed.date,
      today,
    ),
  });
  throw redirect("/worker/me/availability?saved=1");
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能写库：先挡来源再读请求体。403 要 throw 交给 root
  // ErrorBoundary（#226）：return 裸 Response 会变成 actionData。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "worker");
  const form = await readFormData(request);
  // intent 区分两类保存：缺省与 saveWeekly 走 weekly（本票之前的表单
  // 没有 intent 字段，缺省不能 400）；addUnavailable / removeUnavailable
  // 是不可用日期；其他值（含 File、未知串）一律 400 不写库。
  const intent = form.get("intent");
  if (intent === "addUnavailable") {
    return addUnavailableAction(user.id, form);
  }
  if (intent === "removeUnavailable") {
    return removeUnavailableAction(user.id, form);
  }
  if (intent !== null && intent !== "saveWeekly") {
    return validationData({});
  }
  const parsed = parseWeeklySlots(form);
  if (!parsed.ok) {
    // 400：errors 的 key 是 day.<n>、值是完整 i18n key，显示在那天下方；
    // 行按 FormData 原样收集回填，库里保持旧值（没写）。
    return validationData({ errors: parsed.errors, rows: collectRows(form) });
  }
  // 先读原值再整份覆盖：unavailableDates 原样带回，weekly 全量替换。
  const repo = getServerRepository();
  const existing = await repo.getWorkerAvailability(user.id);
  await repo.saveWorkerAvailability({
    workerId: user.id,
    weekly: parsed.weekly,
    unavailableDates: existing?.unavailableDates ?? [],
  });
  throw redirect("/worker/me/availability?saved=1");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "worker.availability.metaTitle") },
  ];
}

/** 七天的渲染顺序（票面）：周一排第一、周日排最后（day 0=周日…6=周六）。 */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/** AVAILABILITY_ERROR 与 UNAVAILABLE_DATE_ERROR 的值就是这些 i18n
 * key：把 parser 给的字符串值安全收窄成 MessageKey（不盲断言）。 */
const AVAILABILITY_ERROR_KEYS: readonly string[] = [
  AVAILABILITY_ERROR.order,
  AVAILABILITY_ERROR.overlap,
  AVAILABILITY_ERROR.tooMany,
  AVAILABILITY_ERROR.format,
  UNAVAILABLE_DATE_ERROR.format,
  UNAVAILABLE_DATE_ERROR.past,
  UNAVAILABLE_DATE_ERROR.tooFar,
  UNAVAILABLE_DATE_ERROR.tooMany,
];

function errorKey(code: string): MessageKey | undefined {
  return AVAILABILITY_ERROR_KEYS.includes(code)
    ? (code as MessageKey)
    : undefined;
}

export default function WorkerAvailabilityPage() {
  const { lang, saved, weekly, unavailableDates, dateMin, dateMax } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const errors: Record<string, string> = actionData?.errors ?? {};
  const dateErrorKey = errorKey(actionData?.dateError ?? "");

  // 行状态（受控输入）：增删行直接改状态，值不会像 defaultValue 那样在
  // 重排后串行。初值在 weekly 校验失败 400 时用 action 收集的行——无
  // JS 的整页重渲染以它重挂；JS 在时组件不重挂，状态本就等于刚提交的
  // 值，不受影响。不可用日期分支的 400 没有 rows，用已存的 weekly 兜
  // 底。其余时候来自已存的 weekly。
  const [rows, setRows] = useState<SlotRow[][]>(() =>
    actionData?.rows ?? rowsFromWeekly(weekly),
  );
  const setSide = (
    day: number,
    index: number,
    side: "start" | "end",
    value: string,
  ) => {
    setRows((prev) =>
      prev.map((dayRows, d) =>
        d === day
          ? dayRows.map((row, i) =>
              i === index ? { ...row, [side]: value } : row,
            )
          : dayRows,
      ),
    );
  };
  const addRow = (day: number) => {
    setRows((prev) =>
      prev.map((dayRows, d) =>
        d === day && dayRows.length < MAX_SLOTS_PER_DAY
          ? [...dayRows, { start: "", end: "" }]
          : dayRows,
      ),
    );
  };
  const removeRow = (day: number, index: number) => {
    setRows((prev) =>
      prev.map((dayRows, d) =>
        d === day ? dayRows.filter((_, i) => i !== index) : dayRows,
      ),
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "worker.availability.title")}
        description={t(lang, "worker.availability.description")}
      />
      <Form method="post" className="flex flex-col gap-6">
        {/* intent 标出这是 weekly 的保存：与下面不可用日期的表单共用
            一个 action，缺省也按 weekly 处理（旧表单兼容）。 */}
        <input type="hidden" name="intent" value="saveWeekly" />
        {DAY_ORDER.map((day) => {
          const key = errorKey(errors[`day.${day}`] ?? "");
          return (
            <Card key={day}>
              <fieldset>
                <legend className="text-sm font-semibold">
                  {t(lang, `worker.autoGrab.day.${day}`)}
                </legend>
                <div className="mt-3 flex flex-col gap-2">
                  {rows[day].map((row, index) => (
                    <div
                      key={index}
                      data-testid={`slot-${day}-${index}`}
                      className="flex items-end gap-2"
                    >
                      <label className="min-w-0 flex-1">
                        <span className="mb-1.5 block text-[13px] text-muted-foreground">
                          {t(lang, "worker.availability.field.start")}
                        </span>
                        <Input
                          name={`slot.${day}.${index}.start`}
                          value={row.start}
                          onChange={(event) =>
                            setSide(day, index, "start", event.target.value)
                          }
                          maxLength={5}
                          autoComplete="off"
                          inputMode="numeric"
                        />
                      </label>
                      <label className="min-w-0 flex-1">
                        <span className="mb-1.5 block text-[13px] text-muted-foreground">
                          {t(lang, "worker.availability.field.end")}
                        </span>
                        <Input
                          name={`slot.${day}.${index}.end`}
                          value={row.end}
                          onChange={(event) =>
                            setSide(day, index, "end", event.target.value)
                          }
                          maxLength={5}
                          autoComplete="off"
                          inputMode="numeric"
                        />
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => removeRow(day, index)}
                      >
                        {t(lang, "worker.availability.remove")}
                      </Button>
                    </div>
                  ))}
                </div>
                {key !== undefined && (
                  // aria-live=polite：读屏播报这一天的错误（写法同 Field）。
                  <p aria-live="polite" className="mt-2 text-[13px] text-destructive">
                    {t(lang, key)}
                  </p>
                )}
                {rows[day].length < MAX_SLOTS_PER_DAY && (
                  <div className="mt-3">
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => addRow(day)}
                    >
                      {t(lang, "worker.availability.addSlot")}
                    </Button>
                  </div>
                )}
              </fieldset>
            </Card>
          );
        })}
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            loading={submitting}
            loadingLabel={t(lang, "worker.availability.saving")}
          >
            {t(lang, "worker.availability.save")}
          </Button>
          {/* 保存成功提示：redirect 回本页（?saved=1）后按 role=status 播报。
              400 后有 actionData，不再显示成功提示（写法同 auto-grab 页）。 */}
          {saved && actionData === undefined && (
            <p role="status" className="text-sm text-muted-foreground">
              {t(lang, "worker.availability.saved")}
            </p>
          )}
        </div>
      </Form>
      {/* 临时不可用日期（#3112）：与 weekly 分开的 form，各自带 intent；
          删一行是行内独立小 form（无 JS 也能提交）。不用 fieldset /
          legend——上面的七天按它们的数量计数，别打乱。min / max 只是
          提示，服务端保存时照样校验。 */}
      <Card>
        <h2 className="text-sm font-semibold">
          {t(lang, "worker.availability.unavailable.title")}
        </h2>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {t(lang, "worker.availability.unavailable.description")}
        </p>
        {/* noValidate：min/max 只是给日期选择器的提示，别让浏览器原生
            校验（rangeUnderflow）挡住提交——错误统一由服务端判、显示
            自己的文案（route 测试断言 400）。 */}
        <Form method="post" noValidate className="mt-3 flex items-end gap-2">
          <input type="hidden" name="intent" value="addUnavailable" />
          <label className="min-w-0 flex-1">
            <span className="mb-1.5 block text-[13px] text-muted-foreground">
              {t(lang, "worker.availability.unavailable.date")}
            </span>
            <Input
              type="date"
              name="date"
              min={dateMin}
              max={dateMax}
              autoComplete="off"
            />
          </label>
          <Button type="submit" variant="secondary" loading={submitting}>
            {t(lang, "worker.availability.unavailable.add")}
          </Button>
        </Form>
        {dateErrorKey !== undefined && (
          // aria-live=polite：读屏播报这个错误（写法同 Field）。
          <p aria-live="polite" className="mt-2 text-[13px] text-destructive">
            {t(lang, dateErrorKey)}
          </p>
        )}
        {unavailableDates.length === 0 ? (
          <p className="mt-3 text-[13px] text-muted-foreground">
            {t(lang, "worker.availability.unavailable.empty")}
          </p>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {unavailableDates.map(({ date, label }) => (
              <li
                key={date}
                data-testid={`unavailable-${date}`}
                className="flex items-center justify-between gap-2"
              >
                <span>{label}</span>
                <Form method="post">
                  <input
                    type="hidden"
                    name="intent"
                    value="removeUnavailable"
                  />
                  <input type="hidden" name="date" value={date} />
                  <Button type="submit" variant="ghost" loading={submitting}>
                    {t(lang, "worker.availability.remove")}
                  </Button>
                </Form>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
