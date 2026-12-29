// 注册 Organization 页（#2178，#1478 拆 2/7；ADR 0007）：Requester 填
// 名称、NZBN、GST 号（可空），提交走 registerOrganization——创建者自动
// 成为管理员（core 同一事务写组织与 admin 成员，#247），成功后跳回
// 「我的 Organization」列表。三个字段都是不可信输入：action 先用 core 的
// 三个校验函数（isValidOrganizationName / isValidNzbn / isValidGstNumber）
// 逐字段判断——与命令层同一套规则，不另写校验——400 时按字段回显错误与
// 原输入、不建组织；全部合法才调命令（core 校验完才写库，失败无副作用）。
// GST 号可空：键缺失或空串视为未填；其余值照校验，全角数字等一律不合法。
// 表单字段用 getAll 取「恰好一个字符串」：缺失、重复键、File 都按该字段
// 不合法拒（只取第一个会让「同一个合法值两遍」被静默放过，同
// warranty-dispute-form 的 claimId）。布局 loader 与页面 loader 并行跑，
// .data 请求直达本页 loader，所以角色门禁在本模块里自己做（app/routes.ts 注释）。
import {
  data,
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import type { Route } from "./+types/requester.organizations.new";

import { commandsFor } from "../auth/commands";
import { requireRole } from "../auth/session.server";
import {
  isValidGstNumber,
  isValidNzbn,
  isValidOrganizationName,
} from "../core/organization";
import { OrganizationNzbnTakenError } from "../core/ports";
import {
  getServerMarketplace,
  getServerOrganizations,
} from "../core/marketplace.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { t, type Lang } from "../i18n";
import { getLang } from "../i18n/lang.server";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, Input } from "../ui/field";
import { PageHeader } from "../ui/page-header";

type RegisterField = "name" | "nzbn" | "gstNumber";

/**
 * 字段错误：invalid 是格式不合法（缺失、重复键、File、校验不过同码）；
 * taken 只用于 nzbn——唯一约束判定已被别的组织注册（#3300）。
 */
export type RegisterFieldError = "invalid" | "taken";

/** 400 回显的原输入：取不到字符串的字段回显空串。 */
export type RegisterFormValues = Record<RegisterField, string>;

export type RegisterActionData = {
  errors: Partial<Record<RegisterField, RegisterFieldError>>;
  values: RegisterFormValues;
};

const EMPTY_VALUES: RegisterFormValues = { name: "", nzbn: "", gstNumber: "" };

/** nzbn 的字段文案：invalid 是格式提示，taken 是已被注册（#3300）。 */
function nzbnErrorMessage(lang: Lang, error: RegisterFieldError): string {
  if (error === "taken") {
    return t(lang, "organizations.new.error.nzbnTaken");
  }
  return t(lang, "organizations.new.error.nzbn");
}

/**
 * 表单字段的原始形态：键没出现（gstNumber 可空的合法形态）、恰好一个
 * 字符串、其余（重复键、File 值）。
 */
type OneValue =
  | { kind: "absent" }
  | { kind: "value"; value: string }
  | { kind: "broken" };

function oneValue(form: FormData, name: string): OneValue {
  const values = form.getAll(name);
  if (values.length === 0) {
    return { kind: "absent" };
  }
  if (values.length !== 1) {
    return { kind: "broken" };
  }
  const value = values[0];
  return typeof value === "string" ? { kind: "value", value } : { kind: "broken" };
}

/**
 * 解析注册表单：逐字段用 core 的校验函数判断（同一套规则），有任一字段
 * 不合法就整体拒绝（400 + 各字段错误 + 原输入），不产生部分副作用。
 * gstNumber 可空：键缺失或空串是合法的「未填」，解析结果里不带；别的
 * 值（含只有空白）必须过 isValidGstNumber。
 * 不导出：路由模块是客户端 bundle 的入口，多余的运行时导出会把
 * core/organization（经 auth/otp 引到 secret.server）拖进客户端图，
 * 构建直接报「Server-only module referenced by client」。loader / action
 * 会被框架从客户端构建剥掉，普通导出不会；测试经 route.action 走完整
 * action 路径，不走这里。
 */
function parseRegisterForm(form: FormData):
  | {
      ok: true;
      name: string;
      nzbn: string;
      gstNumber: string | undefined;
    }
  | { ok: false; errors: RegisterActionData["errors"]; values: RegisterFormValues } {
  const name = oneValue(form, "name");
  const nzbn = oneValue(form, "nzbn");
  const gst = oneValue(form, "gstNumber");
  const nameText = name.kind === "value" ? name.value : "";
  const nzbnText = nzbn.kind === "value" ? nzbn.value : "";
  const gstText = gst.kind === "value" ? gst.value : "";

  const errors: RegisterActionData["errors"] = {};
  if (name.kind !== "value" || !isValidOrganizationName(name.value)) {
    errors.name = "invalid";
  }
  if (nzbn.kind !== "value" || !isValidNzbn(nzbn.value)) {
    errors.nzbn = "invalid";
  }
  if (gst.kind === "broken") {
    errors.gstNumber = "invalid";
  } else if (gst.kind === "value" && gst.value !== "" && !isValidGstNumber(gst.value)) {
    errors.gstNumber = "invalid";
  }

  if (errors.name !== undefined || errors.nzbn !== undefined || errors.gstNumber !== undefined) {
    return { ok: false, errors, values: { name: nameText, nzbn: nzbnText, gstNumber: gstText } };
  }
  // errors 为空 ⇒ name / nzbn 都是合法字符串（校验收窄），gst 按「未填」
  // 归一成 undefined，命令层收到的输入与 core 的 register 契约一致。
  return {
    ok: true,
    name: nameText,
    nzbn: nzbnText,
    gstNumber: gst.kind === "value" && gst.value !== "" ? gst.value : undefined,
  };
}

