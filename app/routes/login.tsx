// /login：手机号 + 验证码登录（#7 的决定，#74）。一个页面三种状态：
// 填手机号 → 填验证码 → 新号码选角色；action 按 intent 分派，成功后写
// 30 天 cookie 会话（app/auth/session.server）并跳首页。语言暂时用
// resolveLang(undefined)（默认英文），语言偏好在 #76 接入。
import { Form, Link, data, redirect, useActionData, useLoaderData } from "react-router";
import type { Route } from "./+types/login";

import type { OtpService } from "../auth/otp-service";
import { getOtpService } from "../auth/otp.server";
import { commitLogin, getCurrentUser } from "../auth/session.server";
import { rejectCrossSitePost } from "../http.server";
import { resolveLang, t, type MessageKey } from "../i18n";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Field, Input } from "../ui/field";

// 发码 / 验码的失败原因（从 OtpService 的返回类型里抽，接口变化时这里跟着变）。
type RequestFailReason = Extract<
  Awaited<ReturnType<OtpService["requestCode"]>>,
  { ok: false }
>["reason"];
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
  error?: RequestFailReason | VerifyFailReason;
}

const ERROR_KEYS: Record<RequestFailReason | VerifyFailReason, MessageKey> = {
  invalid_phone: "auth.error.invalid_phone",
  too_soon: "auth.error.too_soon",
  no_challenge: "auth.error.no_challenge",
  expired: "auth.error.expired",
  too_many_attempts: "auth.error.too_many_attempts",
  wrong_code: "auth.error.wrong_code",
  role_not_allowed: "auth.error.role_not_allowed",
};

// 自助注册只给这两个角色；operator 只能由种子脚本建（#7 的决定）。
const SELF_SIGNUP_ROLES = ["requester", "worker"] as const;

function formString(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

export async function loader({ request }: Route.LoaderArgs) {
  // 已登录就不再看登录页。
  if (await getCurrentUser(request)) {
    throw redirect("/");
  }
  return { lang: resolveLang(undefined) };
}

export async function action({ request }: Route.ActionArgs) {
  // 跨站 POST 不能建立会话（login CSRF）：先挡来源，再动 OTP 和 cookie。
  const forbidden = rejectCrossSitePost(request);
  if (forbidden) {
    return forbidden;
  }
  const form = await request.formData();
  const intent = form.get("intent");
  const otp = getOtpService();

  if (intent === "request") {
    const phone = formString(form, "phone");
    const result = await otp.requestCode(phone);
    if (result.ok) {
      return data<ActionData>({ step: "code", phone });
    }
    return data<ActionData>({ step: "phone", error: result.reason }, { status: 400 });
  }

  if (intent === "verify") {
    const phone = formString(form, "phone");
    const code = formString(form, "code");
    const submitted = form.get("role");
    const role = SELF_SIGNUP_ROLES.find((option) => option === submitted);
    const result = await otp.verifyCode(phone, code, role);
    if (result.ok) {
      return redirect("/", {
        headers: { "Set-Cookie": await commitLogin(request, result.user.id) },
      });
    }
    if (result.reason === "role_required") {
      // 新号码：带上同一个码切到选角色状态再提交（会多计一次尝试）。
      return data<ActionData>({ step: "role", phone, code }, { status: 400 });
    }
    return data<ActionData>(
      { step: "code", phone, error: result.reason },
      { status: 400 },
    );
  }

  // 未知 intent（含篡改）：回到第一步，不报服务器错误。
  return data<ActionData>({ step: "phone" }, { status: 400 });
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: t(loaderData.lang, "auth.login.metaTitle") }];
}

function PhoneStep({ lang, error }: { lang: ReturnType<typeof resolveLang>; error?: ActionData["error"] }) {
  return (
    <Form method="post" className="flex flex-col gap-4">
      <input type="hidden" name="intent" value="request" />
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
      <Button type="submit">
        {t(lang, "auth.requestCode.submit")}
      </Button>
    </Form>
  );
}

function CodeStep({
  lang,
  phone,
  error,
}: {
  lang: ReturnType<typeof resolveLang>;
  phone: string;
  error?: ActionData["error"];
}) {
  return (
    <div className="flex flex-col gap-4">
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
          <p className="text-[13px] text-muted-foreground">
            {t(lang, "auth.code.devHint")}
          </p>
        ) : null}
        <Button type="submit">{t(lang, "auth.code.submit")}</Button>
      </Form>
      <Link to="/login" className="text-center text-sm text-primary underline">
        {t(lang, "auth.code.changePhone")}
      </Link>
    </div>
  );
}

function RoleStep({
  lang,
  phone,
  code,
}: {
  lang: ReturnType<typeof resolveLang>;
  phone: string;
  code: string;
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
function renderStep(
  step: Step,
  actionData: ActionData | undefined,
  lang: ReturnType<typeof resolveLang>,
) {
  const phone = actionData?.phone;
  switch (step) {
    case "code":
      if (phone !== undefined) {
        return <CodeStep lang={lang} phone={phone} error={actionData?.error} />;
      }
      break;
    case "role":
      if (phone !== undefined) {
        return <RoleStep lang={lang} phone={phone} code={actionData?.code ?? ""} />;
      }
      break;
    case "phone":
      break;
  }
  return <PhoneStep lang={lang} error={actionData?.error} />;
}

export default function Login() {
  const { lang } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const step: Step = actionData?.step ?? "phone";

  return (
    <main className="container mx-auto px-4 py-16">
      <Card className="mx-auto w-full max-w-sm">
        <div className="flex flex-col gap-2 pb-6 text-center">
          <h1 className="text-2xl font-semibold">{t(lang, "auth.login.title")}</h1>
          <p className="text-sm text-muted-foreground">
            {t(lang, "auth.login.description")}
          </p>
        </div>
        {renderStep(step, actionData, lang)}
      </Card>
    </main>
  );
}
