// /login：手机号 + 验证码登录（#7 的决定，#74）。一个页面三种状态：
// 填手机号 → 填验证码 → 新号码选角色；action 按 intent 分派，成功后写
// 30 天 cookie 会话（app/auth/session.server）并跳 redirectTo 指向的
// 站内页面（#75：目标全程随查询参数 / 表单隐藏域携带，过 safeRedirectTo，
// 外站一律回落 /）。目标是缺省的 / 时改落角色首页（#1480 拆 1、#1524）：
// 已登录再打开 /login 也直接去角色首页；角色值是白名单外脏值的账号例外，
// 不跳转、渲染异常说明与退出登录（AUTH-039）。界面语言读 lang cookie
// （#76 的机制；登录页只有未登录用户看得到，不走 users.lang）。
import { Form, Link, data, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import type { Route } from "./+types/login";

import type { OtpService } from "../auth/otp-service";
import { getOtpService } from "../auth/otp.server";
import { loginRedirectTo, roleHomePath } from "../auth/role-home";
import {
  commitLogin,
  getCurrentUser,
  safeRedirectTo,
} from "../auth/session.server";
import { smsFailureLabel } from "../core/sms-failure-label";
import { isProduction } from "../env.server";
import { readFormData } from "../form.server";
import { formResultOf } from "../form-result";
import { rejectCrossSitePost } from "../http.server";
import { getLang } from "../i18n/lang.server";
import { t, type Lang, type MessageKey } from "../i18n";
import { SmsSendError } from "../sms/aws-sms-sender";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { InvalidRoleNotice } from "../ui/invalid-role-notice";
import { Field, Input } from "../ui/field";
import { PublicFooter } from "../ui/public-footer";

// 发码 / 验码的失败原因（从 OtpService 的返回类型里抽，接口变化时这里跟着变）。
type RequestCodeResult = Awaited<ReturnType<OtpService["requestCode"]>>;
type RequestFailReason = Extract<RequestCodeResult, { ok: false }>["reason"];
type VerifyFailReason = Exclude<
  Extract<Awaited<ReturnType<OtpService["verifyCode"]>>, { ok: false }>["reason"],
  "role_required"
>;

// 页面展示的三种状态；role_required 不算失败文案，而是切到选角色状态。
type Step = "phone" | "code" | "role";

interface ActionData {
  step: Step;
  phone?: string;
  code?: string;
  /** 已过 safeRedirectTo 的站内跳转目标，随每步表单隐藏域带回。 */
  redirectTo: string;
  // sms_failed 只在路由层产生（OtpService 遇到发送失败是抛 SmsSendError，
  // 不放进返回值），其余原因沿用 OtpService 的失败原因。
  error?: RequestFailReason | VerifyFailReason | "sms_failed";
  // 开发环境发码短信失败的标记（#2418）：不算错误，仍进验证码步骤，顶部
  // 提示用 dev-login-code-cli 取码。只有 action 在非生产环境才写这个值。
  notice?: "sms_failed_dev";
}

const ERROR_KEYS: Record<
  RequestFailReason | VerifyFailReason | "sms_failed",
  MessageKey
> = {
  invalid_phone: "auth.error.invalid_phone",
  too_soon: "auth.error.too_soon",
  no_challenge: "auth.error.no_challenge",
  expired: "auth.error.expired",
  too_many_attempts: "auth.error.too_many_attempts",
  wrong_code: "auth.error.wrong_code",
  role_not_allowed: "auth.error.role_not_allowed",
  sms_failed: "auth.error.sms_failed",
};

// 自助注册只给这两个角色；operator 只能由种子脚本建（#7 的决定）。
const SELF_SIGNUP_ROLES = ["requester", "worker"] as const;

function formString(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const redirectTo = safeRedirectTo(url.searchParams.get("redirectTo"));
  // 已登录就不再看登录页，直接回目标页；没带目标（或被收口成 /）时是角色首页。
  // 例外（AUTH-039，#3740）：角色值是白名单外的脏值（roleHomePath 回 /）时
  // 不论带不带 redirectTo 都不跳转——跳去角色首页会被 requireRole 403、跳回
  // / 又只是介绍页，都是静默把人赶走；改渲染异常说明与退出登录入口。
  const user = await getCurrentUser(request);
  if (user) {
    if (roleHomePath(user.role) === "/") {
      return {
        lang: await getLang(request, { user }),
        redirectTo,
        invalidRole: true,
      };
    }
    throw redirect(loginRedirectTo(redirectTo, user.role));
  }
  // 未登录：界面语言读 lang cookie；上面已查明未登录，传 undefined 免得
  // getLang 再读一次会话。
  return {
    lang: await getLang(request, { user: undefined }),
    redirectTo,
    invalidRole: false,
  };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能建立会话（login CSRF）：先挡来源，再动 OTP 和 cookie。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    // 保留 return 而不是 throw（#698 拆 3 的结论）：组件读 actionData
    // （step / error / phone），改成 throw 会让跨站请求改由 root
    // ErrorBoundary 渲染错误页，而不是回到登录页，是登录流程上的行为变化。
    // 裸 403 Response 的空 body 会被解析成 "" 交给组件，组件只认对象类型的
    // actionData（见 Login），非对象一律按没有 actionData 渲染初始状态。
    return forbidden;
  }
  const form = await readFormData(request);
  const intent = form.get("intent");
  // 目标来自查询参数 / 表单隐藏域，进任何返回值前先收口成站内路径。
  const redirectTo = safeRedirectTo(formString(form, "redirectTo"));
  const otp = getOtpService();

  if (intent === "request") {
    const phone = formString(form, "phone");
    let result: RequestCodeResult;
    try {
      result = await otp.requestCode(phone);
    } catch (error) {
      // 只把短信发送失败（凭据错 / 限流 / 超时，AwsSmsSender 归一到
      // SmsSendError）转成可理解的结果；挑战已落库、60 秒重发限制不变
      //（#671 的决定）。日志只打错误名和 AWS Reason 枚举，不打 message
      // 或整个 error 对象；其他异常（组装、配置、数据库）照常抛给
      // handleError 脱敏，不吞成 503。
      if (error instanceof SmsSendError) {
        console.error(`login requestCode: ${smsFailureLabel(error)}`);
        // 开发环境占位凭据发不出短信是常态（#2418）：仍进验证码步骤，
        // 提示用 dev-login-code-cli 取码（先落库再发短信，脚本推过 60 秒
        // 重发限制后重发会覆盖这条挑战）；生产维持 503 停在手机号步骤。
        if (!isProduction()) {
          return data<ActionData>(
            {
              step: "code",
              phone,
              redirectTo,
              notice: "sms_failed_dev",
            },
            { status: 200 },
          );
        }
        return data<ActionData>(
          { step: "phone", redirectTo, error: "sms_failed" },
          { status: 503 },
        );
      }
      throw error;
    }
    if (result.ok) {
      return data<ActionData>({ step: "code", phone, redirectTo });
    }
    return data<ActionData>(
      { step: "phone", redirectTo, error: result.reason },
      { status: 400 },
    );
  }

  if (intent === "verify") {
    const phone = formString(form, "phone");
    const code = formString(form, "code");
    const submitted = form.get("role");
    const role = SELF_SIGNUP_ROLES.find((option) => option === submitted);
    const result = await otp.verifyCode(phone, code, role);
    if (result.ok) {
      return redirect(loginRedirectTo(redirectTo, result.user.role), {
        headers: { "Set-Cookie": await commitLogin(request, result.user.id) },
      });
    }
    if (result.reason === "role_required") {
      // 新号码：带上同一个码切到选角色状态再提交（会多计一次尝试）。
      return data<ActionData>(
        { step: "role", phone, code, redirectTo },
        { status: 400 },
      );
    }
    return data<ActionData>(
      { step: "code", phone, redirectTo, error: result.reason },
      { status: 400 },
    );
  }

  // 未知 intent（含篡改）：回到第一步，不报服务器错误。
  return data<ActionData>({ step: "phone", redirectTo }, { status: 400 });
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "auth.login.metaTitle") }];
}

