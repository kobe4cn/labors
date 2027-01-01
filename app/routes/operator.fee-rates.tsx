// Operator 全局费率页（#2934 / #2936，费率 2a+2c/6，ADR 0033）：展示当前
// 生效的 Service Fee 与支付手续费、待生效的排期与历史排期；财务在页上排期
// 新费率与撤销未生效排期。排期只追加：同一生效时刻后录入的一条生效
// （effectiveFeeRates 同刻取 createdAt 最晚），前一条由 groupFeeRateSchedules
// 从数据推出 superseded，页面标「已被替代」，不加状态列；撤销 = 在同一生效
// 时刻追加一条「目标生效前一刻的值」，原排期由此标「已被替代」。
// 财务门禁（ADR 0006）：布局 loader 只挡非 Operator，这里 loader 与 action
// 各自 requireOperator(request, "finance")（两个 loader 并行执行，见
// app/routes.ts；action 的门禁不能靠页面隐藏表单）。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useLocation,
  useNavigation,
} from "react-router";
import { useState, type ReactNode } from "react";
import type { Route } from "./+types/operator.fee-rates";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  DEFAULT_FEE_RATES,
  effectiveFeeRates,
  groupFeeRateSchedules,
  type FeeRateScheduleRow,
} from "../core/fee-rates";
import type { ServiceFeeRate, User } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { formatDateTime } from "../i18n/datetime";
import { getLang } from "../i18n/lang.server";
import { bpsToInput, centsToInput } from "../i18n/money";
import { formatServiceFeeRate } from "../i18n/service-fee-format";
import { singleString } from "../operator/category-form";
import {
  feeRateFormErrors,
  feeRateFormPrefill,
  parseFeeRateForm,
  type FeeRateFormField,
  type FeeRateFormErrorCode,
} from "../operator/fee-rate-form";
import { loadUserNames } from "../operator/user-names";
import { labelOrShortId } from "../operator/short-id";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card, CardHeader, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** 页面路径：表单的 action 固定提交到这里（无查询参数），保存成功后
 *  redirect ?saved=1，之后的提交不再把成功参数带过去（#1896 同款）。 */
const PAGE_PATH = "/operator/fee-rates";

/** 一条费率的展示串：比例与固定额都是 0 时「不收」的叫法按费用分开
 *  （#3658 拆 2）——服务费用短叫法（复用 operator.categoryEdit.feeMode.off，
 *  #3426/#3480：服务费不收没有「平台承担」的对方），支付手续费仍用
 *  「不收（平台承担）」（GLOSSARY「Payment Fee」：设为 0 时由平台承担）；
 *  否则「x% + NZ$y」。 */
function rateText(
  rate: ServiceFeeRate,
  lang: Lang,
  kind: "serviceFee" | "paymentFee",
): string {
  if (rate.bps !== 0 || rate.fixed !== 0) {
    return formatServiceFeeRate(rate, lang);
  }
  return kind === "serviceFee"
    ? t(lang, "operator.categoryEdit.feeMode.off")
    : t(lang, "operator.feeRates.notCharged");
}

/** 排期表的一行：日期、费率在 loader 里按界面语言格式化成串（下发的是
 *  展示值不是 Date，同对账页下发名字的口径），录入人取显示名。 */
type FeeRateViewRow = {
  id: string;
  effectiveFrom: string;
  serviceFee: string;
  paymentFee: string;
  enteredBy: string;
  enteredAt: string;
  superseded: boolean;
};

