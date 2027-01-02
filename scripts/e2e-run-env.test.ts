// e2e/run.ts 给生产服务进程的环境变量的守护测试（#1551、#1359）。
//
// 下游模块（translator.server.ts 等）在变量为 undefined 时会读本地 .env；
// 宿主机 .env 配了真 GOOGLE_TRANSLATE_API_KEY 时，e2e 服务会真调 Google
// 翻译，Job 标题被译掉，断言英文原文的用例就挂（也违反 #441「测试和 CI 用
// fake、不依赖外部网络」）。CI 没有 .env，漏设也照样全绿，所以照
// scripts/smoke-prod.test.ts 的做法读源码断言。放在 scripts/ 下：e2e/** 被
// Vitest 的 exclude 排掉了。
//
// #1359（#1302 的 E2）起 e2e 里翻译是开启的：服务进程的 GOOGLE_TRANSLATE_*
// 由 ...googleTranslateEnv(apiStub) 给——假 Key 加指向进程内外部服务桩的
// 上游地址，两个变量都显式给值，桩一律回 503、页面只显示原文。把这一行
// 换回显式置空，CI 照样全绿（只是翻译关了，#1302 要的「按凭据已配起生产
// 构建」不再成立）；直接删掉，则回落去读宿主机 .env 的真 Key。所以在这里守。
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../e2e/run.ts", import.meta.url), "utf8");

/**
 * 生产服务进程的 env 对象：#1994 起它先构造成 `const serverEnv`（收款实例照抄
 * 它只改三处），再交给 ProdServer.start("labors-e2e", port, serverEnv)。
 * 截取范围：从 serverEnv 的声明到这次 start 调用。
 */
