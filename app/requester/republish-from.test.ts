// parseRepublishFrom（#637）× 共用恶意输入用例集：发布页 `?from=` 是
// 不可信输入，只有「恰好一个、形状合法的 id」才预填，其余一律 undefined
//（页面照常 200，静默不预填，不泄露 Job 是否存在），不抛未处理异常。
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { isPlausibleId } from "../core/ids";
import type { Job, Repository } from "../core/ports";
import {
  controlChars,
  emptyAndLong,
  nonAsciiLookalikes,
  nonStrings,
  protocolAndAt,
  slashBackslash,
} from "../test/malicious-inputs";
import { loadRepublishSource, parseRepublishFrom } from "./republish-from";

describe("parseRepublishFrom", () => {
  it("合法 UUID：返回该值", () => {
    const id = randomUUID();
    expect(parseRepublishFrom([id])).toBe(id);
  });

  it("重复的 from 参数（两个合法值）：不预填", () => {
    expect(parseRepublishFrom([randomUUID(), randomUUID()])).toBeUndefined();
  });

  it("没有 from 参数：不预填", () => {
    expect(parseRepublishFrom([])).toBeUndefined();
  });

  it.each(controlChars)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(slashBackslash)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(protocolAndAt)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(nonAsciiLookalikes)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  it.each(emptyAndLong)("$label：返回 undefined", ({ value }) => {
    expect(parseRepublishFrom([value])).toBeUndefined();
  });

  // 非字符串的单值包成 [v]（模拟 getAll 对非字符串查询参数不可能出现的
  // 形状之外，只验证校验本身不做隐式转换）：Symbol 这类隐式转字符串会
  // 抛 TypeError 的值也不能漏网。
  it.each(nonStrings.filter((c) => !Array.isArray(c.value)))(
    "$label：包成 [v] 后返回 undefined，不抛错",
    ({ value }) => {
      expect(parseRepublishFrom([value])).toBeUndefined();
    },
  );

  // 数组用例照 getAll 结果的形状原样传入（getAll 只返回字符串数组）：
  // 元素不是合法 id 就不预填；「只有一个合法值的数组」等效于单值合法，
  // 放行该值（形状校验与单值同一份 isPlausibleId）。
  it.each(nonStrings.filter((c) => Array.isArray(c.value)))(
    "$label：按 getAll 结果传入，按单值校验放行或拒绝",
    ({ value }) => {
      const values = value as readonly unknown[];
      const result = parseRepublishFrom(values);
      if (values.length === 1 && isPlausibleId(values[0])) {
        expect(result).toBe(values[0]);
      } else {
        expect(result).toBeUndefined();
      }
    },
  );
});

/**
 * loadRepublishSource（#3334）：?from= 的归属门。放行的两类——本人单
 * 与可发单名单内企业的单——原样返回整单（含街道 / 邮编：门面
 * jobViewFor 对企业单按「非本人」裁掉 restricted 字段，预填要走这里
 * 的直读，见该函数 doc 注释）；其余一律 undefined，静默不预填。
 */
describe("loadRepublishSource", () => {
  /** 种子用户 id 的形状（非 UUID）；org id 才是 UUID。 */
  const user = { id: "requester-1" };
  const orgId = randomUUID();

  function cannedJob(
    overrides: Partial<Job> & Pick<Job, "requesterId">,
  ): Job {
    return {
      id: randomUUID(),
      title: "Fridge pickup",
      description: { text: "Pick up a fridge from Ponsonby", lang: "en" },
      price: 80_00,
      timeWindow: {
        start: new Date("2026-02-02T09:00:00Z"),
        end: new Date("2026-02-02T12:00:00Z"),
      },
      status: "open",
      publishedAt: new Date("2026-01-20T00:00:00Z"),
      addressStreet: "12 Ponsonby Road",
      addressSuburb: "Ponsonby",
      addressCity: "Auckland",
      addressPostcode: "1011",
      ...overrides,
    };
  }

  function repoWith(jobs: readonly Job[]): Pick<Repository, "getJob"> {
    return {
      getJob: (id: string) =>
        Promise.resolve(jobs.find((job) => job.id === id)),
    };
  }

  it("本人单：原样返回整单（名单为空也放行，个人单行为不变）", async () => {
    const job = cannedJob({ requesterId: user.id });
    const source = await loadRepublishSource(
      repoWith([job]),
      user,
      job.id,
      [],
    );
    expect(source).toEqual(job);
    expect(source?.addressStreet).toBe("12 Ponsonby Road");
  });

  it("可发单名单内企业的单：返回整单，街道与邮编不被裁掉", async () => {
    const job = cannedJob({ requesterId: orgId, publishedBy: user.id });
    const source = await loadRepublishSource(
      repoWith([job]),
      user,
      job.id,
      [orgId],
    );
    expect(source).toEqual(job);
    expect(source?.addressStreet).toBe("12 Ponsonby Road");
    expect(source?.addressPostcode).toBe("1011");
  });

  it("名单外企业的单（含名单为空）：undefined，不泄露 Job 是否存在", async () => {
    const job = cannedJob({ requesterId: orgId });
    expect(
      await loadRepublishSource(repoWith([job]), user, job.id, []),
    ).toBeUndefined();
    expect(
      await loadRepublishSource(repoWith([job]), user, job.id, [randomUUID()]),
    ).toBeUndefined();
  });

  it("别人的个人单（requesterId 非本人、也不是 orgId 形状）：undefined", async () => {
    const job = cannedJob({ requesterId: "worker-9" });
    expect(
      await loadRepublishSource(repoWith([job]), user, job.id, [orgId]),
    ).toBeUndefined();
  });

  it("id 指向不存在的 Job：undefined", async () => {
    expect(
      await loadRepublishSource(repoWith([]), user, randomUUID(), [orgId]),
    ).toBeUndefined();
  });
});
