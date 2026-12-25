// 偏好大区排前的场景 e2e（#2856，#2830 的 Scenario）：一个已有 Hamilton
// 已发布 Job 的 Requester 打开 New job 页，在 Street address 输入 REGION_QUERY，
// 候选第一条是 Waikato 的 Hamilton 候选、排在 Auckland 同名候选前面——
// 路由以本人最近一张已发布 Job 的地址推 region_code 传给 AddressFinder，
// 适配器并发两次请求合并后本大区排前。没推得出大区的账号走同一输入仍是
// Auckland 在前（桩按 region_code 分支，桩的请求记录只存 pathname，只能靠
// 第一条候选区分传没传）。
//
// 用专用账号不用 requester-1：main-flow 的上游 503 用例断言桩上恰好 1 次
// autocomplete，requester-1 能推出大区就会多打一次（本票 sandcastle:decided
// 评论，选项 A）。
//
// 号码 28561（发码 60 秒限频，每账号整场只登录一次；e2e 里已占用的号段
// 见各 spec 头注释）。
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  REGION_AUCKLAND_CANDIDATE,
  REGION_HAMILTON_CANDIDATE,
  REGION_QUERY,
} from "./support/address-candidate";
import { rawRepo, repo } from "./support/db";
import { login } from "./support/login";

const ACCOUNT = {
  id: "requester-2856",
  phone: "+64210002856",
  role: "requester",
} as const;

const SEED_JOB_TITLE = "E2E region priority seed job";

/** Hamilton Central 在 Waikato，regionCodeFor 推出 E（先例
 *  app/address/region-code.test.ts）；地址四字段要么都有、要么都没有。 */
async function seedHamiltonJob(): Promise<void> {
  const jobs = await rawRepo.listJobs();
  if (
    jobs.some(
      (job) => job.requesterId === ACCOUNT.id && job.title === SEED_JOB_TITLE,
    )
  ) {
    return;
  }
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await rawRepo.saveJob({
    requesterId: ACCOUNT.id,
    title: SEED_JOB_TITLE,
    description: { text: "Seed job for address region priority.", lang: "en" },
    price: 5000,
    timeWindow: { start, end: new Date(start.getTime() + 2 * 60 * 60 * 1000) },
    status: "open",
    publishedAt: new Date(),
    addressStreet: "60 Region Road",
    addressSuburb: "Hamilton Central",
    addressCity: "Hamilton",
    addressPostcode: "3216",
  });
}

let page: Page;
let context: BrowserContext;

test.describe.serial("发单页本大区候选排前（#2856 场景）", () => {
  test.beforeAll(async ({ browser }) => {
    // 建号、造单都先查重再插：库一轮共用、不按用例清理（写法同
    // address-keyboard-viewport 的建号）。
    if ((await repo.getUser(ACCOUNT.id)) === undefined) {
      await repo.createUser(ACCOUNT);
    }
    await seedHamiltonJob();
    context = await browser.newContext();
    page = await context.newPage();
    await login(page, ACCOUNT.phone, "/");
  });

  test.afterAll(async () => {
    await context.close();
  });

  // 验收标准 3：已有一张 Hamilton 已发布 Job 的 Requester，在 New job 页
  // Street address 输入查询词，第一项是 Waikato 候选，排在同名的外地
  // （Auckland）候选前面。
  test("Hamilton 已发布 Job 的 Requester 输入查询词，Waikato 候选排在 Auckland 同名候选前", async () => {
    await page.goto("/requester/jobs/new");

    const street = page.getByRole("combobox", {
      name: "Street address",
      exact: true,
    });
    await street.fill(REGION_QUERY);

    const options = page
      .getByRole("listbox", { name: "Address suggestions", includeHidden: true })
      .getByRole("option");
    // 先锁数量再按位断言（#1101）：定位不到时这里变红，不会空过。
    await expect(options).toHaveCount(2);
    await expect(options.nth(0)).toHaveText(REGION_HAMILTON_CANDIDATE.label);
    await expect(options.nth(1)).toHaveText(REGION_AUCKLAND_CANDIDATE.label);
  });
});
