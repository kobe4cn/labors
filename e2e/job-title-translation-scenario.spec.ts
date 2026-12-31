// 机翻质量场景 e2e（#3680，#3648 拆 5，照父票的 Scenario 从入口走到结果）：
// 标题英文、描述中文的开放 Job——en Worker 从导航进抢单列表、点 Job 卡片进
// 详情：标题是英文原文、标题旁没有「Machine translated」标记；描述显示预置
// 的英文译文并带标记。同一页切 zh-CN：标题显示预置的中文译文并带「机器翻译」
// 标记，描述回落中文原文、没有标记。
//
// 翻译上游（#1359）在 e2e / CI 里是一律回 503 的桩（e2e/README.md）：失败不
// 写缓存，页面拿不到真译文，所以只断言预置进 content_translations 的两行
//（写法同 main-flow.spec.ts 的 #3677 用例），不依赖真实翻译——真实 Google
// 翻译的抽样截图是本票验收标准 2 的 Browser check，在开发服务配真 Key 做，
// 不进 e2e。标题语言没有存储列，展示时由 titleContent（app/i18n/
// title-content.ts）按标题内容识别：标题写成明确的英文句子，识别不出会回落
// 描述语言（zh-CN），en 视图的断言就会翻车。
//
// 走通检查约束（#1634）：登录后装 forbidDirectNavigation，只走外壳导航与
// 页面点击，写成 goto 会当场红；抢单列表分页后新发的单可能不在第 1 页，用
// gotoOpenJobCard（navigate: false，已在第 1 页）翻到卡片所在页再点。
//
// 账号本文件专用（worker-3680 / requester-3680，号段 +6421000368x 已确认没
// 被占用）：发码 60 秒限频，用 loginSoon 兜重跑的 too_soon。beforeAll 先清
// 残留——重试会让 beforeAll 对同一个库重跑，上一轮留下的同名 open 单会让
// 列表里出现两张同名卡片，预置译文残留下轮还能命中——再发布、预置；结束删
// 两行预置译文、把语言切回 en。
import { expect, test } from "@playwright/test";

import { PRESET_CATEGORIES } from "../app/core/category";
import { EQUIPMENT_IDS } from "../app/core/equipment";
import { sourceHashOf } from "../app/core/translation";
import type { Job } from "../app/core/ports";
import { pool, repo } from "./support/db";
import { cancelE2eJob, publishE2eJob } from "./support/flow";
import { gotoOpenJobCard } from "./support/job-toolbar";
import { switchLang } from "./support/lang";
import { loginSoon } from "./support/login";
import { clickNav, forbidDirectNavigation } from "./support/navigation";

const REQUESTER = {
  id: "requester-3680",
  phone: "+64210003680",
  role: "requester",
} as const;
const WORKER = { id: "worker-3680", phone: "+64210003681", role: "worker" } as const;

// 纯拉丁字母的标题判 en（detectContentLang）；描述显式存 zh-CN。
const TITLE = "E2E 3680 Trim the hedge and mow the back lawn";
const DESC_ZH = "E2E 3680 后院的树篱要修剪，草坪要除草，工具请自备。";
// 预置译文带 [E2E] 前缀（写法同 main-flow #3677）：断言命中的必定是预置行，
// 不是原文碰巧相同。
const ZH_TITLE = "[E2E] 修剪树篱并给后院草坪除草";
const EN_DESC =
  "[E2E] Trim the hedge and mow the lawn in the backyard. Bring your own tools.";

// 缓存键（sourceHashOf 内部带术语表版本前缀）：预置与删除共用同一对哈希。
const TITLE_HASH = sourceHashOf({ text: TITLE, lang: "en" });
const DESC_HASH = sourceHashOf({ text: DESC_ZH, lang: "zh-CN" });

/** 本文件发布的 Job（afterAll 取消；beforeAll 先清掉重试留下的同名残留）。 */
let job: Job | undefined;

test.beforeAll(async () => {
  // 建号查重再插（写法同 job-photos-scenario）：重试会让 beforeAll 对同一
  // 个库重跑，直接插会撞 users 主键。
  if ((await repo.getUser(REQUESTER.id)) === undefined) {
    await repo.createUser(REQUESTER);
  }
  if ((await repo.getUser(WORKER.id)) === undefined) {
    await repo.createUser(WORKER);
  }
  // 常驻 Ōtāhuhu、全 Category / Equipment（写法同
  // worker-jobs-available-filter）：到默认地址 Mount Wellington 约 3.5 km，
  // 发出去的单在 Service Area 内可见。
  await repo.saveWorkerProfile({
    userId: WORKER.id,
    homeSuburb: "Ōtāhuhu",
    homeCity: "Auckland",
    radiusKm: 50,
    categoryIds: PRESET_CATEGORIES.map((category) => category.id),
    equipment: [...EQUIPMENT_IDS],
  });

  // 清残留：上一轮重试留下的 open 单按标题前缀取消（已取消的再取消会抛，
  // 先查状态），预置译文删掉。
  const leftovers = await pool.query<{ id: string }>(
    `select id from jobs where title like $1 and status = 'open'`,
    [`${TITLE}%`],
  );
  for (const row of leftovers.rows) {
    try {
      await cancelE2eJob(REQUESTER.id, row.id);
    } catch (error) {
      console.error(`取消残留 Job 失败：${String(error)}`);
    }
  }
  await pool.query(
    `delete from content_translations where source_hash = $1 or source_hash = $2`,
    [TITLE_HASH, DESC_HASH],
  );

  job = await publishE2eJob(
    REQUESTER.id,
    TITLE,
    "general-repair",
    undefined,
    { text: DESC_ZH, lang: "zh-CN" },
  );
  // 预置两行译文（upsert，写法同 main-flow #3677）：标题以 en 为源翻成
  // zh-CN，描述以 zh-CN 为源翻成 en。
  const upsert = `insert into content_translations (source_hash, target_lang, translated, created_at)
     values ($1, $2, $3, now())
     on conflict (source_hash, target_lang) do update set translated = excluded.translated`;
  await pool.query(upsert, [TITLE_HASH, "zh-CN", ZH_TITLE]);
  await pool.query(upsert, [DESC_HASH, "en", EN_DESC]);
});

