// 生产配置清单的约定（#1422，#1422 拆 2/2）：根目录的
// .env.production.example 会提交进仓库（.gitignore 只忽略 .env），所以
// 一个值都不能写；同时它必须覆盖代码里生产会读的全部环境变量，少一个
// 就是上线时少配一个。解析和三项检查都是入参为文本的纯函数：既测真
// 文件，也喂写了值、粘了密钥的内存文本，证明检查去掉就会绿（写值、
// 泄密必须变红）。docs/runbook.md「上线配置（#1422）」的对照表与这里
// 的名单同源，一并在本文件守住。
//
// 名单来源与豁免理由见文件内常量。核对方式（与扫描范围一致）：
//   git grep -nE 'process\.env' -- app scripts ':!*.test.ts'
// 扫描看不到的动态读取（readStripeEnv 按参数名、startupEnv() 的属性、
// process.env[ENV_VAR]）和统一判定经 input.env 写死的 Web 核心三项
//（#1711）在下面的手工名单里。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADDRESS_LOOKUP_ENV_VARS,
  S3_REQUIRED_ENV_VARS,
  SMS_REQUIRED_ENV_VARS,
  STRIPE_REQUIRED_ENV_VARS,
  TRANSLATE_REQUIRED_ENV_VAR,
} from "./config/external-services";
import { SMS_ENV_VARS } from "./sms/sms-sender.server";

const REAL_FILE = new URL("../.env.production.example", import.meta.url);
const realText = (): string => readFileSync(REAL_FILE, "utf8");

// ---- 纯函数：入参是文本，不读文件、不读 env ----------------------------

/** 注释里不允许出现的「疑似密钥」样式：真实凭据常见的开头。模板写注释时手滑把值粘进去，这里兜住。 */
const SECRET_LOOKING = [
  {
    label: "Stripe 或 webhook 密钥样式的串",
    re: /(?:sk_live_|sk_test_|rk_live_|rk_test_|whsec_)[A-Za-z0-9]/,
  },
  {
    label: "AWS 访问密钥 ID 样式的串",
    re: /(?:AKIA|ASIA)[A-Z0-9]/,
  },
  {
    label: "带密码的 postgres 连接串",
    re: /postgres(?:ql)?:\/\/[^\s:@/]*:[^\s@]+@/i,
  },
] as const;

type ExampleCheck = { variables: string[]; problems: string[] };

/**
 * 逐行检查模板文本：每行要么是 # 注释、要么是等号后为空的 NAME=。
 * 问题只写行号和变量名，不回显行内容——写错的行里可能就是真实密钥，
 * 回显会把它打进测试输出。
 */
