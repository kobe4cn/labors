// /operator/tiers（#604，Rating、Tier 与 Grab 限制 6b/11）：Operator 配置
// 四档 Tier 规则（晋升门槛与并发上限）的页面。普通运营和财务都放行
//（ADR 0006：只有 Payout、账本、Bonus、Recovery 归财务）。规则每次请求
// 现读现写，不在进程里缓存（多实例部署）；表单整体交给 parseTierRulesForm
//（#603）逐字段校验，非法输入 400 落字段并原样回填，不会撞到
// saveTierRules 的 TierRulesInvalidError。并发上限的执行（Grab 拦截）在
// #482，从 repo 读规则，本页只负责配置。
import { data, Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/operator.tiers";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import type { Tier, TierRule, User } from "../core/ports";
import { TIERS } from "../core/tier";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import type { Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import {
  parseTierRulesForm,
  type TierFieldError,
  type TierFieldKey,
  type TierFieldSuffix,
} from "../operator/tier-form";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：普通运营和财务都能配置 Tier 规则（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const rules = await getServerRepository().listTierRules();
  return { lang, rules };
}

/**
 * 平台级配置写操作的一条审计条目（#3104，ADR 0027）：操作人是当前
 * Operator，主体为空、平台范围、无理由；只记对象 id（global），不复制
 * 规则数值（配置表没有操作人字段，审计是唯一留痕）。
 */
function configEntry(operator: User, action: AuditAction): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: "tierRules", id: "global" },
    scopeOrganizationId: null,
    reason: null,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const operator = await requireOperator(request);
  const form = await readFormData(request);
  const parsed = parseTierRulesForm(form);
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values: parsed.values }, { status: 400 });
  }
  // 审计与写库同事务（#3104）。
  await getServerAuditLog().runAudited(
    [configEntry(operator, "tierRules.update")],
    () => getServerRepository().saveTierRules(parsed.rules),
  );
  return redirect("/operator/tiers");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 / 302 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "operator.tiers.metaTitle") }];
}

/** loader 下发的规则 → 表单输入串（平均分 null 是「这档不看」，输空串）。 */
function ruleToInput(rule: TierRule, suffix: TierFieldSuffix): string {
  switch (suffix) {
    case "minCompletedJobs":
      return String(rule.minCompletedJobs);
    case "minAverageRating":
      return rule.minAverageRating === null ? "" : String(rule.minAverageRating);
    case "requiresCredential":
      return rule.requiresCredential ? "on" : "";
    case "maxConcurrentAssignments":
      return String(rule.maxConcurrentAssignments);
  }
}

function errorText(lang: Lang, code: TierFieldError): string {
  return t(lang, `operator.tiers.error.${code}`);
}

