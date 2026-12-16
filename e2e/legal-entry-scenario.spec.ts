// 法务入口的场景 e2e（#1735，照父票 #1718 的 Scenario，源自 #1427）：
// 未登录从首页页脚点进隐私政策，看到待定稿标记，切到中文后标题变中文；
// 从登录页页脚点进服务条款；新号码走到选角色（注册）步骤，在角色按钮上方
// 看到同意条款说明和指向 /terms、/privacy 的两个链接。
//
// 四条用例都用未登录的新 context（首页介绍页、登录页只在未登录时出现），
// 互不共享会话；不点「Send code」：生产构建下发码走真实短信、返回 503，
// 发码由测试进程直调（写法同 support/login）。每条用例一个专用号码，发码
// 有 60 秒限频：本 spec 每个号码只发一次，英文用 179、中文用 180（seed 的 …0000xx 段、
// logout-scenario 的 …155–160 等已占用的不碰，占用情况见各 spec 头注释）。
// 页脚与选角色步骤各有一组 /terms、/privacy 链接，按名字取要限定
// contentinfo 或 main，整页取会命中 2 个（strict mode 报错）。
import { expect, test, type Page } from "@playwright/test";

import { createOtpService } from "../app/auth/otp-service";
import { FakeSmsSender } from "../app/core/fakes";
import { repo } from "./support/db";
import { switchLang } from "./support/lang";
import { submitNativeForm } from "./support/native-form";

const ROLE_STEP_PHONE = "+64210000179";
const ROLE_STEP_PHONE_ZH = "+64210000180";

/** 未登录打开 /login，用测试进程发码后提交不带 role 的 verify，停在选角色步骤。 */
async function submitVerifyAsNewNumber(
  page: Page,
  phone = ROLE_STEP_PHONE,
  roleHeading = "Choose your role",
): Promise<void> {
  const sms = new FakeSmsSender();
  const otp = createOtpService({ repo, clock: { now: () => new Date() }, sms });
  const requested = await otp.requestCode(phone);
  if (!requested.ok) {
    throw new Error(`requestCode 失败：${JSON.stringify(requested)}`);
  }
  const code = (sms.sent.at(-1)?.message ?? "").match(/(\d{6})/)?.[1];
  if (!code) {
    throw new Error(`短信里取不出 6 位验证码`);
  }

  await page.goto("/login");
  await submitNativeForm(page, "/login", {
    intent: "verify",
    phone,
    code,
    redirectTo: "/",
  });
  // 不带 role 的 verify：action 返回 400 + step=role，页面停在 /login 的选角色步骤。
  await expect(page).toHaveURL(/\/login$/);
  await expect(
    page.getByRole("heading", { name: roleHeading }),
  ).toBeVisible();
}

test("未登录从首页页脚点进隐私政策：待定稿标记可见，切到中文后标题变中文", async ({
  page,
}) => {
  await page.goto("/");
  // 入口：首页介绍页（未登录才有）底部的公开页脚。
  const footer = page.getByRole("contentinfo");
  await expect(footer).toHaveCount(1);
  const privacyLink = footer.getByRole("link", { name: "Privacy Policy" });
  await expect(privacyLink).toHaveCount(1);
  await privacyLink.click();

  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Privacy Policy",
  );
  // 待定稿标记（legal-page 的 warning Alert）。
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText(
    "Awaiting final legal review",
  );

  // 页顶语言切换改成中文：标题变中文，看完切回英文（cookie 不带走下一用例）。
  await switchLang(page, "zh-CN", "/privacy");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("隐私政策");
  await switchLang(page, "en", "/privacy");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Privacy Policy",
  );
});

test("未登录从登录页页脚点进服务条款：URL 与标题都是 Terms of Service", async ({
  page,
}) => {
  await page.goto("/login");
  const footer = page.getByRole("contentinfo");
  await expect(footer).toHaveCount(1);
  const termsLink = footer.getByRole("link", { name: "Terms of Service" });
  await expect(termsLink).toHaveCount(1);
  await termsLink.click();

  await expect(page).toHaveURL(/\/terms$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    "Terms of Service",
  );
});

test("新号码走到选角色步骤：角色按钮上方有同意条款说明，指向 /terms 与 /privacy 的链接各一个", async ({
  page,
}) => {
  await submitVerifyAsNewNumber(page);

  // 选角色步骤里的说明（页脚还有一组同名链接，限定 main 取才唯一）。
  const main = page.getByRole("main");
  const agree = main
    .locator("p")
    .filter({ hasText: "By continuing, you agree to our" });
  await expect(agree).toHaveCount(1);
  await expect(agree).toHaveText(
    "By continuing, you agree to our Terms of Service and Privacy Policy.",
  );
  const termsLink = agree.getByRole("link", { name: "Terms of Service" });
  const privacyLink = agree.getByRole("link", { name: "Privacy Policy" });
  await expect(termsLink).toHaveCount(1);
  await expect(privacyLink).toHaveCount(1);
  await expect(termsLink).toHaveAttribute("href", "/terms");
  await expect(privacyLink).toHaveAttribute("href", "/privacy");

  // 「角色按钮上方」：说明的底边不高于第一个角色按钮的顶边（都在视口内）。
  const agreeBox = await agree.boundingBox();
  const requesterBox = await main
    .getByRole("button", { name: "Requester" })
    .boundingBox();
  expect(agreeBox).not.toBeNull();
  expect(requesterBox).not.toBeNull();
  expect(agreeBox!.y + agreeBox!.height).toBeLessThanOrEqual(requesterBox!.y);
});

test("切到中文后选角色步骤的同意说明走中文字典，链接仍指向 /terms 与 /privacy", async ({
  page,
}) => {
  // 未登录切语言只写 cookie；每条用例是新 context，不影响其他用例。
  await page.goto("/login");
  await switchLang(page, "zh-CN", "/login");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("登录");
  await submitVerifyAsNewNumber(page, ROLE_STEP_PHONE_ZH, "选择你的角色");

  const agree = page
    .getByRole("main")
    .locator("p")
    .filter({ hasText: "继续即表示同意" });
  await expect(agree).toHaveText("继续即表示同意《服务条款》和《隐私政策》。");
  await expect(agree.getByRole("link", { name: "服务条款" })).toHaveAttribute(
    "href",
    "/terms",
  );
  await expect(agree.getByRole("link", { name: "隐私政策" })).toHaveAttribute(
    "href",
    "/privacy",
  );
});
