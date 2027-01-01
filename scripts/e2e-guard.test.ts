// e2e 复用库护栏 reuseDbAllowed 的单元测试（#229，#195 2a）：纯函数直接
// 测，不连数据库、不 import e2e/run.ts（它顶层就执行 main()）。
// 「E2E_REUSE_DB=1 且库名 labors 被拒」是「去掉护栏就变红」的哨兵：
// 护栏一旦退化成只看 E2E_REUSE_DB 是否有值，这一条会放行真实库名，
// 测试随之变红。
import { describe, expect, it } from "vitest";

import {
  inSandbox,
  reuseDbAllowed,
  reuseDbDeniedReason,
  sandboxReuseValue,
} from "./e2e-guard";

describe("reuseDbAllowed：库名匹配 test/e2e/sandbox → 放行", () => {
  it.each([
    "labors_test",
    "labors-e2e",
    "sandbox",
    "SandboxMain",
    "E2E",
    "labors_e2e_x83f",
  ])("%s + E2E_REUSE_DB=1 → 放行", (dbName) => {
    expect(reuseDbAllowed(dbName, "1")).toBe(true);
  });
});

describe("reuseDbAllowed：库名不匹配且值不等于库名 → 拒绝", () => {
  it.each(["labors", "labors_prod", "production", "postgres", "main"])(
    "%s + E2E_REUSE_DB=1 → 拒绝",
    (dbName) => {
      expect(reuseDbAllowed(dbName, "1")).toBe(false);
    },
  );
});

describe("reuseDbAllowed：E2E_REUSE_DB 的值等于库名 → 放行（明确点名）", () => {
  it.each(["labors", "production"])("E2E_REUSE_DB=%s → 放行", (dbName) => {
    expect(reuseDbAllowed(dbName, dbName)).toBe(true);
  });
});

describe("reuseDbAllowed：库名为空串 → 拒绝（连接串没写库）", () => {
  it.each([["1"], ["labors"], [""]])("E2E_REUSE_DB=%j 也拒绝", (reuseValue) => {
    expect(reuseDbAllowed("", reuseValue)).toBe(false);
  });
});

describe("reuseDbAllowed：E2E_REUSE_DB 未设置 → 一律拒绝（fail-closed）", () => {
  it.each(["labors_test", "labors"])("%s 匹配也不例外", (dbName) => {
    expect(reuseDbAllowed(dbName, undefined)).toBe(false);
  });
});

describe("reuseDbDeniedReason", () => {
  it("写明库名、清空后果和两条放行规则", () => {
    const reason = reuseDbDeniedReason("labors");
    expect(reason).toContain("labors");
    expect(reason).toContain("test|e2e|sandbox");
    expect(reason).toContain("清空");
    expect(reason).toContain("E2E_REUSE_DB=labors");
  });
});

describe("inSandbox：流水线沙箱的判定（#3900 起压测脚本的主机护栏也用它）", () => {
  it.each([
    [{ SANDCASTLE_PROFILE: "glm" }],
    [{ SANDCASTLE_RUN_ID: "1708-1" }],
    [{ SANDCASTLE_PROFILE: "glm", SANDCASTLE_RUN_ID: "1708-1" }],
  ])("沙箱（%j）→ true", (env) => {
    expect(inSandbox(env)).toBe(true);
  });

  it.each([
    [{}],
    [{ SANDCASTLE_PROFILE: "" }],
    [{ SANDCASTLE_RUN_ID: "" }],
    [{ SANDCASTLE_PROFILE: "", SANDCASTLE_RUN_ID: "" }],
  ])("不在沙箱（%j）→ false", (env) => {
    expect(inSandbox(env)).toBe(false);
  });
});

describe("sandboxReuseValue：流水线沙箱的每票测试库自动点名", () => {
  const db = "sp_1ffa4d_1708_20261216165818_fcd1";

  it.each([[{ SANDCASTLE_PROFILE: "glm" }], [{ SANDCASTLE_RUN_ID: "1708-1" }]])(
    "沙箱（%j）+ sp_ 库名 → 返回库名，且过得了护栏",
    (env) => {
      const value = sandboxReuseValue(db, env);
      expect(value).toBe(db);
      expect(reuseDbAllowed(db, value)).toBe(true);
    },
  );

  it("不在沙箱里 → 不点名（本地仍须手设 E2E_REUSE_DB）", () => {
    expect(sandboxReuseValue(db, {})).toBeUndefined();
    expect(sandboxReuseValue(db, { SANDCASTLE_PROFILE: "" })).toBeUndefined();
  });

  it.each([
    "labors",
    "labors_prod",
    "postgres",
    "sp_",
    "xsp_1ffa4d_1",
    "sp_zz_1",
  ])("沙箱里库名 %s 不是 sandpipe 形状 → 不点名", (dbName) => {
    expect(
      sandboxReuseValue(dbName, { SANDCASTLE_PROFILE: "glm" }),
    ).toBeUndefined();
  });
});
