// e2e 约定守卫：静态扫描 e2e/*.spec.ts，随 npm test 一起跑（vite.config.ts
// 的 test.exclude 排掉了 e2e/**，所以放在 app/ 下）。两条规则：
// 1) 发单不用共享种子 Requester：app/db/seed.ts 的 ACCOUNTS 里的 Requester
//    （requester-1）整场 e2e 共享，它名下多一张单、收件箱多一条通知，就会让
//    排在后面的用例（main-flow「我的工单」空状态、收件箱「恰好一条」等）
//    断言失败。除主链路 main-flow-*.spec.ts（种子账号的主人，PROJECT.md
//    「e2e」；#3974 起拆成多个文件，按 main-flow- 前缀匹配）外，spec 发单
//    要用本文件专用的 Requester（照
//    external-refund-cancel-consistency.spec.ts 现建账号）。识别方式：调用
//    名字以 publish 开头的函数（e2e/support/flow.ts 的 publishE2eJob、
//    publishE2eJobInWindow 等，都是第一个参数传 requesterId），第一个参数是
//    种子 Requester 的 id 字面量，或本文件里 const X = "<该 id>" 的常量名。
//    发单页 UI 在 e2e 的生产构建里发布不了（无支付网关 503），不会落库，不查。
// 2) 不写固定延时：spec 里不许 waitForTimeout(，不许 sleep 式的
//    setTimeout(resolve, N) / setTimeout(() => resolve(), N)（N 为 0 的只是让出
//    事件循环，不算），不许引 node:timers/promises。等页面或数据用 Playwright
//    的自动等待断言或 expect.poll 等到条件成立；撞发码限频用
//    e2e/support/login.ts 的 loginSoon。
// 已有违规登记在下面的豁免清单里：清单只许减不许增，测试同时断言清单里的
// 文件确实仍违规——修好了就必须把它从清单里删掉。
// （否定断言前先断言目标存在，#1101，没做成机器检查：粗扫 126 处
// not.toContainText 里约三分之一找不到同一定位器的正向断言，其中多数是
// body / main / nav 这类必然存在的容器或换了变量名的同一定位器，误报太多。）
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ACCOUNTS } from "./db/seed";
import { stripComments } from "./ui/raw-colors";

const e2eDir = fileURLToPath(new URL("../e2e/", import.meta.url));

/**
 * 种子账号的主人：主链路场景，本来就以种子账号走全流程。#3974 起主链路拆成
 * 多个文件，按前缀匹配。
 */
const SEED_REQUESTER_OWNER_PREFIX = "main-flow-";

const SEED_REQUESTER_IDS = ACCOUNTS.filter((a) => a.role === "requester").map(
  (a) => a.id,
);

// 规则 1 的存量违规（本守卫落地时已在，按文件名精确匹配）：只许减不许增。
// 新 spec 一律用专用 Requester；改到这些文件时顺手换成专用账号并删掉对应行。
const SEED_REQUESTER_EXEMPT = new Map<string, string>([
  ["mobile-overflow-375.spec.ts", "存量：退款 / 聊天两张单发在 requester-1 名下"],
  ["no-show-appeal.spec.ts", "存量：No-show 申诉场景的单发在 requester-1 名下"],
  ["no-show-cancel-scenario.spec.ts", "存量：No-show 卡片单发在 requester-1 名下"],
  ["operator-bonus-candidates.spec.ts", "存量：奖金候选的单发在 requester-1 名下"],
  ["operator-funds-display-scenario.spec.ts", "存量：资金显示场景的单发在 requester-1 名下"],
  ["operator-job-ledger.spec.ts", "存量：Job 账本页的单发在 requester-1 名下"],
  ["operator-names-walkthrough.spec.ts", "存量：运营名称走查的单发在 requester-1 名下"],
  ["payout-failed-notifications.spec.ts", "存量：打款失败通知的单发在 requester-1 名下"],
  ["payout-transferred-notifications.spec.ts", "存量：已打款通知的单发在 requester-1 名下"],
  ["payout-walkthrough.spec.ts", "存量：打款走查的单发在 requester-1 名下"],
  ["refund-flow.spec.ts", "存量：退款流程的单发在 requester-1 名下"],
  ["refund-notification.spec.ts", "存量：退款通知的单发在 requester-1 名下"],
  ["refund-pending-confirm.spec.ts", "存量：退款待确认的单发在 requester-1 名下"],
  ["refund-registration-mobile.spec.ts", "存量：退款登记（手机）的单发在 requester-1 名下"],
  ["refund-registration-scenario.spec.ts", "存量：退款登记场景的单发在 requester-1 名下"],
  ["requester-block-from-favorites.spec.ts", "存量：收藏页拉黑的单发在 requester-1 名下"],
  ["requester-pay.spec.ts", "存量：付款页的单发在 requester-1 名下"],
  ["requester-tables-mobile.spec.ts", "存量：发单方表格（手机）的单发在 requester-1 名下"],
  ["warranty-dispute-walkthrough.spec.ts", "存量：质保 Dispute 走查的单发在 requester-1 名下"],
  ["work-rights-verification-scenario.spec.ts", "存量：工作权利核验场景的单发在 requester-1 名下"],
  ["worker-grab-restriction-scenario.spec.ts", "存量：抢单限制场景的单发在 requester-1 名下"],
  ["worker-jobs-toolbar-scenario.spec.ts", "存量：REQUESTER_ID 常量就是 requester-1"],
]);

