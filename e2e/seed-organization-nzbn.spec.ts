// e2e 夹具造 Organization 的取号（#3933，#3917 拆 1，父议题问题 1）。整个
// e2e 共用一个库、只在开跑时 TRUNCATE 一次：用例失败后 Playwright 换新
// worker 进程，模块级计数器归零重来，同一号段再取号就撞上库里上一轮建的
// Organization（organizations_nzbn_unique → OrganizationNzbnTakenError）。
// 取号改成查库后进程里没有计数器，「同一进程连续生成」与「计数器归零后再
// 生成」等价，所以这里不开浏览器、只走 node 侧夹具。
//
// 号段 9429035681200–999 是 seedE2eOrganization 的，前面的 spec 用过多少
// 都无妨：期望值一律按库里现状现算，用例重跑（--repeat-each、换 worker）
// 也成立。9429035698…、9429035699… 两个号段本文件专用、别的文件不用，
// 分别验「已有的号低于起始尾号」和「号段用完」。
import { expect, test } from "@playwright/test";

import { isValidNzbn } from "../app/core/organization";
import { pool, repo } from "./support/db";
import { nextUnusedNzbn, seedE2eOrganization } from "./support/flow";

/** seedE2eOrganization 的号段：尾号 200–999。 */
const SEED_PREFIX = "9429035681";
const SEED_FIRST = 200;
const TAIL_DIGITS = 3;

/**
 * 测试自己的口径：号段里库里已有的全部 NZBN（按升序）。一次查出来在 JS
 * 里看，不复用被测取号函数的 SQL——SQL 写错了两边一起错，测试就不红。
 */
async function usedNzbns(prefix: string): Promise<string[]> {
  const { rows } = await pool.query<{ nzbn: string }>(
    "select nzbn from organizations where nzbn like $1 order by nzbn",
    [`${prefix}%`],
  );
  return rows.map((row) => row.nzbn);
}

/** 按 NZBN 查、查到就不再插：用例重跑时它已经在库里，再插会撞唯一约束。 */
async function ensureOrganization(nzbn: string, name: string): Promise<void> {
  const existing = await pool.query<{ id: string }>(
    "select id from organizations where nzbn = $1",
    [nzbn],
  );
  if (existing.rows.length === 0) {
    await repo.createOrganizationWithAdmin(
      { name, nzbn, createdAt: new Date() },
      "requester-1",
    );
  }
}

function nzbnOf(tail: number): string {
  return `${SEED_PREFIX}${String(tail).padStart(TAIL_DIGITS, "0")}`;
}

test("同一号段连续造两家 Organization：NZBN 都是合法的 13 位、第二家比第一家大 1（#3933）", async () => {
  const first = await seedE2eOrganization("E2E NZBN first Ltd");
  const second = await seedE2eOrganization("E2E NZBN second Ltd");

  const nzbns = [first.nzbn, second.nzbn];
  expect(nzbns.filter((nzbn) => !isValidNzbn(nzbn))).toEqual([]);
  for (const nzbn of nzbns) {
    expect(nzbn.startsWith(SEED_PREFIX)).toBe(true);
  }
  expect(Number(second.nzbn) - Number(first.nzbn)).toBe(1);
});

test("库里已有前一个 worker 在同一号段建到最大的号时，取号跳过它，不撞 organizations_nzbn_unique（#3933）", async () => {
  // 模拟：前一个 worker 进程已经把号段用到「当前最大尾号的下一个」才
  // 挂掉——它的模块级计数器随进程消失，新 worker 无从知道用过到哪。
  const used = await usedNzbns(SEED_PREFIX);
  const takenTail =
    Math.max(
      SEED_FIRST,
      ...used.map((nzbn) => Number(nzbn.slice(SEED_PREFIX.length))),
    ) + 1;
  await repo.createOrganizationWithAdmin(
    {
      name: "E2E NZBN previous worker Ltd",
      nzbn: nzbnOf(takenTail),
      createdAt: new Date(),
    },
    "requester-1",
  );

  const org = await seedE2eOrganization("E2E NZBN restarted worker Ltd");

  expect(org.nzbn).toBe(nzbnOf(takenTail + 1));
  // 号段里只多出「前一个 worker 那家」和「这一家」，同一个号没有第二家。
  expect(await usedNzbns(SEED_PREFIX)).toEqual([
    ...used,
    nzbnOf(takenTail),
    org.nzbn,
  ]);
});

test("号段里已有的号都低于起始尾号时，从起始尾号取号（#3933）", async () => {
  await ensureOrganization("9429035698005", "E2E NZBN below first Ltd");

  expect(await nextUnusedNzbn("9429035698", 500, 999)).toBe("9429035698500");
});

test("号段用完时抛出写明号段的错误，不去撞唯一约束（#3933）", async () => {
  // 专用号段只有 998、999 两个号，先插满。
  await ensureOrganization("9429035699998", "E2E NZBN full range 998 Ltd");
  await ensureOrganization("9429035699999", "E2E NZBN full range 999 Ltd");
  expect(await usedNzbns("9429035699")).toEqual([
    "9429035699998",
    "9429035699999",
  ]);

  await expect(nextUnusedNzbn("9429035699", 998, 999)).rejects.toThrowError(
    new Error("NZBN 号段 9429035699998–9429035699999 已用完"),
  );
});