function viewRow(
  row: FeeRateScheduleRow,
  lang: Lang,
  nameOf: (id: string) => string,
): FeeRateViewRow {
  return {
    id: row.id,
    effectiveFrom: formatDateTime(row.effectiveFrom, lang),
    serviceFee: rateText(row.rates.serviceFee, lang, "serviceFee"),
    paymentFee: rateText(row.rates.paymentFee, lang, "paymentFee"),
    // 迁移写入的初始行没有录入人（表示「系统」），不走批量取名。没设
    // displayName 的录入人（名字回落成 id 本身）显缩短 id（#3306）。
    enteredBy:
      row.createdBy === undefined
        ? t(lang, "operator.feeRates.enteredBy.system")
        : labelOrShortId(nameOf(row.createdBy), row.createdBy),
    enteredAt: formatDateTime(row.createdAt, lang),
    superseded: row.superseded,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  await requireOperator(request, "finance");
  const lang = await getLang(request);
  const repo = getServerRepository();
  // 查询次数固定（不随排期条数与录入人数增长，#2934）：排期一次全查，
  // 录入人名字合并去重后一次批量取（同 #1689 的 Worker 名）。没有录入人
  // （只有初始行）也照常调用，调用表保持一致。
  const schedules = await repo.listFeeRateSchedules();
  const now = new Date();
  const current = effectiveFeeRates(schedules, now);
  const { pending, history } = groupFeeRateSchedules(schedules, now);
  // 数字框的预填（#3041）：输入框预填当前生效值；某项当前是 0/0（不收，
  // ADR 0033 §1）时预填默认费率——取消勾选后直接得到默认值，重新排回
  // 正常费率不用手抄。
  const serviceFeePrefill =
    current.serviceFee.bps === 0 && current.serviceFee.fixed === 0
      ? DEFAULT_FEE_RATES.serviceFee
      : current.serviceFee;
  const paymentFeePrefill =
    current.paymentFee.bps === 0 && current.paymentFee.fixed === 0
      ? DEFAULT_FEE_RATES.paymentFee
      : current.paymentFee;
  // 「不收」勾选框的预填（#3079）：按「最新一条待生效排期（没有待生效就
  // 取当前生效）」判定，某项 0/0 就默认勾上——财务只改另一项直接提交时，
  // 这一项按 0/0 带回，不会在下一条排期里悄悄恢复收费。
  const formOff = feeRateFormPrefill(schedules, now);
  const nameOf = await loadUserNames(
    repo,
    schedules.flatMap((schedule) =>
      schedule.createdBy === undefined ? [] : [schedule.createdBy],
    ),
    lang,
  );
  // 保存成功的提示靠 URL 参数（#1112 decided：不能用进程内 flash，
  // 多实例约束）。
  const saved = new URL(request.url).searchParams.get("saved") === "1";
  return {
    lang,
    saved,
    current: {
      serviceFee: rateText(current.serviceFee, lang, "serviceFee"),
      paymentFee: rateText(current.paymentFee, lang, "paymentFee"),
    },
    // 待生效行下发 id：撤销表单把它放进隐藏字段（不整行展示裸 id）。
    pending: pending.map((row) => viewRow(row, lang, nameOf)),
    history: history.map((row) => viewRow(row, lang, nameOf)),
    // 四个数字框的预填值：400 重渲染时组件优先用用户提交的原值。
    formPrefill: {
      serviceFeePercent: bpsToInput(serviceFeePrefill.bps),
      serviceFeeFixed: centsToInput(serviceFeePrefill.fixed),
      paymentFeePercent: bpsToInput(paymentFeePrefill.bps),
      paymentFeeFixed: centsToInput(paymentFeePrefill.fixed),
    },
    // 两项「不收」勾选框的默认勾选：首次进入用，400 重渲染时组件优先用
    // 用户提交的勾选值（#3079）。
    formOff,
  };
}

/**
 * 配置写操作的一条审计条目（#3103，ADR 0027）：操作人是当前 Operator，
 * 主体为空（配置类没有数据主体）、平台范围、无理由；只记对象 id，不
 * 复制费率数值（写法照 operator.credential-types.tsx 的 configEntry）。
 */
function feeRateEntry(
  operator: User,
  action: AuditAction,
  id: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: "feeRateSchedule", id },
    scopeOrganizationId: null,
    reason: null,
  };
}

/** 排期（intent=schedule）的 400：错误落字段、原值回填。 */
type ScheduleRejection = {
  intent: "schedule";
  errors: Partial<Record<FeeRateFormField, FeeRateFormErrorCode>>;
  values: Record<FeeRateFormField, string>;
};

/** 撤销（intent=revoke）的 400：没有可撤销的目标，给一句整页提示。 */
type RevokeRejection = { intent: "revoke"; error: "notRevocable" };

/** 校验失败回 400、成功交给 action 包 redirect（同 operator.open-phases
 *  的写法：return data / return redirect，不混在 helper 里）。 */
type Outcome<Payload> = { ok: false; payload: Payload } | { ok: true };