function PhoneStep({
  lang,
  redirectTo,
  error,
}: {
  lang: Lang;
  redirectTo: string;
  error?: ActionData["error"];
}) {
  // 发码在短信服务的同步路径上，最坏要等约 10 秒（2 次尝试 × 5 秒）：
  // 提交期间按钮进加载状态。只认 intent=request 的提交，验码的提交
  // 不影响这一步的按钮。
  const navigation = useNavigation();
  const sending =
    navigation.state === "submitting" &&
    navigation.formData?.get("intent") === "request";
  return (
    <Form method="post" className="flex flex-col gap-4">
      <input type="hidden" name="intent" value="request" />
      <input type="hidden" name="redirectTo" value={redirectTo} />
      <Field
        label={t(lang, "auth.phone.label")}
        help={t(lang, "auth.phone.help")}
        error={error ? t(lang, ERROR_KEYS[error]) : undefined}
      >
        {(control) => (
          <Input
            {...control}
            name="phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="021 000 0002"
            required
          />
        )}
      </Field>
      <Button
        type="submit"
        loading={sending}
        loadingLabel={t(lang, "auth.requestCode.sending")}
      >
        {sending
          ? t(lang, "auth.requestCode.sending")
          : t(lang, "auth.requestCode.submit")}
      </Button>
    </Form>
  );
}

