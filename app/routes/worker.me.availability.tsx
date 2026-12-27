// Worker 的「我的可工作时间」设置页 /worker/me/availability（#3164，父
// 议题 #3111 拆 2/2，GLOSSARY「Availability」）：从「我的」页进入，按
// 周一…周日列出七天，每天可加多个时间段、删时间段，保存是整份覆盖
// weekly。内容校验全部走 #3163 的 parseWeeklySlots，本页不另写规则；校
// 验失败返回 400、错误显示在对应那天下方、库里不变。unavailableDates 本
// 页不改：保存前先读原值原样带回（直接写 [] 会抹掉 #3112 要加的不可用
// 日期）。保存成功提示靠 URL 参数（?saved=1，多实例约束不能用进程内
// flash，写法同 worker.me.auto-grab）；workerId 只取会话里的 user.id，
// 绝不从表单读；不做任何进程内缓存（多实例）。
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
import type { WorkerAvailabilitySlot } from "../core/ports/worker-profile";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { rejectCrossSitePost } from "../http.server";
import { t, type MessageKey } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  AVAILABILITY_ERROR,
  MAX_SLOTS_PER_DAY,
  parseWeeklySlots,
} from "../worker/availability-form";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** 一行时段输入的原样值（空串 = 没填）；两边都空的行 parser 会忽略。 */
interface SlotRow {
  start: string;
  end: string;
}

// 与 availability-form.ts 的 SLOT_FIELD 同形（那边刻意不导出，照抄同一
// 份，改其中一处要同步）。
const SLOT_FIELD = /^slot\.(\d)\.(\d+)\.(start|end)$/;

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

/** 定长 "HH:MM" 的字典序即时间序（写法同 availability-form.ts）。 */
function compareTime(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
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

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "worker");
  const lang = await getLang(request);
  const availability = await getServerRepository().getWorkerAvailability(
    user.id,
  );
  return {
    lang,
    // 保存成功的提示靠 URL 参数（多实例约束，写法同 worker.me.auto-grab）。
    saved: new URL(request.url).searchParams.get("saved") === "1",
    weekly: availability?.weekly ?? [],
  };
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
  const parsed = parseWeeklySlots(form);
  if (!parsed.ok) {
    // 400：errors 的 key 是 day.<n>、值是完整 i18n key，显示在那天下方；
    // 行按 FormData 原样收集回填，库里保持旧值（没写）。
    return data(
      { errors: parsed.errors, rows: collectRows(form) },
      { status: 400 },
    );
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

/** AVAILABILITY_ERROR 的值就是这几个 i18n key：把 parser 给的
 * Record<string, string> 值安全收窄成 MessageKey（不盲断言）。 */
const AVAILABILITY_ERROR_KEYS: readonly string[] = [
  AVAILABILITY_ERROR.order,
  AVAILABILITY_ERROR.overlap,
  AVAILABILITY_ERROR.tooMany,
  AVAILABILITY_ERROR.format,
];

function errorKey(code: string): MessageKey | undefined {
  return AVAILABILITY_ERROR_KEYS.includes(code)
    ? (code as MessageKey)
    : undefined;
}

export default function WorkerAvailabilityPage() {
  const { lang, saved, weekly } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  const errors: Record<string, string> = actionData?.errors ?? {};

  // 行状态（受控输入）：增删行直接改状态，值不会像 defaultValue 那样在
  // 重排后串行。初值在 400 时用 action 收集的行——无 JS 的整页重渲染以
  // 它重挂；JS 在时组件不重挂，状态本就等于刚提交的值，不受影响。其余
  // 时候来自已存的 weekly。
  const [rows, setRows] = useState<SlotRow[][]>(() =>
    actionData !== undefined ? actionData.rows : rowsFromWeekly(weekly),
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
    </div>
  );
}