async function scheduleFeeRates(
  form: FormData,
  user: User,
): Promise<Outcome<ScheduleRejection>> {
  const now = new Date();
  const parsed = parseFeeRateForm(form, now);
  if (!parsed.ok) {
    return {
      ok: false,
      payload: { intent: "schedule", errors: parsed.errors, values: parsed.values },
    };
  }
  // createdBy / createdAt 由 action 补（表单不收）：录入人是当前财务。
  const input = {
    effectiveFrom: parsed.effectiveFrom,
    rates: parsed.rates,
    createdBy: user.id,
    createdAt: now,
  };
  // 规则错误一次全报（#3810）：多处非法时每个字段各落自己的报错，不只
  // 显示第一处。
  const errors = feeRateFormErrors(input, now);
  if (Object.keys(errors).length > 0) {
    return {
      ok: false,
      payload: { intent: "schedule", errors, values: parsed.values },
    };
  }
  // 审计（#3103，ADR 0027）：排期与审计行同一事务落库（PG 的 runAudited
  // 走环境事务），对象 id 是新排期的 id；校验失败的 400 在上面就 return
  // 了。审计只记 id，不复制费率数值。
  await getServerAuditLog().runAudited(
    (r) => [feeRateEntry(user, "feeRate.schedule", r.id)],
    () => getServerRepository().appendFeeRateSchedule(input),
  );
  return { ok: true };
}

/**
 * 撤销一条未生效排期（ADR 0033 第 3 条）：不删行，在同一生效时刻追加
 * 一条「目标生效前 1ms 的生效值」，原排期由 groupFeeRateSchedules 由此
 * 标「已被替代」（同刻、createdAt 更晚）。createdAt 取
 * max(now, target.createdAt + 1ms)：同毫秒会让「严格更晚」判定失败。
 * 不加锁：最坏并发撤出两条同值追加行，生效结果不变（多条待生效时「当前
 * 值」按目标生效前一刻取，见 ADR 0033「追加当前值」）。
 */
async function revokeFeeRateSchedule(
  form: FormData,
  user: User,
): Promise<Outcome<RevokeRejection>> {
  const now = new Date();
  const repo = getServerRepository();
  const all = await repo.listFeeRateSchedules();
  const id = singleString(form, "id");
  const { pending } = groupFeeRateSchedules(all, now);
  // 目标必须还在待生效且未被替代：已生效（进了 history）、已被替代或
  // id 不存在（含控制字符等脏值）都 400 不写库。
  const target =
    id === null
      ? undefined
      : pending.find((row) => row.id === id && !row.superseded);
  if (target === undefined) {
    return {
      ok: false,
      payload: { intent: "revoke", error: "notRevocable" },
    };
  }
  // 审计（#3103，ADR 0027）：撤销与追加行同一事务落库；对象 id 是被撤销
  // 的排期 id（target），不是新追加那一行的 id——撤销记的是「撤了哪条」。
  // 没有可撤销目标时 400 在上面就 return 了。
  await getServerAuditLog().runAudited(
    [feeRateEntry(user, "feeRate.revoke", target.id)],
    () =>
      repo.appendFeeRateSchedule({
        effectiveFrom: target.effectiveFrom,
        rates: effectiveFeeRates(all, new Date(target.effectiveFrom.getTime() - 1)),
        createdBy: user.id,
        createdAt: new Date(Math.max(now.getTime(), target.createdAt.getTime() + 1)),
      }),
  );
  return { ok: true };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireOperator(request, "finance");
  const form = await readFormData(request);
  // 排期与撤销共用一个 action，按隐藏字段 intent 分流（#1896 同款）；
  // 其他 intent（含 File / 重复键）是篡改，400 交错误页。
  switch (singleString(form, "intent")) {
    case "schedule": {
      const result = await scheduleFeeRates(form, user);
      return result.ok
        ? redirect(`${PAGE_PATH}?saved=1`)
        : data(result.payload, { status: 400 });
    }
    case "revoke": {
      const result = await revokeFeeRateSchedule(form, user);
      return result.ok
        ? redirect(`${PAGE_PATH}?saved=1`)
        : data(result.payload, { status: 400 });
    }
    default:
      throw data(null, { status: 400 });
  }
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "operator.feeRates.metaTitle") }];
}