function CodeStep({
  lang,
  phone,
  redirectTo,
  error,
  notice,
}: {
  lang: Lang;
  phone: string;
  redirectTo: string;
  error?: ActionData["error"];
  notice?: ActionData["notice"];
}) {
  return (
    <div className="flex flex-col gap-4">
      {/* 开发环境短信没发出去的提示（#2418）在步骤顶部，warning 不是
          destructive：登录还能继续，只是要走脚本取码。 */}
      {notice === "sms_failed_dev" ? (
        <Alert tone="warning">{t(lang, "auth.code.smsFailedDevNotice")}</Alert>
      ) : null}
      {error ? (
        <Alert tone="destructive">{t(lang, ERROR_KEYS[error])}</Alert>
      ) : null}
      <p className="text-sm text-muted-foreground">
        {t(lang, "auth.code.sentTo")}
      </p>
      <p className="font-medium">{phone}</p>
      <Form method="post" className="flex flex-col gap-4">
        <input type="hidden" name="intent" value="verify" />
        <input type="hidden" name="phone" value={phone} />
        <input type="hidden" name="redirectTo" value={redirectTo} />
        <Field label={t(lang, "auth.code.title")}>
          {(control) => (
            <Input
              {...control}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              required
            />
          )}
        </Field>
        {import.meta.env.DEV ? (
          <p
            data-testid="login-dev-hint"
            className="text-[13px] text-muted-foreground"
          >
            {t(lang, "auth.code.devHint")}
          </p>
        ) : null}
        <Button type="submit">{t(lang, "auth.code.submit")}</Button>
      </Form>
      {/* 换号码回到第一步时目标不能丢：带回查询参数。 */}
      <Link
        to={`/login?redirectTo=${encodeURIComponent(redirectTo)}`}
        className="text-center text-sm text-primary underline"
      >
        {t(lang, "auth.code.changePhone")}
      </Link>
    </div>
  );
}

