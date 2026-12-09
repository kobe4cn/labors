// 代码约定守卫（#111，#89 验收标准 3），静态扫描源码，随 npm run test 一起跑：
// 1) app/routes/ 下导出 action 的路由必须调用同源检查 rejectCrossSitePost(
//    （PROJECT.md「安全与部署约定」：改状态的 POST 要校验同源）；
// 2) process.env.NODE_ENV 只能出现在 app/env.server.ts，别处一律用 isProduction()
//    （PROJECT.md「安全与部署约定」：判断生产环境只用 isProduction()）。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

const appDir = fileURLToPath(new URL("./", import.meta.url));

// 确实不需要同源检查的路由：按相对路径精确匹配（不做前缀匹配，免得新路由被顺带放过）。
// 新增豁免必须在这里写明理由。
const SAME_ORIGIN_EXEMPT = new Map<string, string>([
  // requireDev() 在生产环境返回 404，仅开发用，没有可被跨站触发的副作用。
  ["routes/dev.session.tsx", "requireDev() 生产 404，仅开发用"],
]);

const ACTION_EXPORT =
  /^\s*export\s+(?:async\s+)?function\s+action\b|^\s*export\s+const\s+action\b/;
// 只认带 process.env. 前缀或方括号取值的写法；注释里光写 NODE_ENV= 不算。
const NODE_ENV_ACCESS =
  /process\.env\.NODE_ENV\b|process\.env\[\s*["']NODE_ENV["']\s*\]/;

function listSourceFiles(subdir: string): string[] {
  const dir = new URL(subdir ? `./${subdir}/` : "./", import.meta.url);
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => fileURLToPath(new URL(entry, dir)));
}

function readLines(file: string): string[] {
  return readFileSync(file, "utf8").split("\n");
}

describe("代码约定：PROJECT.md「安全与部署约定」", () => {
  it("app/routes/ 导出 action 的路由必须调用 rejectCrossSitePost（改状态的 POST 要校验同源）", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("routes")) {
      const rel = relative(appDir, file);
      const lines = readLines(file);
      const actionLine = lines.findIndex((line) => ACTION_EXPORT.test(line));
      if (actionLine === -1 || SAME_ORIGIN_EXEMPT.has(rel)) continue;
      const callsCheck = lines.some((line) => line.includes("rejectCrossSitePost("));
      if (!callsCheck) {
        violations.push(
          `${rel}:${actionLine + 1} — 导出 action 但整个文件没调用同源检查 rejectCrossSitePost(` +
            `。PROJECT.md「安全与部署约定」：改状态的 POST 要校验同源。` +
            `确实不需要的，加进本测试的 SAME_ORIGIN_EXEMPT 并注明理由。`,
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("process.env.NODE_ENV 只出现在 app/env.server.ts（判断生产环境只用 isProduction()）", () => {
    const violations: string[] = [];
    for (const file of listSourceFiles("")) {
      const rel = relative(appDir, file);
      if (rel === "env.server.ts") continue;
      readLines(file).forEach((line, index) => {
        if (NODE_ENV_ACCESS.test(line)) {
          violations.push(
            `${rel}:${index + 1} — ${line.trim()}` +
              `。PROJECT.md「安全与部署约定」：判断生产环境只用 isProduction()（app/env.server.ts）。`,
          );
        }
      });
    }
    expect(violations).toEqual([]);
  });
});