/** 已被替代的行整行弱化：数据还在（排期只追加），但不再生效。 */
function supersedeWrap(row: FeeRateViewRow, content: ReactNode) {
  return row.superseded ? (
    <span className="text-muted-foreground">{content}</span>
  ) : (
    content
  );
}

/** 排期表（待生效 / 历史共用）：生效时刻带「已被替代」标记，不加状态
 *  列。待生效多一列「撤销」——只对待生效且未被替代的行给撤销表单
 * （已生效 / 已被替代 / 历史行都不给，服务端同样挡，见 action）。 */
function scheduleColumns(
  lang: Lang,
  options: { withRevoke?: boolean } = {},
): DataTableColumn<FeeRateViewRow>[] {
  const columns: DataTableColumn<FeeRateViewRow>[] = [
    {
      key: "effectiveFrom",
      header: t(lang, "operator.feeRates.column.effectiveFrom"),
      render: (row) =>
        supersedeWrap(
          row,
          <>
            {row.effectiveFrom}
            {row.superseded ? (
              <span className="bg-muted text-muted-foreground ml-2 inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold">
                {t(lang, "operator.feeRates.superseded")}
              </span>
            ) : null}
          </>,
        ),
    },
    {
      key: "serviceFee",
      header: t(lang, "operator.feeRates.column.serviceFee"),
      align: "right",
      render: (row) => supersedeWrap(row, row.serviceFee),
    },
    {
      key: "paymentFee",
      header: t(lang, "operator.feeRates.column.paymentFee"),
      align: "right",
      render: (row) => supersedeWrap(row, row.paymentFee),
    },
    {
      key: "enteredBy",
      header: t(lang, "operator.feeRates.column.enteredBy"),
      render: (row) => supersedeWrap(row, row.enteredBy),
    },
    {
      key: "enteredAt",
      header: t(lang, "operator.feeRates.column.enteredAt"),
      render: (row) => supersedeWrap(row, row.enteredAt),
    },
  ];
  if (options.withRevoke) {
    columns.push({
      key: "revoke",
      header: "",
      render: (row) =>
        row.superseded ? null : (
          // 撤销也是改状态的 POST：intent 与 id 走隐藏字段，同源校验与
          // 财务门禁在 action 里做（不依赖页面只给这一个表单）。
          <Form method="post" action={PAGE_PATH}>
            <input type="hidden" name="intent" value="revoke" />
            <input type="hidden" name="id" value={row.id} />
            <Button type="submit" variant="secondary">
              {t(lang, "operator.feeRates.revoke")}
            </Button>
          </Form>
        ),
    });
  }
  return columns;
}

type ScheduleFormProps = {
  lang: Lang;
  scheduleForm: ScheduleRejection | undefined;
  formPrefill: Record<
    | "serviceFeePercent"
    | "serviceFeeFixed"
    | "paymentFeePercent"
    | "paymentFeeFixed",
    string
  >;
  formOff: { serviceFeeOff: boolean; paymentFeeOff: boolean };
  submitting: boolean;
};

/** 排期表单。父组件按导航 key 挂载：每次导航（含提交成功后的 redirect）
 *  都重新挂载，非受控输入框与勾选状态按当次的预填 / 回填重新初始化。 */