function checkProductionExample(text: string): ExampleCheck {
  const variables: string[] = [];
  const problems: string[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const n = index + 1;
    if (line.trim() === "") continue;
    if (line.startsWith("#")) {
      for (const { label, re } of SECRET_LOOKING) {
        if (re.test(line)) {
          problems.push(
            `第 ${n} 行注释里有${label}：文件会提交进仓库，一个值都不能写`,
          );
        }
      }
      continue;
    }
    const matched = /^([A-Z][A-Z0-9_]*)=$/.exec(line);
    if (matched !== null) {
      variables.push(matched[1] ?? "");
      continue;
    }
    const name = /^([A-Za-z][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    problems.push(
      name !== undefined
        ? `第 ${n} 行：${name} 的等号后面必须为空（模板不给值），值写进编排平台的 secret`
        : `第 ${n} 行：既不是 # 注释、也不是「NAME=（等号后为空）」的形式`,
    );
  }
  return { variables, problems };
}

/** 名单覆盖检查：模板声明的变量和必须覆盖的名单对不上时，逐个列出。 */
function coverageProblems(variables: string[], required: Set<string>): string[] {
  const declared = new Set(variables);
  const missing = [...required].filter((n) => !declared.has(n)).sort();
  const extra = variables.filter((n) => !required.has(n));
  return [
    ...missing.map((n) => `清单缺变量：${n}（代码里生产会读它，模板里必须有一行 ${n}=）`),
    ...extra.map(
      (n) => `清单里名单之外的变量：${n}（代码里没有读它；删掉，或确认后加进本测试的名单）`,
    ),
  ];
}

// ---- 名单来源 -----------------------------------------------------------

/** 统一判定导出的名单常量（app/config/external-services.ts；SMS_ENV_VARS 是前三项加上可选的 OriginationIdentity）。 */
const FROM_CONSTANTS = [
  ...SMS_REQUIRED_ENV_VARS,
  ...SMS_ENV_VARS,
  ...ADDRESS_LOOKUP_ENV_VARS,
  ...S3_REQUIRED_ENV_VARS,
  TRANSLATE_REQUIRED_ENV_VAR,
  ...STRIPE_REQUIRED_ENV_VARS,
];

/** Web 核心三项（#1711）：判定经 input.env 写死、没有名单常量，单独列出。 */
const WEB_CORE = ["DATABASE_URL", "SESSION_SECRET", "APP_ORIGIN"];

/** 动态读取、上面那个 grep 看不到字面量的变量：名单在这里手工列出。 */
const DYNAMICALLY_READ = [
  "PAYMENT_GATEWAY", // marketplace.server.ts 经 startupEnv().PAYMENT_GATEWAY 读
  "BANK_ACCOUNT_ENCRYPTION_KEYS", // bank-account-crypto.server.ts 经 process.env[ENV_VAR] 读
  "STRIPE_ALLOW_TEST_KEYS", // marketplace.server.ts 的 readStripeEnv 按参数名读
  "STRIPE_API_BASE", // 同上
];

/** 监听配置：生产入口 app/web-server-cli.ts 的 readListenConfig 读（#3987 前
 * 由 react-router-serve 读）。入口拿到的是整个 process.env、按属性名取值，
 * 下面的扫描只认 process.env.X 字面量，看不到它，所以在这里手工列出。 */
const READ_BY_WEB_SERVER_ENTRY = ["HOST", "PORT"];

/**
 * 从扫描结果里豁免的变量（不进清单）：每条写理由，并给出能证明它确实
 * 还在源码里被读 / 被引用的文件——豁免的变量从源码里消失后，这条豁免
 * 就该删了（下面的反向用例守这个）。evidenceIn 为空表示仓库里没有代码
 * 读它、只是文档性条目。
 */
const EXEMPT: {
  pattern: string;
  prefix: boolean;
  reason: string;
  evidenceIn: string[];
}[] = [
  {
    pattern: "NODE_ENV",
    prefix: false,
    reason:
      "不是部署时配置的变量：生产镜像的运行阶段由 Dockerfile 固定设为 production，代码里只有 app/env.server.ts 的 isProduction() 读它（conventions 测试把 process.env.NODE_ENV 收口在该文件）；runbook「上线配置」有说明，模板里不设行",
    evidenceIn: ["app/env.server.ts"],
  },
  {
    pattern: "E2E_",
    prefix: true,
    reason:
      "本地 e2e 专用（E2E_DATABASE_URL、E2E_BASE_URL、E2E_REUSE_DB），生产进程不读",
    evidenceIn: ["scripts/e2e-guard.ts", "e2e/run.ts"],
  },
  {
    pattern: "SEED_PHONE_",
    prefix: true,
    reason:
      "db:seed 的种子账号手机号覆盖（app/db/seed-phone-overrides.ts 按账号 id 动态拼名），生产不跑 seed",
    evidenceIn: ["app/db/seed-phone-overrides.ts"],
  },
  {
    pattern: "LINZ_API_KEY",
    prefix: false,
    reason:
      "只有重新生成 suburb 数据（scripts/gen-nz-suburbs.py）时用，运行时进程不读；.py 不在扫描范围，列在这里防止误以为上线要配",
    evidenceIn: ["scripts/gen-nz-suburbs.py"],
  },
  {
    pattern: "VITEST",
    prefix: false,
    reason: "测试运行器标记，vite.config.ts 读（不在扫描范围），生产不配",
    evidenceIn: ["vite.config.ts"],
  },
  {
    pattern: "SANDCASTLE_",
    prefix: true,
    reason:
      "沙箱 agent 的 reporter 开关，vite.config.ts / playwright.config.ts 读（不在扫描范围），生产不配",
    evidenceIn: ["vite.config.ts", "playwright.config.ts"],
  },
  {
    pattern: "SMS_ALLOWLIST",
    prefix: false,
    reason:
      "开发和验收专用的短信白名单（#2470，名单外号码不发短信），只在非生产生效；生产设了它由启动判定拒绝、模板不设行。运行时是 process.env[SMS_ALLOWLIST_ENV_VAR] 动态读取，扫描看不到字面量",
    evidenceIn: ["app/config/external-services.ts"],
  },
  {
    pattern: "CI",
    prefix: false,
    reason: "仓库代码不读，由 CI 平台自行注入；列在这里说明它不是上线配置",
    evidenceIn: [],
  },
];

function isExempt(name: string): boolean {
  return EXEMPT.some((e) =>
    e.prefix ? name.startsWith(e.pattern) : name === e.pattern,
  );
}

// 递归列出目录下的 .ts/.tsx/.mts/.cts（排除 *.test.* / *.spec.*），返回仓库根相对、/ 分隔的路径。
// 照 app/no-fakes-in-production.test.ts 的 listSourceFiles：扫描范围与
// 「上线配置」一节附的核对命令一致（app 和 scripts 的非测试源码）。
function listSourceFiles(dir: URL): string[] {
  return readdirSync(dir, { encoding: "utf8", recursive: true })
    .filter((entry) => /\.[cm]?[jt]sx?$/.test(entry) && !/\.(test|spec)\./.test(entry))
    .map((entry) => relative(fileURLToPath(new URL("..", import.meta.url)), fileURLToPath(new URL(entry, dir))).split(sep).join("/"));
}

const ENV_ACCESS =
  /process\.env\.([A-Za-z][A-Za-z0-9_]*)|process\.env\[\s*["']([A-Za-z][A-Za-z0-9_]*)["']\s*\]/g;

/** 非测试源码里 process.env.X / process.env["X"] 的字面量。 */
function scanSourceEnvNames(): Set<string> {
  const names = new Set<string>();
  for (const dir of [new URL("../app/", import.meta.url), new URL("../scripts/", import.meta.url)]) {
    for (const rel of listSourceFiles(dir)) {
      const text = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), rel), "utf8");
      for (const match of text.matchAll(ENV_ACCESS)) {
        names.add(match[1] ?? match[2] ?? "");
      }
    }
  }
  names.delete("");
  return names;
}

/** 模板必须覆盖的名单：名单常量 + Web 核心 + 动态读取 + 监听配置 + 扫描到的字面量（减豁免）。 */
function requiredNames(): Set<string> {
  const names = new Set<string>([
    ...FROM_CONSTANTS,
    ...WEB_CORE,
    ...DYNAMICALLY_READ,
    ...READ_BY_WEB_SERVER_ENTRY,
  ]);
  for (const name of scanSourceEnvNames()) {
    if (!isExempt(name)) names.add(name);
  }
  return names;
}

// ---- docs/runbook.md 的「上线配置」-------------------------------------

function runbookLines(): string[] {
  return readFileSync(new URL("../docs/runbook.md", import.meta.url), "utf8").split("\n");
}

function runbookSection(heading: string): string {
  const lines = runbookLines();
  const start = lines.indexOf(heading);
  expect(start, `runbook 里没有「${heading}」这一节`).toBeGreaterThan(-1);
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

const CONFIG_HEADING = "## 上线配置（#1422）";

// 原有各节的变量说明要链接到「上线配置」（验收标准 2）：这五节的正文里都要出现它。
const SECTIONS_LINKING_TO_CONFIG = [
  "## 定时推进调度进程（#560）",
  "## Stripe 收款配置（#1180）",
  "## 地址补全配置（#441、#1358、#1360）",
  "## 内容翻译配置（#805、#1359、#1361）",
  "## Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）",
];

// ---- 用例 ---------------------------------------------------------------

describe(".env.production.example 的写法（#1422 验收标准 3）", () => {
  it("每一行要么是注释、要么是等号后为空的 NAME=，注释里没有疑似密钥的串", () => {
    const { variables, problems } = checkProductionExample(realText());
    expect(problems).toEqual([]);
    expect(variables.length).toBeGreaterThan(0);
  });

  it("名单覆盖：统一判定的名单常量、Web 核心三项、动态读取与扫描到的字面量都在模板里", () => {
    const { variables } = checkProductionExample(realText());
    expect(coverageProblems(variables, requiredNames())).toEqual([]);
  });

  it("扫描本身没坏：字面量扫描确实找到了已知变量（防止扫描空转、覆盖用例假通过）", () => {
    const scanned = scanSourceEnvNames();
    for (const name of ["S3_REGION", "ADVANCE_INTERVAL_MS", "ADDRESSFINDER_API_BASE", "GOOGLE_TRANSLATE_API_BASE", "NODE_ENV", "DATABASE_URL"]) {
      expect(scanned.has(name), `扫描没找到 ${name}`).toBe(true);
    }
  });

  it("少一个变量就变红：删掉名单常量来的行、或删掉扫描才看得到的行，覆盖检查都报缺", () => {
    const required = requiredNames();
    for (const name of ["AWS_SMS_ORIGINATION_IDENTITY", "ADVANCE_STALE_AFTER_MS"]) {
      const withoutLine = realText().replace(`${name}=\n`, "");
      expect(realText()).toContain(`${name}=`);
      const { variables } = checkProductionExample(withoutLine);
      expect(coverageProblems(variables, required)).toContainEqual(
        expect.stringContaining(`清单缺变量：${name}`),
      );
    }
  });

  it("往清单里写值会让测试变红（验收标准 3：喂内存文本给被测函数）", () => {
    // 最小内存样例：等号后有值、只有空白、行形式不对，各报一条。
    const minimal = checkProductionExample("# 注释\nS3_BUCKET=\n");
    expect(minimal.problems).toEqual([]);
    for (const [text, name] of [
      ["# 注释\nS3_BUCKET=labors-photos\n", "S3_BUCKET"],
      ["# 注释\nS3_BUCKET= \n", "S3_BUCKET"],
      ["# 注释\nDATABASE_URL=postgres://labors:pw@localhost:5432/labors\n", "DATABASE_URL"],
    ] as const) {
      const { problems } = checkProductionExample(text);
      expect(problems, `${name} 写了值没被查出来`).toContainEqual(
        expect.stringContaining(`${name} 的等号后面必须为空`),
      );
    }
    // 真文件只把一行补上值：也必须变红。
    expect(realText()).toContain("S3_BUCKET=\n");
    const withValue = realText().replace("S3_BUCKET=\n", "S3_BUCKET=labors-photos\n");
    const { problems } = checkProductionExample(withValue);
    expect(problems).toContainEqual(
      expect.stringContaining("S3_BUCKET 的等号后面必须为空"),
    );
  });

  it("行形式不对（没有等号、小写、export 前缀）也会被查出来", () => {
    for (const text of ["# 注释\nS3_BUCKET\n", "# 注释\ns3_bucket=\n", "# 注释\nexport S3_BUCKET=\n"]) {
      const { problems } = checkProductionExample(text);
      expect(problems.length, `"${text}" 没被查出来`).toBeGreaterThan(0);
    }
  });

  it("注释里粘了疑似密钥会被查出来：每类一个内存样例", () => {
    for (const comment of [
      "# Stripe 密钥 sk_live_51Hxexample123456",
      "# 本地联调 sk_test_abc123def",
      "# 回调密钥 whsec_abcd1234567890",
      "# AWS 密钥 AKIAIOSFODNN7EXAMPLE",
      "# 本地库 postgres://labors:secret@localhost:5432/labors",
      "# 受限密钥 rk_live_51Hxexample123456",
      "# AWS 临时凭据 ASIAIOSFODNN7EXAMPLE",
      "# 用户名为空 postgres://:secret@localhost:5432/labors",
      "# 大写协议 POSTGRES://labors:secret@localhost:5432/labors",
    ]) {
      const { problems } = checkProductionExample(`${comment}\nS3_BUCKET=\n`);
      expect(problems.length, `"${comment}" 没被查出来`).toBe(1);
    }
  });

  it("注释里只提到前缀本身不算密钥（查的是前缀开头的串，不是这个词）", () => {
    const { problems } = checkProductionExample(
      "# AWS 访问密钥 ID 以 AKIA 开头；正式密钥以 sk 开头的两种前缀之一开头\n# 连接串是 postgres:// 开头、带用户和密码\nS3_BUCKET=\n",
    );
    expect(problems).toEqual([]);
  });

  it("扫描到、但豁免的变量不在清单里；豁免理由在源码里有佐证（豁免没有悄悄失效）", () => {
    const { variables } = checkProductionExample(realText());
    expect(variables, "NODE_ENV 被豁免，模板里不该有它").not.toContain("NODE_ENV");
    for (const { pattern, evidenceIn } of EXEMPT) {
      for (const rel of evidenceIn) {
        const text = readFileSync(
          join(fileURLToPath(new URL("..", import.meta.url)), rel),
          "utf8",
        );
        expect(text.includes(pattern), `${rel} 里找不到 ${pattern}，这条豁免该删了`).toBe(true);
      }
    }
  });
});

describe("docs/runbook.md 的「上线配置」（#1422 验收标准 1、2）", () => {
  it("一节存在，排在「定时推进调度进程」之前，附核对命令", () => {
    const lines = runbookLines();
    const at = lines.indexOf(CONFIG_HEADING);
    expect(at, "runbook 里没有「上线配置（#1422）」这一节").toBeGreaterThan(-1);
    const schedulerAt = lines.indexOf("## 定时推进调度进程（#560）");
    expect(at).toBeLessThan(schedulerAt);
    expect(runbookSection(CONFIG_HEADING)).toContain(
      "git grep -nE 'process\\.env' -- app scripts ':!*.test.ts'",
    );
  });

  it("对照表覆盖全部生产读取的变量（名单同 .env.production.example）", () => {
    const section = runbookSection(CONFIG_HEADING);
    const missing = [...requiredNames()].filter((name) => !section.includes(name));
    expect(missing, "「上线配置」对照表缺这些变量").toEqual([]);
  });

  it("写明取得来源与生成命令、Secrets Manager 注入、Web 与调度进程各要哪些", () => {
    const section = runbookSection(CONFIG_HEADING);
    expect(section).toContain("Secrets Manager");
    expect(section).toContain("randomBytes(32)");
    expect(section).toContain("PRODUCTION_BANK_ACCOUNT_KEYS");
    expect(section).toContain("调度进程不读");
  });

  it("写明 APP_ORIGIN 的构建参数要传纯 origin、以及启动即失败的表现（#1711）", () => {
    const section = runbookSection(CONFIG_HEADING);
    expect(section).toContain("--build-arg APP_ORIGIN");
    expect(section).toContain("纯 origin");
    expect(section).toContain("启动即失败");
  });

  it("原有各节（调度、Stripe、地址补全、翻译、银行加密）的变量说明链接到本节", () => {
    for (const heading of SECTIONS_LINKING_TO_CONFIG) {
      expect(runbookSection(heading), `${heading} 没有链接到「上线配置」`).toContain(
        "上线配置（#1422）",
      );
    }
  });
});
