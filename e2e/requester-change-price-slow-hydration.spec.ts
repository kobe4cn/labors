// 慢水合保留改价框里已输入的新价 e2e（#3878，同 #3507 发单页）：详情页
// 的改价框是受控 MoneyInput，JS 水合接管前用户填的新价会在水合提交时被
// React 改回原价（state 初值是 loader 的当前价），提交变成 priceUnchanged
// 停在详情页——慢网 / 慢机上的真实用户会遇到，也是 #3826 那条 e2e 偶发
// 失败的根因。这里把客户端 JS 压到水合前的输入做完之后才放行（不用固定
// 延时：输入再慢也不会越过水合），两条用例：
// - 水合前填 150.00：等水合标记出现后值还在，点「Update price」跳到付款
//   页的 ?topUp= 分支、补付金额按 150 − 120 算。
// - 水合前填非法金额：字段错误和禁提交在（读回的值照常走客户端判定），
//   并且水合没有 mismatch（SSR 的表单节点没被重建、没有 hydration 报错）
//   ——读回值若被直接当成 state 初值，首次客户端渲染就带着错误提示，与
//   SSR 输出不一致（见第二条用例的注释）。
//
// 收款实例：加价只记待补付、跳付款页，主服务收款关着走不到（写法同
// price-change-cancel-refund）。浏览器里不确认补付：Stripe.js 要从
// js.stripe.com 加载，CI 不连外网，page.route 挡掉。
//
// 账号：本文件专用 Requester（+64210003878，建号前查重再插，写法同
// #3507 的 slow-hydration spec），整场只登录一次。单由 publishE2eJob 发
// （NZ$120.00，已付款、open）；afterAll 里取消，不留在 Worker 可抢列表里
// （写法同 top-up-permission-scenario：没付的待补付只挂在这张已取消的
// 单上，不影响别的用例）。
import {
  expect,
  test,
  type BrowserContext,
  type Page,
} from "@playwright/test";

import { repo } from "./support/db";
import { switchLang } from "./support/lang";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { loginSoon } from "./support/login";
import { recordHydrationErrors, waitForHydration } from "./support/navigation";

const PAYMENT_BASE_URL = process.env.E2E_PAYMENT_BASE_URL;
if (PAYMENT_BASE_URL === undefined) {
  throw new Error(
    "e2e 缺少 E2E_PAYMENT_BASE_URL：应由 npm run e2e（e2e/run.ts）注入收款实例地址",
  );
}

const REQUESTER = {
  phone: "+64210003878",
  role: "requester",
  displayName: "E2E Slow Hydration Change Price Requester 3878",
} as const;
const JOB_TITLE = "E2E slow hydration change price job 3878";
// publishE2eJob 固定发 NZ$120.00 的单；加价到 150 才走补付（降价直接生效）。
const ORIGINAL_PRICE = "120.00";
const ORIGINAL_PRICE_CENTS = 12_000;
const NEW_PRICE = "150.00";
const NEW_PRICE_CENTS = 15_000;
// 水合前填的非法金额：读回后按发布页共用的 parsePrice 判 invalidPrice，
// 文案同发布页（requester.postJob.error.invalidPrice）。
const INVALID_PRICE = "abc";
const INVALID_PRICE_TEXT = "Enter a valid amount, e.g. 150 or 150.50.";
const DESKTOP = { width: 1280, height: 720 };

let context: BrowserContext;
let requesterId: string | undefined;
const publishedJobIds: string[] = [];