function ScheduleForm({
  lang,
  scheduleForm,
  formPrefill,
  formOff,
  submitting,
}: ScheduleFormProps) {
  const errors = scheduleForm?.errors ?? {};
  const errorFor = (field: FeeRateFormField): string | undefined => {
    const code = errors[field];
    return code === undefined
      ? undefined
      : t(lang, `operator.feeRates.error.${code}`);
  };
  const valueFor = (field: FeeRateFormField): string =>
    scheduleForm?.values[field] ?? "";
  // 四个数字框的回填（#3041）：400 时用用户提交的原值，否则用 loader
  // 按当前生效值下发的预填。
  const numberValueFor = (field: keyof typeof formPrefill): string =>
    scheduleForm?.values[field] ?? formPrefill[field];
  // 「不收」勾选框：勾上的那一项两个数字框禁用。400 重渲染时初值取服务端
  // 已知的提交值（SSR 与水合一致，勾选保持）；首次进入用 loader 按「最新
  // 一条待生效（没有就取当前生效）」下发的 formOff——0/0 的项默认勾上
  // （#3079），只改另一项直接提交时这项不会悄悄恢复收费。不能用 ??
  // 合并：400 时用户取消勾选回填的是空串，会被预填盖回勾上。
  const [serviceFeeOff, setServiceFeeOff] = useState(
    scheduleForm !== undefined
      ? scheduleForm.values.serviceFeeOff !== ""
      : formOff.serviceFeeOff,
  );
  const [paymentFeeOff, setPaymentFeeOff] = useState(
    scheduleForm !== undefined
      ? scheduleForm.values.paymentFeeOff !== ""
      : formOff.paymentFeeOff,
  );

  // 排期表单：生效日期与时间（新西兰时间）或勾「立即生效」，加四个数
  // （比例 / 固定额 × Service Fee / 支付手续费）。
  return (
    <Form method="post" action={PAGE_PATH}>
      {/* intent 分流必带：action 按 intent 分派排期 / 撤销（撤销表单
          同款，见 scheduleColumns）。 */}
      <input type="hidden" name="intent" value="schedule" />
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.form.title")}</CardTitle>
        </CardHeader>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(lang, "operator.feeRates.form.description")}
        </p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <Field
            label={t(lang, "operator.feeRates.form.effectiveDate")}
            error={errorFor("effectiveDate")}
          >
            {(control) => (
              <Input
                {...control}
                name="effectiveDate"
                type="date"
                defaultValue={valueFor("effectiveDate")}
              />
            )}
          </Field>
          <Field
            label={t(lang, "operator.feeRates.form.effectiveTime")}
            error={errorFor("effectiveTime")}
          >
            {(control) => (
              <Input
                {...control}
                name="effectiveTime"
                type="time"
                defaultValue={valueFor("effectiveTime")}
              />
            )}
          </Field>
          {/* 「不收（平台承担）」勾选框（#3041、#3079）：勾上那一项按
              0% + NZ$0.00 排期、两个数字框禁用（不依赖 JS；解析层以
              勾选框为准）。两项各一个、互不影响。无 JS 时默认勾上、
              取消勾选后输入框仍禁用（onChange 不跑）不会提交，action 对
              缺失数字框报 400 不写库——接受这一限制。 */}
          <label className="mt-4 flex min-h-11 items-center gap-2 text-sm text-foreground sm:col-span-2">
            <input
              type="checkbox"
              name="serviceFeeOff"
              value="on"
              defaultChecked={serviceFeeOff}
              onChange={(event) => setServiceFeeOff(event.target.checked)}
              className="size-4 accent-primary"
            />
            <span>
              {t(lang, "operator.feeRates.form.serviceFeeOff")}
            </span>
          </label>
          <Field
            label={t(lang, "operator.feeRates.form.serviceFeePercent")}
            error={errorFor("serviceFeePercent")}
            disabled={serviceFeeOff}
          >
            {(control) => (
              <Input
                {...control}
                name="serviceFeePercent"
                inputMode="decimal"
                defaultValue={numberValueFor("serviceFeePercent")}
              />
            )}
          </Field>
          <Field
            label={t(lang, "operator.feeRates.form.serviceFeeFixed")}
            error={errorFor("serviceFeeFixed")}
            disabled={serviceFeeOff}
          >
            {(control) => (
              <Input
                {...control}
                name="serviceFeeFixed"
                inputMode="decimal"
                defaultValue={numberValueFor("serviceFeeFixed")}
              />
            )}
          </Field>
          <label className="mt-4 flex min-h-11 items-center gap-2 text-sm text-foreground sm:col-span-2">
            <input
              type="checkbox"
              name="paymentFeeOff"
              value="on"
              defaultChecked={paymentFeeOff}
              onChange={(event) => setPaymentFeeOff(event.target.checked)}
              className="size-4 accent-primary"
            />
            <span>
              {t(lang, "operator.feeRates.form.paymentFeeOff")}
            </span>
          </label>
          <Field
            label={t(lang, "operator.feeRates.form.paymentFeePercent")}
            error={errorFor("paymentFeePercent")}
            disabled={paymentFeeOff}
          >
            {(control) => (
              <Input
                {...control}
                name="paymentFeePercent"
                inputMode="decimal"
                defaultValue={numberValueFor("paymentFeePercent")}
              />
            )}
          </Field>
          <Field
            label={t(lang, "operator.feeRates.form.paymentFeeFixed")}
            error={errorFor("paymentFeeFixed")}
            disabled={paymentFeeOff}
          >
            {(control) => (
              <Input
                {...control}
                name="paymentFeeFixed"
                inputMode="decimal"
                defaultValue={numberValueFor("paymentFeeFixed")}
              />
            )}
          </Field>
        </div>
        <label className="mt-4 flex min-h-11 items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            name="immediate"
            value="on"
            defaultChecked={valueFor("immediate") !== ""}
            className="size-4 accent-primary"
          />
          <span>{t(lang, "operator.feeRates.form.immediate")}</span>
        </label>
        <div className="mt-6">
          <Button
            type="submit"
            loading={submitting}
            loadingLabel={t(lang, "operator.categoryEdit.saving")}
          >
            {t(lang, "operator.categoryEdit.save")}
          </Button>
        </div>
      </Card>
    </Form>
  );
}