test.afterAll(async () => {
  // 仍 open 的 Job 取消，不留在所有 Worker 的可抢列表里（e2e workers = 1、
  // 共用库，后面的文件按字母序排在本文件之后）。
  if (job !== undefined) {
    const current = await repo.getJob(job.id);
    if (current?.status === "open") {
      await cancelE2eJob(REQUESTER.id, job.id);
    }
  }
});

test("机翻质量场景：en Worker 从抢单列表点进英文标题、中文描述的单，标题原文无标记、描述预置译文带标记；切 zh-CN 后标题译文带标记、描述原文无标记（#3680）", async ({
  browser,
}) => {
  if (job === undefined) {
    throw new Error("Job 未发布（beforeAll 未完成）");
  }
  const context = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  try {
    const worker = await context.newPage();
    await loginSoon(worker, WORKER.phone, "/");
    forbidDirectNavigation(worker);
    // 上一轮异常结束可能把语言留在 zh-CN，先经 /lang 拉回 en（正常轮是
    // 幂等的一次 POST）。
    await switchLang(worker, "en", "/");

    // 入口：外壳导航进抢单列表（不直接输网址）。
    await clickNav(worker, /^Worker main navigation$/, /^Jobs$/);
    await expect(worker).toHaveURL(/\/worker\/jobs$/);

    // 翻到卡片所在页（navigate: false：已在第 1 页），整张卡片是一个链接；
    // 再按标题锚定唯一（写法同 worker-grab-restriction-scenario）。列表
    // 卡片不放机翻标记（worker.jobs.tsx 只译标题、不挂标记）。
    const cardByHref = await gotoOpenJobCard(worker, job.id, {
      navigate: false,
    });
    await expect(cardByHref).toHaveCount(1);
    const card = worker.getByRole("link").filter({ hasText: TITLE });
    await expect(card).toHaveCount(1);
    await expect(card.getByText("Machine translated")).toHaveCount(0);
    await card.click();
    await expect(worker).toHaveURL(new RegExp(`/worker/jobs/${job.id}$`));

    // en Worker：标题是唯一的 h2，英文原文，h2 内没有机翻标记。
    const h2 = worker.getByRole("heading", { level: 2 });
    await expect(h2).toHaveCount(1);
    await expect(h2).toContainText(TITLE);
    await expect(
      h2.getByText("Machine translated", { exact: true }),
    ).toHaveCount(0);

    // 描述 section（按 h3 标题锚定，#3680 指引）：显示预置英文译文，
    // section 内恰一个「Machine translated」。
    const enSection = worker.locator("section").filter({
      has: worker.getByRole("heading", {
        level: 3,
        name: "Description",
        exact: true,
      }),
    });
    await expect(enSection).toHaveCount(1);
    await expect(enSection).toContainText(EN_DESC);
    await expect(
      enSection.getByText("Machine translated", { exact: true }),
    ).toHaveCount(1);
    // 标记按字段判断：整页恰好 1 个（标题没有、描述有）。
    await expect(worker.getByText("Machine translated")).toHaveCount(1);

    // 同一页切 zh-CN：标题是预置中文译文并带「机器翻译」。
    await switchLang(worker, "zh-CN", `/worker/jobs/${job.id}`);
    await expect(h2).toContainText(ZH_TITLE);
    await expect(h2.getByText("机器翻译", { exact: true })).toHaveCount(1);

    // 描述回落中文原文，section 内没有「机器翻译」；整页恰好 1 个
    // （只有标题那个）。
    const zhSection = worker.locator("section").filter({
      has: worker.getByRole("heading", {
        level: 3,
        name: "工作内容",
        exact: true,
      }),
    });
    await expect(zhSection).toHaveCount(1);
    await expect(zhSection).toContainText(DESC_ZH);
    await expect(zhSection.getByText("机器翻译", { exact: true })).toHaveCount(0);
    await expect(worker.getByText("机器翻译")).toHaveCount(1);
  } finally {
    // 结束删两行预置译文、把语言切回 en（写法同 main-flow #3677 的
    // finally）：残留译文会让下轮 e2e 命中不该有的缓存，残留的 zh-CN
    // 会让下轮的 en 断言翻车。
    await pool.query(
      `delete from content_translations where source_hash = $1 or source_hash = $2`,
      [TITLE_HASH, DESC_HASH],
    );
    const page = context.pages()[0];
    if (page !== undefined) await switchLang(page, "en", "/worker");
    await context.close();
  }
});
