// Dockerfile 契约（#93）：运行阶段必须显式设置 NODE_ENV=production，
// 容器里跑的任何入口（不只有 npm run start 的 Web 入口）都会让 isProduction()
// 为真，生产环境的必填项检查（SESSION_SECRET、APP_ORIGIN、替身抛错）才生效；
// 同时前面的依赖安装阶段不能设它——NODE_ENV=production 会让 npm ci 跳过
// devDependencies，构建直接失败。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const lines = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8").split("\n");
const lastFromIndex = lines.reduce(
  (last, line, i) => (line.startsWith("FROM ") ? i : last),
  -1,
);
const earlierStages = lines.slice(0, lastFromIndex).join("\n");
const runtimeStage = lines.slice(lastFromIndex).join("\n");

describe("Dockerfile 生产环境约定", () => {
  it("运行阶段（最后一个 FROM 之后）显式设置 ENV NODE_ENV=production", () => {
    expect(runtimeStage).toContain("ENV NODE_ENV=production");
  });

  it("依赖安装与构建阶段不设 NODE_ENV，npm ci 不会跳过 devDependencies", () => {
    expect(earlierStages).not.toMatch(/^ENV NODE_ENV/m);
  });

  it("运行阶段把 drizzle 目录复制到 /app/drizzle（迁移入口按相对路径读，#1750）", () => {
    expect(runtimeStage).toMatch(/^COPY .*drizzle\s+\/app\/drizzle$/m);
  });
});