export default function OperatorFeeRatesPage() {
  const { lang, saved, current, pending, history, formPrefill, formOff } =
    useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const location = useLocation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // 400（errors + values）时回填用户输入；首次进入表单各框为空。
  // actionData 经 formResultOf 只认对象：非对象值（如 ""）当作没有。
  const formResult = formResultOf(actionData);
  const scheduleForm =
    formResult !== undefined && formResult.intent === "schedule"
      ? formResult
      : undefined;
  const revokeFailed =
    formResult !== undefined && formResult.intent === "revoke";
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.feeRates.title")}
        description={t(lang, "operator.feeRates.description")}
      />
      {/* 「当前生效」：每组费率一行标签 / 值，字号与 StatCard 的数值一致；
          值复用排期表的费率串（0 费率按列分开叫法，#3723）。 */}
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.current.title")}</CardTitle>
        </CardHeader>
        <dl className="mt-4 flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.feeRates.column.serviceFee")}
            </dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {current.serviceFee}
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-muted-foreground">
              {t(lang, "operator.feeRates.column.paymentFee")}
            </dt>
            <dd className="text-2xl font-semibold tabular-nums">
              {current.paymentFee}
            </dd>
          </div>
        </dl>
      </Card>
      {/* 本次提交 400（任一表单）说明没保存：即使 loader 数据仍带着上次
         的 saved（4xx 后不重跑 loader），也不显示成功提示，免得和字段
         错误同时出现、让人以为非法值已存上（#1896 同款）。 */}
      {saved && formResult === undefined ? (
        <Alert tone="success">{t(lang, "operator.feeRates.saved")}</Alert>
      ) : null}
      {revokeFailed ? (
        <Alert tone="destructive">{t(lang, "operator.feeRates.revokeError")}</Alert>
      ) : null}
      {/* 排期表单按导航 key 重挂载：提交成功 redirect 到 ?saved=1 是客户端
          导航、页面组件不重挂载，不加 key 时非受控输入框和勾选状态会留着
          上次的值；换 key 后按新 loader 的数字框预填与「不收」勾选预填
          （#3079：当前 0/0 的项默认勾上）重来（#3041）。400 时 actionData
          带回原值，重挂载照样回填。 */}
      <ScheduleForm
        key={location.key}
        lang={lang}
        scheduleForm={scheduleForm}
        formPrefill={formPrefill}
        formOff={formOff}
        submitting={submitting}
      />
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.pending.title")}</CardTitle>
        </CardHeader>
        <div className="mt-4">
          <DataTable
            columns={scheduleColumns(lang, { withRevoke: true })}
            rows={pending}
            getRowKey={(row) => row.id}
            empty={t(lang, "operator.feeRates.pending.empty")}
            // 手机宽度下名称列（sticky left）与撤销操作列（sticky right）
            // 首屏可见，中间列在表内横滚（#3669 宽表口径）。
            stickyLastColumn
          />
        </div>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t(lang, "operator.feeRates.history.title")}</CardTitle>
        </CardHeader>
        <div className="mt-4">
          <DataTable
            columns={scheduleColumns(lang)}
            rows={history}
            getRowKey={(row) => row.id}
            empty={t(lang, "operator.feeRates.history.empty")}
          />
        </div>
      </Card>
    </div>
  );
}