function RoleStep({
  lang,
  phone,
  code,
  redirectTo,
}: {
  lang: Lang;
  phone: string;
  code: string;
  redirectTo: string;
}) {
  return (
    <div className="flex flex-col gap-4">
      <h2 className="text-lg font-semibold">{t(lang, "auth.role.title")}</h2>
      <p className="text-sm text-muted-foreground">
        {t(lang, "auth.role.description")}
      </p>
      <p className="font-medium">{phone}</p>
      <Form method="post" className="flex flex-col gap-3">
        <input type="hidden" name="intent" value="verify" />
        <input type="hidden" name="phone" value={phone} />
        <input type="hidden" name="code" value={code} />
        <input type="hidden" name="redirectTo" value={redirectTo} />
        {/* 新号码在这一步选角色建号（即注册）：提交前给出条款同意说明
            （#1735，只加说明不加勾选校验）。文字与《》标点全在字典里，en
            前缀末尾的空格不能 trim。 */}
        <p className="text-sm text-muted-foreground">
          {t(lang, "legal.login.agreePrefix")}
          <Link to="/terms" className="text-primary underline">
            {t(lang, "legal.link.terms")}
          </Link>
          {t(lang, "legal.login.agreeMiddle")}
          <Link to="/privacy" className="text-primary underline">
            {t(lang, "legal.link.privacy")}
          </Link>
          {t(lang, "legal.login.agreeSuffix")}
        </p>
        {SELF_SIGNUP_ROLES.map((role) => (
          <Button key={role} type="submit" name="role" value={role} variant="secondary">
            {t(lang, `auth.role.${role}`)}
          </Button>
        ))}
      </Form>
    </div>
  );
}

// 按 step 选出要渲染的那一步；phone 缺失时（不该发生）回到填手机号。
// redirectTo 优先取 action 返回值（POST 后），否则用 loader 的查询参数。
function renderStep(
  step: Step,
  actionData: ActionData | undefined,
  lang: Lang,
  redirectTo: string,
) {
  const phone = actionData?.phone;
  switch (step) {
    case "code":
      if (phone !== undefined) {
        return (
          <CodeStep
            lang={lang}
            phone={phone}
            redirectTo={redirectTo}
            error={actionData?.error}
            notice={actionData?.notice}
          />
        );
      }
      break;
    case "role":
      if (phone !== undefined) {
        return (
          <RoleStep
            lang={lang}
            phone={phone}
            code={actionData?.code ?? ""}
            redirectTo={redirectTo}
          />
        );
      }
      break;
    case "phone":
      break;
  }
  return <PhoneStep lang={lang} redirectTo={redirectTo} error={actionData?.error} />;
}

export default function Login() {
  const { lang, redirectTo: loaderRedirectTo, invalidRole } =
    useLoaderData<typeof loader>();
  const rawActionData = useActionData<typeof action>();
  // 只认对象类型的 actionData：action return 裸 403 Response 时空 body 被
  // 解析成 ""（#226），null 等退化值同样不读字段，按没有 actionData 处理，
  // 渲染初始登录状态。判断用共用的 formResultOf（#698：删掉判断时只有它
  // 的单测会红，渲染测试挡不住——renderStep 全是可选链）。
  const actionData = formResultOf(rawActionData);
  const step: Step = actionData?.step ?? "phone";
  const redirectTo = actionData?.redirectTo ?? loaderRedirectTo;

  // 页脚与 <main> 平级（mt-auto 贴底）：footer 在 main 之外才有 contentinfo
  // 角色（写法同 home.tsx）；语言用本路由 loader 的，页脚不进角色外壳。
  return (
    <>
      <main className="container mx-auto px-4 py-16">
        <Card className="mx-auto w-full max-w-sm">
          {/* 角色无效的已登录账号（AUTH-039）：异常说明与退出登录入口，不
              渲染手机号 / 验证码表单（发了验证码也进不去任何角色首页）。 */}
          {invalidRole ? (
            <div className="flex justify-center py-6">
              <InvalidRoleNotice lang={lang} />
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2 pb-6 text-center">
                <h1 className="text-2xl font-semibold">{t(lang, "auth.login.title")}</h1>
                <p className="text-sm text-muted-foreground">
                  {t(lang, "auth.login.description")}
                </p>
              </div>
              {renderStep(step, actionData, lang, redirectTo)}
            </>
          )}
        </Card>
      </main>
      <PublicFooter lang={lang} />
    </>
  );
}