test.beforeAll(async ({ browser }) => {
  // loginSoon 撞限频时要等满 60 秒窗口，hook 的默认超时不够。
  test.setTimeout(180_000);
  if ((await repo.getUserByPhone(REQUESTER.phone)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  const requester = await repo.getUserByPhone(REQUESTER.phone);
  if (requester === undefined) {
    throw new Error(`建号后仍查不到 ${REQUESTER.phone}`);
  }
  requesterId = requester.id;
  context = await browser.newContext({
    viewport: DESKTOP,
    baseURL: PAYMENT_BASE_URL,
  });
  const page = await context.newPage();
  // 撞上 60 秒发码限频时等满窗口重试一次（Playwright 重启 worker 重跑时）。
  // 登录本身会等落点水合；压住 JS 的慢水合页在用例里另开，不影响登录。
  await loginSoon(page, REQUESTER.phone, "/");
  // 界面语言固定 en（前面的 spec 可能改过这个号的 users.lang），改价框的
  // label 与按钮名断言才稳定。
  await switchLang(page, "en", "/");
});

test.afterAll(async () => {
  await context.close();
  // 仍 open 的单取消，不留在所有 Worker 的可抢列表里（已取消的再取消会
  // 抛，先查状态；本票的单不会被抢，只会是 open）。
  for (const jobId of publishedJobIds) {
    try {
      if (
        (await repo.getJob(jobId))?.status === "open" &&
        requesterId !== undefined
      ) {
        await cancelE2eJob(requesterId, jobId);
      }
    } catch (error) {
      console.error(`清理 Job ${jobId} 失败：${String(error)}`);
    }
  }
});

/** 发一张 NZ$120.00 的 open 单，登记到 afterAll 的清理清单。 */
async function publishJob(): Promise<string> {
  if (requesterId === undefined) {
    throw new Error("beforeAll 没建好 Requester");
  }
  const job = await publishE2eJob(requesterId, JOB_TITLE);
  expect(job.status).toBe("open");
  expect(job.price).toBe(ORIGINAL_PRICE_CENTS);
  publishedJobIds.push(job.id);
  return job.id;
}

type SlowPage = {
  page: Page;
  /** 水合报错（recordHydrationErrors），见各用例末尾。 */
  hydrationErrors: string[];
  /** 放行被压住的客户端 JS；可以重复调用。 */
  release: () => void;
};

/**
 * 打开详情页并把客户端 JS 压在水合之前：返回的页面在 release() 之前
 * 不会水合，可以在这个窗口里操作 SSR 出来的控件。只拦 JS，不拦 HTML 和
 * .data；放行由调用方在输入完成后显式给出，不是固定延时（输入再慢也
 * 不会越过水合）。用完在 finally 里 closeSlowPage。
 */
async function openBeforeHydration(jobId: string): Promise<SlowPage> {
  const page = await context.newPage();
  // 付款页的 Payment Element 要从 js.stripe.com 加载，CI 不连外网：挡掉。
  await page.route("https://js.stripe.com/**", (route) => route.abort());
  const hydrationErrors = recordHydrationErrors(page);
  // held 记已被压住的 JS 请求数。
  let held = 0;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/assets/**/*.js", async (route) => {
    held += 1;
    await released;
    await route.continue();
  });
  const slow: SlowPage = { page, hydrationErrors, release };
  try {
    // domcontentloaded 会被压住的模块脚本拖到放行之后（defer 语义），要赶
    // 在水合前操作只能等 commit。
    await page.goto(`/requester/jobs/${jobId}`, { waitUntil: "commit" });
    // JS 请求已被压住 = React 不可能接管；压住没生效（glob 没匹配上）时
    // 这里会红，不会静默变成「水合后的输入」。
    await expect.poll(() => held).toBeGreaterThan(0);
    await expect(page.locator('html[data-hydrated="true"]')).toHaveCount(0);
  } catch (error) {
    await closeSlowPage(slow);
    throw error;
  }
  return slow;
}

/** 收尾：先放行被压住的 JS（用例中途失败时也不吊着），再关页面。 */
async function closeSlowPage(slow: SlowPage): Promise<void> {
  slow.release();
  // 放行后还在途的 route 回调可能在页面关掉之后才结束，它们的报错不算用例的。
  await slow.page.unrouteAll({ behavior: "ignoreErrors" });
  await slow.page.close();
}