function serverStartCall(): string {
  const start = source.indexOf("const serverEnv: NodeJS.ProcessEnv = {");
  // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的断言会空过。
  expect(start).toBeGreaterThan(-1);
  // 以 start 调用为终点，不找 "};"：env 对象里以后出现嵌套的 "};" 会提前截断。
  const end = source.indexOf('ProdServer.start("labors-e2e", port, serverEnv)', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe("e2e 服务进程的翻译接线（#1359，#1302 的 E2）", () => {
  it("GOOGLE_TRANSLATE_* 来自 ...googleTranslateEnv(apiStub)：假 Key + 指向桩的上游地址", () => {
    expect(serverStartCall()).toContain("...googleTranslateEnv(apiStub)");
  });

  it("排在 ...process.env 之后：宿主机 shell 里的真 Key、真地址混不进来", () => {
    const call = serverStartCall();
    const translate = call.indexOf("...googleTranslateEnv(apiStub)");
    const inherited = call.indexOf("...process.env");
    // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的比较会空过。
    expect(translate).toBeGreaterThan(-1);
    expect(inherited).toBeGreaterThan(-1);
    expect(translate).toBeGreaterThan(inherited);
  });

  it("不再显式置空 GOOGLE_TRANSLATE_API_KEY，也不在别处另写 GOOGLE_TRANSLATE_*：置空会把翻译关掉", () => {
    expect(source).not.toMatch(/GOOGLE_TRANSLATE_API_(KEY|BASE)\s*:/);
    expect(source.match(/\.\.\.googleTranslateEnv\(apiStub\)/g)).toHaveLength(1);
  });
});

describe("e2e 起场把 open_phase_config 写回默认（#3368）", () => {
  // run.ts 末尾直接执行 main()，不能 import（e2e/** 被 Vitest 排除），
  // 照上面翻译接线的做法读源码断言。
  const anchors = (): { migrations: number; seeded: number; saved: number; done: number } => {
    const migrations = source.indexOf("await runMigrations(pool)");
    const seeded = source.indexOf("await seed(", migrations);
    const saved = source.indexOf("saveOpenPhaseConfig({ ...DEFAULT_OPEN_PHASE_CONFIG })");
    const done = source.indexOf("迁移与 seed 完成", seeded);
    // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的比较会空过。
    expect(migrations).toBeGreaterThan(-1);
    expect(seeded).toBeGreaterThan(-1);
    expect(saved).toBeGreaterThan(-1);
    expect(done).toBeGreaterThan(-1);
    return { migrations, seeded, saved, done };
  };

  it("起场时把 open_phase_config 写回 DEFAULT_OPEN_PHASE_CONFIG：删掉这行测试变红", () => {
    expect(anchors().saved).toBeGreaterThan(-1);
  });

  it("位置在 runMigrations 和 seed 之后、迁移与 seed 完成 之前：迁移后才建出这张表", () => {
    const { migrations, seeded, saved, done } = anchors();
    expect(saved).toBeGreaterThan(migrations);
    expect(saved).toBeGreaterThan(seeded);
    expect(saved).toBeLessThan(done);
  });
});

describe("e2e 按环境变量跳过构建（#3925）", () => {
  // 门槛先构建一次，各分片带 E2E_SKIP_BUILD=1 复用 build/，不再各构建一遍。
  const skipGuard = (): number => {
    const guard = source.indexOf('process.env.E2E_SKIP_BUILD === "1"');
    // 定位不到就让断言失败：否则 indexOf 返回 -1，下面的比较会空过。
    expect(guard).toBeGreaterThan(-1);
    return guard;
  };

  it("npm run build 包在跳过分支的 else 里：设了 E2E_SKIP_BUILD=1 就不构建", () => {
    const guard = skipGuard();
    // if (reuseBuild) 之后第一个独占一行的 "} else {" 才是它的 else：直接找
    // "} else {" 会先撞上前面 cleanup 里清库分支的 else，截出来的范围就不对。
    const ifOffset = source.slice(guard).search(/^[ \t]*if \(reuseBuild\) \{[ \t]*$/m);
    expect(ifOffset).toBeGreaterThan(-1);
    const ifAt = guard + ifOffset;
    const elseOffset = source.slice(ifAt).search(/^[ \t]*\} else \{[ \t]*$/m);
    expect(elseOffset).toBeGreaterThan(-1);
    const elseAt = ifAt + elseOffset;
    const buildCall = 'run("npm", ["run", "build"]';
    const buildAt = source.indexOf(buildCall, elseAt);
    expect(buildAt).toBeGreaterThan(elseAt);
    expect(source.slice(ifAt, elseAt)).not.toContain(buildCall);
    // else 的 { 到构建调用之间不能有 }：有就是 else 块已经结束、构建挪到了
    // if/else 外面（跳过时照样构建）。定位不到时 buildAt 是 -1，上一行已经红了。
    expect(source.slice(source.indexOf("{", elseAt) + 1, buildAt)).not.toContain("}");
    // 整个文件只构建这一处：别处再写一处，跳过分支拦不住。
    expect(source.split(buildCall)).toHaveLength(2);
  });

  it("跳过构建时要求构建入口已经存在，而且查在连库之前：缺构建就报错退出，不清库、不建临时库", () => {
    const guard = skipGuard();
    const check = source.indexOf("[BUILD_ENTRY, WEB_SERVER_ENTRY].find", guard);
    const connect = source.indexOf("await admin.connect()");
    expect(check).toBeGreaterThan(guard);
    expect(check).toBeLessThan(connect);
    // 查到缺入口要退出：检查和连库之间得有 return，不然缺构建也照样往下连库、
    // 清表。定位不到时 connect 是 -1，上一行已经红了。
    expect(source.slice(check, connect)).toContain("return 1;");
    expect(source).toContain('const BUILD_ENTRY = join("build", "server", "index.js")');
  });

  it("跳过构建时把起服务的 Web 入口一起查，查的就是 spawn 要跑的那个文件（#3988）：缺了它要到服务进程启动才发现，那时已经连过库", () => {
    // #3987 起服务不再由 node_modules 里的 react-router-serve 起：Web 入口也是
    // npm run build 打出来的，构建目录是旧的时服务端入口在、它不在。
    expect(source).toContain(
      'const WEB_SERVER_ENTRY = join("build", "scheduler", "web-server-cli.js")',
    );
    expect(source).toContain("[BUILD_ENTRY, WEB_SERVER_ENTRY].find((entry) => !existsSync(entry))");
    // 和 ProdServer.start 里 spawn 的参数是同一个路径（写法由 app/conventions.test.ts
    // 守）：两处对不上，查的就是另一个文件了。
    expect(source).toContain('join(ROOT, "build", "scheduler", "web-server-cli.js")');
  });
});

describe("e2e 的输出目录按环境变量走（#3925）", () => {
  const playwrightConfig = readFileSync(new URL("../playwright.config.ts", import.meta.url), "utf8");

  it("run.ts 的服务端日志跟着 E2E_OUTPUT_DIR 走，默认仍是 test-results", () => {
    expect(source).toContain('const E2E_OUTPUT_DIR = process.env.E2E_OUTPUT_DIR || "test-results";');
    expect(source).toContain('join(E2E_OUTPUT_DIR, "server.log")');
    expect(source).toContain("mkdirSync(E2E_OUTPUT_DIR, { recursive: true })");
    // 默认值只写这一处：别处再写死 "test-results"，日志就不跟着变量走了
    expect(source.match(/"test-results"/g)).toHaveLength(1);
  });

  it("Playwright 的 outputDir 读 E2E_OUTPUT_DIR、html 报告读 E2E_REPORT_DIR，不设时路径不变", () => {
    expect(playwrightConfig).toContain('outputDir: process.env.E2E_OUTPUT_DIR || "test-results"');
    expect(playwrightConfig).toContain('outputFolder: process.env.E2E_REPORT_DIR || "playwright-report"');
  });
});
