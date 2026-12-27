// isProduction 的 tsx 回退契约（#118，#95 拆分 2/2）：tsx 直跑
// （npm run db:seed、verify-labors 的 drive-otp）没有 import.meta.env，
// 可选链回退到 process.env.NODE_ENV，不抛 TypeError。Vitest 里
// import.meta.env 总是存在、stubEnv 无法把它变回 undefined，所以回退
// 用 tsx 子进程真实 import 本模块来测；Vite / Vitest 下的原有行为
// （PROD 优先）另用 stubEnv 用例保住。
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isProduction } from "./env.server";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * 用 tsx 子进程真实 import app/env.server.ts（此时没有 import.meta.env）
 * 调 isProduction()，返回子进程打印的结果。子进程里任何抛错都会让
 * execFileSync 以非零退出码结束而变红，即同时断言了「不抛错」。
 */
function isProductionUnderTsx(nodeEnv: string): string {
  return execFileSync(
    join(ROOT, "node_modules", ".bin", "tsx"),
    ["-e", 'import("./app/env.server.ts").then((m) => console.log(m.isProduction()))'],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, NODE_ENV: nodeEnv },
    },
  ).trim();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// 负载下 tsx 冷启动会超过 vitest 默认 5 秒：用例超时对齐子进程超时 + 5 秒（#3141）。
describe("isProduction", { timeout: 35_000 }, () => {
  it("tsx 直跑（没有 import.meta.env）不抛错：NODE_ENV=production 返回 true", () => {
    expect(isProductionUnderTsx("production")).toBe("true");
  });

  it("tsx 直跑（没有 import.meta.env）不抛错：NODE_ENV=development 返回 false", () => {
    expect(isProductionUnderTsx("development")).toBe("false");
  });

  it("Vite / Vitest 下 PROD=true 返回 true（生产构建被静态替换的语义）", () => {
    vi.stubEnv("PROD", true);
    expect(isProduction()).toBe(true);
  });

  it("Vite / Vitest 下 PROD=false 且 NODE_ENV 非 production 返回 false", () => {
    vi.stubEnv("PROD", false);
    vi.stubEnv("NODE_ENV", "development");
    expect(isProduction()).toBe(false);
  });

  it("PROD=false 但 NODE_ENV=production 时仍返回 true（运行时兜底）", () => {
    vi.stubEnv("PROD", false);
    vi.stubEnv("NODE_ENV", "production");
    expect(isProduction()).toBe(true);
  });
});
