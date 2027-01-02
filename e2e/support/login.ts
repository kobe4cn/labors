// e2e 登录辅助（#194，方式见 #190 的 sandcastle:decided 评论）：生产构建下
// isProduction() 构建时固定为 true，点 UI 的「Send code」会走 AWS 短信
// （#796；e2e 配的是假凭据，会被 AWS 拒绝），日志里也不会有验证码。所以发码由测试进程
// 直调 createOtpService（fake 短信、同一个库、同一个 SESSION_SECRET 派生
// 的 HMAC 密钥，哈希与服务端一致），浏览器只提交 intent=verify 的原生
// 表单——走的仍是真实的 /login action、真实 verifyCode 和会话 cookie。
import { expect, type Page } from "@playwright/test";

import { createOtpService } from "../../app/auth/otp-service";
import { FakeSmsSender } from "../../app/core/fakes";
import { repo } from "./db";
import { waitForHydration } from "./navigation";

/** 已登录的默认落点：三个角色的首页之一（#1524）。 */
const ROLE_HOME_URL = /\/(requester|worker|operator)\/jobs$/;

/**
 * 让 page 以 phone 登录并落到 redirectTo；redirectTo 是 / 时登录后落的是
 * 角色首页（#1524），这里只断言落在三个角色首页之一（辅助函数不知道账号
 * 的角色），各角色落到哪个首页由 role-home.spec.ts 按角色断言。发码有
 * 60 秒限频（RESEND_INTERVAL_MS），每个账号整场 e2e 只登录一次，后续步骤
 * 复用同一个 page 或 storageState。
 *
 * landing 覆盖落点断言（字符串按 baseURL 解析）：默认就是 redirectTo（是 /
 * 时为角色首页）。角色值是白名单外脏值的账号登录后落回 / 而不是角色首页，
 * 这种账号要显式传 landing。
 */
export async function login(
  page: Page,
  phone: string,
  redirectTo: string,
  landing?: string | RegExp,
): Promise<void> {
  const sms = new FakeSmsSender();
  // 真实墙钟：挑战有效期从现在起算（写法同 drive-otp.ts）。
  const otp = createOtpService({ repo, clock: { now: () => new Date() }, sms });
  const requested = await otp.requestCode(phone);
  if (!requested.ok) {
    throw new Error(`requestCode 失败：${JSON.stringify(requested)}`);
  }
  const message = sms.sent.at(-1)?.message ?? "";
  const code = message.match(/(\d{6})/)?.[1];
  if (!code) {
    throw new Error(`短信里取不出 6 位验证码：${message}`);
  }

  await page.goto("/login");
  const origin = new URL(page.url()).origin;
  // 现建原生表单提交：不点 UI（生产构建下发码一步必然失败，#900 起返回 503），只让浏览器
  // 走真实的 verify action 与同源校验（表单 POST 自带本站 Origin）。
  await page.evaluate(
    ({ phone, code, redirectTo }) => {
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/login";
      for (const [name, value] of Object.entries({
        intent: "verify",
        phone,
        code,
        redirectTo,
      })) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    },
    { phone, code, redirectTo },
  );
  // 落点断言用慢断言超时（写法同 main-flow 的 { timeout: 15_000 }）：
  // POST verify → 302 → GET 落点，CI 慢机上 5 秒默认值偶发不够（#3829）。
  await expect(page).toHaveURL(
    landing ?? (redirectTo === "/" ? ROLE_HOME_URL : `${origin}${redirectTo}`),
    { timeout: 15_000 },
  );
  // 落点已水合再返回：调用方下一步常是填表单、点按钮（受控控件水合前
  // 操作会被水合改回初始值，#3507）或 switchLang，提前返回会撞上水合
  // 窗口。loginSoon 自动受益。
  await waitForHydration(page);
}

/**
 * login 的一层兜底：发码有 60 秒限频（RESEND_INTERVAL_MS），用例重试或
 * worker 重启后的重跑会对同一号码再次发码、撞上上一轮的 lastSentAt 返回
 * too_soon。too_soon 没写挑战、没发短信，等出窗口（61 秒，多留 1 秒余量）
 * 重试一次即可；其余错误原样抛。
 */
export async function loginSoon(
  page: Page,
  phone: string,
  redirectTo: string,
): Promise<void> {
  try {
    await login(page, phone, redirectTo);
  } catch (error) {
    if (!String(error).includes("too_soon")) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 61_000));
    await login(page, phone, redirectTo);
  }
}

/**
 * 调用 loginSoon 的 hook / 用例要留的超时预算（#3940）：它撞上 too_soon
 * 时要等满 61 秒再登录一次，而 hook 和用例默认都只给 30 秒，不放宽的话
 * 等不到重试就先超时、后面几轮跟着连锁失败。在登录所在的 beforeAll 或
 * 用例体里 `test.setTimeout(LOGIN_SOON_TIMEOUT_MS)`，其余用例不用放宽。
 */
export const LOGIN_SOON_TIMEOUT_MS = 120_000;