export default function OperatorTiersPage() {
  const { lang, rules } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // 400（errors + values）时回填用户输入；首次进入回填 loader 的当前规则。
  // listTierRules 本身按档位从低到高返回，这里再排一次序防乱序传入。
  const rows = [...rules].sort(
    (a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier),
  );
  // actionData 经 formResultOf 只认对象：非对象值（如 ""）当作没有。
  const formResult = formResultOf(actionData);
  const errors = formResult?.errors ?? {};
  const errorFor = (key: TierFieldKey): string | undefined => {
    const code = errors[key];
    return code === undefined ? undefined : errorText(lang, code);
  };
  const valueFor = (tier: Tier, suffix: TierFieldSuffix): string =>
    formResult?.values[`${tier}.${suffix}`] ??
    ruleToInput(
      rows.find((rule) => rule.tier === tier) ?? {
        tier,
        minCompletedJobs: 0,
        minAverageRating: null,
        requiresCredential: false,
        maxConcurrentAssignments: 1,
      },
      suffix,
    );

  // 表格单元里的控件没有 Field 的可见 label（行首是档位名、表头是列名），
  // aria-label 把两者拼给读屏器；错误文字就近落在控件下方（同 Field）。
  const numberCell =
    (suffix: TierFieldSuffix, inputMode: "numeric" | "decimal") =>
    (rule: TierRule) => {
      const key = `${rule.tier}.${suffix}` as `${Tier}.${TierFieldSuffix}`;
      const error = errorFor(key);
      return (
        <div className="w-36">
          <Input
            name={key}
            aria-label={`${t(lang, `operator.tiers.tier.${rule.tier}`)} — ${t(
              lang,
              `operator.tiers.column.${suffix}`,
            )}`}
            inputMode={inputMode}
            defaultValue={valueFor(rule.tier, suffix)}
            aria-invalid={error === undefined ? undefined : "true"}
          />
          {error !== undefined && (
            <p className="mt-1.5 text-[13px] text-destructive">{error}</p>
          )}
        </div>
      );
    };

  const credentialCell = (rule: TierRule) => {
    const key = `${rule.tier}.requiresCredential` as `${Tier}.${TierFieldSuffix}`;
    const error = errorFor(key);
    return (
      <div className="w-36">
        {/* 未勾选时键不存在（按 false 解析）；勾选时恰好一个 "on"。 */}
        <input
          type="checkbox"
          name={key}
          value="on"
          defaultChecked={valueFor(rule.tier, "requiresCredential") === "on"}
          aria-label={`${t(lang, `operator.tiers.tier.${rule.tier}`)} — ${t(
            lang,
            "operator.tiers.column.requiresCredential",
          )}`}
          aria-invalid={error === undefined ? undefined : "true"}
          className="size-4 accent-primary"
        />
        {error !== undefined && (
          <p className="mt-1.5 text-[13px] text-destructive">{error}</p>
        )}
      </div>
    );
  };

  const columns: DataTableColumn<TierRule>[] = [
    // 行名列没有自己的表头键：行名（Newcomer…）自带语义，留空表头，
    // 不跨角色借用 worker 字典的键（#603 评论的同口径）。
    {
      key: "tier",
      header: null,
      // #814：390 下表格在容器内横滚，行名列会被表格布局压到一字一行
      // 竖排（中文档位名两字折两行），nowrap 保住水平可读；宽屏列宽
      // 充裕不受影响。
      render: (rule) => (
        <span className="whitespace-nowrap">
          {t(lang, `operator.tiers.tier.${rule.tier}`)}
        </span>
      ),
    },
    {
      key: "minCompletedJobs",
      header: t(lang, "operator.tiers.column.minCompletedJobs"),
      render: numberCell("minCompletedJobs", "numeric"),
    },
    {
      key: "minAverageRating",
      header: (
        <span>
          {t(lang, "operator.tiers.column.minAverageRating")}
          <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
            {t(lang, "operator.tiers.field.minAverageRatingHelp")}
          </span>
        </span>
      ),
      render: numberCell("minAverageRating", "decimal"),
    },
    {
      key: "requiresCredential",
      header: t(lang, "operator.tiers.column.requiresCredential"),
      render: credentialCell,
    },
    {
      key: "maxConcurrentAssignments",
      header: t(lang, "operator.tiers.column.maxConcurrentAssignments"),
      render: numberCell("maxConcurrentAssignments", "numeric"),
    },
  ];

  const formError = errorFor("form");

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.tiers.title")}
        description={t(lang, "operator.tiers.description")}
      />
      <Form method="post">
        <Card>
          {formError !== undefined && (
            <p className="mb-4 text-sm text-destructive">{formError}</p>
          )}
          <DataTable
            columns={columns}
            rows={rows}
            getRowKey={(rule) => rule.tier}
            // 四档规则恒有四行，空态走不到；键仍需传入。
            empty={null}
          />
          <div className="mt-6">
            {/* 保存按钮复用 categoryEdit 的键，不加保存成功提示（本票
               评论的代拍板：不为本页新增三语文案）。 */}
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
    </div>
  );
}