// 规则 2 的豁免（按文件名精确匹配）：只许减不许增。
const FIXED_DELAY_EXEMPT = new Map<string, string>([
  [
    "operator-audit-log.spec.ts",
    "存量：两条审计记录之间等 60ms，让数据库 now() 写入的 occurred_at 拉开先后；要改成按库时钟轮询再删",
  ],
  [
    "requester-post-job-slow-hydration.spec.ts",
    "模拟慢网络：延时写在 page.route 的处理函数里，故意推迟 JS 资源响应造出慢水合，不是测试在等页面",
  ],
  [
    "worker-jobs-toolbar-scenario.spec.ts",
    "存量（#2629）：首卡顶边与改前基线对比，基线就是「按钮可见后再等 500ms」量的，换口径要重量基线",
  ],
]);

type Spec = { name: string; code: string };

function specs(): Spec[] {
  return readdirSync(e2eDir)
    .filter((name) => name.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({
      name,
      code: stripComments(readFileSync(`${e2eDir}${name}`, "utf8")),
    }));
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split("\n").length;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 规则 1：以种子 Requester 身份调用 publish* 发单的位置（"行号: 调用"）。 */
function seedRequesterPublishes(code: string, seedIds: readonly string[]): string[] {
  const aliases = new Set<string>();
  for (const id of seedIds) {
    const aliasRe = new RegExp(
      `\\bconst\\s+([A-Za-z_$][\\w$]*)\\s*(?::\\s*string\\s*)?=\\s*["'\`]${escapeRegExp(id)}["'\`]`,
      "g",
    );
    for (const match of code.matchAll(aliasRe)) aliases.add(match[1]);
  }
  const hits: string[] = [];
  const callRe =
    /\b(publish[\w$]*)\s*\(\s*([A-Za-z_$][\w$]*|"[^"\n]*"|'[^'\n]*'|`[^`\n$]*`)/g;
  for (const match of code.matchAll(callRe)) {
    const arg = match[2];
    const literal = /^["'`]/.test(arg) ? arg.slice(1, -1) : undefined;
    const isSeed =
      literal !== undefined ? seedIds.includes(literal) : aliases.has(arg);
    if (isSeed) hits.push(`${lineOf(code, match.index)}: ${match[1]}(${arg}`);
  }
  return hits;
}

/** 规则 2：固定延时的位置（"行号: 片段"）。 */
function fixedDelays(code: string): string[] {
  const hits: string[] = [];
  const patterns = [
    /\bwaitForTimeout\s*\(/g,
    // setTimeout(resolve, N)：第一个参数是 Promise 的 resolve
    /\bsetTimeout\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*([^)]*)\)/g,
    // setTimeout(() => resolve(), N)
    /\bsetTimeout\s*\(\s*\(\s*\)\s*=>\s*[A-Za-z_$][\w$]*\s*\(\s*\)\s*,\s*([^)]*)\)/g,
    /["']node:timers\/promises["']|["']timers\/promises["']/g,
  ];
  for (const re of patterns) {
    for (const match of code.matchAll(re)) {
      // 延时 0 只是让出事件循环（如 page.evaluate 里分两拍派发事件），不算等待
      if (match[1] !== undefined && match[1].trim() === "0") continue;
      hits.push(`${lineOf(code, match.index)}: ${match[0].slice(0, 60)}`);
    }
  }
  return hits;
}

describe("e2e 约定：发单不用共享种子 Requester", () => {
  it("种子 Requester 从 app/db/seed.ts 读到", () => {
    expect(SEED_REQUESTER_IDS).toEqual(["requester-1"]);
  });

  it("除 main-flow 与豁免清单外，spec 不以种子 Requester 身份发单", () => {
    const violations = specs()
      .filter(
        (s) =>
          !s.name.startsWith(SEED_REQUESTER_OWNER_PREFIX) &&
          !SEED_REQUESTER_EXEMPT.has(s.name),
      )
      .flatMap((s) =>
        seedRequesterPublishes(s.code, SEED_REQUESTER_IDS).map((hit) => `e2e/${s.name}:${hit}`),
      );
    expect(
      violations,
      "发单要用本 spec 专用的 Requester（现建账号，照 external-refund-cancel-consistency.spec.ts），不要用 requester-1",
    ).toEqual([]);
  });

  it("豁免清单里的文件确实仍违规（修好了就从清单删掉）", () => {
    const byName = new Map(specs().map((s) => [s.name, s.code]));
    for (const name of SEED_REQUESTER_EXEMPT.keys()) {
      const code = byName.get(name);
      expect(code, `e2e/${name} 不存在了，从 SEED_REQUESTER_EXEMPT 删掉`).toBeDefined();
      expect(
        seedRequesterPublishes(code ?? "", SEED_REQUESTER_IDS).length,
        `e2e/${name} 已不用种子 Requester 发单，从 SEED_REQUESTER_EXEMPT 删掉`,
      ).toBeGreaterThan(0);
    }
  });

  it("识别器：字面量、常量别名、多行调用都认，非种子账号与注释不认", () => {
    const code = stripComments(
      [
        'const REQUESTER_ID = "requester-1";',
        'await publishE2eJob("requester-1", "a");',
        "await publishE2eJobInWindow(",
        "  REQUESTER_ID,",
        '  "b",',
        ");",
        'await publishE2eJob("requester-3719", "c");',
        'await publishE2eJob(REQUESTER.id, "d");',
        '// await publishE2eJob("requester-1", "e");',
        'await grab("requester-1", job.id);',
      ].join("\n"),
    );
    expect(seedRequesterPublishes(code, ["requester-1"])).toEqual([
      '2: publishE2eJob("requester-1"',
      "3: publishE2eJobInWindow(REQUESTER_ID",
    ]);
  });
});

describe("e2e 约定：不写固定延时", () => {
  it("除豁免清单外，spec 里没有 waitForTimeout / sleep 式 setTimeout", () => {
    const violations = specs()
      .filter((s) => !FIXED_DELAY_EXEMPT.has(s.name))
      .flatMap((s) => fixedDelays(s.code).map((hit) => `e2e/${s.name}:${hit}`));
    expect(
      violations,
      "用 Playwright 的自动等待断言或 expect.poll 等条件成立；撞发码限频用 e2e/support/login.ts 的 loginSoon",
    ).toEqual([]);
  });

  it("豁免清单里的文件确实仍违规（修好了就从清单删掉）", () => {
    const byName = new Map(specs().map((s) => [s.name, s.code]));
    for (const name of FIXED_DELAY_EXEMPT.keys()) {
      const code = byName.get(name);
      expect(code, `e2e/${name} 不存在了，从 FIXED_DELAY_EXEMPT 删掉`).toBeDefined();
      expect(
        fixedDelays(code ?? "").length,
        `e2e/${name} 已没有固定延时，从 FIXED_DELAY_EXEMPT 删掉`,
      ).toBeGreaterThan(0);
    }
  });

  it("识别器：waitForTimeout、sleep 式 setTimeout、timers/promises 都认；test.setTimeout、延时 0、注释不认", () => {
    const code = stripComments(
      [
        "await page.waitForTimeout(500);",
        "await new Promise((resolve) => setTimeout(resolve, 61_000));",
        "await new Promise((r) => setTimeout(() => r(), DELAY_MS));",
        'import { setTimeout as delay } from "node:timers/promises";',
        "test.setTimeout(180_000);",
        "await new Promise((resolve) => setTimeout(resolve, 0));",
        "// await page.waitForTimeout(500);",
        "setTimeout(() => { callback(position); }, 50);",
      ].join("\n"),
    );
    expect(fixedDelays(code)).toEqual([
      "1: waitForTimeout(",
      "2: setTimeout(resolve, 61_000)",
      "3: setTimeout(() => r(), DELAY_MS)",
      '4: "node:timers/promises"',
    ]);
  });
});