export async function loader({ request }: Route.LoaderArgs) {
  // 布局 loader 与页面 loader 并行跑，本页必须自己挡（app/routes.ts 注释）。
  const user = await requireRole(request, "requester");
  return { lang: await getLang(request, { user }) };
}

export async function action({ request }: Route.ActionArgs) {
  // 先挡来源再动库。403 要 throw 交给 ErrorBoundary：return 裸 Response
  // 会变成 actionData（空 body 解析成 ""），组件取属性就 500（#226）。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    throw forbidden;
  }
  const user = await requireRole(request, "requester");
  const form = await readFormData(request);
  const parsed = parseRegisterForm(form);
  if (!parsed.ok) {
    return data(
      { errors: parsed.errors, values: parsed.values } satisfies RegisterActionData,
      { status: 400 },
    );
  }
  // 先挡来源、校验完输入，才动库（唯一可能失败的库操作就是 NZBN 撞
  // 唯一约束，#3300）：落败方拿 409 + errors.nzbn "taken" 回注册页
  // 改一改再提交，不冒成 500。错误按 instanceof 判断——命令层的
  // organizationErrorResponse 对未知错误原样 rethrow，这里收到的是
  // 仓库抛出的原对象；不经过 commands.ts 兜一层，避免改受保护的 auth/。
  try {
    await commandsFor(
      user,
      getServerMarketplace(),
      getServerOrganizations(),
    ).registerOrganization({
      name: parsed.name,
      nzbn: parsed.nzbn,
      ...(parsed.gstNumber === undefined ? {} : { gstNumber: parsed.gstNumber }),
    });
  } catch (error) {
    if (error instanceof OrganizationNzbnTakenError) {
      const errors: RegisterActionData["errors"] = { nzbn: "taken" };
      return data(
        {
          errors,
          values: {
            name: parsed.name,
            nzbn: parsed.nzbn,
            gstNumber: parsed.gstNumber ?? "",
          },
        } satisfies RegisterActionData,
        { status: 409 },
      );
    }
    throw error;
  }
  return redirect("/requester/organizations");
}

export function meta({ loaderData }: Route.MetaArgs) {
  // 302 / 403 时框架不走本模块的 meta，loaderData 回落默认语言 en。
  return [{ title: t(loaderData?.lang ?? "en", "organizations.new.metaTitle") }];
}

export default function RequesterOrganizationNew() {
  const { lang } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const submitting =
    navigation.state === "submitting" && navigation.formMethod === "POST";

  // actionData 只认对象：非对象值（如裸 Response 解析出的 ""）当作没有。
  const formResult = formResultOf(actionData);
  // 400（errors + values）时回填用户输入；首次进入是空表单。
  const values: RegisterFormValues = formResult?.values ?? EMPTY_VALUES;
  const errors = formResult?.errors ?? {};

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={t(lang, "organizations.new.title")}
        description={t(lang, "organizations.new.description")}
      />
      <Form method="post">
        <Card>
          <div className="flex flex-col gap-4">
            <Field label={t(lang, "organizations.new.field.name")} error={errors.name === undefined ? undefined : t(lang, "organizations.new.error.name")}>
              {(control) => (
                <Input
                  {...control}
                  name="name"
                  // 名称只作展示，地址栏与 id 都不用它；字符校验在
                  // parseRegisterForm（core 同一套规则），控件不设限制。
                  autoComplete="off"
                  defaultValue={values.name}
                />
              )}
            </Field>
            <Field
              label={t(lang, "organizations.new.field.nzbn")}
              help={t(lang, "organizations.new.field.nzbnHelp")}
              error={errors.nzbn === undefined ? undefined : nzbnErrorMessage(lang, errors.nzbn)}
            >
              {(control) => (
                <Input
                  {...control}
                  name="nzbn"
                  inputMode="numeric"
                  autoComplete="off"
                  defaultValue={values.nzbn}
                />
              )}
            </Field>
            <Field
              label={t(lang, "organizations.new.field.gstNumber")}
              help={t(lang, "organizations.new.field.gstNumberHelp")}
              error={errors.gstNumber === undefined ? undefined : t(lang, "organizations.new.error.gstNumber")}
            >
              {(control) => (
                <Input
                  {...control}
                  name="gstNumber"
                  inputMode="numeric"
                  autoComplete="off"
                  defaultValue={values.gstNumber}
                />
              )}
            </Field>
          </div>
          <div className="mt-6">
            <Button
              type="submit"
              loading={submitting}
              loadingLabel={t(lang, "organizations.new.submitting")}
            >
              {t(lang, "organizations.new.submit")}
            </Button>
          </div>
        </Card>
      </Form>
    </div>
  );
}
