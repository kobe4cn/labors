// Credential 类型维护页（#493，Credential 2/11）：Operator（普通运营和
// 财务都放行，ADR 0006）按 sortOrder 看到全部 Credential 类型（含停用），
// 在同一页新增类型（id + 两种语言名称，两种都必填，sortOrder 排最后、
// 建为启用）并停用 / 重新启用。停用只置 active = false，不删行——后续的
// Worker Credential 和 Job 引用类型 id（票 Watch out）。
// 不可信输入先过 validateCredentialTypeInput（#492）：非法字段 400 落
// 对应字段并回填原值，不建行；id 重复由 createCredentialType 返回
// duplicate-id（路由自己扩展错误码 duplicate，core 不含它），映射成
// 400，不覆盖已有行。切换先 getCredentialType 再 saveCredentialType：
// save 是 upsert，不先查的话伪造的 id 会建出新行。
import { useEffect, useRef, useState } from "react";
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/operator.credential-types";

import { requireOperator } from "../auth/session.server";
import type { AuditAction, AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import {
  validateCredentialTypeInput,
  type CredentialTypeField,
} from "../core/credential-type";
import type { User } from "../core/ports";
import { getServerRepository } from "../db/repository.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { singleString } from "../operator/category-form";
import { Button } from "../ui/button";
import { Card, CardTitle } from "../ui/card";
import { DataTable, type DataTableColumn } from "../ui/data-table";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

/** loader 下发给组件的行：展示串（名称、状态）已在服务端拼好。 */
type CredentialTypeRow = {
  id: string;
  nameEn: string;
  nameZhCn: string;
  status: string;
  active: boolean;
};

/** 新增表单的字段名与回填值（非字符串 / 重复键记空串，见 action）。 */
type NewTypeValues = { id: string; nameEn: string; nameZh: string };

/** action 400 时下发的错误（键沿用 core 的字段名，id 另有路由扩展的 duplicate）。 */
type NewTypeErrors = Partial<Record<CredentialTypeField, string>>;

/**
 * 配置写操作的一条审计条目（#3104，ADR 0027）：操作人是当前 Operator，
 * 主体为空、平台范围、无理由；只记对象 id，不复制配置数值（类型行里
 * 没有操作人字段，审计是唯一留痕）。
 */
function configEntry(
  operator: User,
  action: AuditAction,
  id: string,
): AuditEntry {
  return {
    actor: { kind: "user", userId: operator.id },
    action,
    subject: null,
    object: { type: "credentialType", id },
    scopeOrganizationId: null,
    reason: null,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  // 不传 permission：维护 Credential 类型不区分普通运营 / 财务（ADR 0006）。
  await requireOperator(request);
  const lang = await getLang(request);
  const types = await getServerRepository().listCredentialTypes();
  const rows: CredentialTypeRow[] = types.map((type) => ({
    id: type.id,
    nameEn: type.names.en,
    nameZhCn: type.names["zh-CN"],
    status: t(
      lang,
      type.active ? "category.status.active" : "category.status.inactive",
    ),
    active: type.active,
  }));
  return { lang, rows };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库（同 app/routes/operator.categories.new.tsx）。403 要
  // throw 交给 ErrorBoundary：return 裸 Response 会变成 actionData（空
  // body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const operator = await requireOperator(request);
  const repo = getServerRepository();
  const auditLog = getServerAuditLog();
  const form = await readFormData(request);

  // 停用 / 启用分支（写法同 app/routes/operator.categories.$categoryId.tsx）：
  // 表单带 intent 键就走本分支。值严格相等且恰好一个（getAll）——空串、
  // 大小写变体、重复键一律 400，不能把这类表单当新增处理。
  if (form.has("intent")) {
    const intents = form.getAll("intent");
    const intent = intents.length === 1 ? intents[0] : undefined;
    if (intent !== "deactivate" && intent !== "activate") {
      return data(null, { status: 400 });
    }
    const id = singleString(form, "id");
    if (id === null) {
      return data(null, { status: 400 });
    }
    const existing = await repo.getCredentialType(id);
    if (existing === undefined) {
      // saveCredentialType 是 upsert：不先查就存，伪造的 id 会建出新行。
      throw data(null, { status: 404 });
    }
    // 审计与写库同事务（#3104）：activate / deactivate 都记
    // credentialType.update（动作码清单里没有单独的切换码）。
    await auditLog.runAudited(
      [configEntry(operator, "credentialType.update", existing.id)],
      () => repo.saveCredentialType({ ...existing, active: intent === "activate" }),
    );
    return redirect("/operator/credential-types");
  }

  // 新增分支：singleString 保证单值字符串（File / 重复键得 null），null
  // 交给 validateCredentialTypeInput 按「非字符串」记 invalid，回填值记空串。
  const rawId = singleString(form, "id");
  const rawNameEn = singleString(form, "nameEn");
  const rawNameZh = singleString(form, "nameZh");
  const values: NewTypeValues = {
    id: rawId ?? "",
    nameEn: rawNameEn ?? "",
    nameZh: rawNameZh ?? "",
  };
  // sortOrder 必须显式算 max + 1：缺省落 0 会排到最前（票 Watch out）。
  // 列表含停用的全部类型（sortOrder 不因停用让位），空列表取 1。
  const all = await repo.listCredentialTypes();
  const sortOrder = all.reduce((max, c) => Math.max(max, c.sortOrder), 0) + 1;
  const parsed = validateCredentialTypeInput({
    id: rawId,
    names: { en: rawNameEn, "zh-CN": rawNameZh },
    sortOrder,
    active: true,
  });
  if (!parsed.ok) {
    return data({ errors: parsed.errors, values }, { status: 400 });
  }
  // 重复 id 走 onConflictDoNothing 返回 { ok: false }：回调返回 [] 不写
  // 审计——已有行没动，不算一次配置变更。
  const created = await auditLog.runAudited(
    (r) => (r.ok ? [configEntry(operator, "credentialType.create", r.type.id)] : []),
    () => repo.createCredentialType(parsed.value),
  );
  if (!created.ok) {
    // duplicate-id：已有行不动（createCredentialType 只插入），落回表单提示。
    return data(
      { errors: { id: "duplicate" }, values } satisfies {
        errors: NewTypeErrors;
        values: NewTypeValues;
      },
      { status: 400 },
    );
  }
  return redirect("/operator/credential-types");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 403 时框架不走本模块的 meta，loaderData 回退默认语言 en。
  return [
    { title: t(loaderData?.lang ?? "en", "operator.credentialTypes.metaTitle") },
  ];
}

export default function OperatorCredentialTypesPage() {
  const { lang, rows } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";
  // 切换分支的提交（intent 键）：行内按钮转圈，新增表单不转。
  const submittingToggle = submitting && navigation.formData?.has("intent") === true;

  // 新增表单是非受控输入，defaultValue 取 action 回传的原值（400 回填
  // 契约，见 action）。defaultValue 只在挂载时生效，所以每来一份新的
  // action 结果就换 <Form> 的 key 重挂，让回填值重新生效；之后用户可以
  // 自由修改再提交（受控输入绑在 actionData 上会改不动，#493 review）。
  // 成功新增会 redirect 回本页、组件不卸载，actionData 若原本就是
  // undefined 则 key 不变、输入框会留着旧 id 引导重复提交撞 duplicate，
  // 所以提交结束且没有 400 数据时 reset 表单。
  // actionData 只认对象（#226，写法同 operator.tiers.tsx）：action 曾
  // return 裸 403 Response，空 body 会以 "" 传进来。下面的 key 比较、
  // reset 判断和回填都走 formResult，"" / null 一律按没有 action 数据
  // 处理，不会让表单重挂或重置。
  const formResult = formResultOf(actionData);
  const formRef = useRef<HTMLFormElement>(null);
  const [seenActionData, setSeenActionData] = useState(formResult);
  const [formKey, setFormKey] = useState(0);
  if (seenActionData !== formResult) {
    setSeenActionData(formResult);
    setFormKey((key) => key + 1);
  }
  const filled: NewTypeValues = formResult?.values ?? {
    id: "",
    nameEn: "",
    nameZh: "",
  };
  const creating =
    navigation.state !== "idle" &&
    navigation.formMethod === "POST" &&
    navigation.formData?.has("intent") !== true;
  const wasCreatingRef = useRef(false);
  useEffect(() => {
    if (wasCreatingRef.current && !creating && !formResult) {
      formRef.current?.reset();
    }
    wasCreatingRef.current = creating;
  }, [creating, formResult]);
  const errors: NewTypeErrors = formResult?.errors ?? {};
  // id 与名称（core 的错误码）各走一套文案；duplicate 是路由自己扩展的。
  const errorForId = (): string | undefined => {
    const code = errors.id;
    if (code === undefined) {
      return undefined;
    }
    if (code === "reserved" || code === "duplicate") {
      return t(lang, `operator.credentialTypes.error.${code}`);
    }
    return t(lang, "operator.credentialTypes.error.invalid");
  };
  const errorForName = (
    field: "name.en" | "name.zh-CN",
  ): string | undefined => {
    const code = errors[field];
    if (code === undefined) {
      return undefined;
    }
    if (
      code === "nameRequired" ||
      code === "nameInvalid" ||
      code === "nameTooLong"
    ) {
      return t(lang, `operator.credentialTypes.error.${code}`);
    }
    return t(lang, "operator.credentialTypes.error.nameInvalid");
  };

  const columns: DataTableColumn<CredentialTypeRow>[] = [
    {
      key: "id",
      header: t(lang, "operator.credentialTypes.column.id"),
      render: (row) => <span className="font-mono text-xs">{row.id}</span>,
    },
    {
      key: "nameEn",
      header: t(lang, "operator.credentialTypes.column.nameEn"),
      render: (row) => <span className="font-medium">{row.nameEn}</span>,
    },
    {
      key: "nameZhCn",
      header: t(lang, "operator.credentialTypes.column.nameZhCn"),
      render: (row) => <span className="font-medium">{row.nameZhCn}</span>,
    },
    {
      key: "status",
      header: t(lang, "operator.credentialTypes.column.status"),
      render: (row) => row.status,
    },
    {
      key: "actions",
      header: t(lang, "operator.credentialTypes.column.actions"),
      render: (row) => (
        // 行内切换单独一个表单：不混进新增表单（400 回填依赖 errors /
        // values 的形状，同编辑页的做法）。id 用隐藏字段带上。
        <Form method="post" className="inline">
          <input type="hidden" name="id" value={row.id} />
          <Button
            type="submit"
            name="intent"
            value={row.active ? "deactivate" : "activate"}
            variant={row.active ? "destructive" : "secondary"}
            size="md"
            // 只有正在提交的那一行转圈，其他行不受影响。
            loading={
              submittingToggle && navigation.formData?.get("id") === row.id
            }
            loadingLabel={
              row.active
                ? t(lang, "operator.credentialTypes.deactivate")
                : t(lang, "operator.credentialTypes.activate")
            }
          >
            {row.active
              ? t(lang, "operator.credentialTypes.deactivate")
              : t(lang, "operator.credentialTypes.activate")}
          </Button>
        </Form>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "operator.credentialTypes.title")}
        description={t(lang, "operator.credentialTypes.description")}
      />
      <DataTable
        columns={columns}
        rows={rows}
        getRowKey={(row) => row.id}
        empty={t(lang, "operator.credentialTypes.empty")}
      />
      <Form method="post" key={formKey} ref={formRef}>
        <Card>
          <CardTitle>
            {t(lang, "operator.credentialTypes.section.new")}
          </CardTitle>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field
              label={t(lang, "operator.credentialTypes.field.id")}
              help={t(lang, "operator.credentialTypes.field.idHelp")}
              error={errorForId()}
            >
              {(control) => (
                <Input
                  {...control}
                  name="id"
                  // id 只作文本渲染与引用键，字符校验在
                  // validateCredentialTypeInput（见模块头注释）。
                  autoComplete="off"
                  defaultValue={filled.id}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.credentialTypes.field.nameEn")}
              help={t(lang, "operator.credentialTypes.field.nameHelp")}
              error={errorForName("name.en")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="nameEn"
                  defaultValue={filled.nameEn}
                />
              )}
            </Field>
            <Field
              label={t(lang, "operator.credentialTypes.field.nameZhCn")}
              help={t(lang, "operator.credentialTypes.field.nameHelp")}
              error={errorForName("name.zh-CN")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="nameZh"
                  defaultValue={filled.nameZh}
                />
              )}
            </Field>
          </div>
          <div className="mt-6">
            <Button
              type="submit"
              loading={submitting && !submittingToggle}
              loadingLabel={t(lang, "operator.credentialTypes.creating")}
            >
              {t(lang, "operator.credentialTypes.create")}
            </Button>
          </div>
        </Card>
      </Form>
    </div>
  );
}