test("慢水合：水合前填的改价新价保留，提交后跳到付款页的补付分支（#3878）", async () => {
  test.setTimeout(120_000);
  const jobId = await publishJob();
  const slow = await openBeforeHydration(jobId);
  try {
    const newPrice = slow.page.getByLabel("New job price");
    await expect(newPrice).toHaveValue(ORIGINAL_PRICE);
    // 输入先落在 DOM（原生控件不依赖 JS）：先断言值在，水合后再比对不被清。
    await newPrice.fill(NEW_PRICE);
    await expect(newPrice).toHaveValue(NEW_PRICE);
    slow.release();

    // 水合接管后：值还在（修复前这里当场红——React 把 DOM 改回原价）。
    await waitForHydration(slow.page);
    await expect(newPrice).toHaveValue(NEW_PRICE);

    // 提交的是水合前填的 150：跳付款页的补付分支，不出现 priceUnchanged
    //（那是留在详情页的字段错误）；Job 价格到账后才改，此刻仍是 120。
    const updateButton = slow.page.getByRole("button", { name: "Update price" });
    await expect(updateButton).toHaveCount(1);
    await expect(updateButton).toBeEnabled();
    await updateButton.click();
    await expect(slow.page).toHaveURL(
      new RegExp(`/requester/jobs/${jobId}/pay\\?topUp=[^&]+$`),
    );
    const topUpId = new URL(slow.page.url()).searchParams.get("topUp");
    if (topUpId === null || topUpId === "") {
      throw new Error(`付款页 URL 没带 topUp：${slow.page.url()}`);
    }
    expect((await repo.getTopUp(topUpId))?.amount).toBe(
      NEW_PRICE_CENTS - ORIGINAL_PRICE_CENTS,
    );
    expect((await repo.getJob(jobId))?.price).toBe(ORIGINAL_PRICE_CENTS);
    // 这是一次性读取的否定断言：hydration 报错经 CDP 送达有延迟，放在
    // 水合之后还隔着一次提交的位置再读。
    expect(slow.hydrationErrors).toEqual([]);
  } finally {
    await closeSlowPage(slow);
  }
});

// 读回的值要先存着、水合后再写进 state，不能直接当 state 初值：首次
// 客户端渲染得和 SSR 输出一致，否则 React 报 hydration mismatch 并在客户端
// 整棵重建（#3507 浏览器验收踩过，水合前填的非受控字段随之丢失）。本页
// 只有改价框一个受控输入，填合法新价时两种写法的渲染结果只差输入框的
// value（React 不报）；填非法金额就不一样了——直接当初值的话，首次客户端
// 渲染就带着字段错误、按钮禁用，而 SSR 的 HTML 里没有。所以断言：水合前
// 没有错误提示，读回的非法价在水合后才报错并禁提交；水合接管的是 SSR
// 出来的那份 DOM 而不是报错后重建，且没有 hydration 报错。
test("慢水合：水合前填的非法价读回后才提示非法并禁提交，水合不报 mismatch（#3878）", async () => {
  test.setTimeout(120_000);
  const jobId = await publishJob();
  const slow = await openBeforeHydration(jobId);
  try {
    const newPrice = slow.page.getByLabel("New job price");
    const errorText = slow.page.getByText(INVALID_PRICE_TEXT, { exact: true });
    const updateButton = slow.page.getByRole("button", { name: "Update price" });
    const form = slow.page.locator('form[data-form="change-price"]');
    // SSR 出来的表单：原价、没有错误提示、可以提交。先等按钮出现（表单在
    // 输入框之后解析完），「没有错误提示」才不是 HTML 还没解析到时的空过。
    await expect(updateButton).toHaveCount(1);
    await expect(updateButton).toBeEnabled();
    await expect(errorText).toHaveCount(0);
    // mismatch 的后果是 React 丢掉服务端渲染的 DOM、在客户端重建。给 SSR
    // 出来的表单节点做个记号，水合后记号还在，才是「接管了这份 DOM」。
    // 记号只看得到把表单包在内的重建；React 报了什么（含局部重建）由
    // hydrationErrors 管，见用例末尾。
    await expect(form).toHaveCount(1);
    await form.evaluate((node) => node.setAttribute("data-e2e-ssr-dom", "kept"));

    await newPrice.fill(INVALID_PRICE);
    await expect(newPrice).toHaveValue(INVALID_PRICE);
    slow.release();

    await waitForHydration(slow.page);
    await expect(form).toHaveAttribute("data-e2e-ssr-dom", "kept");
    await expect(newPrice).toHaveValue(INVALID_PRICE);
    // 读回的 abc 照常走客户端判定：字段错误、输入框标 invalid、禁提交。
    await expect(newPrice).toHaveAttribute("aria-invalid", "true");
    await expect(errorText).toHaveCount(1);
    await expect(updateButton).toBeDisabled();

    // 一次性读取的否定断言：等网络空闲（至少 500ms 没有请求）再读，水合
    // 时的报错消息这时必然已送达。
    await slow.page.waitForLoadState("networkidle");
    expect(slow.hydrationErrors).toEqual([]);
  } finally {
    await closeSlowPage(slow);
  }
});
