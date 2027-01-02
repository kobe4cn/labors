// infra/ 约定守卫（#1713，#1423 拆 3a），静态扫描 infra/ 下的 Terraform 文件，
// 随 npm run test 一起跑。terraform 本身的 fmt / validate 由 CI 的 terraform
// job 跑（沙箱里没有 terraform，这里也不解析 HCL，只用正则按块切）：
// 1) 不许硬编码密钥、账号 id、真实域名——这些值一律走 variable 由人传入；
// 2) 安全组最小放行：RDS 入站只收 ECS、ECS 入站只收 ALB，都不开 CIDR 段；
// 3) 应用运行层（#1714，拆 3b）：敏感变量只走 Secrets Manager（值不进
//    state），Web 至少 2 个任务按 CPU 伸缩、健康检查打 /healthz，调度进程
//    固定 1 个任务、更新时不同时跑两份，一次性任务定义不挂服务，ALB 显式
//    写 idle_timeout 并和实例 keep-alive、deregistration_delay 对照（#3886）；
// 4) 运维告警（#1739，拆 5a）：扫 app/ 与 scripts/ 的生产源码，代码里
//    每个 opsAlert("<key>") 都在 monitoring.tf 的 key 清单里、都有
//    metric filter 与告警，runbook 有对应小节。
// 5) GitHub OIDC 部署角色（#1751，拆 4b）：信任条件 StringEquals 精确到
//    本仓库的 environment、权限只到本项目资源；两个 ECS 服务忽略
//    task_definition 漂移（部署工作流注册新任务定义版本，terraform 只管
//    首次创建）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";
import { formatHealthLine } from "./scheduler-health";
import { KEEP_ALIVE_TIMEOUT_MS } from "./web-server-cli";

const infraUrl = new URL("../infra/", import.meta.url);
const infraPath = fileURLToPath(infraUrl);
const docsUrl = new URL("../docs/", import.meta.url);
const docsPath = fileURLToPath(docsUrl);

// 参加约定扫描的文件：infra/ 下全部文件（3b / 3c 的任务定义模板、JSON、
// 脚本也要扫），只跳过 .terraform/（init 后的插件缓存目录）与
// .terraform.lock.hcl（init 生成的依赖锁定文件；其 h1:<base64>= 哈希命中
// 「银行密钥」的值形状，按文件名跳过，不改与 docs/ 共用的正则）。
function isScannedInfraEntry(entry: string): boolean {
  const segments = entry.split(/[\\/]/);
  if (segments.includes(".terraform")) return false;
  return segments[segments.length - 1] !== ".terraform.lock.hcl";
}

function listInfraFiles(): string[] {
  return readdirSync(infraUrl, { encoding: "utf8", recursive: true })
    .filter(isScannedInfraEntry)
    .filter((entry) => statSync(new URL(entry, infraUrl)).isFile())
    .map((entry) => fileURLToPath(new URL(entry, infraUrl)));
}

function listTfFiles(): string[] {
  return listInfraFiles().filter((file) => file.endsWith(".tf"));
}

// docs/（runbook、ADR、research、uat）同样不许出现真实密钥值：runbook
// 里的操作命令要是被人把真实密钥贴进去，仓库就泄了。
function listDocFiles(): string[] {
  return readdirSync(docsUrl, { encoding: "utf8", recursive: true })
    .filter((entry) => statSync(new URL(entry, docsUrl)).isFile())
    .map((entry) => fileURLToPath(new URL(entry, docsUrl)));
}

/**
 * docs/ 扫描（#1429）：只按值形状找真实密钥（账号 id、带账号的 ARN、
 * access key、银行密钥），裸前缀与域名不算。
 */
export function findSecretValues(text: string): string[] {
  const findings: string[] = [];
  for (const { label, pattern } of SECRET_VALUE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      findings.push(`${label}：${match[0]}`);
    }
  }
  return findings;
}

function readTfSources(): string {
  return listTfFiles()
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
}

// 数字与密钥形状在全文找：写漏引号的裸值（如 account_id = 123456789012）
// 和注释里顺手贴的样例都要抓。
//   账号 id：12 位十进制（AWS 账号 id 的固定长度）；
//   带账号的 ARN：账号段落在第 5 段的 ARN；
//   access key：AKIA / ASIA 开头、后跟 16 位大写字母数字；
//   密钥前缀：Stripe 的 sk_live_ 与 webhook 的 whsec_。
const RAW_PATTERNS = [
  { label: "账号 id", pattern: /\b\d{12}\b/g },
  {
    label: "带账号的 ARN",
    pattern: /arn:(?:aws|aws-cn|aws-us-gov):[^:\s]*:[^:\s]*:\d{12}:/g,
  },
  { label: "access key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { label: "密钥前缀", pattern: /\b(?:sk_live_|whsec_)[A-Za-z0-9]*/g },
  // 银行账号加密密钥的「版本:base64(32 字节)」形状（base64 恰 43 字符 +
  // 结尾 =）。#1429：infra/ 与 docs/ 都不许出现真实密钥值；测试夹具
  // app/test/bank-account-keys.ts 和开发回退密钥在 app/ 下，不在扫描范围。
  { label: "银行密钥", pattern: /\d+:[A-Za-z0-9+/]{43}=/g },
];

// docs/ 只扫这些「值形状」的模式：裸前缀（sk_live_、whsec_）在文档里是
// 格式说明（占位），domain 检查又依赖 HCL 字符串字面量、对 markdown 的
// 引号跨行是误报，两者都不进 docs 扫描；真实密钥值都是值形状。
const SECRET_VALUE_PATTERNS = RAW_PATTERNS.filter(
  (entry) => entry.label !== "密钥前缀",
);

// 域名形状：末段只认字母（避开 IP、版本号这类数字结尾的写法）。
const DOMAIN_LIKE =
  /\b[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}\b/g;

// 放行 RFC 2606 保留作示例的域名（本身和子域），以及 AWS 服务和
// Terraform 注册表的固定域名（IAM 服务主体 ecs-tasks.amazonaws.com、
// ECR 公共仓库、lock 文件里的 registry.terraform.io）——这些不是本项目
// 的域名，写死是正常用法。githubusercontent.com 是 GitHub OIDC 颁发方
// token.actions.githubusercontent.com 的固定域名（#1751 部署角色的信任
// 条件要用），同样不是本项目的域名。
const ALLOWED_DOMAINS = [
  "example.com",
  "example.org",
  "amazonaws.com",
  "ecr.aws",
  "registry.terraform.io",
  "githubusercontent.com",
];
// 文件名（README.md、task.json 等）也长得像域名：按常见扩展名排除。
// terraform.tfstate 是 Terraform state 的标准文件名（backend 的 key），
// 同样按文件名放行。
const FILE_NAME_LIKE =
  /\.(?:md|tf|tftpl|tfvars|tfstate|json|ya?ml|sh|ts|js|mjs|hcl|txt)$/;

// AWS 资源本身的固定名字（RDS 实例类 db.t4g.micro）也长得像域名：写死
// 是正常用法（同上面允许的 AWS 服务域名），不算本项目的域名。末段只认
// 实例规格名，db.labors.com 一类真实域名照样拦。
const ALLOWED_DOMAIN_LIKE_NAMES = [
  /^db\.[a-z0-9-]+\.(?:nano|micro|small|medium|large|\d*xlarge)$/,
];

function isAllowedDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  return (
    FILE_NAME_LIKE.test(lower) ||
    ALLOWED_DOMAIN_LIKE_NAMES.some((pattern) => pattern.test(lower)) ||
    ALLOWED_DOMAINS.some(
      (allowed) => lower === allowed || lower.endsWith(`.${allowed}`),
    )
  );
}

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"/g;
const INTERPOLATION = /\$\{[^}]*\}/g;

/**
 * 在一段 Terraform（或 tfvars / markdown）文本里找硬编码的密钥、
 * 账号 id、真实域名，返回「类别：命中片段」的列表；干净文本返回空数组。
 */
export function findHardcodedSecrets(text: string): string[] {
  const findings: string[] = [];
  for (const { label, pattern } of RAW_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      findings.push(`${label}：${match[0]}`);
    }
  }
  // 域名只在字符串字面量里找：全文找会把 count.index、var.project 这类
  // 标识符引用误判成域名。字面量里的 ${...} 插值同理先换成空格再找——
  // 不能整条跳过，"api.${var.environment}.labors.co.nz" 剩下的
  // labors.co.nz 照样是硬编码的真实域名。
  for (const literalMatch of text.matchAll(STRING_LITERAL)) {
    const literal = literalMatch[0].replace(INTERPOLATION, " ");
    for (const match of literal.matchAll(DOMAIN_LIKE)) {
      const domain = match[0];
      if (!isAllowedDomain(domain)) {
        findings.push(`真实域名：${domain}`);
      }
    }
  }
  return findings;
}

// 入站规则块：aws_vpc_security_group_ingress_rule 资源的整个块体。
// 块尾按 terraform fmt 后顶格的右括号认（懒匹配到第一个「换行 + }」），
// 块里嵌套的 tags = { ... } 等缩进过的 } 不会把块截断。
const INGRESS_RULE_BLOCK =
  /resource\s+"?aws_vpc_security_group_ingress_rule"?\s+"?([\w-]+)"?\s*\{([\s\S]*?)\n\}/g;
// owner 按整行认：行首（只许缩进）到行尾就是 aws_security_group.<name>.id，
// 既和 referenced_security_group_id 分开，也不把条件表达式里夹着的引用
// 当成归属。不给 /g，exec 用完即弃，避开 lastIndex 问题。
const RULE_OWNER =
  /^[ \t]*security_group_id\s*=\s*aws_security_group\.(\w+)\.id[ \t]*$/m;
// 来源属性一律收等号右边的整段表达式（到行尾，去掉行尾注释），不只收
// 符合期望形状的那部分：变量、data 源、条件表达式也要原样记下，让上面的
// toEqual 断言变红（fail-closed）。\b 保证不会把 security_group_id 当成
// referenced_security_group_id 的一部分，反之亦然。
const RULE_REFERENCED = /\breferenced_security_group_id\s*=\s*([^\n]*)/g;
const RULE_CIDR = /\bcidr_ipv[46]\s*=\s*([^\n]*)/g;
const RULE_PREFIX_LIST = /\bprefix_list_id\s*=\s*([^\n]*)/g;
// 纯字符串字面量（不含插值），后面可跟行尾注释。
const QUOTED_LITERAL = /^\s*"([^"$%]*)"\s*(?:(?:#|\/\/).*)?$/;
const TRAILING_COMMENT = /\s*(?:#|\/\/).*$/;
const SG_REFERENCE = /^aws_security_group\.(\w+)\.id$/;

/**
 * 来源表达式：纯字符串字面量记去引号后的值；其余去掉行尾注释后原样记
 * （去完为空就记原文，绝不返回空串）。
 */
function sourceExpression(raw: string): string {
  const literal = QUOTED_LITERAL.exec(raw);
  if (literal) return literal[1];
  return raw.replace(TRAILING_COMMENT, "").trim() || raw.trim() || "<空>";
}

/**
 * 在一段 Terraform 文本里找出某个安全组的全部入站来源：
 * referenced 是它引用的安全组（referenced_security_group_id）：写成
 * aws_security_group.<name>.id 时记 <name>，否则记原样表达式；
 * cidrs 是它直接放行的 CIDR（cidr_ipv4 / cidr_ipv6）：纯字符串字面量记
 * 去引号后的值，其余表达式原样记；
 * prefixLists 是前缀列表来源（prefix_list_id），原样记。
 * 没有规则时三个列表都为空。
 */
export function ingressSources(
  tf: string,
  sgName: string,
): { referenced: string[]; cidrs: string[]; prefixLists: string[] } {
  const referenced: string[] = [];
  const cidrs: string[] = [];
  const prefixLists: string[] = [];
  for (const block of tf.matchAll(INGRESS_RULE_BLOCK)) {
    const body = block[2];
    if (RULE_OWNER.exec(body)?.[1] !== sgName) continue;
    for (const match of body.matchAll(RULE_REFERENCED)) {
      const expr = sourceExpression(match[1]);
      referenced.push(SG_REFERENCE.exec(expr)?.[1] ?? expr);
    }
    for (const match of body.matchAll(RULE_CIDR)) {
      cidrs.push(sourceExpression(match[1]));
    }
    for (const match of body.matchAll(RULE_PREFIX_LIST)) {
      prefixLists.push(sourceExpression(match[1]));
    }
  }
  return { referenced, cidrs, prefixLists };
}

/**
 * 找出 security_group_id 解析不成 aws_security_group.<name>.id 的入站规则名。
 * 这类规则 ingressSources 归不了组、会被静默跳过，所以必须为空（fail-closed）。
 */
export function unownedIngressRules(tf: string): string[] {
  const names: string[] = [];
  for (const block of tf.matchAll(INGRESS_RULE_BLOCK)) {
    if (!RULE_OWNER.test(block[2])) names.push(block[1]);
  }
  return names;
}

// ingressSources 只看独立的 aws_vpc_security_group_ingress_rule；其余能写
// 入站放行的写法一律禁止。都按行首认，注释里提到这些词不算。
const FORBIDDEN_INGRESS_FORMS = [
  { label: "内联 ingress 块", pattern: /^[ \t]*ingress\s*(?:=\s*)?[{[]/gm },
  {
    label: "内联 ingress 块（dynamic）",
    pattern: /^[ \t]*dynamic\s+"ingress"/gm,
  },
  {
    label: "aws_security_group_rule 资源",
    pattern: /^[ \t]*resource\s+"?aws_security_group_rule"?\s/gm,
  },
];

/**
 * 在一段 Terraform 文本里找绕开 ingressSources 的入站写法（内联 ingress、
 * dynamic "ingress"、旧式 aws_security_group_rule），返回「类别：片段」列表。
 */
export function findForbiddenIngressForms(tf: string): string[] {
  const findings: string[] = [];
  for (const { label, pattern } of FORBIDDEN_INGRESS_FORMS) {
    for (const match of tf.matchAll(pattern)) {
      findings.push(`${label}：${match[0].trim()}`);
    }
  }
  return findings;
}

// aws_security_group 资源块（块尾同样按顶格右括号认）。
const SECURITY_GROUP_BLOCK =
  /resource\s+"?aws_security_group"?\s+"?([\w-]+)"?\s*\{([\s\S]*?)\n\}/g;
const SG_DESCRIPTION = /^[ \t]*description\s*=\s*"([^"]*)"/m;
// AWS 对 VPC 安全组描述只允许这些 ASCII 字符；terraform validate 查不出，
// apply 时 CreateSecurityGroup 才失败，而且改描述会替换整个安全组。
const SG_DESCRIPTION_ALLOWED = /^[a-zA-Z0-9 ._\-:/()#,@[\]+=&;{}!$*]*$/;

/**
 * 找出 description 含 AWS 不允许字符（中文、全角标点等）的安全组，
 * 返回「安全组名：描述」列表。
 */
export function invalidSecurityGroupDescriptions(tf: string): string[] {
  const findings: string[] = [];
  for (const block of tf.matchAll(SECURITY_GROUP_BLOCK)) {
    const description = SG_DESCRIPTION.exec(block[2])?.[1];
    if (
      description !== undefined &&
      !SG_DESCRIPTION_ALLOWED.test(description)
    ) {
      findings.push(`${block[1]}：${description}`);
    }
  }
  return findings;
}

describe("infra/ 约定：不硬编码密钥、账号 id、真实域名", () => {
  it("infra/ 至少有 5 个 .tf 文件（防空跑）", () => {
    expect(listTfFiles().length).toBeGreaterThanOrEqual(5);
  });

  it("infra/ 全部文件没有硬编码密钥、账号 id、真实域名", () => {
    const violations: string[] = [];
    for (const file of listInfraFiles()) {
      const rel = relative(infraPath, file);
      const hits = findHardcodedSecrets(readFileSync(file, "utf8"));
      if (hits.length > 0) {
        violations.push(`${rel} — ${hits.join("；")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("docs/ 全部文件没有硬编码的密钥值（账号 id、ARN、access key、银行密钥）", () => {
    const violations: string[] = [];
    for (const file of listDocFiles()) {
      const rel = relative(docsPath, file);
      const hits = findSecretValues(readFileSync(file, "utf8"));
      if (hits.length > 0) {
        violations.push(`${rel} — ${hits.join("；")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("docs/ 扫到了 runbook 与 ADR（防空跑）", () => {
    const files = listDocFiles().map((file) => relative(docsPath, file));
    expect(files).toContain("runbook.md");
    expect(files.some((file) => file.startsWith("adr/"))).toBe(true);
  });

  it("docs 扫描抓到银行密钥值，不误报格式说明里的裸前缀", () => {
    expect(
      findSecretValues(`BANK_ACCOUNT_ENCRYPTION_KEYS = "1:${"A".repeat(43)}="`),
    ).toEqual([expect.stringContaining("银行密钥")]);
    expect(
      findSecretValues("`STRIPE_SECRET_KEY` 必须是 `sk_live_` 前缀"),
    ).toEqual([]);
  });
});

describe("infra/ 约定：安全组最小放行", () => {
  it("RDS 入站只引用 ECS 安全组，不开 CIDR", () => {
    const sources = ingressSources(readTfSources(), "rds");
    expect(sources.referenced).toEqual(["ecs"]);
    expect(sources.cidrs).toEqual([]);
    expect(sources.prefixLists).toEqual([]);
  });

  it("ECS 入站只引用 ALB 安全组，不开 CIDR", () => {
    const sources = ingressSources(readTfSources(), "ecs");
    expect(sources.referenced).toEqual(["alb"]);
    expect(sources.cidrs).toEqual([]);
    expect(sources.prefixLists).toEqual([]);
  });

  // fail-closed：归不了组的规则 ingressSources 看不见，上面两条会空过。
  it("每条入站规则的 security_group_id 都写成 aws_security_group.<name>.id", () => {
    expect(unownedIngressRules(readTfSources())).toEqual([]);
  });

  // 内联 ingress 块和旧式 aws_security_group_rule 都绕开了 ingressSources。
  it("不用内联 ingress 块，也不用 aws_security_group_rule 资源", () => {
    expect(findForbiddenIngressForms(readTfSources())).toEqual([]);
  });

  it("aws_security_group 的 description 只用 AWS 允许的 ASCII 字符", () => {
    expect(invalidSecurityGroupDescriptions(readTfSources())).toEqual([]);
  });

  // 防空跑：ALB 的入站本来就是公网 CIDR，解析不到这两条说明
  // ingressSources 没真正解析出规则，上面的断言会空过。
  it("ALB 入站来自公网 CIDR（解析器防空跑）", () => {
    const sources = ingressSources(readTfSources(), "alb");
    expect(sources.cidrs).toContain("0.0.0.0/0");
    expect(sources.cidrs).toContain("::/0");
  });
});

describe("findHardcodedSecrets 坏样例（去掉对应检查就要变红）", () => {
  it.each([
    ["12 位账号 id（裸值）", "account_id = 123456789012", "账号 id"],
    [
      "带账号的 ARN",
      'role_arn = "arn:aws:iam::123456789012:role/x"',
      "带账号的 ARN",
    ],
    [
      "AKIA 开头的 access key",
      'aws_access_key_id = "AKIAIOSFODNN7EXAMPLE"',
      "access key",
    ],
    [
      "ASIA 开头的临时 access key",
      'aws_access_key_id = "ASIAIOSFODNN7EXAMPLE"',
      "access key",
    ],
    ["Stripe sk_live_ 密钥", 'stripe_key = "sk_live_x"', "sk_live_"],
    ["webhook whsec_ 密钥", 'webhook_secret = "whsec_x"', "whsec_"],
    [
      "银行密钥值（版本:base44）",
      `BANK_ACCOUNT_ENCRYPTION_KEYS = "1:${"A".repeat(43)}="`,
      "银行密钥",
    ],
    [
      "真实域名（写在字符串里）",
      'endpoint = "https://labors.co.nz"',
      "labors.co.nz",
    ],
    [
      "真实域名（字符串里夹着插值）",
      'endpoint = "https://api.${var.environment}.labors.co.nz"',
      "labors.co.nz",
    ],
  ])("抓到 %s", (_name, sample, needle) => {
    const hits = findHardcodedSecrets(sample);
    expect(
      hits.some((hit) => hit.includes(needle)),
      hits.join("；"),
    ).toBe(true);
  });

  it("标签不加引号的规则同样解析（HCL 允许裸标签）", () => {
    const bad = [
      "resource aws_vpc_security_group_ingress_rule rds_open {",
      "  security_group_id = aws_security_group.rds.id",
      '  cidr_ipv4         = "0.0.0.0/0"',
      "}",
      "resource aws_security_group_rule legacy {",
      "}",
    ].join("\n");
    expect(ingressSources(bad, "rds").cidrs).toEqual(["0.0.0.0/0"]);
    expect(findForbiddenIngressForms(bad)).toHaveLength(1);
  });

  it("AWS 服务域名、示例域名本身、文件名与 AWS 资源固定名不误报", () => {
    const clean = [
      'principal = "ecs-tasks.amazonaws.com"',
      'logs = "logs.ap-southeast-6.amazonaws.com"',
      'image = "public.ecr.aws/x/y"',
      'source = "registry.terraform.io/hashicorp/aws"',
      'domain_name = "example.com"',
      'doc = "infra/README.md"',
      'state = "labors/production/terraform.tfstate"',
      'instance_class = "db.t4g.micro"',
    ].join("\n");
    expect(findHardcodedSecrets(clean)).toEqual([]);
    // 真实域名的坏样例仍然要红：豁免只放行上面两类固定名字。
    expect(findHardcodedSecrets('origin = "app.labors.example.co.nz"')).not.toEqual([]);
    expect(findHardcodedSecrets('host = "db.labors.com"')).not.toEqual([]);
  });

  it("扫描跳过 .terraform/ 与 .terraform.lock.hcl（#3323）", () => {
    expect(isScannedInfraEntry(".terraform.lock.hcl")).toBe(false);
    expect(isScannedInfraEntry("sub/.terraform.lock.hcl")).toBe(false);
    expect(isScannedInfraEntry(".terraform/providers/x")).toBe(false);
    // 路径分隔符两种写法都认（Windows 下 readdirSync 返回反斜杠）。
    expect(isScannedInfraEntry("sub\\.terraform.lock.hcl")).toBe(false);
    expect(isScannedInfraEntry(".terraform\\providers\\x")).toBe(false);
    // 其余文件照扫。
    expect(isScannedInfraEntry("alb.tf")).toBe(true);
    expect(isScannedInfraEntry("task-def/app.json")).toBe(true);
    // lock 文件的 h1:<base64 44 位>= 哈希命中「银行密钥」的值形状，
    // 这是按文件名跳过而不改正则的原因。
    expect(findHardcodedSecrets('"h1:' + "A".repeat(43) + '=",')).not.toEqual([]);
  });

  it("抓到 RDS 安全组直接放行 CIDR 的坏样例", () => {
    const bad = [
      'resource "aws_vpc_security_group_ingress_rule" "rds_open" {',
      "  security_group_id = aws_security_group.rds.id",
      '  cidr_ipv4         = "0.0.0.0/0"',
      '  ip_protocol       = "tcp"',
      "  from_port         = 5432",
      "  to_port           = 5432",
      "}",
    ].join("\n");
    expect(ingressSources(bad, "rds").cidrs).toContain("0.0.0.0/0");
  });

  it("抓到 RDS 规则在 CIDR 之前带 tags 嵌套块的坏样例", () => {
    const bad = [
      'resource "aws_vpc_security_group_ingress_rule" "rds_open" {',
      "  security_group_id = aws_security_group.rds.id",
      "  tags = {",
      '    Name = "x"',
      "  }",
      '  cidr_ipv4   = "0.0.0.0/0"',
      '  ip_protocol = "tcp"',
      "  from_port   = 5432",
      "  to_port     = 5432",
      "}",
    ].join("\n");
    expect(ingressSources(bad, "rds").cidrs).toContain("0.0.0.0/0");
  });

  // fail-closed：来源那一侧不是期望形状（变量、data 源、前缀列表）也要原样收进结果，
  // 不能因为正则对不上就静默跳过，否则 RDS / ECS 的断言照样通过。
  it.each([
    [
      "CIDR 用变量（没加引号）",
      "  cidr_ipv4                    = var.open",
      "cidrs",
      "var.open",
    ],
    [
      "referenced_security_group_id 用变量",
      "  referenced_security_group_id = var.any_sg",
      "referenced",
      "var.any_sg",
    ],
    [
      "referenced_security_group_id 用 data 源",
      "  referenced_security_group_id = data.aws_security_group.x.id",
      "referenced",
      "data.aws_security_group.x.id",
    ],
    [
      "前缀列表来源",
      "  prefix_list_id               = var.pl",
      "prefixLists",
      "var.pl",
    ],
  ] as const)(
    "抓到 RDS 规则%s的坏样例",
    (_name, sourceLine, field, expected) => {
      const bad = [
        'resource "aws_vpc_security_group_ingress_rule" "rds_from_ecs" {',
        "  security_group_id            = aws_security_group.rds.id",
        "  referenced_security_group_id = aws_security_group.ecs.id",
        '  ip_protocol                  = "tcp"',
        "}",
        "",
        'resource "aws_vpc_security_group_ingress_rule" "rds_bad" {',
        "  security_group_id            = aws_security_group.rds.id",
        sourceLine,
        '  ip_protocol                  = "tcp"',
        "}",
      ].join("\n");
      const sources = ingressSources(bad, "rds");
      expect(sources[field], JSON.stringify(sources)).toContain(expected);
    },
  );

  it("抓到 security_group_id 不是 aws_security_group.<name>.id 的规则", () => {
    const bad = [
      'resource "aws_vpc_security_group_ingress_rule" "rds_open" {',
      "  security_group_id = local.rds_sg_id",
      '  cidr_ipv4         = "0.0.0.0/0"',
      '  ip_protocol       = "tcp"',
      "}",
      "",
      'resource "aws_vpc_security_group_ingress_rule" "rds_cond" {',
      "  security_group_id = var.flag ? aws_security_group.rds.id : local.x",
      '  cidr_ipv4         = "0.0.0.0/0"',
      '  ip_protocol       = "tcp"',
      "}",
      "",
      'resource "aws_vpc_security_group_ingress_rule" "rds_from_ecs" {',
      "  security_group_id            = aws_security_group.rds.id",
      "  referenced_security_group_id = aws_security_group.ecs.id",
      '  ip_protocol                  = "tcp"',
      "}",
    ].join("\n");
    expect(unownedIngressRules(bad)).toEqual(["rds_open", "rds_cond"]);
  });

  it.each([
    [
      "内联 ingress 块",
      [
        'resource "aws_security_group" "rds" {',
        "  ingress {",
        '    cidr_blocks = ["0.0.0.0/0"]',
        "  }",
        "}",
      ],
      "内联 ingress",
    ],
    [
      "ingress 写成属性列表",
      [
        'resource "aws_security_group" "rds" {',
        '  ingress = [{ cidr_blocks = ["0.0.0.0/0"] }]',
        "}",
      ],
      "内联 ingress",
    ],
    [
      "dynamic ingress 块",
      [
        'resource "aws_security_group" "rds" {',
        '  dynamic "ingress" {',
        "    for_each = var.rules",
        "  }",
        "}",
      ],
      "内联 ingress",
    ],
    [
      "旧式 aws_security_group_rule 资源",
      [
        'resource "aws_security_group_rule" "rds_open" {',
        '  type        = "ingress"',
        '  cidr_blocks = ["0.0.0.0/0"]',
        "}",
      ],
      "aws_security_group_rule",
    ],
  ])("抓到 %s", (_name, lines, needle) => {
    const hits = findForbiddenIngressForms(lines.join("\n"));
    expect(
      hits.some((hit) => hit.includes(needle)),
      hits.join("；"),
    ).toBe(true);
  });

  it("抓到 description 含中文与全角标点的安全组", () => {
    const bad = [
      'resource "aws_security_group" "rds" {',
      '  description = "RDS：只收 ECS 任务。"',
      "}",
      "",
      'resource "aws_security_group" "ecs" {',
      '  description = "ECS tasks: app port from ALB only"',
      "}",
    ].join("\n");
    expect(invalidSecurityGroupDescriptions(bad)).toEqual([
      "rds：RDS：只收 ECS 任务。",
    ]);
  });

  it("独立入站规则与注释里提到的 ingress 不误报", () => {
    const clean = [
      "# 不用内联 ingress 块，也不用 aws_security_group_rule",
      'resource "aws_vpc_security_group_ingress_rule" "rds_from_ecs" {',
      "  security_group_id            = aws_security_group.rds.id",
      "  referenced_security_group_id = aws_security_group.ecs.id",
      "}",
    ].join("\n");
    expect(findForbiddenIngressForms(clean)).toEqual([]);
  });

  it("干净文本不误报：示例域名、IP、标识符引用都放行", () => {
    const clean = [
      'domain_name = "app.example.com"',
      'cidr_ipv4   = "0.0.0.0/0"',
      'cidr_ipv6   = "::/0"',
      'Name        = "${var.project}-private-${count.index}"',
      'source      = "hashicorp/aws"',
      'version     = "~> 6.0"',
    ].join("\n");
    expect(findHardcodedSecrets(clean)).toEqual([]);
  });
});

// ── 3b：应用运行层（ECR / ALB / ECS / Secrets Manager，#1714）────────
// 与 3a 同一套路：纯检查函数吃 terraform 文本、返回违规列表，对 infra/
// 真实文件断言为空，坏样例逐条证明会变红。切块正则靠 terraform fmt 后
// 顶格的 } 与按块对齐的属性（fmt -check 由 CI 把关）。

// 资源块：resource "<type>" "<name>" { ... }，块体到第一个顶格 } 止
// （嵌套块 fmt 后都是缩进过的，不会提前截断）。
const RESOURCE_BLOCK =
  /resource\s+"?([\w-]+)"?\s+"?([\w-]+)"?\s*\{([\s\S]*?)\n\}/g;

function resourceBlocks(
  tf: string,
  type: string,
): { name: string; body: string }[] {
  const blocks: { name: string; body: string }[] = [];
  for (const match of tf.matchAll(RESOURCE_BLOCK)) {
    if (match[1] === type) blocks.push({ name: match[2], body: match[3] });
  }
  return blocks;
}

// 变量块，找 web_min_tasks 的 validation 用。
const VARIABLE_BLOCK = /variable\s+"?([\w-]+)"?\s*\{([\s\S]*?)\n\}/g;

// locals 里的列表赋值：名字缩进 2 格，列表体到缩进 2 格的 ] 止。单行的
// 列表（app_secrets 的 for 表达式）不匹配——检查只需要 secret_keys 与
// app_environment 两个多行列表。
const LOCAL_LIST_BLOCK = /^[ \t]{2}(\w+)\s*=\s*\[\n([\s\S]*?)\n[ \t]{2}\]/gm;

// 策略块：policy = jsonencode({ ... })，闭合按缩进 2 格的 })（嵌套层
// fmt 后都在更深缩进）。\n 打头，别把 assume_role_policy 的尾巴当成
// 独立的 policy。
const POLICY_BLOCK = /\n  policy\s*=\s*jsonencode\(\{([\s\S]*?)\n  \}\)/g;

// 目标组的 health_check 块，缩进 2 格开、缩进 2 格收。
const HEALTH_CHECK_BLOCK = /health_check\s*\{([\s\S]*?)\n  \}/;

// 变量里的 validation 块，同上。
const VALIDATION_BLOCK = /validation\s*\{([\s\S]*?)\n  \}/;

const QUOTED_STRING = /"([^"\\]*)"/g;
const ENV_ENTRY_NAME = /\bname\s*=\s*"([^"]*)"/g;

/**
 * 敏感键的期望清单：与 app/config/external-services.ts 的必填项、
 * infra/secrets.tf 三方一致；改任何一边都要同步其余两边。
 */
export const EXPECTED_SECRET_KEYS = [
  "DATABASE_URL",
  "SESSION_SECRET",
  "BANK_ACCOUNT_ENCRYPTION_KEYS",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "AWS_SMS_ACCESS_KEY_ID",
  "AWS_SMS_SECRET_ACCESS_KEY",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "GOOGLE_TRANSLATE_API_KEY",
  "ADDRESSFINDER_KEY",
  "ADDRESSFINDER_SECRET",
];

/**
 * secret_keys 里出现在 app_environment（明文 environment）里的键。
 * 键进了 environment，任务的描述里就带着明文，泄密面直接扩大。
 */
export function secretKeysMisplaced(tf: string): string[] {
  const lists = new Map<string, string>();
  for (const match of tf.matchAll(LOCAL_LIST_BLOCK)) {
    lists.set(match[1], match[2]);
  }
  const secretBody = lists.get("secret_keys");
  const environmentBody = lists.get("app_environment");
  if (secretBody === undefined || environmentBody === undefined) {
    return ["locals.secret_keys / locals.app_environment 解析不到"];
  }
  const secretKeys = [...secretBody.matchAll(QUOTED_STRING)].map((m) => m[1]);
  const environmentNames = [...environmentBody.matchAll(ENV_ENTRY_NAME)].map(
    (m) => m[1],
  );
  return secretKeys
    .filter((key) => environmentNames.includes(key))
    .map((key) => `${key} 出现在 environment`);
}

/**
 * 浏览器可见的公开 key（如 LINZ Basemaps 底图 key，#2573、ADR 0020）走明文
 * environment、不进 Secrets Manager：必须在 ecs.tf 的 app_environment 里取同名小写
 * variable，不能在 secrets.tf 的 secret_keys 里；variable 带 default = ""（可选，没配时
 * 地图降级、不拦 plan）。解析不到时返回违规（fail-closed）。
 */
export function publicEnvVarViolations(
  tf: string,
  variablesTf: string,
  envName: string,
): string[] {
  const varName = envName.toLowerCase();
  const lists = new Map<string, string>();
  for (const match of tf.matchAll(LOCAL_LIST_BLOCK)) {
    lists.set(match[1], match[2]);
  }
  const secretBody = lists.get("secret_keys");
  const environmentBody = lists.get("app_environment");
  if (secretBody === undefined || environmentBody === undefined) {
    return ["locals.secret_keys / locals.app_environment 解析不到"];
  }
  const violations: string[] = [];
  const entry = new RegExp(
    `\\{\\s*name\\s*=\\s*"${envName}",\\s*value\\s*=\\s*var\\.${varName}\\s*\\}`,
  );
  if (!entry.test(environmentBody)) {
    violations.push(`app_environment 缺 ${envName} = var.${varName}`);
  }
  const secretKeys = [...secretBody.matchAll(QUOTED_STRING)].map((m) => m[1]);
  if (secretKeys.includes(envName)) {
    violations.push(`${envName} 出现在 secret_keys`);
  }
  const variable = [...variablesTf.matchAll(VARIABLE_BLOCK)].find(
    (match) => match[1] === varName,
  );
  if (variable === undefined) {
    violations.push(`variables.tf 缺 variable "${varName}"`);
  } else if (!/^\s*default\s*=\s*""\s*$/m.test(variable[2])) {
    violations.push(`variable "${varName}" 没有 default = ""`);
  }
  return violations;
}

describe("infra/ 约定：LINZ_BASEMAPS_API_KEY 是公开 key，走明文 environment（#2573）", () => {
  const ENV = "LINZ_BASEMAPS_API_KEY";
  const ENTRY_LINE =
    '    { name = "LINZ_BASEMAPS_API_KEY", value = var.linz_basemaps_api_key },\n';

  function readVariablesTf(): string {
    return readFileSync(new URL("variables.tf", infraUrl), "utf8");
  }

  it("infra/ 真实文件：在 app_environment 里、不在 secret_keys 里，variable 带 default = \"\"", () => {
    expect(publicEnvVarViolations(readTfSources(), readVariablesTf(), ENV)).toEqual([]);
  });

  it("去掉 ecs.tf 里那一行就报缺", () => {
    const tf = readTfSources();
    expect(tf).toContain(ENTRY_LINE);
    expect(
      publicEnvVarViolations(tf.replace(ENTRY_LINE, ""), readVariablesTf(), ENV),
    ).toEqual(["app_environment 缺 LINZ_BASEMAPS_API_KEY = var.linz_basemaps_api_key"]);
  });

  it("放进 secret_keys 就报错", () => {
    const tf = readTfSources().replace(
      "  secret_keys = [\n",
      `  secret_keys = [\n    "${ENV}",\n`,
    );
    expect(publicEnvVarViolations(tf, readVariablesTf(), ENV)).toEqual([
      "LINZ_BASEMAPS_API_KEY 出现在 secret_keys",
    ]);
  });

  it("variable 没有 default = \"\"、或整块缺失时报错", () => {
    const variables = readVariablesTf();
    const block =
      /variable "linz_basemaps_api_key" \{[\s\S]*?\n\}\n/.exec(variables)?.[0];
    expect(block).toBeDefined();
    const noDefault = variables.replace(
      block ?? "",
      (block ?? "").replace(/^\s*default\s*=\s*""\n/m, ""),
    );
    expect(noDefault).not.toBe(variables);
    expect(publicEnvVarViolations(readTfSources(), noDefault, ENV)).toEqual([
      'variable "linz_basemaps_api_key" 没有 default = ""',
    ]);
    expect(
      publicEnvVarViolations(readTfSources(), variables.replace(block ?? "", ""), ENV),
    ).toEqual(['variables.tf 缺 variable "linz_basemaps_api_key"']);
  });

  it("EXPECTED_SECRET_KEYS 仍是 12 个、不含 LINZ_BASEMAPS_API_KEY", () => {
    expect(EXPECTED_SECRET_KEYS).toHaveLength(12);
    expect(EXPECTED_SECRET_KEYS).not.toContain(ENV);
  });

  it("locals 解析不到时 fail-closed", () => {
    expect(publicEnvVarViolations("", readVariablesTf(), ENV)).toEqual([
      "locals.secret_keys / locals.app_environment 解析不到",
    ]);
  });
});

/**
 * secret_keys 与期望的 12 个键的差集：缺哪个、多哪个。
 * 解析不到时返回违规（fail-closed），不能静默放行。
 */
export function secretKeysWrongSet(tf: string): string[] {
  const body = [...tf.matchAll(LOCAL_LIST_BLOCK)].find(
    (match) => match[1] === "secret_keys",
  )?.[2];
  if (body === undefined) return ["locals.secret_keys 解析不到"];
  const keys = [...body.matchAll(QUOTED_STRING)].map((m) => m[1]);
  const violations: string[] = [];
  for (const expected of EXPECTED_SECRET_KEYS) {
    if (!keys.includes(expected)) violations.push(`secret_keys 缺 ${expected}`);
  }
  for (const key of keys) {
    if (!EXPECTED_SECRET_KEYS.includes(key)) {
      violations.push(`secret_keys 多出 ${key}`);
    }
  }
  return violations;
}

/**
 * locals.app_secrets 必须逐个取 secret_keys、valueFrom 指向 app secret 的同名
 * JSON 键（`${arn}:${key}::`）。写成空列表、写错 ARN 或键名，敏感变量就
 * 不会注入，测试要变红；解析不到时同样报违规（fail-closed）。
 */
export function appSecretsViolations(tf: string): string[] {
  const lines = tf
    .split("\n")
    .filter((line) => /^\s*app_secrets\s*=/.test(line));
  if (lines.length !== 1) {
    return [`locals.app_secrets 应恰好定义 1 次，实际 ${lines.length} 次`];
  }
  const ok =
    /^\s*app_secrets\s*=\s*\[for (\w+) in local\.secret_keys\s*:\s*\{\s*name\s*=\s*\1,\s*valueFrom\s*=\s*"\$\{aws_secretsmanager_secret\.app\.arn\}:\$\{\1\}::"\s*\}\]\s*$/;
  return ok.test(lines[0])
    ? []
    : [
        "locals.app_secrets 不是逐个取 secret_keys、valueFrom 指向 app secret 同名键",
      ];
}

/**
 * 没有引用共用 locals 的任务定义：environment / secrets 必须整体来自
 * local.app_environment 与 local.app_secrets，谁在任务定义里展开明文
 * 就抓谁。
 */
export function taskDefinitionsWithoutSharedLocals(tf: string): string[] {
  const blocks = resourceBlocks(tf, "aws_ecs_task_definition");
  if (blocks.length === 0) return ["没有 aws_ecs_task_definition"];
  const violations: string[] = [];
  for (const block of blocks) {
    if (!/\benvironment\s*=\s*local\.app_environment\b/.test(block.body)) {
      violations.push(`${block.name}：environment 没引用 local.app_environment`);
    }
    if (!/\bsecrets\s*=\s*local\.app_secrets\b/.test(block.body)) {
      violations.push(`${block.name}：secrets 没引用 local.app_secrets`);
    }
  }
  return violations;
}

function taskDefinitionNames(tf: string): string[] {
  return resourceBlocks(tf, "aws_ecs_task_definition")
    .map((block) => block.name)
    .sort();
}

// 值由人在控制台填：secret 版本会连值进 state；access key 会把 key 写进
// state。两类资源都不许建（infra/iam.tf 短信用户处的注释写明 key 怎么发）。
const FORBIDDEN_3B_RESOURCES = [
  {
    label: "aws_secretsmanager_secret_version",
    pattern: /\bresource\s+"?aws_secretsmanager_secret_version"?\b/g,
  },
  {
    label: "aws_iam_access_key",
    pattern: /\bresource\s+"?aws_iam_access_key"?\b/g,
  },
];

/**
 * 找出仓库里不许建的资源：aws_secretsmanager_secret_version、
 * aws_iam_access_key，返回「类别：片段」列表。
 */
export function forbiddenResources(tf: string): string[] {
  const findings: string[] = [];
  for (const { label, pattern } of FORBIDDEN_3B_RESOURCES) {
    for (const match of tf.matchAll(pattern)) {
      findings.push(`${label}：${match[0].trim()}`);
    }
  }
  return findings;
}

/**
 * 含 secretsmanager:GetSecretValue 的 Allow 策略块：Resource 必须引用
 * aws_secretsmanager_secret.app.arn，整块不许出现通配 "*"（只看 Resource
 * 段会漏掉 concat(["*"])、local 引用这类写法）。只有 Deny、没有 Allow 的
 * 块是 secret 的 resource policy（Principal 要用 "*"），由
 * secretResourcePolicyViolations 单独检查，这里跳过。一个 Allow 块都没有
 * 也算违规（fail-closed）。
 */
// jsonencode 里的键带不带引号、用 = 还是 : 都是合法 HCL，Effect 两种都认。
const ALLOW_EFFECT = /"?\bEffect"?\s*[=:]\s*"Allow"/;
const DENY_EFFECT = /"?\bEffect"?\s*[=:]\s*"Deny"/;

export function getSecretValuePolicyViolations(tf: string): string[] {
  const violations: string[] = [];
  let found = false;
  for (const match of tf.matchAll(POLICY_BLOCK)) {
    const body = match[1];
    if (!body.includes("secretsmanager:GetSecretValue")) continue;
    // fail-closed：只跳过写明 Deny 且没有任何 Allow 的块。
    if (DENY_EFFECT.test(body) && !ALLOW_EFFECT.test(body)) continue;
    found = true;
    if (/"\*"/.test(body)) {
      violations.push('GetSecretValue 策略的 Resource 含通配 "*"');
    }
    if (!body.includes("aws_secretsmanager_secret.app.arn")) {
      violations.push("GetSecretValue 策略的 Resource 没有只指向 app secret");
    }
  }
  if (!found) violations.push("没有含 secretsmanager:GetSecretValue 的策略块");
  return violations;
}

/**
 * app secret 的 resource policy（#1429）：不在名单里的身份一律 Deny
 * GetSecretValue（Deny 优先于任何 Allow）。名单 = 执行角色（ECS 的
 * secrets 注入在任务启动时用它读）+ var.secret_admin_principal_arns
 * （人工运维身份，本机跑轮换 CLI 用）；task role 不需要读 secret，不进
 * 名单。policy 没挂到 app secret、不是 Deny、例外名单缺项，都算违规。
 */
export function secretResourcePolicyViolations(tf: string): string[] {
  const blocks = resourceBlocks(tf, "aws_secretsmanager_secret_policy");
  if (blocks.length === 0) return ["没有 aws_secretsmanager_secret_policy"];
  const violations: string[] = [];
  for (const block of blocks) {
    if (!block.body.includes("aws_secretsmanager_secret.app.arn")) {
      violations.push(`${block.name}：没有挂在 app secret 上`);
    }
    const policy = [...block.body.matchAll(POLICY_BLOCK)]
      .map((match) => match[1])
      .join("\n");
    if (!policy.includes("secretsmanager:GetSecretValue")) {
      violations.push(
        `${block.name}：policy 没有管 secretsmanager:GetSecretValue`,
      );
      continue;
    }
    if (!DENY_EFFECT.test(policy)) {
      violations.push(`${block.name}：statement 不是 Deny`);
    }
    if (ALLOW_EFFECT.test(policy)) {
      violations.push(`${block.name}：policy 里夹了 Allow`);
    }
    // ArnLike 会反过来只 Deny 名单里的身份（执行角色读不了、任务起不来）；
    // aws:userid、aws:SourceArn 这类键对不上 role ARN，名单等于没写。
    if (!/ArnNotLike\s*=\s*\{\s*"aws:PrincipalArn"\s*=/.test(policy)) {
      violations.push(
        `${block.name}：例外名单不是 ArnNotLike + aws:PrincipalArn`,
      );
    }
    // 只 Deny 读值：多 Deny 了 Put / Policy 类动作会把 apply 和填值也锁死。
    // NotAction 会把「除了读值以外」全 Deny，效果正好相反。
    if (/NotAction/.test(policy)) {
      violations.push(`${block.name}：用了 NotAction`);
    }
    const actions = [...policy.matchAll(/"?\bAction"?\s*[=:]\s*([^\n]*)/g)].map(
      (match) => match[1].trim(),
    );
    if (
      actions.some((action) => action !== '"secretsmanager:GetSecretValue"')
    ) {
      violations.push(`${block.name}：Deny 的动作不只是 GetSecretValue`);
    }
    if (!policy.includes("aws_iam_role.execution.arn")) {
      violations.push(`${block.name}：例外名单没有执行角色`);
    }
    if (!policy.includes("var.secret_admin_principal_arns")) {
      violations.push(`${block.name}：例外名单没有 var.secret_admin_principal_arns`);
    }
    if (policy.includes("aws_iam_role.task")) {
      violations.push(`${block.name}：例外名单把 task role 放进去了`);
    }
  }
  return violations;
}

/**
 * GetSecretValue 的 Allow 只许有 execution_app_secret 这一条内联策略
 * （任务定义的 secrets 由执行角色读，应用进程不需要再读）；task
 * role、SMS / 照片用户等其他身份一律不授，执行角色上也不再拆第二条。
 * secret resource policy 是 Deny，不经过这里，由
 * secretResourcePolicyViolations 单独检查。
 */
export function getSecretValueAllowOutsideExecutionViolations(
  tf: string,
): string[] {
  const violations: string[] = [];
  // 托管策略 SecretsManagerReadWrite 含 GetSecretValue 且 Resource 是 "*"。
  if (tf.includes("SecretsManagerReadWrite")) {
    violations.push("挂了托管策略 SecretsManagerReadWrite");
  }
  const granters = [
    ...resourceBlocks(tf, "aws_iam_role_policy"),
    ...resourceBlocks(tf, "aws_iam_user_policy"),
    ...resourceBlocks(tf, "aws_iam_group_policy"),
    ...resourceBlocks(tf, "aws_iam_policy"),
  ];
  for (const block of granters) {
    const policy = [...block.body.matchAll(POLICY_BLOCK)]
      .map((match) => match[1])
      .join("\n");
    if (!policy.includes("secretsmanager:GetSecretValue")) continue;
    if (!ALLOW_EFFECT.test(policy)) continue;
    const onExecutionRole =
      /\brole\s*=\s*aws_iam_role\.execution\.(?:id|name)\b/.test(block.body);
    if (!onExecutionRole) {
      violations.push(`${block.name}：执行角色之外的身份被授了 GetSecretValue`);
      continue;
    }
    if (block.name !== "execution_app_secret") {
      violations.push(
        `${block.name}：执行角色上的 GetSecretValue 只许 execution_app_secret 一条`,
      );
    }
  }
  return violations;
}

/**
 * variable secret_admin_principal_arns（#1429）：resource policy 例外
 * 名单的运维身份，必须显式传入（没有默认值）且 validation 要求非空——
 * 空列表会把名单外的所有人锁在外面，还让 apply 静默通过。
 */
export function secretAdminPrincipalsVariableViolations(tf: string): string[] {
  const body = [...tf.matchAll(VARIABLE_BLOCK)].find(
    (match) => match[1] === "secret_admin_principal_arns",
  )?.[2];
  if (body === undefined) return ["没有 variable secret_admin_principal_arns"];
  const violations: string[] = [];
  if (!/\btype\s*=\s*list\(string\)/.test(body)) {
    violations.push("secret_admin_principal_arns 的 type 不是 list(string)");
  }
  if (/\bdefault\s*=/.test(body)) {
    violations.push("secret_admin_principal_arns 不许有默认值");
  }
  if (!/length\(var\.secret_admin_principal_arns\)\s*>\s*0/.test(body)) {
    violations.push("secret_admin_principal_arns 的 validation 没有要求非空");
  }
  return violations;
}

function listenerOnPort(tf: string, port: number) {
  // \b 挡住 container_port 这类复合名；重定向块里的 port = "443" 带引号，
  // 不会被当成独立的 443 监听器。
  const pattern = new RegExp(`\\bport\\s*=\\s*${port}\\s*$`, "m");
  return resourceBlocks(tf, "aws_lb_listener").find((block) =>
    pattern.test(block.body),
  );
}

/**
 * 80 监听器必须 301 跳 HTTPS，否则用户拿不到 HTTPS 入口。
 */
export function httpListenerViolations(tf: string): string[] {
  const listener = listenerOnPort(tf, 80);
  if (listener === undefined) return ["没有 80 端口的监听器"];
  const violations: string[] = [];
  if (!listener.body.includes('status_code = "HTTP_301"')) {
    violations.push("80 监听器不是 301 跳转");
  }
  if (!/protocol\s*=\s*"HTTPS"/.test(listener.body)) {
    violations.push("80 监听器跳转目标不是 HTTPS");
  }
  return violations;
}

/**
 * 443 监听器必须挂 ACM 证书（validation 资源）并转发到 web 目标组。
 */
export function httpsListenerViolations(tf: string): string[] {
  const listener = listenerOnPort(tf, 443);
  if (listener === undefined) return ["没有 443 端口的监听器"];
  const violations: string[] = [];
  if (!listener.body.includes("aws_acm_certificate_validation")) {
    violations.push("443 监听器没挂 ACM 证书");
  }
  if (!listener.body.includes("aws_lb_target_group.web")) {
    violations.push("443 监听器没转发到 web 目标组");
  }
  return violations;
}

/**
 * 目标组健康检查：路径 /healthz（应用唯一的无登录探活端点）、成功码 200。
 */
export function targetGroupHealthCheckViolations(tf: string): string[] {
  const blocks = resourceBlocks(tf, "aws_lb_target_group");
  if (blocks.length === 0) return ["没有 aws_lb_target_group"];
  const violations: string[] = [];
  for (const block of blocks) {
    const healthCheck = HEALTH_CHECK_BLOCK.exec(block.body)?.[1];
    if (healthCheck === undefined) {
      violations.push(`${block.name}：没有 health_check 块`);
      continue;
    }
    if (!/\bpath\s*=\s*"\/healthz"/.test(healthCheck)) {
      violations.push(`${block.name}：健康检查路径不是 /healthz`);
    }
    if (!/\bmatcher\s*=\s*"200"/.test(healthCheck)) {
      violations.push(`${block.name}：健康检查成功码不是 200`);
    }
  }
  return violations;
}

/**
 * 目标组显式设置较短的 deregistration_delay（1–120 秒）：Worker 抢单页
 * 的 SSE 长连接不会自己结束，默认 300 秒会把滚动部署 / 缩容时的每个旧
 * 任务拖满（#2469）。
 */
export function targetGroupDeregistrationDelayViolations(tf: string): string[] {
  const blocks = resourceBlocks(tf, "aws_lb_target_group");
  if (blocks.length === 0) return ["没有 aws_lb_target_group"];
  const violations: string[] = [];
  for (const block of blocks) {
    const match = /\bderegistration_delay\s*=\s*(\d+)\b/.exec(block.body);
    if (match === null) {
      violations.push(
        `${block.name}：没有设 deregistration_delay（默认 300 秒会被 SSE 长连接拖满）`,
      );
      continue;
    }
    const delay = Number(match[1]);
    if (delay < 1 || delay > 120) {
      violations.push(
        `${block.name}：deregistration_delay 取 ${delay} 秒，要在 1–120 之间（默认的 300 秒会被 SSE 长连接拖满）`,
      );
    }
  }
  return violations;
}

/**
 * idle_timeout 的下限（秒）：Worker 抢单页的 SSE 长连接每 25 秒收一帧心跳
 * （app/realtime/job-list-events.server.ts 的 HEARTBEAT_MS），负载均衡的
 * 空闲超时比它短，连接会被掐断、浏览器反复重连。30 秒是留了余量的下限，
 * 和 runbook「Worker 抢单列表 SSE」一致。
 */
const ALB_IDLE_TIMEOUT_MIN_SECONDS = 30;

/**
 * 块体去掉注释再找属性：整行注释（# 或 // 开头）删掉，行尾注释（前面有
 * 空白）截掉。注释掉的属性不算设了，否则「把那行注释掉」照样能过。行尾
 * 注释要求前面有空白：字符串里的 # 和 //（路径、URL）不动。
 */
function attributeLines(body: string): string {
  return body
    .split("\n")
    .filter((line) => !/^\s*(?:#|\/\/)/.test(line))
    .map((line) => line.replace(/\s+(?:#|\/\/).*$/, ""))
    .join("\n");
}

/** 块体里一个写成整数字面量的属性；没写、或引用了变量，返回 undefined。 */
function integerAttribute(body: string, name: string): number | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(\\d+)\\b`).exec(
    attributeLines(body),
  );
  return match === null ? undefined : Number(match[1]);
}

/**
 * ALB 显式写 idle_timeout，并和另外三个值对照（#3886）：它是 ALB 放弃
 * 空闲连接的时刻，实例关闭空闲连接的时刻（app/web-server-cli.ts 的
 * KEEP_ALIVE_TIMEOUT_MS 加约 1 秒 buffer）必须晚于它——实例先关的话，ALB
 * 还留着这条连接准备复用，复用的请求在连接阶段被重置（#3752 定位到的
 * keep-alive 窗口）。keepAliveMs 由调用方从入口 import：两个值各只有一处
 * 来源，谁改了这里都报。本项目一个 ALB 一个目标组。
 */
export function albIdleTimeoutViolations(
  tf: string,
  keepAliveMs: number,
): string[] {
  const blocks = resourceBlocks(tf, "aws_lb");
  if (blocks.length === 0) return ["没有 aws_lb"];
  const delays = resourceBlocks(tf, "aws_lb_target_group")
    .map((block) => integerAttribute(block.body, "deregistration_delay"))
    .filter((delay): delay is number => delay !== undefined);
  const keepAliveSeconds = keepAliveMs / 1000;
  const violations: string[] = [];
  for (const block of blocks) {
    const idleTimeout = integerAttribute(block.body, "idle_timeout");
    if (idleTimeout === undefined) {
      violations.push(
        `${block.name}：没有显式写 idle_timeout = <整数秒>（默认 60 秒；要和实例 keep-alive、deregistration_delay 对照，值得写出来）`,
      );
      continue;
    }
    if (idleTimeout < ALB_IDLE_TIMEOUT_MIN_SECONDS) {
      violations.push(
        `${block.name}：idle_timeout 取 ${idleTimeout} 秒，要在 ${ALB_IDLE_TIMEOUT_MIN_SECONDS} 秒以上（SSE 长连接每 25 秒一帧心跳，更短会被掐断）`,
      );
    }
    for (const delay of delays) {
      if (delay !== idleTimeout) {
        violations.push(
          `${block.name}：idle_timeout 取 ${idleTimeout} 秒，和目标组的 deregistration_delay ${delay} 秒不一致（#2469：两者要对齐）`,
        );
      }
    }
    if (keepAliveMs <= idleTimeout * 1000) {
      violations.push(
        `${block.name}：实例 keep-alive ${keepAliveSeconds} 秒没有长于 idle_timeout ${idleTimeout} 秒（实例要先于 ALB 关空闲连接，复用的请求会在连接阶段被重置）`,
      );
    }
  }
  return violations;
}

/**
 * web_min_tasks 必须在 validation 里要求 >= 2：多实例约定，缩回单实例
 * 就会在部署与故障时断服。
 */
export function webMinTasksValidationViolations(tf: string): string[] {
  const block = [...tf.matchAll(VARIABLE_BLOCK)].find(
    (match) => match[1] === "web_min_tasks",
  );
  if (block === undefined) return ["没有 web_min_tasks 变量"];
  const validation = VALIDATION_BLOCK.exec(block[2])?.[1];
  if (validation === undefined) return ["web_min_tasks 没有 validation 块"];
  // \b 挡住 >= 20 这类误报。
  if (!/>=\s*2\b/.test(validation)) {
    return ["web_min_tasks 的 validation 没有要求 >= 2"];
  }
  return [];
}

/**
 * Web 伸缩配置：desired_count 与伸缩下限都来自 var.web_min_tasks，
 * 伸缩策略按 ECSServiceAverageCPUUtilization 做 target tracking。
 */
export function webScalingViolations(tf: string): string[] {
  const violations: string[] = [];
  const service = resourceBlocks(tf, "aws_ecs_service").find(
    (block) => block.name === "web",
  );
  if (service === undefined) {
    violations.push("没有名为 web 的 aws_ecs_service");
  } else if (!/desired_count\s*=\s*var\.web_min_tasks\b/.test(service.body)) {
    violations.push("web 服务 desired_count 没引用 var.web_min_tasks");
  }
  const target = resourceBlocks(tf, "aws_appautoscaling_target").find(
    (block) => block.name === "web",
  );
  if (target === undefined) {
    violations.push("没有 web 的 aws_appautoscaling_target");
  } else if (!/min_capacity\s*=\s*var\.web_min_tasks\b/.test(target.body)) {
    violations.push("伸缩下限 min_capacity 没引用 var.web_min_tasks");
  }
  const policy = resourceBlocks(tf, "aws_appautoscaling_policy").find(
    (block) => block.name === "web_cpu",
  );
  if (policy === undefined) {
    violations.push("没有 web 的 CPU 伸缩策略");
  } else if (!policy.body.includes("ECSServiceAverageCPUUtilization")) {
    violations.push("伸缩策略不是按 ECSServiceAverageCPUUtilization");
  }
  return violations;
}

/**
 * 调度进程固定 1 个任务，滚动更新先杀旧的再起新的（healthy 0 / max 100），
 * 不许两份同时推进到期规则。
 */
export function schedulerServiceViolations(tf: string): string[] {
  const scheduler = resourceBlocks(tf, "aws_ecs_service").find(
    (block) => block.name === "scheduler",
  );
  if (scheduler === undefined) return ["没有名为 scheduler 的 aws_ecs_service"];
  const violations: string[] = [];
  if (!/^\s*desired_count\s*=\s*1\s*$/m.test(scheduler.body)) {
    violations.push("scheduler 的 desired_count 不是固定 1");
  }
  if (!/deployment_minimum_healthy_percent\s*=\s*0\b/.test(scheduler.body)) {
    violations.push("scheduler 更新时旧任务没先停（minimum_healthy_percent 不是 0）");
  }
  if (!/deployment_maximum_percent\s*=\s*100\b/.test(scheduler.body)) {
    violations.push("scheduler 更新时不许起新任务（maximum_percent 不是 100）");
  }
  return violations;
}

/**
 * 挂了一次性任务定义的服务：oneoff 供 run-task --overrides 用，
 * refund_backfill 供补录用，挂上服务就会常驻多份，跑重复的命令。
 */
export function servicesRunningOneoff(tf: string): string[] {
  const violations: string[] = [];
  for (const service of resourceBlocks(tf, "aws_ecs_service")) {
    if (
      service.body.includes("aws_ecs_task_definition.oneoff") ||
      service.body.includes("aws_ecs_task_definition.refund_backfill")
    ) {
      violations.push(`${service.name}：服务挂了一次性任务定义`);
    }
  }
  return violations;
}

// 补录 RunTask 授权的 Resource：只能写成本地 ecs_arn_prefix 拼出的
// refund_backfill family ARN，且必须带 :*（授权时任务定义先解析成带
// revision 的 ARN 再比 Resource，不带 :* 匹配不上）。
const REFUND_BACKFILL_RUN_TASK_RESOURCE =
  "task-definition/${aws_ecs_task_definition.refund_backfill.family}:*";

// 补录 policy 允许出现的全部 Action：RunTask / PassRole 是执行必需，
// DescribeTasks 与两个日志读取方便执行人看结果；多出来的一律报。
const REFUND_BACKFILL_ALLOWED_ACTIONS = [
  "ecs:RunTask",
  "ecs:DescribeTasks",
  "logs:GetLogEvents",
  "logs:FilterLogEvents",
  "iam:PassRole",
];

/**
 * 资金对账补录的任务定义与 RunTask 授权 policy（#1827）：
 * - 任务定义 family 是 *-refund-backfill，默认 command 跑补录命令，日志
 *   流前缀 refund-backfill；
 * - policy 只允许对 refund_backfill family 的 RunTask（限定本集群）、
 *   PassRole 只传 execution / task 两个角色且只传给 ecs-tasks；
 * - 每条 RunTask / PassRole 语句都逐条检查，不只看第一条；
 * - 无 Action 通配（含 ecs:* 这类服务前缀通配）、无 Resource "*"，Action
 *   只在白名单内，不带 GetSecretValue；
 * - 四类挂载资源都不引用这条 policy（默认不挂，收回靠 detach）；
 * - outputs.tf 输出 family 与 policy ARN。
 */
export function refundBackfillPolicyViolations(tf: string): string[] {
  const violations: string[] = [];

  const taskDefs = resourceBlocks(tf, "aws_ecs_task_definition").filter(
    (block) => block.name === "refund_backfill",
  );
  if (taskDefs.length === 0) {
    violations.push("没有 aws_ecs_task_definition.refund_backfill");
  } else {
    const block = taskDefs[0];
    if (
      !/family\s*=\s*"\$\{var\.project\}-\$\{var\.environment\}-refund-backfill"/.test(
        block.body,
      )
    ) {
      violations.push(
        "补录任务定义的 family 不是 ${var.project}-${var.environment}-refund-backfill",
      );
    }
    if (
      !/command\s*=\s*\[\s*"npm"\s*,\s*"run"\s*,\s*"db:refund-backfill"/.test(
        block.body,
      )
    ) {
      violations.push(
        "补录任务定义的默认 command 不是 npm run db:refund-backfill",
      );
    }
    if (!/"awslogs-stream-prefix"\s*=\s*"refund-backfill"/.test(block.body)) {
      violations.push("补录任务的日志流前缀不是 refund-backfill");
    }
  }

  const policies = resourceBlocks(tf, "aws_iam_policy").filter(
    (block) => block.name === "refund_backfill_run_task",
  );
  if (policies.length === 0) {
    return [...violations, "没有 aws_iam_policy.refund_backfill_run_task"];
  }
  const policy = [...policies[0].body.matchAll(POLICY_BLOCK)]
    .map((match) => match[1])
    .join("\n");
  if (policy.length === 0) {
    return [...violations, "补录 policy 没有 policy = jsonencode({...}) 块"];
  }

  if (policy.includes('"*"')) {
    violations.push('补录 policy 里出现通配 "*"');
  }
  if (policy.includes("secretsmanager:GetSecretValue")) {
    violations.push("补录 policy 不许带 secretsmanager:GetSecretValue");
  }

  const statements = [...policy.matchAll(STATEMENT_BLOCK)].map(
    (match) => match[1],
  );

  // 逐条语句取 Action（字符串或列表都行）：ecs:*、iam:*、ecs:Run* 这类
  // 服务前缀通配也算通配；所有 Action 合起来只能落在白名单里。
  for (const statement of statements) {
    if (/^\s*"?NotAction"?\s*=/m.test(statement)) {
      violations.push("补录 policy 不许用 NotAction");
    }
    for (const action of statementValues(statement, "Action")) {
      if (action.includes("*")) {
        violations.push(`补录 policy 的 Action 带通配：${action}`);
      } else if (!REFUND_BACKFILL_ALLOWED_ACTIONS.includes(action)) {
        violations.push(`补录 policy 出现白名单外的 Action：${action}`);
      }
    }
  }

  const statementsWith = (action: string) =>
    statements.filter((statement) =>
      statementValues(statement, "Action").includes(action),
    );

  // RunTask：每一条带 ecs:RunTask 的语句都要只指 refund_backfill family:*
  // 且限定本集群，不能只查第一条。
  const runTasks = statementsWith("ecs:RunTask");
  if (runTasks.length === 0) {
    violations.push("补录 policy 没有 ecs:RunTask");
  }
  for (const runTask of runTasks) {
    const resources = statementValues(runTask, "Resource").map((entry) =>
      // 前缀 ${local.ecs_arn_prefix}: 是本项目 ARN 拼法，剥掉后整体比对。
      entry.replace(/^\$\{local\.ecs_arn_prefix\}:/, ""),
    );
    if (
      resources.length !== 1 ||
      resources[0] !== REFUND_BACKFILL_RUN_TASK_RESOURCE
    ) {
      violations.push(
        "RunTask 的 Resource 不是 refund_backfill family:*（指到别的任务定义、多列或漏 :* 都过不了）",
      );
    }
    if (
      !/(?:StringEquals|ArnEquals)\s*=\s*\{[^}]*"ecs:cluster"\s*=\s*aws_ecs_cluster\.app\.arn/.test(
        runTask,
      )
    ) {
      // family ARN 不含集群，条件没带上的话别的集群也能启动。
      violations.push("RunTask 没限定在本集群");
    }
  }

  // PassRole：同样逐条查，每条都只传 execution / task 且只传给 ecs-tasks。
  const passRoles = statementsWith("iam:PassRole");
  if (passRoles.length === 0) {
    violations.push("补录 policy 没有 iam:PassRole");
  }
  const allPassedRoles = new Set<string>();
  for (const passRole of passRoles) {
    if (!/"iam:PassedToService"\s*=\s*"ecs-tasks\.amazonaws\.com"/.test(passRole)) {
      violations.push("PassRole 没限定只传给 ecs-tasks");
    }
    for (const resource of statementValues(passRole, "Resource")) {
      const role = /^aws_iam_role\.(\w+)\.arn$/.exec(resource)?.[1];
      if (role === undefined || !["execution", "task"].includes(role)) {
        violations.push(`PassRole 传了别的角色：${role ?? resource}`);
      } else {
        allPassedRoles.add(role);
      }
    }
  }
  if (passRoles.length > 0) {
    for (const name of ["execution", "task"]) {
      if (!allPassedRoles.has(name)) {
        violations.push(`PassRole 没传 ${name}`);
      }
    }
  }

  // DescribeTasks 只许看本集群的任务。
  for (const describe of statementsWith("ecs:DescribeTasks")) {
    const resources = statementValues(describe, "Resource");
    if (
      resources.length !== 1 ||
      resources[0] !==
        "${local.ecs_arn_prefix}:task/${aws_ecs_cluster.app.name}/*"
    ) {
      violations.push("DescribeTasks 的 Resource 不是本集群的 task ARN");
    }
  }

  // 日志读取只许 scheduler 日志组：GetLogEvents 的资源类型是 log-stream，
  // aws_cloudwatch_log_group 的 arn 属性不带 :*，只写组 ARN 时授权不生效，
  // 必须同时列出 "${...arn}:*"。
  const schedulerLogGroup = "aws_cloudwatch_log_group.scheduler.arn";
  const schedulerLogStreams = "${aws_cloudwatch_log_group.scheduler.arn}:*";
  for (const logAction of ["logs:GetLogEvents", "logs:FilterLogEvents"]) {
    for (const logs of statementsWith(logAction)) {
      const resources = statementValues(logs, "Resource");
      for (const resource of resources) {
        if (![schedulerLogGroup, schedulerLogStreams].includes(resource)) {
          violations.push(`${logAction} 的 Resource 不是 scheduler 日志组：${resource}`);
        }
      }
      if (
        logAction === "logs:FilterLogEvents" &&
        !resources.includes(schedulerLogGroup)
      ) {
        violations.push(`${logAction} 的 Resource 缺日志组 ARN`);
      }
      if (!resources.includes(schedulerLogStreams)) {
        violations.push(`${logAction} 的 Resource 缺日志流 ARN（组 ARN 加 :*）`);
      }
    }
  }

  // 四类挂载资源谁都不许引用这条 policy：默认不挂给任何人，「用完卸下」
  // 靠 detach， Terraform 里出现挂载就是有人把它固化到了身份上。
  const attachmentTypes = [
    "aws_iam_role_policy_attachment",
    "aws_iam_user_policy_attachment",
    "aws_iam_group_policy_attachment",
    "aws_iam_policy_attachment",
  ];
  for (const type of attachmentTypes) {
    for (const block of resourceBlocks(tf, type)) {
      if (block.body.includes("aws_iam_policy.refund_backfill_run_task")) {
        violations.push(
          `${type}.${block.name}：把补录 policy 挂到了身份上（默认必须无人挂载）`,
        );
      }
    }
  }

  for (const name of [
    "refund_backfill_task_definition_family",
    "refund_backfill_run_task_policy_arn",
  ]) {
    if (!new RegExp(`^output "${name}" \\{`, "m").test(tf)) {
      violations.push(`缺 output "${name}"`);
    }
  }

  return violations;
}

/**
 * ECR 仓库：tag 不可覆盖（部署与镜像一一对应）、推送即扫描。
 */
export function ecrRepositoryViolations(tf: string): string[] {
  const blocks = resourceBlocks(tf, "aws_ecr_repository");
  if (blocks.length === 0) return ["没有 aws_ecr_repository"];
  const violations: string[] = [];
  for (const block of blocks) {
    if (!block.body.includes('image_tag_mutability = "IMMUTABLE"')) {
      violations.push(`${block.name}：tag 可覆盖，部署对不上是哪次构建`);
    }
    if (!/\bscan_on_push\s*=\s*true/.test(block.body)) {
      violations.push(`${block.name}：没开推送扫描`);
    }
  }
  return violations;
}

// ── 4b：GitHub OIDC 部署角色与任务定义漂移（#1751）───────────────────

// 信任策略块：assume_role_policy = jsonencode({ ... })，缩进与闭合的
// 约定同 POLICY_BLOCK（fmt 后嵌套层都在更深缩进）。
const ASSUME_ROLE_BLOCK =
  /\n  assume_role_policy\s*=\s*jsonencode\(\{([\s\S]*?)\n  \}\)/;

// 策略里的一条 Statement：fmt 后对象整体缩进 6 格，体里的嵌套都在更深
// 缩进，非贪婪到第一个 6 格缩进的 } 即闭合。
const STATEMENT_BLOCK = /\n {6}\{([\s\S]*?)\n {6}\}/g;

// 支持 Resource 写 "*" 的动作（都是不支持资源级权限的 API，infra/
// github-oidc.tf 里逐条注释了原因）；其余动作的资源必须落到本项目资源。
const RESOURCE_WILDCARD_OK_ACTIONS = [
  "ecr:GetAuthorizationToken",
  "ecs:RegisterTaskDefinition",
  "ecs:DescribeTaskDefinition",
];

// 部署角色只许这些动作（#1751 验收：推镜像、注册任务定义、跑一次性
// 任务、更新两个服务）。白名单之外的动作一律报——只禁通配 Resource 拦不住
// 「再加一条 ecr:DeleteRepository / s3:DeleteObject 指到某个具体资源」。
const DEPLOY_ALLOWED_ACTIONS = [
  "ecr:GetAuthorizationToken",
  "ecr:BatchCheckLayerAvailability",
  "ecr:InitiateLayerUpload",
  "ecr:UploadLayerPart",
  "ecr:CompleteLayerUpload",
  "ecr:PutImage",
  "ecr:BatchGetImage",
  "ecs:RegisterTaskDefinition",
  "ecs:DescribeTaskDefinition",
  "ecs:RunTask",
  "ecs:DescribeTasks",
  "ecs:UpdateService",
  "ecs:DescribeServices",
  "iam:PassRole",
];

// 能给部署角色另挂权限的资源类型：只许 aws_iam_role_policy.deploy 这一份
// 内联策略，别的挂法（另一份内联策略、托管策略附加）都绕开了下面的逐条检查。
const ROLE_GRANT_TYPES = [
  "aws_iam_role_policy",
  "aws_iam_role_policy_attachment",
  "aws_iam_policy_attachment",
];

// 去掉 HCL 注释：整行的 # / // 注释，和行尾跟在空白后的 # 注释。不去的话
// 一行注释掉的 Action = "..." 会被当成真值读进来，后面真正的 Action 读不到。
function stripHclComments(src: string): string {
  return src
    .replace(/^[ \t]*(?:#|\/\/).*$/gm, "")
    .replace(/[ \t]+#[^"\n]*$/gm, "");
}

/**
 * jsonencode({...}) 的体只许 Version 加一个字面 Statement 列表，列表里只许
 * STATEMENT_BLOCK 认得的 {...} 对象。列表里混进 local.x、merge(...)，或
 * Statement = concat(...)，那些元素都不会被逐条检查，一律报。
 */
function policyShapeViolations(body: string, label: string): string[] {
  const shape = /^\s*Version\s*=\s*"[^"]*"\s*Statement\s*=\s*\[([\s\S]*)\n {4}\]\s*$/.exec(
    body,
  );
  if (shape === null) {
    return [
      `${label}：jsonencode 里只许 Version 与字面的 Statement = [ ... ] 列表（concat / 变量等写法读不出逐条权限）`,
    ];
  }
  const violations: string[] = [];
  // 去掉字符串后还剩 # 或 /*：行尾带引号的注释或块注释没被 stripHclComments
  // 去掉，里面可能藏键值；for 表达式（{ for k, v in ... : k => v }）能把任意
  // 内容伪装成一个 {...} 对象。都不认，直接报。
  const unquoted = body.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  if (/#|\/\*/.test(unquoted)) {
    violations.push(`${label}：jsonencode 里不许留注释（行尾 # 或 /* */）`);
  }
  if (/=>|\bfor\s+\w+/.test(unquoted)) {
    violations.push(`${label}：jsonencode 里不许用 for 表达式`);
  }
  const residue = shape[1].replace(STATEMENT_BLOCK, "").replace(/[\s,]/g, "");
  return residue.length === 0
    ? violations
    : [
        ...violations,
        `${label}：Statement 列表里只许 { ... } 对象，混进了别的元素（${residue.slice(0, 40)}）`,
      ];
}

// 检查边界：这些都是对 terraform 源码的正则约定，挡的是顺手写错和常见的
// 扩权写法，不是对抗刻意绕过的证明（比如经 local 中转再引用、按名字拼 ARN
// 的资源侧授权仍读不出来）。部署角色相关改动走 human-merge 人工审，生产
// 还有 GitHub production environment 的保护规则兜底。正当新增引用（比如再
// 输出角色名）时，同步更新下面的白名单。
// aws_iam_role.deploy 全仓只许被这两处引用：它自己的内联策略、outputs 里的
// ARN 输出。别的地方引用它（托管策略附加、module 入参、别的角色信任策略里
// Principal = { AWS = aws_iam_role.deploy.arn }、资源策略点名它）都可能给
// 部署角色扩权，逐类枚举堵不完，改成引用白名单。
const DEPLOY_ROLE_ALLOWED_REFERENCES = [
  /\brole\s*=\s*aws_iam_role\.deploy\.id\b/g,
  /\bvalue\s*=\s*aws_iam_role\.deploy\.arn\b/g,
];

/**
 * 取 Statement 里 Action / Resource 一类键的值：单值是带引号字符串，
 * 多值是列表；键可带引号（"Action" = ...）。列表元素可能是带引号的
 * 字符串，也可能是裸的 HCL 引用（aws_ecr_repository.app.arn 一类）或
 * 插值模板，两类都收。
 */
function statementValues(statement: string, key: string): string[] {
  const match = new RegExp(
    // 锚定行首：行尾注释里藏的 Action = "..." 不会被当成真值读走。
    `^\\s*"?${key}"?\\s*=\\s*(?:"([^"]*)"|\\[([^\\]]*)\\]|([A-Za-z_][\\w.]*))`,
    "m",
  ).exec(statement);
  if (match === null) return [];
  if (match[1] !== undefined) return [match[1]];
  // 不带列表的裸引用（Resource = aws_iam_role.x.arn）：照样收进来走同一套
  // 检查，不能解析成空数组让逐个资源的检查空过。
  if (match[3] !== undefined) return [match[3]];
  return match[2]
    .split(/[,\n]/)
    .map((entry) => entry.trim().replace(/^"|"$/g, ""))
    .filter((entry) => entry.length > 0);
}

/**
 * GitHub OIDC 部署角色的信任策略（#1751）：只信任本仓库
 * var.github_environment environment 的工作流——aud 与 sub 都要在
 * StringEquals 下精确匹配。sub 里含 environment 名，一旦写成 StringLike
 * 或通配，别的 environment 的 workflow 也能 assume 部署角色。
 */
export function deployRoleTrustViolations(source: string): string[] {
  const tf = stripHclComments(source);
  const role = resourceBlocks(tf, "aws_iam_role").find(
    (block) => block.name === "deploy",
  );
  if (role === undefined) return ["没有 aws_iam_role.deploy（部署角色）"];
  const trust = ASSUME_ROLE_BLOCK.exec(role.body)?.[1];
  if (trust === undefined) {
    return ["deploy 角色解析不到 assume_role_policy"];
  }
  const violations: string[] = policyShapeViolations(trust, "信任策略");
  // 多一条 Statement（比如 Principal = { AWS = "*" } 不带条件）就绕开了
  // 下面对 StringEquals 的检查：信任策略只许一条，主体与动作都写死。
  const trustStatements = [...trust.matchAll(STATEMENT_BLOCK)].map(
    (match) => match[1],
  );
  if (trustStatements.length !== 1) {
    violations.push(
      `信任策略只许一条 Statement（解析到 ${trustStatements.length} 条）`,
    );
  }
  for (const statement of trustStatements) {
    if (
      !/^\s*Principal\s*=\s*\{\s*Federated\s*=\s*aws_iam_openid_connect_provider\.github\.arn\s*\}\s*$/m.test(
        statement,
      ) ||
      [...statement.matchAll(/^\s*Principal\s*=/gm)].length !== 1
    ) {
      violations.push(
        "信任策略的 Principal 只许 { Federated = aws_iam_openid_connect_provider.github.arn }",
      );
    }
    if (
      !/^\s*Action\s*=\s*"sts:AssumeRoleWithWebIdentity"\s*$/m.test(statement) ||
      [...statement.matchAll(/^\s*Action\s*=/gm)].length !== 1
    ) {
      violations.push(
        '信任策略的 Action 只许 "sts:AssumeRoleWithWebIdentity"',
      );
    }
  }
  if (/StringLike/.test(trust)) {
    violations.push(
      "信任条件用了 StringLike（sub 含 environment 名，不许通配）",
    );
  }
  // StringEquals 的值里有 ${var...} 插值，不能按 } 截断：fmt 后它的键在
  // 12 格缩进、闭合在 10 格，按缩进取整块。
  const stringEquals =
    /StringEquals\s*=\s*\{([\s\S]*?)\n {10}\}/.exec(trust)?.[1] ?? "";
  if (
    !/"token\.actions\.githubusercontent\.com:aud"\s*=\s*"sts\.amazonaws\.com"/.test(
      stringEquals,
    )
  ) {
    violations.push("信任条件缺 aud = sts.amazonaws.com（StringEquals）");
  }
  if (
    !/"token\.actions\.githubusercontent\.com:sub"\s*=\s*"repo:\$\{var\.github_repository\}:environment:\$\{var\.github_environment\}"/.test(
      stringEquals,
    )
  ) {
    violations.push("信任条件的 sub 不是精确的 repo:<仓库>:environment:<环境>");
  }
  return violations;
}

/**
 * GitHub OIDC 部署角色的内联策略（#1751）：Action 不许通配；Resource 的
 * "*" 只许不支持资源级权限的那几条；ECR 推送限本仓库、RunTask 限 oneoff
 * family、DescribeTasks 限本集群、改服务限 web / scheduler，PassRole 只到
 * execution / task 角色且只传给 ECS——部署工作流推镜像、注册任务定义、
 * 跑一次性迁移、更新两个服务，仅此而已。
 */
export function deployRolePolicyViolations(source: string): string[] {
  const tf = stripHclComments(source);
  const grantViolations: string[] = [];
  const allowedReferenceCount = DEPLOY_ROLE_ALLOWED_REFERENCES.map(
    (pattern) => [...tf.matchAll(pattern)].length,
  );
  const referenceCount = [...tf.matchAll(/\baws_iam_role\.deploy\b/g)].length;
  if (
    allowedReferenceCount.some((count) => count > 1) ||
    referenceCount !==
      allowedReferenceCount.reduce((sum, count) => sum + count, 0)
  ) {
    grantViolations.push(
      "aws_iam_role.deploy 只许被内联策略 aws_iam_role_policy.deploy 的 role 与 outputs 的 value 各引用一次（别处引用可能给部署角色扩权）",
    );
  }
  // 按角色名字面量挂策略（role = "labors-prod-github-deploy" 或同名模板）
  // 不经过上面的引用：角色名只许出现在 aws_iam_role.deploy 自己的 name 里。
  if ([...tf.matchAll(/-github-deploy"/g)].length > 1) {
    grantViolations.push(
      "角色名 *-github-deploy 只许在 aws_iam_role.deploy 的 name 里出现一次（别处按名字挂策略会绕过检查）",
    );
  }
  for (const type of ROLE_GRANT_TYPES) {
    for (const block of resourceBlocks(tf, type)) {
      // role / roles 只许写成 aws_iam_role.<名字>.id|name 引用：写成字符串、
      // local、var 或 join(...) 就能按角色名挂到部署角色上，读不出挂给了谁。
      for (const line of block.body.match(/^\s*roles?\s*=.*$/gm) ?? []) {
        if (
          !/^\s*roles?\s*=\s*(?:\[\s*)?aws_iam_role\.\w+\.(?:id|name)(?:\s*\])?\s*$/.test(
            line,
          )
        ) {
          grantViolations.push(
            `${type}.${block.name}：role 只许写 aws_iam_role.<名字>.id / .name 引用（字符串、local、var、函数都读不出挂给了谁）`,
          );
        }
      }
      if (!/\baws_iam_role\.deploy\b/.test(block.body)) continue;
      if (type === "aws_iam_role_policy" && block.name === "deploy") continue;
      grantViolations.push(
        `部署角色只许内联策略 aws_iam_role_policy.deploy 一份，${type}.${block.name} 另挂了权限（含托管策略附加）`,
      );
    }
  }
  const role = resourceBlocks(tf, "aws_iam_role").find(
    (block) => block.name === "deploy",
  );
  if (
    role !== undefined &&
    /\bmanaged_policy_arns\b|\binline_policy\b/.test(role.body)
  ) {
    grantViolations.push(
      "部署角色块里不许写 managed_policy_arns / inline_policy（托管策略或另一份内联策略）",
    );
  }
  const granters = resourceBlocks(tf, "aws_iam_role_policy").filter(
    (block) =>
      block.name === "deploy" &&
      /\brole\s*=\s*aws_iam_role\.deploy\.id\b/.test(block.body),
  );
  if (granters.length === 0) {
    return [...grantViolations, "没有挂到 aws_iam_role.deploy 的内联策略"];
  }
  const policy = granters
    .map((block) =>
      [...block.body.matchAll(POLICY_BLOCK)]
        .map((match) => match[1])
        .join("\n"),
    )
    .join("\n");
  for (const block of granters) {
    for (const match of block.body.matchAll(POLICY_BLOCK)) {
      grantViolations.push(...policyShapeViolations(match[1], "deploy 策略"));
    }
  }
  const statements = [...policy.matchAll(STATEMENT_BLOCK)].map(
    (match) => match[1],
  );
  if (statements.length === 0) {
    return [...grantViolations, "deploy 策略解析不到 Statement 条目"];
  }
  const violations: string[] = [...grantViolations];
  let hasPassRole = false;
  for (const statement of statements) {
    const actions = statementValues(statement, "Action");
    const resources = statementValues(statement, "Resource");
    const scope = actions.join("/");
    // NotAction / NotResource 是「除了这些以外全部」：配 Resource "*" 几乎
    // 等于管理员，而下面按 Action 取值的检查读不到它，一律拒绝。
    if (/\b"?Not(?:Action|Resource|Principal)"?\s*=/.test(statement)) {
      violations.push(
        `deploy 策略（${scope || "?"}）：不许用 NotAction / NotResource / NotPrincipal`,
      );
    }
    if (actions.length === 0 || resources.length === 0) {
      violations.push(
        `deploy 策略（${scope || "?"}）：解析不到 Action 或 Resource（写法不认识就当违规）`,
      );
    }
    for (const action of actions) {
      if (action.includes("*")) {
        violations.push(`deploy 策略（${scope}）：Action 不许通配（${action}）`);
      } else if (!DEPLOY_ALLOWED_ACTIONS.includes(action)) {
        violations.push(
          `deploy 策略（${scope}）：${action} 不在部署角色的动作白名单里`,
        );
      }
    }
    if (
      resources.includes("*") &&
      !actions.every((action) => RESOURCE_WILDCARD_OK_ACTIONS.includes(action))
    ) {
      violations.push(
        `deploy 策略（${scope}）：Resource 通配只许 ${RESOURCE_WILDCARD_OK_ACTIONS.join(" / ")}`,
      );
    }
    if (
      actions.some(
        (action) =>
          action.startsWith("ecr:") && action !== "ecr:GetAuthorizationToken",
      )
    ) {
      for (const resource of resources) {
        if (resource !== "aws_ecr_repository.app.arn") {
          violations.push(
            `deploy 策略（${scope}）：ECR 推送只许本项目的镜像仓库（aws_ecr_repository.app）`,
          );
        }
      }
    }
    if (actions.includes("ecs:RunTask")) {
      if (
        !/"ecs:cluster"\s*=\s*aws_ecs_cluster\.app\.arn\b/.test(statement)
      ) {
        violations.push(
          "deploy 策略（ecs:RunTask）：缺 ecs:cluster = aws_ecs_cluster.app.arn 条件（否则能在账号内任意 cluster 跑 oneoff）",
        );
      }
      for (const resource of resources) {
        if (
          !resource.includes("aws_ecs_task_definition.oneoff.family") ||
          !resource.endsWith(":*")
        ) {
          violations.push(
            "deploy 策略（ecs:RunTask）：Resource 只许 oneoff 任务定义 family（family:*）",
          );
        }
      }
    }
    if (actions.includes("ecs:DescribeTasks")) {
      for (const resource of resources) {
        if (
          !resource.includes("aws_ecs_cluster.app.name") ||
          !resource.endsWith("/*")
        ) {
          violations.push(
            "deploy 策略（ecs:DescribeTasks）：Resource 只许本 cluster 的 task ARN",
          );
        }
      }
    }
    if (
      actions.some(
        (action) =>
          action === "ecs:UpdateService" || action === "ecs:DescribeServices",
      )
    ) {
      for (const resource of resources) {
        if (!/^aws_ecs_service\.(?:web|scheduler)\.id$/.test(resource)) {
          violations.push(
            `deploy 策略（${scope}）：Resource 只许 web / scheduler 两个服务（aws_ecs_service.<名字>.id）`,
          );
        }
      }
    }
    if (actions.includes("iam:PassRole")) {
      hasPassRole = true;
      for (const resource of resources) {
        if (!/^aws_iam_role\.(?:execution|task)\.arn$/.test(resource)) {
          violations.push(
            "deploy 策略（iam:PassRole）：Resource 只许 execution / task 角色 ARN",
          );
        }
      }
      if (
        !/"iam:PassedToService"\s*=\s*"ecs-tasks\.amazonaws\.com"/.test(
          statement,
        )
      ) {
        violations.push(
          "deploy 策略（iam:PassRole）：缺 iam:PassedToService = ecs-tasks.amazonaws.com 条件",
        );
      }
    }
  }
  if (!hasPassRole) {
    violations.push(
      "deploy 策略缺 iam:PassRole（注册任务定义要引用 execution / task 角色）",
    );
  }
  return violations;
}

/**
 * 两个 ECS 服务都忽略 task_definition 漂移（#1751）：部署工作流注册新的
 * 任务定义版本并更新服务，terraform 只管首次创建；不忽略的话，部署后的
 * 下一次 apply 会把服务改回 var.image_tag 指的旧任务定义。web 的
 * desired_count 归伸缩目标管，一并保留。
 */
export function servicesNotIgnoringTaskDefinition(tf: string): string[] {
  const violations: string[] = [];
  const services = resourceBlocks(tf, "aws_ecs_service");
  if (
    !["web", "scheduler"].every((name) =>
      services.some((service) => service.name === name),
    )
  ) {
    violations.push("没有 web / scheduler 两个 aws_ecs_service");
  }
  for (const service of services) {
    const ignored = [
      ...service.body.matchAll(/ignore_changes\s*=\s*\[([^\]]*)\]/g),
    ].flatMap((match) => [...match[1].matchAll(/[\w.]+/g)].map((m) => m[0]));
    if (!ignored.includes("task_definition")) {
      violations.push(
        `${service.name}：lifecycle.ignore_changes 没含 task_definition（部署工作流会注册新任务定义版本）`,
      );
    }
    if (service.name === "web" && !ignored.includes("desired_count")) {
      violations.push(
        "web：lifecycle.ignore_changes 丢了 desired_count（任务数归伸缩目标管）",
      );
    }
  }
  return violations;
}

describe("infra/ 约定：应用运行层（3b：ECR / ALB / ECS / Secrets Manager）", () => {
  // 先防空跑：解析出的块数、名字数都 >0，下面的否定断言才不是空过。
  it("解析出的任务定义、服务与监听器都齐（防空跑）", () => {
    const tf = readTfSources();
    expect(taskDefinitionNames(tf)).toEqual([
      "oneoff",
      "refund_backfill",
      "scheduler",
      "web",
    ]);
    expect(
      resourceBlocks(tf, "aws_ecs_service")
        .map((block) => block.name)
        .sort(),
    ).toEqual(["scheduler", "web"]);
    expect(resourceBlocks(tf, "aws_lb_listener")).toHaveLength(2);
    expect(resourceBlocks(tf, "aws_lb_target_group")).toHaveLength(1);
    expect(
      resourceBlocks(tf, "aws_appautoscaling_target").map((block) => block.name),
    ).toContain("web");
    expect(
      resourceBlocks(tf, "aws_appautoscaling_policy").map((block) => block.name),
    ).toContain("web_cpu");
    expect(resourceBlocks(tf, "aws_ecr_repository")).toHaveLength(1);
    expect(resourceBlocks(tf, "aws_secretsmanager_secret")).toHaveLength(1);
    expect(resourceBlocks(tf, "aws_secretsmanager_secret_policy")).toHaveLength(1);
  });

  it("敏感键恰好 12 个、不进 environment，任务定义引用共用 locals", () => {
    const tf = readTfSources();
    expect(secretKeysWrongSet(tf)).toEqual([]);
    expect(secretKeysMisplaced(tf)).toEqual([]);
    expect(appSecretsViolations(tf)).toEqual([]);
    expect(taskDefinitionsWithoutSharedLocals(tf)).toEqual([]);
  });

  it("不建 secret 版本与 access key 资源", () => {
    expect(forbiddenResources(readTfSources())).toEqual([]);
  });

  it("GetSecretValue 只授权到 app secret", () => {
    expect(getSecretValuePolicyViolations(readTfSources())).toEqual([]);
  });

  it("secret 的 resource policy 把 GetSecretValue 收到执行角色与运维名单，别的身份不授", () => {
    const tf = readTfSources();
    expect(secretResourcePolicyViolations(tf)).toEqual([]);
    expect(secretAdminPrincipalsVariableViolations(tf)).toEqual([]);
    expect(getSecretValueAllowOutsideExecutionViolations(tf)).toEqual([]);
  });

  it("目标组健康检查打 /healthz、成功码 200", () => {
    expect(targetGroupHealthCheckViolations(readTfSources())).toEqual([]);
  });

  it("目标组显式设置较短的 deregistration_delay", () => {
    expect(targetGroupDeregistrationDelayViolations(readTfSources())).toEqual(
      [],
    );
  });

  it("ALB 显式写 idle_timeout，不低于 30 秒、等于 deregistration_delay、短于实例 keep-alive（#3886）", () => {
    expect(albIdleTimeoutViolations(readTfSources(), KEEP_ALIVE_TIMEOUT_MS)).toEqual(
      [],
    );
  });

  it("80 监听器 301 跳 HTTPS，443 监听器挂 ACM 证书转发 web", () => {
    const tf = readTfSources();
    expect(httpListenerViolations(tf)).toEqual([]);
    expect(httpsListenerViolations(tf)).toEqual([]);
  });

  it("web_min_tasks 的 validation 要求 >= 2", () => {
    expect(webMinTasksValidationViolations(readTfSources())).toEqual([]);
  });

  it("web 的 desired_count 与伸缩下限都来自 var.web_min_tasks，按 CPU target tracking", () => {
    expect(webScalingViolations(readTfSources())).toEqual([]);
  });

  it("调度进程固定 1 个任务、更新时不同时跑两份", () => {
    expect(schedulerServiceViolations(readTfSources())).toEqual([]);
  });

  it("ECR 仓库 tag 不可覆盖、推送即扫描", () => {
    expect(ecrRepositoryViolations(readTfSources())).toEqual([]);
  });

  it("一次性任务定义不挂任何服务", () => {
    expect(servicesRunningOneoff(readTfSources())).toEqual([]);
  });

  it("补录任务定义与 RunTask 授权：family、默认 command、日志前缀、policy 收窄、无挂载、输出都齐（#1827，防空跑）", () => {
    const tf = readTfSources();
    // 先防空跑：任务定义与 policy 都解析得到，下面的空数组断言才不是空过。
    expect(taskDefinitionNames(tf)).toContain("refund_backfill");
    expect(
      resourceBlocks(tf, "aws_iam_policy").map((block) => block.name),
    ).toContain("refund_backfill_run_task");
    expect(refundBackfillPolicyViolations(tf)).toEqual([]);
    // 复述两件 getSecretValue 大扫描也覆盖的事，防这条检查被改坏后静默：
    // 补录 policy 与它的挂载面都不碰 secret、不把 policy 固化到身份上。
    expect(getSecretValueAllowOutsideExecutionViolations(tf)).toEqual([]);
    expect(servicesRunningOneoff(tf)).toEqual([]);
  });

  it("GitHub OIDC 部署角色：信任条件精确到本仓库 environment，权限只到本项目资源", () => {
    const tf = readTfSources();
    expect(
      resourceBlocks(tf, "aws_iam_openid_connect_provider").map(
        (block) => block.name,
      ),
    ).toEqual(["github"]);
    // 提供方的颁发方与受众写错，信任条件里的 aud / sub 就对不上真实 token。
    const provider = resourceBlocks(tf, "aws_iam_openid_connect_provider")[0];
    expect(provider.body).toMatch(
      /^\s*url\s*=\s*"https:\/\/token\.actions\.githubusercontent\.com"$/m,
    );
    expect(provider.body).toMatch(
      /^\s*client_id_list\s*=\s*\["sts\.amazonaws\.com"\]$/m,
    );
    expect(resourceBlocks(tf, "aws_iam_role").map((b) => b.name)).toContain(
      "deploy",
    );
    expect(deployRoleTrustViolations(tf)).toEqual([]);
    expect(deployRolePolicyViolations(tf)).toEqual([]);
  });

  it("web 与 scheduler 服务都忽略 task_definition 漂移", () => {
    expect(servicesNotIgnoringTaskDefinition(readTfSources())).toEqual([]);
  });
});

describe("3b 约定坏样例（去掉对应检查就要变红）", () => {
  const LOCALS_WITH_BOTH = [
    "locals {",
    "  secret_keys = [",
    '    "SESSION_SECRET",',
    "  ]",
    "",
    "  app_environment = [",
    '    { name = "PORT", value = "3000" },',
    "  ]",
    "}",
  ].join("\n");

  // 部署角色信任策略骨架：坏样例只换 Condition 里的匹配方式与键。
  const DEPLOY_ROLE_TRUST = (conditionLines: string[]) =>
    [
      'resource "aws_iam_role" "deploy" {',
      '  name = "labors-prod-github-deploy"',
      "",
      "  assume_role_policy = jsonencode({",
      '    Version = "2012-10-17"',
      "    Statement = [",
      "      {",
      '        Effect    = "Allow"',
      "        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }",
      '        Action    = "sts:AssumeRoleWithWebIdentity"',
      "        Condition = {",
      ...conditionLines,
      "        }",
      "      }",
      "    ]",
      "  })",
      "}",
    ].join("\n");

  // 部署角色内联策略骨架：坏样例只换 Statement 条目。
  const DEPLOY_POLICY = (statementLines: string[]) =>
    [
      'resource "aws_iam_role_policy" "deploy" {',
      '  name = "github-deploy"',
      "  role = aws_iam_role.deploy.id",
      "",
      "  policy = jsonencode({",
      '    Version = "2012-10-17"',
      "    Statement = [",
      ...statementLines,
      "    ]",
      "  })",
      "}",
    ].join("\n");

  // 一条合规的 PassRole 语句：坏样例里垫着它，保证违规只来自另加的那部分。
  const PASS_ROLE_STATEMENT = [
    "      {",
    '        Effect    = "Allow"',
    '        Action    = "iam:PassRole"',
    "        Resource  = [aws_iam_role.execution.arn]",
    "        Condition = {",
    '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
    "        }",
    "      },",
  ];
  const GOOD_TRUST_CONDITION = [
    "          StringEquals = {",
    '            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"',
    '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:environment:${var.github_environment}"',
    "          }",
  ];

  // 补录 policy 骨架（#1827）：坏样例只换 Statement 条目。
  const REFUND_BACKFILL_POLICY = (statementLines: string[]) =>
    [
      'resource "aws_iam_policy" "refund_backfill_run_task" {',
      '  name = "labors-prod-refund-backfill-run-task"',
      "",
      "  policy = jsonencode({",
      '    Version = "2012-10-17"',
      "    Statement = [",
      ...statementLines,
      "    ]",
      "  })",
      "}",
    ].join("\n");

  // 一条合规的补录 RunTask / PassRole 语句：坏样例垫着它，保证违规只来自
  // 另加或改坏的那部分。
  const REFUND_BACKFILL_RUN_TASK_STATEMENT = [
    "      {",
    '        Sid      = "EcsRunRefundBackfillTask"',
    '        Effect   = "Allow"',
    '        Action   = "ecs:RunTask"',
    '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.refund_backfill.family}:*"]',
    "        Condition = {",
    '          StringEquals = { "ecs:cluster" = aws_ecs_cluster.app.arn }',
    "        }",
    "      },",
  ];
  const REFUND_BACKFILL_PASS_ROLE_STATEMENT = [
    "      {",
    '        Sid      = "IamPassTaskRoles"',
    '        Effect   = "Allow"',
    '        Action   = "iam:PassRole"',
    "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
    "        Condition = {",
    '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
    "        }",
    "      },",
  ];

  it.each([
    [
      "secret 键放进 environment",
      [
        "locals {",
        "  secret_keys = [",
        '    "SESSION_SECRET",',
        "  ]",
        "",
        "  app_environment = [",
        '    { name = "PORT", value = "3000" },',
        '    { name = "SESSION_SECRET", value = var.session_secret },',
        "  ]",
        "}",
      ].join("\n"),
      secretKeysMisplaced,
      "SESSION_SECRET",
    ],
    [
      "secret_keys 缺键、混入别的键",
      [
        "locals {",
        "  secret_keys = [",
        '    "DATABASE_URL",',
        '    "LINZ_API_KEY",',
        "  ]",
        "",
        "  app_environment = [",
        '    { name = "PORT", value = "3000" },',
        "  ]",
        "}",
      ].join("\n"),
      secretKeysWrongSet,
      "secret_keys 多出 LINZ_API_KEY",
    ],
    [
      "任务定义里内联 environment 与 secrets",
      [
        'resource "aws_ecs_task_definition" "web" {',
        '  family = "web"',
        "",
        "  container_definitions = jsonencode([",
        "    {",
        '      name        = "web"',
        "      environment = [",
        '        { name = "SESSION_SECRET", value = "hunter2" },',
        "      ]",
        "      secrets = []",
        "    }",
        "  ])",
        "}",
      ].join("\n"),
      taskDefinitionsWithoutSharedLocals,
      "web：secrets 没引用 local.app_secrets",
    ],
    [
      "建了 aws_secretsmanager_secret_version",
      [
        'resource "aws_secretsmanager_secret_version" "app" {',
        "  secret_id = aws_secretsmanager_secret.app.id",
        "  secret_string = jsonencode({",
        '    SESSION_SECRET = "hunter2"',
        "  })",
        "}",
      ].join("\n"),
      forbiddenResources,
      "aws_secretsmanager_secret_version",
    ],
    [
      "建了 aws_iam_access_key",
      [
        'resource "aws_iam_access_key" "sms" {',
        "  user = aws_iam_user.sms.name",
        "}",
      ].join("\n"),
      forbiddenResources,
      "aws_iam_access_key",
    ],
    [
      "GetSecretValue 授权到通配",
      [
        'resource "aws_iam_role_policy" "execution_app_secret" {',
        '  name = "read-app-secret"',
        "  role = aws_iam_role.execution.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        '        Resource = ["*"]',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValuePolicyViolations,
      "通配",
    ],
    [
      "GetSecretValue 授权到别的 secret",
      [
        'resource "aws_iam_role_policy" "execution_app_secret" {',
        '  name = "read-app-secret"',
        "  role = aws_iam_role.execution.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        "        Resource = [aws_secretsmanager_secret.other.arn]",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValuePolicyViolations,
      "没有只指向 app secret",
    ],
    [
      "没有 secret 的 resource policy",
      [
        'resource "aws_secretsmanager_secret" "app" {',
        '  name        = "${var.project}/${var.environment}/app"',
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "没有 aws_secretsmanager_secret_policy",
    ],
    [
      "resource policy 挂到别的 secret 上",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.other.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.other.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = [aws_iam_role.execution.arn] }',
        "        }",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "没有挂在 app secret 上",
    ],
    [
      "resource policy 的 statement 是 Allow 不是 Deny",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Allow"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "statement 不是 Deny",
    ],
    [
      "resource policy 的例外名单缺执行角色",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = var.secret_admin_principal_arns }',
        "        }",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "例外名单没有执行角色",
    ],
    [
      "resource policy 的例外名单没有运维变量",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = [aws_iam_role.execution.arn] }',
        "        }",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "例外名单没有 var.secret_admin_principal_arns",
    ],
    [
      "resource policy 的例外名单放进 task role",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = [aws_iam_role.execution.arn, aws_iam_role.task.arn] }',
        "        }",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "例外名单把 task role 放进去了",
    ],
    [
      "task role 的 policy 被授 GetSecretValue",
      [
        'resource "aws_iam_role_policy" "task_read_secret" {',
        '  name = "task-read-secret"',
        "  role = aws_iam_role.task.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        "        Resource = [aws_secretsmanager_secret.app.arn]",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValueAllowOutsideExecutionViolations,
      "执行角色之外的身份",
    ],
    [
      "resource policy 的条件写成 ArnLike（反过来只 Deny 名单里的身份）",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnLike = { "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "不是 ArnNotLike + aws:PrincipalArn",
    ],
    [
      "resource policy 的条件键是 aws:userid",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:userid" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "不是 ArnNotLike + aws:PrincipalArn",
    ],
    [
      "resource policy 的 Deny 动作夹了 secretsmanager:*",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = ["secretsmanager:GetSecretValue", "secretsmanager:*"]',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "不只是 GetSecretValue",
    ],
    [
      "resource policy 的 Deny 动作数组多了 PutSecretValue",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "不只是 GetSecretValue",
    ],
    [
      'resource policy 另外夹了一条 Allow Principal "*"',
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "      {",
        '        Effect    = "Allow"',
        '        Principal = "*"',
        '        Action    = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "夹了 Allow",
    ],
    [
      "GetSecretValue 的 Resource 用 concat 夹了通配",
      [
        'resource "aws_iam_role_policy" "execution_app_secret" {',
        '  name = "read-app-secret"',
        "  role = aws_iam_role.execution.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        '        Resource = concat([aws_secretsmanager_secret.app.arn], ["*"])',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValuePolicyViolations,
      "通配",
    ],
    [
      "aws_iam_policy 独立策略授了 GetSecretValue",
      [
        'resource "aws_iam_policy" "read_secret" {',
        '  name = "read-secret"',
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        "        Resource = [aws_secretsmanager_secret.app.arn]",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValueAllowOutsideExecutionViolations,
      "执行角色之外的身份",
    ],
    [
      "task role 挂了托管策略 SecretsManagerReadWrite",
      [
        'resource "aws_iam_role_policy_attachment" "task_secrets" {',
        "  role       = aws_iam_role.task.name",
        '  policy_arn = "arn:aws:iam::aws:policy/SecretsManagerReadWrite"',
        "}",
      ].join("\n"),
      getSecretValueAllowOutsideExecutionViolations,
      "SecretsManagerReadWrite",
    ],
    [
      "GetSecretValue 的 Allow 块键名带引号且 Resource 夹通配",
      [
        'resource "aws_iam_role_policy" "execution_app_secret" {',
        '  name = "read-app-secret"',
        "  role = aws_iam_role.execution.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        "Effect"   = "Allow"',
        '        "Action"   = "secretsmanager:GetSecretValue"',
        '        "Resource" = [aws_secretsmanager_secret.app.arn, "*"]',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValuePolicyViolations,
      "通配",
    ],
    [
      "resource policy 用 NotAction",
      [
        'resource "aws_secretsmanager_secret_policy" "app" {',
        "  secret_arn = aws_secretsmanager_secret.app.arn",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Deny"',
        '        Principal = "*"',
        '        NotAction = "secretsmanager:GetSecretValue"',
        "        Resource  = aws_secretsmanager_secret.app.arn",
        "        Condition = {",
        '          ArnNotLike = { "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns) }',
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      secretResourcePolicyViolations,
      "用了 NotAction",
    ],
    [
      "执行角色上的 GetSecretValue 拆成第二条 policy",
      [
        'resource "aws_iam_role_policy" "execution_app_secret_extra" {',
        '  name = "read-app-secret-2"',
        "  role = aws_iam_role.execution.id",
        "",
        "  policy = jsonencode({",
        '    Version   = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        "        Resource = [aws_secretsmanager_secret.app.arn]",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      getSecretValueAllowOutsideExecutionViolations,
      "只许 execution_app_secret",
    ],
    [
      "secret_admin_principal_arns 有默认值且不校验非空",
      [
        'variable "secret_admin_principal_arns" {',
        '  description = "允许读应用 secret 的运维身份。"',
        "  type        = list(string)",
        "  default     = []",
        "}",
      ].join("\n"),
      secretAdminPrincipalsVariableViolations,
      "不许有默认值",
    ],
    [
      "健康检查路径与成功码都不对",
      [
        'resource "aws_lb_target_group" "web" {',
        '  name        = "tg"',
        "  port        = 3000",
        '  protocol    = "HTTP"',
        '  target_type = "ip"',
        "  vpc_id      = aws_vpc.main.id",
        "",
        "  health_check {",
        '    path    = "/"',
        '    matcher = "200-299"',
        "  }",
        "}",
      ].join("\n"),
      targetGroupHealthCheckViolations,
      "健康检查路径不是 /healthz",
    ],
    [
      "目标组没写 deregistration_delay",
      [
        'resource "aws_lb_target_group" "web" {',
        '  name        = "tg"',
        "  port        = 3000",
        '  protocol    = "HTTP"',
        '  target_type = "ip"',
        "  vpc_id      = aws_vpc.main.id",
        "",
        "  health_check {",
        '    path    = "/healthz"',
        '    matcher = "200"',
        "  }",
        "}",
      ].join("\n"),
      targetGroupDeregistrationDelayViolations,
      "没有设 deregistration_delay",
    ],
    [
      "目标组 deregistration_delay 写回默认的 300 秒",
      [
        'resource "aws_lb_target_group" "web" {',
        '  name                 = "tg"',
        "  port                 = 3000",
        '  protocol             = "HTTP"',
        '  target_type          = "ip"',
        "  vpc_id               = aws_vpc.main.id",
        "  deregistration_delay = 300",
        "",
        "  health_check {",
        '    path    = "/healthz"',
        '    matcher = "200"',
        "  }",
        "}",
      ].join("\n"),
      targetGroupDeregistrationDelayViolations,
      "1–120",
    ],
    [
      "80 监听器直接转发不跳 HTTPS",
      [
        'resource "aws_lb_listener" "http" {',
        "  load_balancer_arn = aws_lb.app.arn",
        "  port              = 80",
        '  protocol          = "HTTP"',
        "",
        "  default_action {",
        '    type             = "forward"',
        "    target_group_arn = aws_lb_target_group.web.arn",
        "  }",
        "}",
      ].join("\n"),
      httpListenerViolations,
      "不是 301 跳转",
    ],
    [
      "443 监听器没挂 ACM 证书",
      [
        'resource "aws_lb_listener" "https" {',
        "  load_balancer_arn = aws_lb.app.arn",
        "  port              = 443",
        '  protocol          = "HTTPS"',
        '  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"',
        "",
        "  default_action {",
        '    type             = "forward"',
        "    target_group_arn = aws_lb_target_group.web.arn",
        "  }",
        "}",
      ].join("\n"),
      httpsListenerViolations,
      "没挂 ACM 证书",
    ],
    [
      "web_min_tasks 的 validation 放宽到 1",
      [
        'variable "web_min_tasks" {',
        "  type    = number",
        "  default = 2",
        "",
        "  validation {",
        "    condition     = var.web_min_tasks >= 1",
        '    error_message = "x"',
        "  }",
        "}",
      ].join("\n"),
      webMinTasksValidationViolations,
      "没有要求 >= 2",
    ],
    [
      "web 服务的 desired_count 写死数字",
      [
        'resource "aws_ecs_service" "web" {',
        '  name            = "labors-web"',
        "  cluster         = aws_ecs_cluster.app.id",
        "  task_definition = aws_ecs_task_definition.web.arn",
        "  desired_count   = 2",
        "}",
      ].join("\n"),
      webScalingViolations,
      "desired_count 没引用 var.web_min_tasks",
    ],
    [
      "伸缩下限写死数字",
      [
        'resource "aws_appautoscaling_target" "web" {',
        "  max_capacity       = 4",
        "  min_capacity       = 1",
        '  resource_id        = "service/cluster/web"',
        '  scalable_dimension = "ecs:service:DesiredCount"',
        '  service_namespace  = "ecs"',
        "}",
      ].join("\n"),
      webScalingViolations,
      "min_capacity 没引用 var.web_min_tasks",
    ],
    [
      "伸缩策略改成按内存",
      [
        'resource "aws_appautoscaling_policy" "web_cpu" {',
        '  name               = "web-cpu"',
        '  policy_type        = "TargetTrackingScaling"',
        '  resource_id        = "service/cluster/web"',
        '  scalable_dimension = "ecs:service:DesiredCount"',
        '  service_namespace  = "ecs"',
        "",
        "  target_tracking_scaling_policy_configuration {",
        "    target_value = 60",
        "",
        "    predefined_metric_specification {",
        '      predefined_metric_type = "ECSServiceAverageMemoryUtilization"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      webScalingViolations,
      "不是按 ECSServiceAverageCPUUtilization",
    ],
    [
      "scheduler 滚动更新同时跑两份",
      [
        'resource "aws_ecs_service" "scheduler" {',
        '  name                               = "scheduler"',
        "  cluster                            = aws_ecs_cluster.app.id",
        "  task_definition                    = aws_ecs_task_definition.scheduler.arn",
        "  desired_count                      = 1",
        "  deployment_minimum_healthy_percent = 50",
        "  deployment_maximum_percent         = 100",
        "}",
      ].join("\n"),
      schedulerServiceViolations,
      "旧任务没先停",
    ],
    [
      "scheduler 的 desired_count 不是 1",
      [
        'resource "aws_ecs_service" "scheduler" {',
        '  name                               = "scheduler"',
        "  cluster                            = aws_ecs_cluster.app.id",
        "  task_definition                    = aws_ecs_task_definition.scheduler.arn",
        "  desired_count                      = 2",
        "  deployment_minimum_healthy_percent = 0",
        "  deployment_maximum_percent         = 100",
        "}",
      ].join("\n"),
      schedulerServiceViolations,
      "不是固定 1",
    ],
    [
      "服务挂了一次性任务定义",
      [
        'resource "aws_ecs_service" "migrate" {',
        '  name            = "migrate"',
        "  cluster         = aws_ecs_cluster.app.id",
        "  task_definition = aws_ecs_task_definition.oneoff.arn",
        "  desired_count   = 1",
        "}",
      ].join("\n"),
      servicesRunningOneoff,
      "migrate：服务挂了一次性任务定义",
    ],
    [
      "ECR 仓库 tag 可覆盖、不开扫描",
      [
        'resource "aws_ecr_repository" "app" {',
        '  name = "labors-app"',
        "}",
      ].join("\n"),
      ecrRepositoryViolations,
      "tag 可覆盖",
    ],
    [
      "删掉 secret_keys 列表（解析不到时 fail-closed）",
      [
        "locals {",
        "  app_environment = [",
        '    { name = "PORT", value = "3000" },',
        "  ]",
        "}",
      ].join("\n"),
      secretKeysWrongSet,
      "解析不到",
    ],
    [
      "部署角色信任条件用 StringLike 通配 sub",
      DEPLOY_ROLE_TRUST([
        "          StringLike = {",
        '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:*"',
        "          }",
      ]),
      deployRoleTrustViolations,
      "StringLike",
    ],
    [
      "部署角色信任条件缺 aud",
      DEPLOY_ROLE_TRUST([
        "          StringEquals = {",
        '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:environment:${var.github_environment}"',
        "          }",
      ]),
      deployRoleTrustViolations,
      "缺 aud",
    ],
    [
      "部署角色信任条件的 sub 只限 repo 不限 environment",
      DEPLOY_ROLE_TRUST([
        "          StringEquals = {",
        '            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"',
        '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:*"',
        "          }",
      ]),
      deployRoleTrustViolations,
      "sub 不是精确的",
    ],
    [
      "部署角色 PassRole 授权到通配",
      DEPLOY_POLICY([
        "      {",
        '        Effect    = "Allow"',
        '        Action    = "iam:PassRole"',
        '        Resource  = "*"',
        "        Condition = {",
        '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
        "        }",
        "      },",
      ]),
      deployRolePolicyViolations,
      "Resource 只许 execution / task 角色 ARN",
    ],
    [
      "部署角色 UpdateService 授权到通配",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["ecs:UpdateService", "ecs:DescribeServices"]',
        '        Resource = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "ecs:UpdateService",
    ],
    [
      "部署角色 Action 用 ecs:*",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:*"',
        '        Resource = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "ecs:*",
    ],
    [
      "部署角色 ECR 推送授权到别的仓库",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:PutImage"]',
        "        Resource = [aws_ecr_repository.other.arn]",
        "      },",
      ]),
      deployRolePolicyViolations,
      "镜像仓库",
    ],
    [
      "部署角色 RunTask 授权到 web 任务定义",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.web.family}:*"]',
        "      },",
      ]),
      deployRolePolicyViolations,
      "oneoff 任务定义 family",
    ],
    [
      "部署角色 DescribeTasks 授权到全部 task",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:DescribeTasks"',
        '        Resource = ["${local.ecs_arn_prefix}:task/*"]',
        "      },",
      ]),
      deployRolePolicyViolations,
      "cluster",
    ],
    [
      "部署角色 ECR 那条多加白名单外的动作（Resource 仍是本仓库）",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["ecr:PutImage", "ecr:DeleteRepository"]',
        "        Resource = [aws_ecr_repository.app.arn]",
        "      },",
      ]),
      deployRolePolicyViolations,
      "ecr:DeleteRepository 不在部署角色的动作白名单里",
    ],
    [
      "部署角色 Action 用前缀通配 iam:Pass*",
      DEPLOY_POLICY([
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:Pass*"',
        "        Resource = [aws_iam_role.admin.arn]",
        "      },",
      ]),
      deployRolePolicyViolations,
      "Action 不许通配（iam:Pass*）",
    ],
    [
      "部署角色 PassRole 的 Resource 写成不带列表的裸引用",
      DEPLOY_POLICY([
        "      {",
        '        Effect    = "Allow"',
        '        Action    = "iam:PassRole"',
        "        Resource  = aws_iam_role.admin.arn",
        "        Condition = {",
        '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
        "        }",
        "      },",
      ]),
      deployRolePolicyViolations,
      "Resource 只许 execution / task 角色 ARN",
    ],
    [
      "部署角色用 NotAction 配 Resource 通配",
      DEPLOY_POLICY([
        "      {",
        '        Effect    = "Allow"',
        '        Action    = "iam:PassRole"',
        "        Resource  = [aws_iam_role.execution.arn]",
        "        Condition = {",
        '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
        "        }",
        "      },",
        "      {",
        '        Effect    = "Allow"',
        '        NotAction = ["iam:CreateUser"]',
        '        Resource  = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "NotAction",
    ],
    [
      "部署角色另挂托管策略（AdministratorAccess）",
      [
        DEPLOY_POLICY([
          "      {",
          '        Effect    = "Allow"',
          '        Action    = "iam:PassRole"',
          "        Resource  = [aws_iam_role.execution.arn]",
          "        Condition = {",
          '          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }',
          "        }",
          "      },",
        ]),
        'resource "aws_iam_role_policy_attachment" "deploy_admin" {',
        "  role       = aws_iam_role.deploy.name",
        '  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"',
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "aws_iam_role_policy_attachment.deploy_admin",
    ],
    [
      "部署角色信任策略多一条不带条件的 Statement",
      [
        'resource "aws_iam_role" "deploy" {',
        "  assume_role_policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect    = "Allow"',
        "        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }",
        '        Action    = "sts:AssumeRoleWithWebIdentity"',
        "        Condition = {",
        "          StringEquals = {",
        '            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"',
        '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:environment:${var.github_environment}"',
        "          }",
        "        }",
        "      },",
        "      {",
        '        Effect    = "Allow"',
        '        Principal = { AWS = "*" }',
        '        Action    = "sts:AssumeRole"',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      deployRoleTrustViolations,
      "只许一条 Statement",
    ],
    [
      "部署角色信任别的 OIDC 提供方",
      DEPLOY_ROLE_TRUST([
        "          StringEquals = {",
        '            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"',
        '            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:environment:${var.github_environment}"',
        "          }",
      ]).replace(
        "aws_iam_openid_connect_provider.github.arn",
        "aws_iam_openid_connect_provider.other.arn",
      ),
      deployRoleTrustViolations,
      "Principal",
    ],
    [
      "部署角色块里写 managed_policy_arns",
      [
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'resource "aws_iam_role" "deploy" {',
        '  managed_policy_arns = ["arn:aws:iam::aws:policy/AdministratorAccess"]',
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "managed_policy_arns",
    ],
    [
      "部署角色另挂一份名字不是 deploy 的内联策略",
      [
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'resource "aws_iam_role_policy" "extra" {',
        "  role   = aws_iam_role.deploy.id",
        '  policy = "{}"',
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "aws_iam_role_policy.extra 另挂了权限",
    ],
    [
      "部署角色策略的 Statement 列表混进 local 引用",
      DEPLOY_POLICY([...PASS_ROLE_STATEMENT, "      local.extra_statement,"]),
      deployRolePolicyViolations,
      "混进了别的元素",
    ],
    [
      "部署角色策略的 Statement 用 concat 拼变量",
      [
        'resource "aws_iam_role_policy" "deploy" {',
        "  role = aws_iam_role.deploy.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = concat(var.extra_statements, [",
        ...PASS_ROLE_STATEMENT,
        "    ])",
        "  })",
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "字面的 Statement",
    ],
    [
      "module 拿部署角色当入参",
      [
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'module "extra_permissions" {',
        "  role = aws_iam_role.deploy.name",
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "各引用一次",
    ],
    [
      "别的角色信任部署角色（能从部署角色跳过去）",
      [
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'resource "aws_iam_role" "admin" {',
        "  assume_role_policy = jsonencode({",
        "    Statement = [{ Effect = \"Allow\", Principal = { AWS = aws_iam_role.deploy.arn }, Action = \"sts:AssumeRole\" }]",
        "  })",
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "各引用一次",
    ],
    [
      "按角色名字面量给部署角色挂托管策略",
      [
        'resource "aws_iam_role" "deploy" {',
        '  name = "${var.project}-${var.environment}-github-deploy"',
        "}",
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'resource "aws_iam_role_policy_attachment" "by_name" {',
        '  role       = "labors-prod-github-deploy"',
        '  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"',
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "-github-deploy 只许",
    ],
    [
      "部署角色策略用注释掉的 Action 顶在真正的通配前面",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        # Action = "ecr:GetAuthorizationToken"',
        '        Action   = "*"',
        '        Resource = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "Action 不许通配（*）",
    ],
    [
      "部署角色策略的语句缺 Resource",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        Effect = "Allow"',
        '        Action = "ecs:DescribeServices"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "解析不到 Action 或 Resource",
    ],
    [
      "部署角色 RunTask 不限 cluster",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.oneoff.family}:*"]',
        "      },",
      ]),
      deployRolePolicyViolations,
      "ecs:cluster",
    ],
    [
      "部署角色信任策略单条 Statement 但 Action 是 sts:AssumeRole",
      DEPLOY_ROLE_TRUST(GOOD_TRUST_CONDITION).replace(
        '"sts:AssumeRoleWithWebIdentity"',
        '"sts:AssumeRole"',
      ),
      deployRoleTrustViolations,
      "Action 只许",
    ],
    [
      "部署角色策略用带引号的行尾注释藏 Action",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow" # Action = "ecr:GetAuthorizationToken"',
        '        Action   = "*"',
        '        Resource = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "不许留注释",
    ],
    [
      "部署角色策略用块注释藏 Action",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        /* Action = "ecr:GetAuthorizationToken" */',
        '        Action   = "*"',
        '        Resource = "*"',
        "      },",
      ]),
      deployRolePolicyViolations,
      "Action 不许通配（*）",
    ],
    [
      "部署角色策略用 for 表达式伪装成一条 Statement",
      DEPLOY_POLICY([
        ...PASS_ROLE_STATEMENT,
        "      {",
        '        for k, v in merge({ Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" }, local.admin) : k => v',
        "      },",
      ]),
      deployRolePolicyViolations,
      "for 表达式",
    ],
    [
      "托管策略附加的 role 写成 local",
      [
        DEPLOY_POLICY(PASS_ROLE_STATEMENT),
        'resource "aws_iam_role_policy_attachment" "by_local" {',
        "  role       = local.deploy_role_name",
        '  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"',
        "}",
      ].join("\n"),
      deployRolePolicyViolations,
      "role 只许写 aws_iam_role",
    ],
    [
      "部署角色信任策略用行尾注释藏合规的 Principal",
      DEPLOY_ROLE_TRUST(GOOD_TRUST_CONDITION).replace(
        "        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }",
        '        Principal = { AWS = "*" } # Principal = { Federated = aws_iam_openid_connect_provider.github.arn }',
      ),
      deployRoleTrustViolations,
      "Principal 只许",
    ],
    [
      "部署角色信任策略在合规 Principal 后面再写一个 Principal",
      DEPLOY_ROLE_TRUST(GOOD_TRUST_CONDITION).replace(
        "        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }",
        [
          "        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }",
          '        Principal = { AWS = "*" }',
        ].join("\n"),
      ),
      deployRoleTrustViolations,
      "Principal 只许",
    ],
    [
      "scheduler 服务没有 lifecycle",
      [
        'resource "aws_ecs_service" "scheduler" {',
        '  name                               = "labors-prod-scheduler"',
        "  cluster                            = aws_ecs_cluster.app.id",
        "  task_definition                    = aws_ecs_task_definition.scheduler.arn",
        "  desired_count                      = 1",
        "  deployment_minimum_healthy_percent = 0",
        "  deployment_maximum_percent         = 100",
        "}",
      ].join("\n"),
      servicesNotIgnoringTaskDefinition,
      "没含 task_definition",
    ],
    [
      "web 服务只忽略 desired_count、不忽略 task_definition",
      [
        'resource "aws_ecs_service" "web" {',
        '  name            = "labors-prod-web"',
        "  cluster         = aws_ecs_cluster.app.id",
        "  task_definition = aws_ecs_task_definition.web.arn",
        "  desired_count   = 2",
        "",
        "  lifecycle {",
        "    ignore_changes = [desired_count]",
        "  }",
        "}",
      ].join("\n"),
      servicesNotIgnoringTaskDefinition,
      "没含 task_definition",
    ],
    [
      "web 服务的 ignore_changes 丢了 desired_count",
      [
        'resource "aws_ecs_service" "web" {',
        '  name            = "labors-prod-web"',
        "  cluster         = aws_ecs_cluster.app.id",
        "  task_definition = aws_ecs_task_definition.web.arn",
        "  desired_count   = 2",
        "",
        "  lifecycle {",
        "    ignore_changes = [task_definition]",
        "  }",
        "}",
      ].join("\n"),
      servicesNotIgnoringTaskDefinition,
      "丢了 desired_count",
    ],
    [
      "服务挂了补录任务定义",
      [
        'resource "aws_ecs_service" "backfill" {',
        '  name            = "backfill"',
        "  cluster         = aws_ecs_cluster.app.id",
        "  task_definition = aws_ecs_task_definition.refund_backfill.arn",
        "  desired_count   = 1",
        "}",
      ].join("\n"),
      servicesRunningOneoff,
      "backfill：服务挂了一次性任务定义",
    ],
    // ── 补录任务定义与 RunTask 授权（#1827）─────────────────────────
    // 补录任务定义骨架：坏样例只换 family / command / 日志前缀。
    [
      "补录任务定义的 family 写错",
      [
        'resource "aws_ecs_task_definition" "refund_backfill" {',
        '  family = "${var.project}-${var.environment}-oneoff"',
        "}",
      ].join("\n"),
      refundBackfillPolicyViolations,
      "补录任务定义的 family 不是",
    ],
    [
      "补录任务定义的默认 command 不是补录命令",
      [
        'resource "aws_ecs_task_definition" "refund_backfill" {',
        '  family = "${var.project}-${var.environment}-refund-backfill"',
        "  container_definitions = jsonencode([",
        "    {",
        '      name    = "refund_backfill"',
        '      command = ["node", "build/scheduler/migrate-cli.js"]',
        "    }",
        "  ])",
        "}",
      ].join("\n"),
      refundBackfillPolicyViolations,
      "默认 command 不是 npm run db:refund-backfill",
    ],
    [
      "补录任务定义的日志流前缀写错",
      [
        'resource "aws_ecs_task_definition" "refund_backfill" {',
        "  container_definitions = jsonencode([",
        "    {",
        '      name = "refund_backfill"',
        "      logConfiguration = {",
        "        options = {",
        '          "awslogs-stream-prefix" = "oneoff"',
        "        }",
        "      }",
        "    }",
        "  ])",
        "}",
      ].join("\n"),
      refundBackfillPolicyViolations,
      "日志流前缀不是 refund-backfill",
    ],
    // policy 骨架：坏样例只换 Statement 条目，垫着合规的 RunTask /
    // PassRole 语句，保证违规只来自另加或改坏的那部分。
    [
      "补录 RunTask 不带集群条件",
      REFUND_BACKFILL_POLICY([
        "      {",
        '        Sid      = "EcsRunRefundBackfillTask"',
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.refund_backfill.family}:*"]',
        "      },",
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
      ]),
      refundBackfillPolicyViolations,
      "RunTask 没限定在本集群",
    ],
    [
      "补录 RunTask 的 Resource 用不带 :* 的 family ARN",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT.map((line) =>
          line.replace(
            'family}:*"',
            'family}"',
          ),
        ),
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
      ]),
      refundBackfillPolicyViolations,
      "RunTask 的 Resource 不是 refund_backfill family:*",
    ],
    [
      "补录 RunTask 的 Resource 指到别的任务定义",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT.map((line) =>
          line.replace("refund_backfill.family", "oneoff.family"),
        ),
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
      ]),
      refundBackfillPolicyViolations,
      "RunTask 的 Resource 不是 refund_backfill family:*",
    ],
    [
      "补录 PassRole 没限定只传给 ecs-tasks",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        "      {",
        '        Sid      = "IamPassTaskRoles"',
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "PassRole 没限定只传给 ecs-tasks",
    ],
    [
      "补录 PassRole 传了别的角色",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT.map((line) =>
          line.replace(
            "[aws_iam_role.execution.arn, aws_iam_role.task.arn]",
            "[aws_iam_role.execution.arn, aws_iam_role.task.arn, aws_iam_role.deploy.arn]",
          ),
        ),
      ]),
      refundBackfillPolicyViolations,
      "PassRole 传了别的角色",
    ],
    [
      "补录 policy 出现通配",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "*"',
        '        Resource = ["*"]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      '补录 policy 里出现通配 "*"',
    ],
    [
      "补录 policy 用服务前缀通配 ecs:*",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["ecs:*"]',
        '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.oneoff.family}:*"]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "补录 policy 的 Action 带通配：ecs:*",
    ],
    [
      "补录 policy 第二条 RunTask 语句指向 oneoff family",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.oneoff.family}:*"]',
        "        Condition = {",
        '          StringEquals = { "ecs:cluster" = aws_ecs_cluster.app.arn }',
        "        }",
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "RunTask 的 Resource 不是 refund_backfill family:*",
    ],
    [
      "补录 policy 出现白名单外的 Action（ecs:UpdateService）",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:UpdateService"',
        '        Resource = [aws_ecs_service.web.id]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "补录 policy 出现白名单外的 Action：ecs:UpdateService",
    ],
    [
      "补录 policy 的日志读取只写组 ARN（GetLogEvents 授权不生效）",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["logs:GetLogEvents", "logs:FilterLogEvents"]',
        "        Resource = [aws_cloudwatch_log_group.scheduler.arn]",
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "logs:GetLogEvents 的 Resource 缺日志流 ARN",
    ],
    [
      "补录 policy 的日志读取指到 web 日志组",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["logs:GetLogEvents", "logs:FilterLogEvents"]',
        '        Resource = [aws_cloudwatch_log_group.web.arn, "${aws_cloudwatch_log_group.scheduler.arn}:*"]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "logs:GetLogEvents 的 Resource 不是 scheduler 日志组：aws_cloudwatch_log_group.web.arn",
    ],
    [
      "补录 policy 的日志读取只写日志流 ARN（FilterLogEvents 授权不生效）",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["logs:GetLogEvents", "logs:FilterLogEvents"]',
        '        Resource = ["${aws_cloudwatch_log_group.scheduler.arn}:*"]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "logs:FilterLogEvents 的 Resource 缺日志组 ARN",
    ],
    [
      "补录 policy 的 DescribeTasks 授权到所有集群",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:DescribeTasks"',
        '        Resource = ["${local.ecs_arn_prefix}:task/*/*"]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "DescribeTasks 的 Resource 不是本集群的 task ARN",
    ],
    [
      "补录 policy 第二条 PassRole 语句不限定 ecs-tasks",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.task.arn]",
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "PassRole 没限定只传给 ecs-tasks",
    ],
    [
      "补录 policy 带 GetSecretValue",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "secretsmanager:GetSecretValue"',
        '        Resource = [aws_secretsmanager_secret.app.arn]',
        "      },",
      ]),
      refundBackfillPolicyViolations,
      "补录 policy 不许带 secretsmanager:GetSecretValue",
    ],
    [
      "补录 policy 被挂到用户身上",
      [
        REFUND_BACKFILL_POLICY([
          ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
          ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
        ]),
        "",
        'resource "aws_iam_user_policy_attachment" "backfill_ops" {',
        "  user       = aws_iam_user.sms.name",
        "  policy_arn = aws_iam_policy.refund_backfill_run_task.arn",
        "}",
      ].join("\n"),
      refundBackfillPolicyViolations,
      "把补录 policy 挂到了身份上",
    ],
    [
      "缺补录输出",
      REFUND_BACKFILL_POLICY([
        ...REFUND_BACKFILL_RUN_TASK_STATEMENT,
        ...REFUND_BACKFILL_PASS_ROLE_STATEMENT,
      ]),
      refundBackfillPolicyViolations,
      '缺 output "refund_backfill_run_task_policy_arn"',
    ],
  ])("抓到 %s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
  });

  // ALB 加目标组的样例骨架（#3886）：坏样例只换 aws_lb.app 里的属性行和
  // 目标组的 deregistration_delay，其余和 infra/alb.tf 一样。
  const ALB_WITH_TARGET_GROUP = (
    albLines: readonly string[],
    deregistrationDelay: number,
  ) =>
    [
      'resource "aws_lb" "app" {',
      '  name                       = "${var.project}-${var.environment}"',
      "  subnets                    = aws_subnet.public[*].id",
      "  security_groups            = [aws_security_group.alb.id]",
      "  drop_invalid_header_fields = true",
      ...albLines,
      "}",
      "",
      'resource "aws_lb_target_group" "web" {',
      '  name                 = "${var.project}-${var.environment}-web"',
      `  deregistration_delay = ${deregistrationDelay}`,
      "}",
    ].join("\n");

  it.each([
    [
      "ALB 没写 idle_timeout",
      ALB_WITH_TARGET_GROUP([], 60),
      KEEP_ALIVE_TIMEOUT_MS,
      [
        "app：没有显式写 idle_timeout = <整数秒>（默认 60 秒；要和实例 keep-alive、deregistration_delay 对照，值得写出来）",
      ],
    ],
    [
      "ALB 的 idle_timeout 那行被注释掉",
      ALB_WITH_TARGET_GROUP(["  # idle_timeout = 60"], 60),
      KEEP_ALIVE_TIMEOUT_MS,
      [
        "app：没有显式写 idle_timeout = <整数秒>（默认 60 秒；要和实例 keep-alive、deregistration_delay 对照，值得写出来）",
      ],
    ],
    [
      "ALB 的 idle_timeout 改成 20 秒（低于 SSE 心跳留余量的下限）",
      ALB_WITH_TARGET_GROUP(["  idle_timeout = 20"], 20),
      KEEP_ALIVE_TIMEOUT_MS,
      [
        "app：idle_timeout 取 20 秒，要在 30 秒以上（SSE 长连接每 25 秒一帧心跳，更短会被掐断）",
      ],
    ],
    [
      "ALB 的 idle_timeout 改成 90 秒（和 deregistration_delay 对不上，也不再短于实例 keep-alive）",
      ALB_WITH_TARGET_GROUP(["  idle_timeout = 90"], 60),
      KEEP_ALIVE_TIMEOUT_MS,
      [
        "app：idle_timeout 取 90 秒，和目标组的 deregistration_delay 60 秒不一致（#2469：两者要对齐）",
        "app：实例 keep-alive 75 秒没有长于 idle_timeout 90 秒（实例要先于 ALB 关空闲连接，复用的请求会在连接阶段被重置）",
      ],
    ],
    [
      "目标组的 deregistration_delay 和 idle_timeout 对不上",
      ALB_WITH_TARGET_GROUP(["  idle_timeout = 60"], 30),
      KEEP_ALIVE_TIMEOUT_MS,
      [
        "app：idle_timeout 取 60 秒，和目标组的 deregistration_delay 30 秒不一致（#2469：两者要对齐）",
      ],
    ],
    [
      "实例的 keep-alive 常量改成 60000（和 idle_timeout 一样长）",
      ALB_WITH_TARGET_GROUP(["  idle_timeout = 60"], 60),
      60_000,
      [
        "app：实例 keep-alive 60 秒没有长于 idle_timeout 60 秒（实例要先于 ALB 关空闲连接，复用的请求会在连接阶段被重置）",
      ],
    ],
  ])(
    "抓到 ALB idle_timeout 对照写坏：%s",
    (_name, sample, keepAliveMs, expected) => {
      expect(albIdleTimeoutViolations(sample, keepAliveMs)).toEqual(expected);
    },
  );

  it("ALB idle_timeout 样例本身合规、行尾注释不算写坏：违规只来自另加的那处", () => {
    expect(
      albIdleTimeoutViolations(
        ALB_WITH_TARGET_GROUP(
          ["  idle_timeout = 60 # 和 deregistration_delay 对齐（#2469）"],
          60,
        ),
        KEEP_ALIVE_TIMEOUT_MS,
      ),
    ).toEqual([]);
    expect(albIdleTimeoutViolations("output \"x\" { value = 1 }", 75_000)).toEqual(
      ["没有 aws_lb"],
    );
  });

  it("对真实文件：把 idle_timeout 改成 90、或实例 keep-alive 只剩 60 秒，都报出来", () => {
    const tf = readTfSources();
    const changed = tf.replace(/\bidle_timeout\s*=\s*\d+\b/, "idle_timeout = 90");
    // 先确认真的改到了（alb.tf 里那个值换了），下面的断言才不是空过。
    expect(changed).not.toBe(tf);
    expect(changed).toContain("idle_timeout = 90");
    expect(albIdleTimeoutViolations(changed, KEEP_ALIVE_TIMEOUT_MS)).toEqual([
      "app：idle_timeout 取 90 秒，和目标组的 deregistration_delay 60 秒不一致（#2469：两者要对齐）",
      "app：实例 keep-alive 75 秒没有长于 idle_timeout 90 秒（实例要先于 ALB 关空闲连接，复用的请求会在连接阶段被重置）",
    ]);
    expect(albIdleTimeoutViolations(tf, 60_000)).toEqual([
      "app：实例 keep-alive 60 秒没有长于 idle_timeout 60 秒（实例要先于 ALB 关空闲连接，复用的请求会在连接阶段被重置）",
    ]);
  });

  it.each([
    ["写成空列表", "  app_secrets = []"],
    [
      "valueFrom 指向别的 secret",
      '  app_secrets = [for key in local.secret_keys : { name = key, valueFrom = "${aws_secretsmanager_secret.other.arn}:${key}::" }]',
    ],
    [
      "valueFrom 不按键取值",
      "  app_secrets = [for key in local.secret_keys : { name = key, valueFrom = aws_secretsmanager_secret.app.arn }]",
    ],
    ["不定义 app_secrets", "  app_environment = []"],
  ])("抓到 app_secrets 写坏：%s", (_label, line) => {
    expect(appSecretsViolations(`locals {\n${line}\n}`)).not.toEqual([]);
  });

  it("干净文本不误报：引用共用 locals 的任务定义、注释里提到的资源名", () => {
    const clean = [
      LOCALS_WITH_BOTH,
      "",
      'resource "aws_ecs_task_definition" "web" {',
      '  family                   = "labors-web"',
      "  execution_role_arn       = aws_iam_role.execution.arn",
      "",
      "  container_definitions = jsonencode([",
      "    {",
      '      name         = "web"',
      "      environment  = local.app_environment",
      "      secrets      = local.app_secrets",
      "      portMappings = [",
      "        {",
      "          containerPort = 3000",
      "        }",
      "      ]",
      "    }",
      "  ])",
      "}",
      "",
      "# 不建 aws_secretsmanager_secret_version 与 aws_iam_access_key。",
    ].join("\n");
    expect(secretKeysMisplaced(clean)).toEqual([]);
    expect(taskDefinitionsWithoutSharedLocals(clean)).toEqual([]);
    expect(forbiddenResources(clean)).toEqual([]);
    expect(servicesRunningOneoff(clean)).toEqual([]);
  });
});

// ── 3c：数据层（RDS / S3 照片桶 / README，#1715）─────────────────────
// 同一套路：检查函数吃 terraform 文本返回违规列表，README 按 ^## 标题
// 行比对。RDS 的安全属性（加密、删除保护、私有子网、托管主密码）和
// 照片桶的最小权限逐项断言，写坏任何一项都要在本节坏样例里变红。

function rdsInstanceBody(tf: string) {
  return resourceBlocks(tf, "aws_db_instance").find(
    (block) => block.name === "main",
  );
}

/**
 * RDS 实例块的安全属性：存储加密、删除保护、不公开、Multi-AZ 与备份
 * 保留来自变量、实例被删时保留自动备份（delete_automated_backups =
 * false）、主密码由 RDS 托管（不写 password）、安全组恰好只挂 RDS 一组；
 * 不建自定义参数组（PG 15 起默认参数组 rds.force_ssl = 1，自定义组绕开
 * 它连接就不强制 TLS 了）。
 */
export function rdsInstanceViolations(tf: string): string[] {
  const violations: string[] = [];
  const block = rdsInstanceBody(tf);
  if (block === undefined) return ["没有名为 main 的 aws_db_instance"];
  const body = block.body;
  if (!/\bstorage_encrypted\s*=\s*true\b/.test(body)) {
    violations.push("storage_encrypted 没有置 true");
  }
  if (!/\bdeletion_protection\s*=\s*true\b/.test(body)) {
    violations.push("deletion_protection 没有置 true");
  }
  if (!/\bpublicly_accessible\s*=\s*false\b/.test(body)) {
    violations.push("publicly_accessible 没有置 false");
  }
  if (!/\bmulti_az\s*=\s*var\.db_multi_az\b/.test(body)) {
    violations.push("multi_az 没有来自 var.db_multi_az");
  }
  if (
    !/\bbackup_retention_period\s*=\s*var\.db_backup_retention_days\b/.test(
      body,
    )
  ) {
    violations.push(
      "backup_retention_period 没有来自 var.db_backup_retention_days",
    );
  }
  if (!/\bdelete_automated_backups\s*=\s*false\b/.test(body)) {
    violations.push(
      "delete_automated_backups 没有置 false：实例被删时自动备份要保留",
    );
  }
  if (!/\bmanage_master_user_password\s*=\s*true\b/.test(body)) {
    violations.push(
      "manage_master_user_password 没有置 true：主密码要由 RDS 托管进 Secrets Manager",
    );
  }
  if (/\bpassword\s*=/.test(body)) {
    violations.push("写了 password（会进 state），必须用托管主密码");
  }
  if (
    !/\bdb_subnet_group_name\s*=\s*aws_db_subnet_group\.main\.name\b/.test(body)
  ) {
    violations.push(
      "db_subnet_group_name 没有引用 aws_db_subnet_group.main：不引用会落进默认 VPC",
    );
  }
  const securityGroups = body.match(/\bvpc_security_group_ids\s*=\s*\[([^\]]*)\]/);
  if (securityGroups === null) {
    violations.push("没有 vpc_security_group_ids");
  } else if (securityGroups[1].trim() !== "aws_security_group.rds.id") {
    violations.push(
      "vpc_security_group_ids 没有恰好只挂 aws_security_group.rds.id",
    );
  }
  if (!/engine\s*=\s*"postgres"/.test(body)) {
    violations.push('engine 不是 "postgres"');
  }
  if (resourceBlocks(tf, "aws_db_parameter_group").length > 0) {
    violations.push("建了自定义参数组，会绕开默认参数组的 rds.force_ssl");
  }
  return violations;
}

/**
 * 托管主密码的自动轮换必须关掉：RDS 默认每 7 天轮换，应用 secret 里
 * 的 DATABASE_URL 是人拼的副本，轮换后就连不上库。要有一个
 * aws_secretsmanager_secret_rotation 指向本实例的托管 secret，且
 * rotation_enabled = false。
 */
export function dbMasterRotationViolations(tf: string): string[] {
  const disabled = resourceBlocks(
    tf,
    "aws_secretsmanager_secret_rotation",
  ).some(
    (block) =>
      /\bsecret_id\s*=\s*aws_db_instance\.main\.master_user_secret\[0\]\.secret_arn\s*$/m.test(
        block.body,
      ) && /^\s*rotation_enabled\s*=\s*false\s*$/m.test(block.body),
  );
  return disabled
    ? []
    : [
        "没有关掉托管主密码的自动轮换（aws_secretsmanager_secret_rotation 指向 aws_db_instance.main.master_user_secret[0].secret_arn 且 rotation_enabled = false）",
      ];
}

/**
 * db_endpoint 输出必须是不含端口的主机名（aws_db_instance 的 address）：
 * endpoint 属性是 address:port，README 拼连接串时再加 :5432 会重复。
 */
export function dbEndpointOutputViolations(tf: string): string[] {
  const block = tf.match(/^output "db_endpoint" \{\n([\s\S]*?)^\}/m);
  if (block === null) return ["没有 db_endpoint 输出"];
  if (!/^\s*value\s*=\s*aws_db_instance\.main\.address\s*$/m.test(block[1])) {
    return [
      "db_endpoint 输出不是 aws_db_instance.main.address（endpoint 带端口）",
    ];
  }
  return [];
}

/**
 * db 子网组必须只用私有子网（aws_subnet.private 是 count 型，用展平
 * 表达式引用）。
 */
export function dbSubnetGroupViolations(tf: string): string[] {
  const block = resourceBlocks(tf, "aws_db_subnet_group").find(
    (b) => b.name === "main",
  );
  if (block === undefined) return ["没有名为 main 的 aws_db_subnet_group"];
  if (!/subnet_ids\s*=\s*aws_subnet\.private\[\*\]\.id/.test(block.body)) {
    return ["db 子网组没有只用 aws_subnet.private（RDS 必须放私有子网）"];
  }
  return [];
}

/**
 * db_backup_retention_days 的 validation 必须要求 >= 14：恢复窗口少于
 * 14 天不够找回误删的数据（保留期 > 0 即开启 PITR）；默认值也不能
 * 低于 14。
 */
export function dbBackupRetentionValidationViolations(tf: string): string[] {
  const block = [...tf.matchAll(VARIABLE_BLOCK)].find(
    (match) => match[1] === "db_backup_retention_days",
  );
  if (block === undefined) return ["没有 db_backup_retention_days 变量"];
  const validation = VALIDATION_BLOCK.exec(block[2])?.[1];
  if (validation === undefined) {
    return ["db_backup_retention_days 没有 validation 块"];
  }
  if (!/>=\s*14\b/.test(validation)) {
    return [
      "db_backup_retention_days 的 validation 没有要求 >= 14：保留窗口少于 14 天不够",
    ];
  }
  const declaredDefault = /\bdefault\s*=\s*(\d+)/.exec(block[2]);
  if (declaredDefault === null || Number(declaredDefault[1]) < 14) {
    return ["db_backup_retention_days 的默认值小于 14"];
  }
  return [];
}

/**
 * 照片桶本体与配套资源：桶名来自变量、公网访问四项全堵、
 * BucketOwnerEnforced、默认 AES256 加密、版本化状态由变量开关。
 */
export function photoBucketViolations(tf: string): string[] {
  const violations: string[] = [];
  const bucket = resourceBlocks(tf, "aws_s3_bucket").find(
    (b) => b.name === "photos",
  );
  if (bucket === undefined) return ["没有名为 photos 的 aws_s3_bucket"];
  if (!/\bbucket\s*=\s*var\.photo_bucket_name\b/.test(bucket.body)) {
    violations.push("照片桶名没有来自 var.photo_bucket_name");
  }

  const publicAccessBlock = resourceBlocks(
    tf,
    "aws_s3_bucket_public_access_block",
  ).find((b) => b.name === "photos");
  if (publicAccessBlock === undefined) {
    violations.push("没有 aws_s3_bucket_public_access_block.photos");
  } else {
    for (const flag of [
      "block_public_acls",
      "block_public_policy",
      "ignore_public_acls",
      "restrict_public_buckets",
    ]) {
      if (!new RegExp(`\\b${flag}\\s*=\\s*true\\b`).test(publicAccessBlock.body)) {
        violations.push(`公网访问阻断 ${flag} 没有置 true`);
      }
    }
  }

  const ownership = resourceBlocks(tf, "aws_s3_bucket_ownership_controls").find(
    (b) => b.name === "photos",
  );
  if (ownership === undefined) {
    violations.push("没有 aws_s3_bucket_ownership_controls.photos");
  } else if (
    !/object_ownership\s*=\s*"BucketOwnerEnforced"/.test(ownership.body)
  ) {
    violations.push("object_ownership 不是 BucketOwnerEnforced");
  }

  const sse = resourceBlocks(
    tf,
    "aws_s3_bucket_server_side_encryption_configuration",
  ).find((b) => b.name === "photos");
  if (sse === undefined) {
    violations.push("没有照片桶的默认服务端加密配置");
  } else if (!/sse_algorithm\s*=\s*"AES256"/.test(sse.body)) {
    violations.push('默认服务端加密不是 "AES256"');
  }

  const versioning = resourceBlocks(tf, "aws_s3_bucket_versioning").find(
    (b) => b.name === "photos",
  );
  if (versioning === undefined) {
    violations.push("没有 aws_s3_bucket_versioning.photos");
  } else if (
    !/status\s*=\s*var\.photo_bucket_versioning\s*\?\s*"Enabled"\s*:\s*"Suspended"/.test(
      versioning.body,
    )
  ) {
    violations.push("版本化状态没有由 var.photo_bucket_versioning 开关");
  }
  return violations;
}

/**
 * 桶策略必须按 aws:SecureTransport = "false" 一律 Deny s3:*，覆盖桶
 * 本身与全部对象。
 */
export function photoBucketPolicyViolations(tf: string): string[] {
  const block = resourceBlocks(tf, "aws_s3_bucket_policy").find(
    (b) => b.name === "photos",
  );
  if (block === undefined) return ["没有 aws_s3_bucket_policy.photos"];
  const body = block.body;
  const violations: string[] = [];
  if (!/Effect\s*=\s*"Deny"/.test(body)) {
    violations.push('桶策略没有 Effect = "Deny" 的语句');
  }
  if (!/"aws:SecureTransport"\s*=\s*"false"/.test(body)) {
    violations.push('桶策略没有按 aws:SecureTransport = "false" 拒绝明文访问');
  }
  if (!/Action\s*=\s*"s3:\*"/.test(body)) {
    violations.push('桶策略 Deny 的 Action 不是 "s3:*"');
  }
  if (!/\$\{aws_s3_bucket\.photos\.arn\}\/\*/.test(body)) {
    violations.push("桶策略 Resource 没有覆盖桶对象的 /*");
  }
  if (!/Resource\s*=\s*\[[^\]]*aws_s3_bucket\.photos\.arn/.test(body)) {
    violations.push("桶策略 Resource 没有覆盖桶本身");
  }
  return violations;
}

/**
 * 照片 IAM 用户的策略最小授权：Action 恰好 GetObject + PutObject 两项，
 * Resource 只有本桶对象；不给桶级操作、不给删除。
 */
export function photoIamUserPolicyViolations(tf: string): string[] {
  const violations: string[] = [];
  if (resourceBlocks(tf, "aws_iam_user").find((b) => b.name === "photos") === undefined) {
    violations.push("没有 aws_iam_user.photos");
  }
  const policy = resourceBlocks(tf, "aws_iam_user_policy").find(
    (b) => b.name === "photos_rw",
  );
  if (policy === undefined) {
    violations.push("没有 aws_iam_user_policy.photos_rw");
    return violations;
  }
  const actionList = policy.body.match(/Action\s*=\s*\[([^\]]*)\]/);
  if (actionList === null) {
    violations.push("照片用户策略的 Action 不是列表");
  } else {
    const items = actionList[1]
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (
      items.length !== 2 ||
      !items.includes('"s3:GetObject"') ||
      !items.includes('"s3:PutObject"')
    ) {
      violations.push(
        `照片用户策略的 Action 不是恰好 "s3:GetObject"、"s3:PutObject" 两项（${items.join("、")}）`,
      );
    }
  }
  const resource = policy.body.match(/Resource\s*=\s*"([^"]*)"/);
  if (resource === null || resource[1] !== "${aws_s3_bucket.photos.arn}/*") {
    violations.push("照片用户策略的 Resource 不是只有本桶对象的 /*");
  }
  // 只认一条 Allow 语句：上面只解析第一个 Action / Resource，多一条语句
  // （例如 Action = "s3:*"、Resource = "*"）就绕过了。
  for (const key of ["Effect", "Action", "Resource"]) {
    const count = [...policy.body.matchAll(new RegExp(`\\b${key}\\s*=`, "g"))]
      .length;
    if (count !== 1) {
      violations.push(`照片用户策略的 ${key} 出现 ${count} 次，只许一条语句`);
    }
  }
  if (!/\bEffect\s*=\s*"Allow"/.test(policy.body)) {
    violations.push('照片用户策略的 Effect 不是 "Allow"');
  }
  // 照片用户身上不许再挂别的策略（另一个内联策略或托管策略挂载）。
  const otherInline = resourceBlocks(tf, "aws_iam_user_policy").filter(
    (b) => b.name !== "photos_rw" && /aws_iam_user\.photos\b/.test(b.body),
  );
  const attachments = resourceBlocks(tf, "aws_iam_user_policy_attachment")
    .concat(resourceBlocks(tf, "aws_iam_policy_attachment"))
    .filter((b) => /aws_iam_user\.photos\b/.test(b.body));
  if (otherInline.length + attachments.length > 0) {
    violations.push("照片用户身上挂了 photos_rw 之外的策略");
  }
  return violations;
}

/**
 * versions.tf 的 required_version 必须 >= 1.10：S3 原生锁
 * （backend 的 use_lockfile）1.10 起才有，两处要一致。
 */
export function requiredVersionViolations(tf: string): string[] {
  const match = tf.match(/required_version\s*=\s*"([^"]+)"/);
  if (match === null) return ["没有 required_version"];
  if (!/>=\s*1\.10/.test(match[1])) {
    return [
      `required_version 是 ${match[1]}，state 的 S3 原生锁（use_lockfile）需要 >= 1.10`,
    ];
  }
  return [];
}

// README 必须有的节（验收 3），按 ^## 标题行整行比对。
const REQUIRED_README_SECTIONS = [
  "需要人准备",
  "远端 state 初始化",
  "首次 apply 顺序",
  "预估月成本",
  "区域",
  "本地检查（不需要 AWS 凭证）",
];

export function readmeSectionViolations(readme: string): string[] {
  const headings = [...readme.matchAll(/^## (.+)$/gm)].map(
    (match) => match[1].trim(),
  );
  return REQUIRED_README_SECTIONS.filter(
    (section) => !headings.includes(section),
  ).map((section) => `README 缺少「${section}」一节`);
}

// 首次部署的关键步骤必须在 README 里写出来：S3 原生锁、ACM 两步 apply、
// 提交版本锁、两个服务各一次强制重新部署、DATABASE_URL 的 TLS 现状
//（接法等 #1716）、手工补跑迁移的 run-task 完整命令（#1863）、建第一个
// 运营账号的 ECS Exec 完整命令（#1754，方案 B），以及「写 secret」先于
// 「触发部署工作流」的顺序。
export function readmeContentViolations(readme: string): string[] {
  const violations: string[] = [];
  const requiredStrings = [
    "use_lockfile=true",
    "-target=aws_acm_certificate.app",
    ".terraform.lock.hcl",
    "--service <web_service_name>",
    "--service <scheduler_service_name>",
    "--force-new-deployment",
    "#1716",
  ];
  for (const needle of requiredStrings) {
    if (!readme.includes(needle)) {
      violations.push(`README 缺少关键内容「${needle}」`);
    }
  }
  // 先写 secret 再触发部署工作流：secret 没写好就触发，那次运行必然在
  // 迁移步骤失败（#1858 验收发现）。
  const secretStepAt = readme.indexOf("**写 secret**");
  const deployWorkflowStepAt = readme.indexOf("**触发部署工作流");
  if (secretStepAt === -1 || deployWorkflowStepAt === -1) {
    violations.push("README 缺少「写 secret」或「触发部署工作流」步骤");
  } else if (secretStepAt > deployWorkflowStepAt) {
    violations.push(
      "README 的「写 secret」步骤要排在「触发部署工作流」之前：先有 secret 再触发部署",
    );
  }
  // 第 7 步强制重新部署用的是服务当前指向的任务定义；两个服务对
  // task_definition 设了 ignore_changes，工作流没更新过服务时它还停在
  // Terraform 首次建的版本上，必须写明这一点（#1863）。README 别处
  // （DATABASE_URL 一节）也有 --force-new-deployment，所以只看第 7 步到
  // 第 8 步之间的文本。
  const forceStep = readmeStepText(
    readme,
    "**强制重新部署两个服务**",
    "**手工补跑迁移**",
  );
  if (
    !forceStep.includes("ignore_changes") ||
    !forceStep.includes("--force-new-deployment")
  ) {
    violations.push(
      "README 第 7 步强制重新部署要写明服务对 task_definition 的 ignore_changes 与适用条件",
    );
  }
  // 第 8 步手工补跑迁移：完整 run-task 命令的关键片段要写在第 8 步里（第 3
  // 步的输出清单也有子网、安全组的名字，所以不能全文搜），任务定义要用工作
  // 流日志里的完整 ARN，不能只写 family 名（terraform apply 会注册更新版本）。
  const migrateStep = readmeStepText(
    readme,
    "**手工补跑迁移**",
    "**域名指向**",
  );
  for (const needle of [
    "--launch-type FARGATE",
    "assignPublicIp=DISABLED",
    "migrate-cli.js",
    "private_subnet_ids",
    "ecs_security_group_id",
    "oneoff 新版本",
  ]) {
    if (!migrateStep.includes(needle)) {
      violations.push(`README 第 8 步手工补跑迁移缺少「${needle}」`);
    }
  }
  // 第 8 步建第一个运营账号：ECS Exec 方式（#1754，方案 B）的完整命令也要
  // 写在第 8 步里，与 runbook「在 ECS 上执行（方案 B）」一致。
  for (const needle of [
    "--enable-execute-command",
    "execute-command",
    "--interactive",
    "stop-task",
    "operator-create-cli.js",
  ]) {
    if (!migrateStep.includes(needle)) {
      violations.push(`README 第 8 步建运营账号缺少「${needle}」`);
    }
  }
  return violations;
}

// 取 README 里从 startMarker 到 endMarker 之间的文本；找不到起点返回空串，
// 找不到终点取到文末。
function readmeStepText(
  readme: string,
  startMarker: string,
  endMarker: string,
): string {
  const start = readme.indexOf(startMarker);
  if (start === -1) return "";
  const end = readme.indexOf(endMarker, start);
  return readme.slice(start, end === -1 ? undefined : end);
}

function readInfraReadme(): string {
  return readFileSync(
    fileURLToPath(new URL("../infra/README.md", import.meta.url)),
    "utf8",
  );
}

describe("infra/ 约定：数据层（3c：RDS / S3 / README）", () => {
  // 先防空跑：块数与名字对上，下面的否定断言才不是空过。
  it("解析出的 RDS 与照片桶资源各恰好 1 个（防空跑）", () => {
    const tf = readTfSources();
    expect(
      resourceBlocks(tf, "aws_db_instance").map((block) => block.name),
    ).toEqual(["main"]);
    expect(
      resourceBlocks(tf, "aws_db_subnet_group").map((block) => block.name),
    ).toEqual(["main"]);
    expect(
      resourceBlocks(tf, "aws_s3_bucket").map((block) => block.name),
    ).toEqual(["photos"]);
  });

  it("RDS：加密、删除保护、私有、备份与 Multi-AZ 来自变量、删实例保留自动备份、托管主密码、只挂 RDS 安全组", () => {
    const tf = readTfSources();
    expect(rdsInstanceViolations(tf)).toEqual([]);
    expect(dbSubnetGroupViolations(tf)).toEqual([]);
    expect(dbBackupRetentionValidationViolations(tf)).toEqual([]);
    expect(dbMasterRotationViolations(tf)).toEqual([]);
    expect(dbEndpointOutputViolations(tf)).toEqual([]);
  });

  it("照片桶：公网访问四项全堵、BucketOwnerEnforced、默认加密、版本化由变量开关、策略拒绝非 TLS", () => {
    const tf = readTfSources();
    expect(photoBucketViolations(tf)).toEqual([]);
    expect(photoBucketPolicyViolations(tf)).toEqual([]);
    expect(photoIamUserPolicyViolations(tf)).toEqual([]);
  });

  it("不建 access key 资源（照片与短信用户的 key 都由人在控制台生成）", () => {
    expect(forbiddenResources(readTfSources())).toEqual([]);
  });

  it("required_version >= 1.10（state 的 S3 原生锁）", () => {
    expect(requiredVersionViolations(readTfSources())).toEqual([]);
  });

  it("README 的节与关键部署步骤都在", () => {
    const readme = readInfraReadme();
    expect(readmeSectionViolations(readme)).toEqual([]);
    expect(readmeContentViolations(readme)).toEqual([]);
  });
});

describe("3c 约定坏样例（去掉对应检查就要变红）", () => {
  const RDS_SAFE = [
    'resource "aws_db_instance" "main" {',
    '  identifier     = "labors-production-db"',
    '  engine         = "postgres"',
    "  storage_encrypted       = true",
    "  deletion_protection     = true",
    "  publicly_accessible     = false",
    "  multi_az                = var.db_multi_az",
    "  backup_retention_period = var.db_backup_retention_days",
    "  delete_automated_backups = false",
    "  manage_master_user_password = true",
    "  db_subnet_group_name        = aws_db_subnet_group.main.name",
    "  vpc_security_group_ids      = [aws_security_group.rds.id]",
    "}",
  ].join("\n");

  const ROTATION_OFF = [
    'resource "aws_secretsmanager_secret_rotation" "db_master" {',
    "  secret_id        = aws_db_instance.main.master_user_secret[0].secret_arn",
    "  rotation_enabled = false",
    "}",
  ].join("\n");

  const ENDPOINT_OUTPUT = [
    'output "db_endpoint" {',
    '  description = "主机名"',
    "  value       = aws_db_instance.main.address",
    "}",
  ].join("\n");

  it.each([
    [
      "实例没引用子网组（会落进默认 VPC）",
      RDS_SAFE.replace(
        "  db_subnet_group_name        = aws_db_subnet_group.main.name\n",
        "",
      ),
      rdsInstanceViolations,
      "db_subnet_group_name",
    ],
    [
      "托管主密码的自动轮换没关（rotation_enabled = true）",
      ROTATION_OFF.replace(
        "rotation_enabled = false",
        "rotation_enabled = true",
      ),
      dbMasterRotationViolations,
      "自动轮换",
    ],
    ["没有关轮换的资源", RDS_SAFE, dbMasterRotationViolations, "自动轮换"],
    [
      "轮换资源指向别的 secret",
      ROTATION_OFF.replace(
        "aws_db_instance.main.master_user_secret[0].secret_arn",
        "aws_secretsmanager_secret.app.arn",
      ),
      dbMasterRotationViolations,
      "自动轮换",
    ],
    [
      "db_endpoint 输出用了带端口的 endpoint",
      ENDPOINT_OUTPUT.replace(".address", ".endpoint"),
      dbEndpointOutputViolations,
      "address",
    ],
    [
      "关掉删除保护",
      RDS_SAFE.replace("deletion_protection     = true", "deletion_protection     = false"),
      rdsInstanceViolations,
      "deletion_protection",
    ],
    [
      "开放公网访问",
      RDS_SAFE.replace("publicly_accessible     = false", "publicly_accessible     = true"),
      rdsInstanceViolations,
      "publicly_accessible",
    ],
    [
      "安全组挂成 ECS 的",
      RDS_SAFE.replace(
        "aws_security_group.rds.id",
        "aws_security_group.ecs.id",
      ),
      rdsInstanceViolations,
      "vpc_security_group_ids",
    ],
    [
      "主密码写进代码（会进 state）",
      RDS_SAFE.replace(
        "manage_master_user_password = true",
        'password = "replace-me"',
      ),
      rdsInstanceViolations,
      "password",
    ],
    [
      "备份保留的 validation 放宽到 0",
      [
        'variable "db_backup_retention_days" {',
        "  type    = number",
        "  default = 14",
        "",
        "  validation {",
        "    condition     = var.db_backup_retention_days >= 0",
        '    error_message = "放宽了"',
        "  }",
        "}",
      ].join("\n"),
      dbBackupRetentionValidationViolations,
      ">= 14",
    ],
    [
      "备份保留的 validation 放宽到 7（窗口不够两周）",
      [
        'variable "db_backup_retention_days" {',
        "  type    = number",
        "  default = 14",
        "",
        "  validation {",
        "    condition     = var.db_backup_retention_days >= 7",
        '    error_message = "放宽了"',
        "  }",
        "}",
      ].join("\n"),
      dbBackupRetentionValidationViolations,
      ">= 14",
    ],
    [
      "备份保留的默认值低于 14",
      [
        'variable "db_backup_retention_days" {',
        "  type    = number",
        "  default = 7",
        "",
        "  validation {",
        "    condition     = var.db_backup_retention_days >= 14",
        '    error_message = "validation 没放宽"',
        "  }",
        "}",
      ].join("\n"),
      dbBackupRetentionValidationViolations,
      "默认值小于 14",
    ],
    [
      "实例被删时连带删除自动备份",
      RDS_SAFE.replace("  delete_automated_backups = false\n", ""),
      rdsInstanceViolations,
      "delete_automated_backups",
    ],
    [
      "db 子网组用了公有子网",
      [
        'resource "aws_db_subnet_group" "main" {',
        "  subnet_ids = aws_subnet.public[*].id",
        "}",
      ].join("\n"),
      dbSubnetGroupViolations,
      "aws_subnet.private",
    ],
    [
      "公网访问阻断缺 block_public_acls",
      [
        'resource "aws_s3_bucket" "photos" {',
        "  bucket = var.photo_bucket_name",
        "}",
        "",
        'resource "aws_s3_bucket_public_access_block" "photos" {',
        "  bucket                  = aws_s3_bucket.photos.id",
        "  block_public_policy     = true",
        "  ignore_public_acls      = true",
        "  restrict_public_buckets = true",
        "}",
      ].join("\n"),
      photoBucketViolations,
      "block_public_acls",
    ],
    [
      "版本化写死 Enabled（不受变量开关）",
      [
        'resource "aws_s3_bucket" "photos" {',
        "  bucket = var.photo_bucket_name",
        "}",
        "",
        'resource "aws_s3_bucket_versioning" "photos" {',
        "  bucket = aws_s3_bucket.photos.id",
        "",
        "  versioning_configuration {",
        '    status = "Enabled"',
        "  }",
        "}",
      ].join("\n"),
      photoBucketViolations,
      "photo_bucket_versioning",
    ],
    [
      "照片用户策略多了 s3:DeleteObject",
      [
        'resource "aws_iam_user_policy" "photos_rw" {',
        '  name = "photos-read-write"',
        "  user = aws_iam_user.photos.name",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]',
        '        Resource = "${aws_s3_bucket.photos.arn}/*"',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      photoIamUserPolicyViolations,
      "Action",
    ],
    [
      "照片用户策略多一条 s3:* 语句",
      [
        'resource "aws_iam_user_policy" "photos_rw" {',
        '  name = "photos-read-write"',
        "  user = aws_iam_user.photos.name",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["s3:GetObject", "s3:PutObject"]',
        '        Resource = "${aws_s3_bucket.photos.arn}/*"',
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "s3:*"',
        '        Resource = "*"',
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      photoIamUserPolicyViolations,
      "只许一条语句",
    ],
    [
      "照片用户另挂托管策略",
      [
        'resource "aws_iam_user_policy" "photos_rw" {',
        '  name = "photos-read-write"',
        "  user = aws_iam_user.photos.name",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["s3:GetObject", "s3:PutObject"]',
        '        Resource = "${aws_s3_bucket.photos.arn}/*"',
        "      },",
        "    ]",
        "  })",
        "}",
        "",
        'resource "aws_iam_user_policy_attachment" "photos_admin" {',
        "  user       = aws_iam_user.photos.name",
        '  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"',
        "}",
      ].join("\n"),
      photoIamUserPolicyViolations,
      "photos_rw 之外的策略",
    ],
    [
      "照片用户策略的 Resource 放宽到全部资源",
      [
        'resource "aws_iam_user_policy" "photos_rw" {',
        '  name = "photos-read-write"',
        "  user = aws_iam_user.photos.name",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = ["s3:GetObject", "s3:PutObject"]',
        '        Resource = "*"',
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      photoIamUserPolicyViolations,
      "Resource",
    ],
    [
      "桶策略少了拒绝明文访问的语句",
      [
        'resource "aws_s3_bucket_policy" "photos" {',
        "  bucket = aws_s3_bucket.photos.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Sid       = "AllowAppOnly"',
        '        Effect    = "Allow"',
        '        Principal = { AWS = "arn:aws:iam::123456789012:user/photos" }',
        '        Action    = "s3:*"',
        "        Resource  = [aws_s3_bucket.photos.arn, \"${aws_s3_bucket.photos.arn}/*\"]",
        "      }",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      photoBucketPolicyViolations,
      "SecureTransport",
    ],
    [
      "required_version 退回 1.6（S3 原生锁要 1.10）",
      'terraform {\n  required_version = ">= 1.6"\n}',
      requiredVersionViolations,
      "1.10",
    ],
    [
      "建了 access key 资源",
      'resource "aws_iam_access_key" "photos" {\n  user = aws_iam_user.photos.name\n}',
      forbiddenResources,
      "aws_iam_access_key",
    ],
  ])("抓到 %s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
  });

  it("README 缺节或缺关键步骤要变红", () => {
    const head = [
      "前言",
      "## 需要人准备",
      "## 远端 state 初始化",
      "## 首次 apply 顺序",
      "### DATABASE_URL 与 TLS（见 #1716）",
      "## 预估月成本",
      "## 区域",
      "## 本地检查（不需要 AWS 凭证）",
      "use_lockfile=true 与 -target=aws_acm_certificate.app、提交 .terraform.lock.hcl",
    ];
    const steps = [
      "3. **全量 apply**：记下 ecr_repository_url、private_subnet_ids、ecs_security_group_id 输出。",
      "5. **写 secret**：写进 app_secret_arn 指向的 secret。",
      "6. **触发部署工作流（推镜像、迁移、滚动更新）**：手动触发。",
      "7. **强制重新部署两个服务**：两个服务对 task_definition 设了 ignore_changes。--service <web_service_name> --force-new-deployment",
      "--service <scheduler_service_name> --force-new-deployment",
      "8. **手工补跑迁移**：任务定义用工作流日志里 oneoff 新版本的 ARN，aws ecs run-task --launch-type FARGATE，subnets=[<private_subnet_ids>],securityGroups=[<ecs_security_group_id>],assignPublicIp=DISABLED，command 跑 node build/scheduler/migrate-cli.js。建第一个运营账号：aws ecs run-task --enable-execute-command 起只 sleep 的任务，aws ecs execute-command --container oneoff --interactive --command \"sh\" 进容器手动输入 node build/scheduler/operator-create-cli.js，跑完 aws ecs stop-task。",
      "9. **域名指向**：CNAME 到 alb_dns_name。",
    ];
    const full = [...head, ...steps].join("\n");
    expect(readmeSectionViolations(full)).toEqual([]);
    expect(readmeContentViolations(full)).toEqual([]);
    expect(readmeSectionViolations(full.replace("## 区域", "## 保留区域"))).not.toEqual([]);
    expect(
      readmeContentViolations(
        full
          .replace("web_service_name> --force-new-deployment", "web_service_name> 重新部署")
          .replace("scheduler_service_name> --force-new-deployment", "scheduler_service_name> 重新部署"),
      ),
    ).not.toEqual([]);
    // 手工补跑迁移命令的每个关键片段从第 8 步删掉都要变红（第 3 步还留着
    // 子网、安全组的名字，也要变红）。
    const migrateLine = steps[5];
    for (const needle of [
      "--launch-type FARGATE",
      "assignPublicIp=DISABLED",
      "migrate-cli.js",
      "private_subnet_ids",
      "ecs_security_group_id",
      "oneoff 新版本",
    ]) {
      const broken = full.replace(
        migrateLine,
        migrateLine.replace(needle, "已删"),
      );
      expect(broken).toContain(steps[0]);
      expect(readmeContentViolations(broken).join("；")).toContain(
        `第 8 步手工补跑迁移缺少「${needle}」`,
      );
    }
    // 建运营账号（ECS Exec，#1754）的关键片段从第 8 步删掉也要变红
    // （replaceAll：--enable-execute-command 含 execute-command 子串，
    // 只换首个会留下另一处而漏报）。
    const operatorLine = steps[5];
    for (const needle of [
      "--enable-execute-command",
      "execute-command",
      "--interactive",
      "stop-task",
      "operator-create-cli.js",
    ]) {
      const broken = full.replace(operatorLine, operatorLine.replaceAll(needle, "已删"));
      expect(readmeContentViolations(broken).join("；")).toContain(
        `第 8 步建运营账号缺少「${needle}」`,
      );
    }
    // 第 7 步删掉 ignore_changes 说明、恢复成无条件强制重新部署要变红。
    expect(
      readmeContentViolations(
        full.replace("两个服务对 task_definition 设了 ignore_changes。", ""),
      ).join("；"),
    ).toContain(
      "README 第 7 步强制重新部署要写明服务对 task_definition 的 ignore_changes",
    );
    // 把触发部署工作流挪回写 secret 之前要变红。
    const swapped = [...head, steps[0], steps[2], steps[1], ...steps.slice(3)].join("\n");
    expect(readmeContentViolations(swapped).join("；")).toContain("写 secret");
  });

  it("干净文本不误报：完整的 3c 资源与注释里提到的资源名", () => {
    expect(dbMasterRotationViolations(ROTATION_OFF)).toEqual([]);
    expect(dbEndpointOutputViolations(ENDPOINT_OUTPUT)).toEqual([]);
    const clean = [
      RDS_SAFE,
      "",
      'resource "aws_db_subnet_group" "main" {',
      "  subnet_ids = aws_subnet.private[*].id",
      "}",
      "",
      "# 主密码由 RDS 托管，不建 aws_secretsmanager_secret 与 aws_iam_access_key；",
      "# 不建自定义参数组，默认参数组开着 rds.force_ssl。",
      "",
      'resource "aws_s3_bucket" "photos" {',
      "  bucket = var.photo_bucket_name",
      "}",
      "",
      'resource "aws_s3_bucket_public_access_block" "photos" {',
      "  bucket                  = aws_s3_bucket.photos.id",
      "  block_public_acls       = true",
      "  block_public_policy     = true",
      "  ignore_public_acls      = true",
      "  restrict_public_buckets = true",
      "}",
      "",
      'resource "aws_s3_bucket_versioning" "photos" {',
      "  bucket = aws_s3_bucket.photos.id",
      "",
      "  versioning_configuration {",
      '    status = var.photo_bucket_versioning ? "Enabled" : "Suspended"',
      "  }",
      "}",
      "",
      'resource "aws_s3_bucket_ownership_controls" "photos" {',
      "  bucket = aws_s3_bucket.photos.id",
      "",
      "  rule {",
      '    object_ownership = "BucketOwnerEnforced"',
      "  }",
      "}",
      "",
      'resource "aws_s3_bucket_server_side_encryption_configuration" "photos" {',
      "  bucket = aws_s3_bucket.photos.id",
      "",
      "  rule {",
      "    apply_server_side_encryption_by_default {",
      '      sse_algorithm = "AES256"',
      "    }",
      "  }",
      "}",
      "",
      'resource "aws_s3_bucket_policy" "photos" {',
      "  bucket = aws_s3_bucket.photos.id",
      "",
      "  policy = jsonencode({",
      '    Version = "2012-10-17"',
      "    Statement = [",
      "      {",
      '        Sid       = "DenyInsecureTransport"',
      '        Effect    = "Deny"',
      '        Principal = "*"',
      '        Action    = "s3:*"',
      '        Resource  = [aws_s3_bucket.photos.arn, "${aws_s3_bucket.photos.arn}/*"]',
      "        Condition = {",
      '          Bool = { "aws:SecureTransport" = "false" }',
      "        }",
      "      }",
      "    ]",
      "  })",
      "}",
      "",
      'resource "aws_iam_user" "photos" {',
      '  name = "labors-production-photos"',
      "}",
      "",
      'resource "aws_iam_user_policy" "photos_rw" {',
      '  name = "photos-read-write"',
      "  user = aws_iam_user.photos.name",
      "",
      "  policy = jsonencode({",
      '    Version = "2012-10-17"',
      "    Statement = [",
      "      {",
      '        Effect   = "Allow"',
      '        Action   = ["s3:GetObject", "s3:PutObject"]',
      '        Resource = "${aws_s3_bucket.photos.arn}/*"',
      "      }",
      "    ]",
      "  })",
      "}",
    ].join("\n");
    expect(rdsInstanceViolations(clean)).toEqual([]);
    expect(dbSubnetGroupViolations(clean)).toEqual([]);
    expect(photoBucketViolations(clean)).toEqual([]);
    expect(photoBucketPolicyViolations(clean)).toEqual([]);
    expect(photoIamUserPolicyViolations(clean)).toEqual([]);
    expect(forbiddenResources(clean)).toEqual([]);
  });
});

// ── 5a：运维告警（ops-alert）约定（#1739）────────────────────────────
// 代码里每个 opsAlert("<key>") 都要有告警：key 清单在 monitoring.tf 的
// locals.ops_alert_keys，约定测试守住「代码 ↔ terraform ↔ runbook」
// 三方一致——新加告警 key 漏改任何一处，这里变红。

const appUrl = new URL("../app/", import.meta.url);
const appPath = fileURLToPath(appUrl);
const scriptsUrl = new URL("../scripts/", import.meta.url);
const scriptsPath = fileURLToPath(scriptsUrl);

// 调用点只在生产源码里扫：*.test.* / *.spec.* 是测试自己造的 key，不算。
function listOpsAlertSourceFiles(): string[] {
  return [appUrl, scriptsUrl].flatMap((root) =>
    readdirSync(root, { encoding: "utf8", recursive: true })
      .filter((entry) => /\.(ts|tsx)$/.test(entry))
      .filter((entry) => !/\.(test|spec)\.(ts|tsx)$/.test(entry))
      .map((entry) => fileURLToPath(new URL(entry, root))),
  );
}

let codeSourcesCache: string | undefined;
function readCodeSources(): string {
  if (codeSourcesCache === undefined) {
    codeSourcesCache = listOpsAlertSourceFiles()
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
  }
  return codeSourcesCache;
}

const OPS_ALERT_CALL = /\bopsAlert\(\s*"((?:[^"\\]|\\.)*)"/g;

/** 代码里 opsAlert("<key>") 用到的 key，去重排序（first arg 只认字面量）。 */
export function opsAlertKeysInCode(sources: string): string[] {
  const keys = new Set<string>();
  for (const match of sources.matchAll(OPS_ALERT_CALL)) {
    keys.add(match[1]);
  }
  return [...keys].sort();
}

/** locals.ops_alert_keys 清单（缩进 2 格的多行列表，同 app_environment）。 */
export function opsAlertKeysInTf(tf: string): string[] {
  const keys: string[] = [];
  for (const match of tf.matchAll(LOCAL_LIST_BLOCK)) {
    if (match[1] !== "ops_alert_keys") continue;
    for (const literal of match[2].matchAll(QUOTED_STRING)) {
      keys.push(literal[1]);
    }
  }
  return keys;
}

/**
 * 代码里有、terraform 清单里没有的 key：metric filter 与告警都不会建，
 * 日志打了没人看。
 */
export function missingOpsAlertKeys(
  codeKeys: string[],
  tfKeys: string[],
): string[] {
  const declared = new Set(tfKeys);
  return codeKeys.filter((key) => !declared.has(key));
}

/**
 * 互为前缀的 key 对：metric filter 的带引号 pattern 是子串匹配，短 key
 * 会把长 key 的日志也算进自己的指标，告警数虚高。
 */
export function prefixOpsAlertKeys(tfKeys: string[]): string[] {
  const violations: string[] = [];
  for (const key of tfKeys) {
    for (const other of tfKeys) {
      if (key !== other && other.startsWith(key)) {
        violations.push(`${key} 是 ${other} 的前缀`);
      }
    }
  }
  return violations.sort();
}

/** 一级小节的内容：从 heading 行起，到下一个一级标题止（### 不算）。 */
function markdownSection(text: string, heading: string): string {
  const start = text.indexOf(heading);
  if (start === -1) return "";
  const rest = start + heading.length;
  const next = text.slice(rest).search(/^## /m);
  return next === -1 ? text.slice(rest) : text.slice(rest, rest + next);
}

describe("infra/ 约定：ops-alert 告警（5a：代码的每个 key 都有告警与 runbook 小节）", () => {
  it("代码里的 opsAlert key 与 terraform 清单都扫到了（防空跑）", () => {
    expect(
      opsAlertKeysInCode(readCodeSources()).length,
    ).toBeGreaterThanOrEqual(12);
    expect(opsAlertKeysInTf(readTfSources()).length).toBeGreaterThanOrEqual(12);
  });

  it("代码里每个 opsAlert key 都在 terraform 的 ops_alert_keys 清单里（删掉清单里任一个就变红）", () => {
    expect(
      missingOpsAlertKeys(
        opsAlertKeysInCode(readCodeSources()),
        opsAlertKeysInTf(readTfSources()),
      ),
    ).toEqual([]);
  });

  it("ops_alert_keys 清单里没有互为前缀的 key", () => {
    expect(prefixOpsAlertKeys(opsAlertKeysInTf(readTfSources()))).toEqual([]);
  });

  it("monitoring.tf：filter 按 key × 日志组 for_each、pattern 带引号，告警按 key for_each 发 SNS", () => {
    const tf = readFileSync(new URL("monitoring.tf", infraUrl), "utf8");
    const keys = opsAlertKeysInTf(readTfSources());
    expect(keys.length).toBeGreaterThan(0);

    // 两个日志组都要挂 filter（oneoff 任务也写 scheduler 组）。
    expect(tf).toContain("aws_cloudwatch_log_group.web.name");
    expect(tf).toContain("aws_cloudwatch_log_group.scheduler.name");

    const filters = resourceBlocks(tf, "aws_cloudwatch_log_metric_filter");
    expect(filters).toHaveLength(1);
    const filter = filters[0];
    // filter 按 key × 日志组的 map for_each；map 从 ops_alert_keys 构造，
    // key 集合变化时 filter 跟着变。
    expect(filter.body).toContain("for_each = local.ops_alert_filters");
    expect(tf).toMatch(/ops_alert_filters\s*=[\s\S]{0,400}?ops_alert_keys/);
    // pattern 是带引号的词组：方括号不放进引号会被当成字段语法，末尾
    // 不加空格（无字段的 key 整行到 key 就结束）。
    expect(filter.body).toContain('\\"[ops-alert]');
    expect(filter.body).toMatch(/metric_transformation\s*\{/);
    expect(filter.body).toMatch(/namespace\s*=\s*"\$\{var\.project\}\/\$\{var\.environment\}\/ops-alert"/);
    expect(filter.body).toMatch(/value\s*=\s*"1"/);
    expect(filter.body).not.toMatch(/default_value\s*=/);

    const alarms = resourceBlocks(tf, "aws_cloudwatch_metric_alarm");
    expect(alarms).toHaveLength(1);
    const alarm = alarms[0];
    expect(alarm.body).toContain("ops_alert_keys");
    expect(alarm.body).toContain("lookup(local.ops_alert_thresholds, each.key, 1)");
    expect(tf).toMatch(/ops_alert_thresholds\s*=\s*\{[^}]*"stripe-webhook-signature-invalid"\s*=\s*10/);
    expect(alarm.body).toMatch(/statistic\s*=\s*"Sum"/);
    expect(alarm.body).toMatch(/period\s*=\s*300/);
    // 「连续 2 次」只能按 key 覆盖评估次数（#1741）：rate 调度有抖动，
    // 一个窗口里可能落 0 次或 2 次检查，不能改成 period 600、阈值 2。
    // 其余 key 默认 1（lookup 的兜底值），datapoints_to_alarm 同源取值，
    // 覆盖的 key 两个窗口都要违规才告警。
    expect(alarm.body).toMatch(
      /evaluation_periods\s*=\s*lookup\(local\.ops_alert_evaluation_periods, each\.key, 1\)/,
    );
    expect(alarm.body).toMatch(
      /datapoints_to_alarm\s*=\s*lookup\(local\.ops_alert_evaluation_periods, each\.key, 1\)/,
    );
    expect(tf).toMatch(
      /ops_alert_evaluation_periods\s*=\s*\{[^}]*"scheduler-unhealthy"\s*=\s*2/,
    );
    expect(alarm.body).toMatch(/comparison_operator\s*=\s*"GreaterThanOrEqualToThreshold"/);
    expect(alarm.body).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);
    expect(alarm.body).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
    expect(alarm.body).toMatch(/ok_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);

    const topics = resourceBlocks(tf, "aws_sns_topic");
    expect(topics.map((block) => block.name)).toEqual(["alerts"]);
    const subscriptions = resourceBlocks(tf, "aws_sns_topic_subscription");
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].body).toMatch(/protocol\s*=\s*"email"/);
    expect(subscriptions[0].body).toMatch(/endpoint\s*=\s*var\.alert_email/);
    expect(readTfSources()).toMatch(/alert_email/);
  });

  it("runbook「运维告警（ops-alert）」一节：每个 key 都有小节，写明订阅要点确认邮件", () => {
    const runbook = readFileSync(new URL("runbook.md", docsUrl), "utf8");
    const section = markdownSection(runbook, "## 运维告警（ops-alert）");
    expect(section).not.toBe("");
    expect(section).toContain("确认邮件");
    for (const key of opsAlertKeysInTf(readTfSources())) {
      expect(section).toContain(`### 告警 \`[ops-alert] ${key}\``);
    }
  });
});

describe("infra/ 约定：ALB 告警（5b：5xx 比例与目标健康检查）", () => {
  function readAlbTf(): string {
    return readFileSync(new URL("monitoring-alb.tf", infraUrl), "utf8");
  }

  it("monitoring-alb.tf：三条告警都在、名字前缀统一、触发与恢复都发 SNS（删掉任一条就变红）", () => {
    const alarms = resourceBlocks(readAlbTf(), "aws_cloudwatch_metric_alarm");
    expect(alarms.map((alarm) => alarm.name)).toEqual([
      "alb_5xx_ratio",
      "alb_unhealthy_hosts",
      "alb_no_healthy_hosts",
    ]);
    for (const alarm of alarms) {
      expect(alarm.body).toMatch(/alarm_name\s*=\s*"\$\{var\.project\}-\$\{var\.environment\}-alb-/);
      expect(alarm.body).toMatch(/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
      expect(alarm.body).toMatch(/ok_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/);
    }
  });

  it("5xx 比例告警：metric_query 合成 (ELB+target)/RequestCount，FILL 补缺数据、IF 防除零，阈值走变量", () => {
    const body = resourceBlocks(readAlbTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "alb_5xx_ratio",
    )!.body;

    // 三个原始指标都是 ALB 命名空间下、按 ALB 维度的 Sum，5 分钟一轮。
    for (const metricName of ["HTTPCode_ELB_5XX_Count", "HTTPCode_Target_5XX_Count", "RequestCount"]) {
      expect(body).toContain(`metric_name = "${metricName}"`);
    }
    expect(body).toMatch(/namespace\s*=\s*"AWS\/ApplicationELB"/);
    expect(body).toMatch(/stat\s*=\s*"Sum"/);
    expect(body).toMatch(/period\s*=\s*300/);
    expect(body).toMatch(/LoadBalancer\s*=\s*aws_lb\.app\.arn_suffix/);

    // 没有 5xx 时 ELB/target 指标根本没有数据点，不 FILL 相加为空、告警
    // 永不触发；没有流量时 IF 挡住除零；缺数据按 notBreaching 不误报。
    expect(body).toContain("IF(m3 > 0, (FILL(m1, 0) + FILL(m2, 0)) / m3, 0)");
    expect(body).toContain("FILL(m1");
    expect(body).toContain("FILL(m2");
    expect(body).toMatch(/comparison_operator\s*=\s*"GreaterThanThreshold"/);
    expect(body).toMatch(/evaluation_periods\s*=\s*2/);
    expect(body).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);

    // 阈值走变量；metric_query 里只能有一个 query 设 return_data = true。
    expect(body).toMatch(/threshold\s*=\s*var\.alb_5xx_ratio_threshold/);
    expect(body.match(/return_data\s*=\s*true/g)).toHaveLength(1);

    // 变量：number、默认 0.05，validation 限定在 0 到 1 之间。
    const variable = [...readFileSync(new URL("variables.tf", infraUrl), "utf8").matchAll(VARIABLE_BLOCK)].find(
      (match) => match[1] === "alb_5xx_ratio_threshold",
    );
    expect(variable).toBeDefined();
    const varBody = variable![2];
    expect(varBody).toMatch(/type\s*=\s*number/);
    expect(varBody).toMatch(/default\s*=\s*0\.05/);
    expect(varBody).toMatch(/var\.alb_5xx_ratio_threshold\s*>\s*0\s*&&\s*var\.alb_5xx_ratio_threshold\s*<\s*1/);
  });

  it("unhealthy 告警：UnHealthyHostCount > 0 连续 5 分钟才响，容忍滚动部署的短暂不健康", () => {
    const body = resourceBlocks(readAlbTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "alb_unhealthy_hosts",
    )!.body;

    expect(body).toMatch(/metric_name\s*=\s*"UnHealthyHostCount"/);
    expect(body).toMatch(/statistic\s*=\s*"Maximum"/);
    expect(body).toMatch(/comparison_operator\s*=\s*"GreaterThanThreshold"/);
    expect(body).toMatch(/threshold\s*=\s*0/);
    expect(body).toMatch(/period\s*=\s*60/);
    expect(body).toMatch(/evaluation_periods\s*=\s*5/);
    expect(body).toMatch(/treat_missing_data\s*=\s*"notBreaching"/);
    expect(body).toMatch(/TargetGroup\s*=\s*aws_lb_target_group\.web\.arn_suffix/);
    expect(body).toMatch(/LoadBalancer\s*=\s*aws_lb\.app\.arn_suffix/);
  });

  it("no_healthy 告警：HealthyHostCount < 1 连续 2 分钟、缺数据按 breaching 立即响", () => {
    const body = resourceBlocks(readAlbTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "alb_no_healthy_hosts",
    )!.body;

    expect(body).toMatch(/metric_name\s*=\s*"HealthyHostCount"/);
    expect(body).toMatch(/statistic\s*=\s*"Minimum"/);
    expect(body).toMatch(/comparison_operator\s*=\s*"LessThanThreshold"/);
    expect(body).toMatch(/threshold\s*=\s*1/);
    expect(body).toMatch(/period\s*=\s*60/);
    expect(body).toMatch(/evaluation_periods\s*=\s*2/);
    expect(body).toContain('"breaching"');
    expect(body).toMatch(/TargetGroup\s*=\s*aws_lb_target_group\.web\.arn_suffix/);
    expect(body).toMatch(/LoadBalancer\s*=\s*aws_lb\.app\.arn_suffix/);
  });

  it("runbook「ALB 告警（#1740）」一节：三条告警都有小节，写明第一步处理与阈值依据", () => {
    const runbook = readFileSync(new URL("runbook.md", docsUrl), "utf8");
    const section = markdownSection(runbook, "## ALB 告警");
    expect(section).not.toBe("");
    const parts = section.split(/^### /m).slice(1);
    expect(parts).toHaveLength(3);
    for (const part of parts) {
      expect(part).toContain("第一步处理");
    }
    for (const suffix of ["alb-5xx-ratio", "alb-unhealthy-hosts", "alb-no-healthy-hosts"]) {
      expect(section).toContain(`### 告警 \`${suffix}\``);
    }
    // 订阅说明直接链到 ops-alert 一节，不另写一份。
    expect(section).toContain("运维告警（ops-alert）");
    // 阈值依据：判定不健康约 75 秒、新任务宽限期 60 秒，所以 unhealthy
    // 连续 5 分钟、no_healthy 连续 2 分钟才响。
    expect(section).toContain("75 秒");
    expect(section).toContain("60 秒");
    expect(section).toContain("5 分钟");
    expect(section).toContain("2 分钟");
  });
});

// ── 5e：RDS 告警与告警总表（#1743）────────────────────────────────────
// RDS 的存储 / CPU / 连接数告警住在新文件 monitoring-rds.tf（与 5b 同一
// 个理由：monitoring.tf 的约定测试单读那个文件、断言里面的告警只有
// ops_alert 一组）。「告警总表」是 runbook 里全部告警的索引，按 tf 里的
// 告警清单核对它一行不缺、一行不多。

/**
 * 每条 aws_cloudwatch_metric_alarm 都要发到 SNS 告警主题（恢复也发，
 * ok_actions 由各告警自己的用例管）：新加告警漏写 alarm_actions、或发
 * 去别的主题时报出块名。alb_5xx_ratio 用 metric_query 合成、没有顶层
 * namespace，但 alarm_actions 一定有——全局检查只看这个。
 */
export function alarmActionViolations(tf: string): string[] {
  const violations: string[] = [];
  for (const alarm of resourceBlocks(tf, "aws_cloudwatch_metric_alarm")) {
    const actions = /\balarm_actions\s*=\s*\[([^\]]*)\]/.exec(alarm.body)?.[1] ?? "";
    if (!actions.includes("aws_sns_topic.alerts.arn")) {
      violations.push(`${alarm.name} 的 alarm_actions 不发 SNS 告警主题`);
    }
  }
  return violations;
}

/**
 * tf 里字面量写出的告警名，去掉 `${var.project}-${var.environment}-`
 * 前缀；for_each 的 ops_alert（名字里有 ${each.key}）不是字面量，不在
 * 列——那些 key 走 opsAlertKeysInTf。
 */
export function alarmNameSuffixes(tf: string): string[] {
  const names: string[] = [];
  for (const alarm of resourceBlocks(tf, "aws_cloudwatch_metric_alarm")) {
    const match =
      /alarm_name\s*=\s*"\$\{var\.project\}-\$\{var\.environment\}-([^"$]+)"/.exec(
        alarm.body,
      );
    if (match) names.push(match[1]);
  }
  return names;
}

/** 告警总表的表格行：| 告警名 | 含义 | 第一步处理 | 所在 tf 文件 |。 */
function alarmTableRows(table: string): { name: string; tfFile: string }[] {
  const rows: { name: string; tfFile: string }[] = [];
  // 表头行不收：分隔行（每格都是 ---）之前的不算数据行。
  let pastHeader = false;
  for (const line of table.split("\n")) {
    const cells = line.trim().split("|").map((cell) => cell.trim());
    if (cells[0] !== "" || cells[cells.length - 1] !== "") continue;
    const body = cells.slice(1, -1);
    if (body.length !== 4) continue;
    if (body.every((cell) => /^:?-{2,}:?$/.test(cell))) {
      pastHeader = true;
      continue;
    }
    if (pastHeader) rows.push({ name: body[0], tfFile: body[3] });
  }
  return rows;
}

/**
 * 「告警总表」的覆盖检查：expectedNames（ops-alert 各 key 的
 * `…-ops-alert-<key>` 加 tf 里字面量 alarm_name 的后缀，都带反引号）
 * 每个都要有一行，少一行报出缺的名字、多一行报出多的；每行「所在 tf
 * 文件」都得写 infra/ 下真实存在的文件（cell 带反引号，先去掉再比）。
 */
export function alarmTableViolations(
  table: string,
  expectedNames: string[],
  tfBaseNames: string[],
): string[] {
  if (table === "") {
    return ["runbook 里没有「告警总表」一节"];
  }
  const violations: string[] = [];
  const rows = alarmTableRows(table);
  const names = new Set(rows.map((row) => row.name));
  for (const name of expectedNames) {
    if (!names.has(name)) {
      violations.push(`告警总表缺一行：${name}`);
    }
  }
  const expected = new Set(expectedNames);
  for (const row of rows) {
    if (!expected.has(row.name)) {
      violations.push(`告警总表多出一行 tf 里没有的告警：${row.name}`);
    }
    const file = row.tfFile.replace(/`/g, "");
    const base = file.replace(/^infra\//, "");
    if (!file.startsWith("infra/") || !tfBaseNames.includes(base)) {
      violations.push(`告警总表「所在 tf 文件」不是 infra/ 下的文件：${file}`);
    }
  }
  return violations;
}

describe("infra/ 约定：RDS 告警与告警总表（5e，#1743）", () => {
  function readRdsTf(): string {
    return readFileSync(new URL("monitoring-rds.tf", infraUrl), "utf8");
  }

  function readRunbook(): string {
    return readFileSync(new URL("runbook.md", docsUrl), "utf8");
  }

  function tfBaseNames(): string[] {
    return listTfFiles().map((file) => relative(infraPath, file));
  }

  it("每条 CloudWatch 告警都发 SNS 告警主题，告警块至少 8 个（防空跑，删掉任一条的 alarm_actions 就变红）", () => {
    const tf = readTfSources();
    // 现有 5 块（monitoring.tf 的 for_each ops_alert 只算 1 块、ALB 3、
    // 调度 1）+ RDS 3。
    expect(resourceBlocks(tf, "aws_cloudwatch_metric_alarm").length).toBeGreaterThanOrEqual(8);
    expect(alarmActionViolations(tf)).toEqual([]);
  });

  it("monitoring-rds.tf：三条告警都在、AWS/RDS 命名空间、按 DBInstanceIdentifier 挂维度（删掉任一条就变红）", () => {
    const alarms = resourceBlocks(readRdsTf(), "aws_cloudwatch_metric_alarm");
    expect(alarms.map((alarm) => alarm.name)).toEqual([
      "rds_free_storage_low",
      "rds_cpu_high",
      "rds_connections_high",
    ]);
    for (const alarm of alarms) {
      expect(alarm.body).toMatch(/alarm_name\s*=\s*"\$\{var\.project\}-\$\{var\.environment\}-rds-/);
      expect(alarm.body).toMatch(/namespace\s*=\s*"AWS\/RDS"/);
      expect(alarm.body).toContain("DBInstanceIdentifier = aws_db_instance.main.identifier");
      expect(alarm.body).toMatch(/alarm_description\s*=\s*".*runbook\.md「RDS 告警（#1743）」/);
    }
  });

  it("存储告警：FreeStorageSpace 低于初始分配的 20%（按变量折字节），阈值不随自动扩容漂", () => {
    const body = resourceBlocks(readRdsTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "rds_free_storage_low",
    )!.body;
    expect(body).toMatch(/metric_name\s*=\s*"FreeStorageSpace"/);
    expect(body).toMatch(/comparison_operator\s*=\s*"LessThanThreshold"/);
    expect(body).toMatch(/threshold\s*=\s*local\.rds_free_storage_threshold_bytes/);

    const locals = /locals\s*\{([\s\S]*?)\n\}/.exec(readRdsTf())![1];
    expect(locals).toMatch(
      /rds_free_storage_threshold_bytes\s*=\s*var\.db_allocated_storage\s*\*\s*0\.2\s*\*\s*1024\s*\*\s*1024\s*\*\s*1024/,
    );
    // 读变量不读 aws_db_instance.main.allocated_storage：自动扩容会让
    // 实际分配涨，阈值按初始分配算（注释里提它可以，赋值行不行）。
    const codeLines = locals
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"));
    expect(codeLines.join("\n")).not.toContain(
      "aws_db_instance.main.allocated_storage",
    );
  });

  it("CPU 告警：Average 每 5 分钟一轮、连续 3 轮（15 分钟）高于 80 才响", () => {
    const body = resourceBlocks(readRdsTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "rds_cpu_high",
    )!.body;
    expect(body).toMatch(/metric_name\s*=\s*"CPUUtilization"/);
    expect(body).toMatch(/statistic\s*=\s*"Average"/);
    expect(body).toMatch(/\bperiod\s*=\s*300\b/);
    expect(body).toMatch(/evaluation_periods\s*=\s*3\b/);
    expect(body).toMatch(/comparison_operator\s*=\s*"GreaterThanThreshold"/);
    expect(body).toMatch(/\bthreshold\s*=\s*80\b/);
  });

  it("连接数告警：Maximum 1 分钟 × 5 轮，阈值按规格登记的 max_connections 打八折，规格没登记 plan 直接报错", () => {
    const body = resourceBlocks(readRdsTf(), "aws_cloudwatch_metric_alarm").find(
      (alarm) => alarm.name === "rds_connections_high",
    )!.body;
    expect(body).toMatch(/metric_name\s*=\s*"DatabaseConnections"/);
    expect(body).toMatch(/statistic\s*=\s*"Maximum"/);
    expect(body).toMatch(/\bperiod\s*=\s*60\b/);
    expect(body).toMatch(/evaluation_periods\s*=\s*5\b/);
    expect(body).toMatch(/threshold\s*=\s*local\.rds_connections_threshold/);

    const locals = /locals\s*\{([\s\S]*?)\n\}/.exec(readRdsTf())![1];
    // 现役规格都要登记 max_connections（不是标称内存：小规格扣掉的保留
    // 内存多，代标称内存会高估到阈值高过真实上限）；lookup 不给默认值，
    // 换了没登记的规格 plan 直接报错、逼着补映射。
    expect(locals).toMatch(/"db\.t4g\.micro"\s*=\s*79\b/);
    expect(locals).toMatch(/"db\.t4g\.small"\s*=\s*191\b/);
    expect(locals).toMatch(/"db\.t4g\.medium"\s*=\s*402\b/);
    expect(locals).toMatch(
      /rds_connections_threshold\s*=\s*floor\(lookup\(local\.rds_max_connections,\s*var\.db_instance_class\)\s*\*\s*0\.8\)/,
    );
    expect(locals).not.toMatch(/lookup\([^)]*var\.db_instance_class\s*,/);
  });

  it("runbook「RDS 告警（#1743）」一节：三条告警都有小节，各写明第一步处理与阈值依据", () => {
    const section = markdownSection(readRunbook(), "## RDS 告警（#1743）");
    expect(section).not.toBe("");
    const parts = section.split(/^### /m).slice(1);
    expect(parts).toHaveLength(3);
    for (const part of parts) {
      expect(part).toContain("第一步处理");
    }
    for (const suffix of ["rds-free-storage-low", "rds-cpu-high", "rds-connections-high"]) {
      expect(section).toContain(`### 告警 \`${suffix}\``);
    }
    // 订阅说明链到 ops-alert 一节，不另写一份；阈值依据写明自动扩容要
    // 等剩余不足 10% 才触发、20% 的告警会先响。
    expect(section).toContain("运维告警（ops-alert）");
    expect(section).toContain("10%");
  });

  it("runbook「告警总表」：ops-alert 各 key 与 tf 里每条告警名都有一行，所在 tf 文件都存在（删一行就变红）", () => {
    const tf = readTfSources();
    const expected = [
      ...opsAlertKeysInTf(tf).map((key) => `\`…-ops-alert-${key}\``),
      ...alarmNameSuffixes(tf).map((suffix) => `\`${suffix}\``),
    ];
    // 14 个 ops-alert key + ALB 3 + 调度 1 + RDS 3，防空跑。
    expect(expected.length).toBeGreaterThanOrEqual(21);
    const table = markdownSection(readRunbook(), "## 告警总表");
    expect(table).not.toBe("");
    expect(alarmTableViolations(table, expected, tfBaseNames())).toEqual([]);
  });
});

describe("ops-alert 约定坏样例（去掉对应检查就要变红）", () => {
  it("missingOpsAlertKeys 报出从清单里删掉的 key", () => {
    const tfKeys = [
      "payment-failed-refunded",
      "payment-failed-refund-error",
      "stripe-collection-disabled",
    ];
    expect(missingOpsAlertKeys(tfKeys, tfKeys)).toEqual([]);
    expect(missingOpsAlertKeys(tfKeys, tfKeys.slice(1))).toEqual([
      "payment-failed-refunded",
    ]);
  });

  it("prefixOpsAlertKeys 报出互为前缀的 key 对", () => {
    const keys = ["payment-failed-refunded", "payment-failed-refund-error"];
    expect(prefixOpsAlertKeys(keys)).toEqual([]);
    expect(prefixOpsAlertKeys([...keys, "payment-failed"])).toEqual([
      "payment-failed 是 payment-failed-refund-error 的前缀",
      "payment-failed 是 payment-failed-refunded 的前缀",
    ]);
  });

  it("opsAlertKeysInTf 只取 ops_alert_keys 列表，别的 locals 列表不混进来", () => {
    const tf = [
      "locals {",
      "  ops_alert_keys = [",
      '    "payment-intent-mismatch",',
      "  ]",
      "  app_environment = [",
      '    { name = "PORT", value = "3000" },',
      "  ]",
      "}",
    ].join("\n");
    expect(opsAlertKeysInTf(tf)).toEqual(["payment-intent-mismatch"]);
  });

  it("opsAlertKeysInCode 抓多行调用与转义引号，不抓变量引用与非调用", () => {
    const code = [
      'opsAlert("payment-intent-mismatch", { jobId });',
      'opsAlert(\n  "payment-reconcile-error"\n);',
      "const prefix = opsAlertPrefix; // 变量引用不是调用",
      "opsAlert(dynamicKey); // first arg 不是字面量，约定要求写字面量",
      'alertOps("not-a-call");',
    ].join("\n");
    expect(opsAlertKeysInCode(code)).toEqual([
      "payment-intent-mismatch",
      "payment-reconcile-error",
    ]);
  });
});

// ── 5c：调度进程心跳定时检查与告警（#1741）────────────────────────────
// EventBridge 每 5 分钟用一次性任务定义（oneoff）跑一次
// scheduler-health-cli：不健康 / 出错由应用侧打 [ops-alert]（monitoring.tf
// 按 key 告警）；infra/monitoring-scheduler.tf 守的是「健康检查根本没跑
// 起来」——挂在 scheduler 日志组的 metric filter 数 formatHealthLine 的
// 输出行，15 分钟里一行都没有就告警（treat_missing_data = breaching）。

/** rule 每 5 分钟一次，target 用 oneoff 跑 scheduler-health-cli。 */
export function schedulerHealthEventViolations(tf: string): string[] {
  const violations: string[] = [];
  const rules = resourceBlocks(tf, "aws_cloudwatch_event_rule").filter(
    (block) => block.name === "scheduler_health",
  );
  if (rules.length === 0) {
    violations.push("没有 aws_cloudwatch_event_rule.scheduler_health");
  }
  for (const rule of rules) {
    if (!/schedule_expression\s*=\s*"rate\(5 minutes\)"/.test(rule.body)) {
      violations.push("rule 不是 rate(5 minutes)");
    }
  }
  const targets = resourceBlocks(tf, "aws_cloudwatch_event_target").filter(
    (block) => block.name === "scheduler_health",
  );
  if (targets.length === 0) {
    violations.push("没有 aws_cloudwatch_event_target.scheduler_health");
  }
  for (const target of targets) {
    if (
      !/task_definition_arn\s*=\s*aws_ecs_task_definition\.oneoff\.arn\b/.test(
        target.body,
      )
    ) {
      violations.push("target 不是用一次性任务定义 oneoff");
    }
    if (!target.body.includes("build/scheduler/scheduler-health-cli.js")) {
      violations.push("target 没有跑 scheduler-health-cli");
    }
    if (!/\brole_arn\s*=\s*aws_iam_role\.events_run_task\.arn\b/.test(target.body)) {
      violations.push("target 没用 events_run_task 角色");
    }
    // Fargate + awsvpc 必须带网络配置，漏了 RunTask 直接失败；照 scheduler
    // 服务走私有子网、不分公网 IP。
    const network = /network_configuration\s*\{([^}]*)\}/.exec(target.body)?.[1] ?? "";
    if (
      !/\bsubnets\s*=\s*aws_subnet\.private\[\*\]\.id/.test(network) ||
      !/\bsecurity_groups\s*=\s*\[aws_security_group\.ecs\.id\]/.test(network) ||
      !/\bassign_public_ip\s*=\s*false\b/.test(network)
    ) {
      violations.push("target 没走私有子网的网络配置");
    }
    // containerOverrides 的 name 要等于任务定义里的容器名（oneoff），
    // 写错 RunTask 会失败。
    if (!/containerOverrides[\s\S]*?\bname\s*=\s*"oneoff"/.test(target.body)) {
      violations.push("containerOverrides 的容器名不是 oneoff");
    }
  }
  return violations;
}

/**
 * events 调 RunTask 的专用角色：只信任 events.amazonaws.com；内联策略
 * 没有通配，RunTask 只对 oneoff 任务定义，PassRole 只传 execution / task
 * 两个角色——多传一个都是扩权。
 */
export function eventsRunTaskRoleViolations(tf: string): string[] {
  const roles = resourceBlocks(tf, "aws_iam_role").filter(
    (block) => block.name === "events_run_task",
  );
  if (roles.length === 0) {
    return ["没有 aws_iam_role.events_run_task"];
  }
  const violations: string[] = [];
  for (const role of roles) {
    if (!role.body.includes("events.amazonaws.com")) {
      violations.push("信任的不是 events.amazonaws.com");
    }
    // 内联策略是独立的 aws_iam_role_policy 资源：同名、role 指回本角色。
    const policyBlocks = resourceBlocks(tf, "aws_iam_role_policy").filter(
      (block) =>
        block.name === "events_run_task" &&
        /\brole\s*=\s*aws_iam_role\.events_run_task\.id\b/.test(block.body),
    );
    const policy = policyBlocks
      .map((block) =>
        [...block.body.matchAll(POLICY_BLOCK)]
          .map((match) => match[1])
          .join("\n"),
      )
      .join("\n");
    if (policy.length === 0) {
      violations.push("没有内联策略");
      continue;
    }
    if (policy.includes('"*"')) {
      violations.push('策略里出现通配 "*"');
    }
    if (!policy.includes("ecs:RunTask")) {
      violations.push("策略没有 ecs:RunTask");
    } else if (
      !policy.includes("aws_ecs_task_definition.oneoff.arn_without_revision")
    ) {
      violations.push("RunTask 没收窄到 oneoff 任务定义");
    } else if (
      // 授权时任务定义先解析成带 revision 的 ARN（…/family:N）再比
      // Resource：不带 :* 的 family ARN 匹配不上，每次都 AccessDenied。
      !/Resource\s*=\s*"\$\{aws_ecs_task_definition\.oneoff\.arn_without_revision\}:\*"/.test(
        policy,
      )
    ) {
      violations.push("RunTask 的 Resource 不是 family:*，匹配不上带 revision 的 ARN");
    } else if (
      !/ArnEquals\s*=\s*\{[^}]*"ecs:cluster"\s*=\s*aws_ecs_cluster\.app\.arn/.test(
        policy,
      )
    ) {
      // arn_without_revision 不含集群，条件没带上的话别的集群也能启动。
      violations.push("RunTask 没限定在本集群");
    }
    if (!policy.includes("iam:PassRole")) {
      violations.push("策略没有 iam:PassRole");
    } else if (
      !/"iam:PassedToService"\s*=\s*"ecs-tasks\.amazonaws\.com"/.test(policy)
    ) {
      violations.push("PassRole 没限定只传给 ecs-tasks");
    }
    const passedRoles = [...policy.matchAll(/aws_iam_role\.(\w+)\.arn/g)].map(
      (match) => match[1],
    );
    const allowed = ["execution", "task"];
    for (const name of passedRoles) {
      if (!allowed.includes(name)) {
        violations.push(`PassRole 传了别的角色：${name}`);
      }
    }
    for (const name of allowed) {
      if (!passedRoles.includes(name)) {
        violations.push(`PassRole 没传 ${name}`);
      }
    }
  }
  return violations;
}

/**
 * 「无输出」告警：filter 挂在 scheduler 日志组数「阈值」行，metric 放
 * 独立的 scheduler-health namespace（不混进 ops-alert）；告警 15 分钟
 * 窗口，没有数据点也算违规——否则健康检查一次都没跑过时告警永远不响。
 */
export function schedulerHealthMissingAlarmViolations(tf: string): string[] {
  const violations: string[] = [];
  const filters = resourceBlocks(tf, "aws_cloudwatch_log_metric_filter").filter(
    (block) => block.name === "scheduler_health_ran",
  );
  if (filters.length === 0) {
    violations.push("没有 aws_cloudwatch_log_metric_filter.scheduler_health_ran");
  }
  for (const filter of filters) {
    if (!filter.body.includes("aws_cloudwatch_log_group.scheduler.name")) {
      violations.push("filter 没挂在 scheduler 日志组");
    }
    if (!filter.body.includes('\\"阈值\\"')) {
      violations.push("pattern 没有数「阈值」行");
    }
    if (
      !/namespace\s*=\s*"\$\{var\.project\}\/\$\{var\.environment\}\/scheduler-health"/.test(
        filter.body,
      )
    ) {
      violations.push("metric 没放进独立的 scheduler-health namespace");
    }
    if (filter.body.includes("/ops-alert")) {
      violations.push("metric 混进了 ops-alert namespace");
    }
  }
  const alarms = resourceBlocks(tf, "aws_cloudwatch_metric_alarm").filter(
    (block) => block.name === "scheduler_health_missing",
  );
  if (alarms.length === 0) {
    violations.push("没有 aws_cloudwatch_metric_alarm.scheduler_health_missing");
  }
  for (const alarm of alarms) {
    if (!/treat_missing_data\s*=\s*"breaching"/.test(alarm.body)) {
      violations.push("没有数据点不算违规，告警永远不响");
    }
    if (!/\bperiod\s*=\s*900\b/.test(alarm.body)) {
      violations.push("period 不是 900（15 分钟）");
    }
    if (!/evaluation_periods\s*=\s*1\b/.test(alarm.body)) {
      violations.push("evaluation_periods 不是 1");
    }
    if (!/comparison_operator\s*=\s*"LessThanThreshold"/.test(alarm.body)) {
      violations.push("比较符不是 LessThanThreshold");
    }
    if (!/metric_name\s*=\s*"scheduler-health-ran"/.test(alarm.body)) {
      violations.push("告警不看健康检查输出指标");
    }
    if (alarm.body.includes("/ops-alert")) {
      violations.push("告警混进了 ops-alert namespace");
    }
    if (!/\bthreshold\s*=\s*1\b/.test(alarm.body)) {
      violations.push("threshold 不是 1");
    }
    if (!/alarm_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/.test(alarm.body)) {
      violations.push("告警不发给 SNS");
    }
    if (!/ok_actions\s*=\s*\[aws_sns_topic\.alerts\.arn\]/.test(alarm.body)) {
      violations.push("恢复时不发 SNS");
    }
  }
  return violations;
}

describe("infra/ 约定：调度进程心跳定时检查与告警（5c，#1741）", () => {
  // 信任策略写对的 events_run_task 角色块：角色相关的坏样例只改内联策略
  // 部分，角色缺失本身是另一条违规，会盖住下面的断言。
  const EVENTS_RUN_TASK_ROLE = [
    'resource "aws_iam_role" "events_run_task" {',
    '  name = "labors-prod-events-run-task"',
    "",
    "  assume_role_policy = jsonencode({",
    '    Version = "2012-10-17"',
    "    Statement = [",
    "      {",
    '        Effect    = "Allow"',
    '        Principal = { Service = "events.amazonaws.com" }',
    '        Action    = "sts:AssumeRole"',
    "      }",
    "    ]",
    "  })",
    "}",
  ].join("\n");

  it("monitoring-scheduler.tf：rule、target、events 角色、filter 与「无输出」告警都齐（防空跑）", () => {
    const tf = readFileSync(
      new URL("monitoring-scheduler.tf", infraUrl),
      "utf8",
    );
    expect(schedulerHealthEventViolations(tf)).toEqual([]);
    expect(eventsRunTaskRoleViolations(tf)).toEqual([]);
    expect(schedulerHealthMissingAlarmViolations(tf)).toEqual([]);
    // 新 filter 与告警只住在新文件；monitoring.tf 里 filter 与告警各只有
    // ops-alert 那一个 for_each（5a 用例按文件单独数，这里兜一层）。
    const monitoring = readFileSync(new URL("monitoring.tf", infraUrl), "utf8");
    expect(monitoring).not.toContain("scheduler_health");
  });

  it("「无输出」filter 数的「阈值」两种健康输出行都有（改文案会被这里拦下）", () => {
    // pattern 是引号词组按子串匹配（已用 aws logs test-metric-filter 实测
    // 中文词组可匹配）；出错行「调度健康检查失败：…」不含，不会被算作跑过。
    expect(formatHealthLine({ ok: true, lagSeconds: 12 }, 600000)).toContain("阈值");
    expect(formatHealthLine({ ok: false, lagSeconds: null }, 600000)).toContain("阈值");
    const cli = readFileSync(new URL("scheduler-health-cli.ts", import.meta.url), "utf8");
    const errorLine = /console\.error\(`([^`]*)`\)/.exec(cli);
    expect(errorLine).not.toBeNull();
    expect(errorLine?.[1]).not.toContain("阈值");
  });

  it.each([
    [
      "rule 改成每小时一次",
      [
        'resource "aws_cloudwatch_event_rule" "scheduler_health" {',
        '  name                = "labors-prod-scheduler-health"',
        '  schedule_expression = "rate(1 hour)"',
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "rule 不是 rate(5 minutes)",
    ],
    [
      "target 改跑常驻调度命令、不用 oneoff",
      [
        'resource "aws_cloudwatch_event_target" "scheduler_health" {',
        '  rule     = "labors-prod-scheduler-health"',
        "  arn      = aws_ecs_cluster.app.arn",
        "  role_arn = aws_iam_role.events_run_task.arn",
        "",
        "  ecs_target {",
        "    task_definition_arn = aws_ecs_task_definition.scheduler.arn",
        '    launch_type         = "FARGATE"',
        "    task_count          = 1",
        "",
        "    input = jsonencode({",
        "      containerOverrides = [",
        '        { name = "scheduler" },',
        "      ],",
        "    })",
        "  }",
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "target 不是用一次性任务定义 oneoff",
    ],
    [
      "target 用 oneoff 但 command 不跑 scheduler-health-cli",
      [
        'resource "aws_cloudwatch_event_target" "scheduler_health" {',
        '  rule     = "labors-prod-scheduler-health"',
        "  arn      = aws_ecs_cluster.app.arn",
        "  role_arn = aws_iam_role.events_run_task.arn",
        "",
        "  ecs_target {",
        "    task_definition_arn = aws_ecs_task_definition.oneoff.arn",
        '    launch_type         = "FARGATE"',
        "    task_count          = 1",
        "  }",
        "",
        "  input = jsonencode({",
        "    containerOverrides = [",
        "      {",
        '        name    = "oneoff"',
        '        command = ["node", "build/scheduler/advance-cli.js"]',
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "target 没有跑 scheduler-health-cli",
    ],
    [
      "PassRole 多传了 github_deploy 角色",
      [
        EVENTS_RUN_TASK_ROLE,
        "",
        'resource "aws_iam_role_policy" "events_run_task" {',
        '  name = "run-oneoff-scheduler-health"',
        "  role = aws_iam_role.events_run_task.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = "${aws_ecs_task_definition.oneoff.arn_without_revision}:*"',
        "        Condition = {",
        "          ArnEquals = {",
        '            "ecs:cluster" = aws_ecs_cluster.app.arn',
        "          }",
        "        }",
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [",
        "          aws_iam_role.execution.arn,",
        "          aws_iam_role.task.arn,",
        "          aws_iam_role.github_deploy.arn,",
        "        ]",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      eventsRunTaskRoleViolations,
      "PassRole 传了别的角色：github_deploy",
    ],
    [
      "events 角色策略放进通配",
      [
        EVENTS_RUN_TASK_ROLE,
        "",
        'resource "aws_iam_role_policy" "events_run_task" {',
        '  name = "run-oneoff-scheduler-health"',
        "  role = aws_iam_role.events_run_task.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = "*"',
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      eventsRunTaskRoleViolations,
      '策略里出现通配 "*"',
    ],
    [
      "RunTask 的 Resource 用不带 :* 的 family ARN（授权匹配不上）",
      [
        EVENTS_RUN_TASK_ROLE,
        "",
        'resource "aws_iam_role_policy" "events_run_task" {',
        '  name = "run-oneoff-scheduler-health"',
        "  role = aws_iam_role.events_run_task.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        "        Resource = aws_ecs_task_definition.oneoff.arn_without_revision",
        "        Condition = {",
        "          ArnEquals = {",
        '            "ecs:cluster" = aws_ecs_cluster.app.arn',
        "          }",
        "        }",
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
        "        Condition = {",
        "          StringEquals = {",
        '            "iam:PassedToService" = "ecs-tasks.amazonaws.com"',
        "          }",
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      eventsRunTaskRoleViolations,
      "RunTask 的 Resource 不是 family:*，匹配不上带 revision 的 ARN",
    ],
    [
      "PassRole 不限定 iam:PassedToService",
      [
        EVENTS_RUN_TASK_ROLE,
        "",
        'resource "aws_iam_role_policy" "events_run_task" {',
        '  name = "run-oneoff-scheduler-health"',
        "  role = aws_iam_role.events_run_task.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = "${aws_ecs_task_definition.oneoff.arn_without_revision}:*"',
        "        Condition = {",
        "          ArnEquals = {",
        '            "ecs:cluster" = aws_ecs_cluster.app.arn',
        "          }",
        "        }",
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      eventsRunTaskRoleViolations,
      "PassRole 没限定只传给 ecs-tasks",
    ],
    [
      "RunTask 不带集群条件（别的集群也能启动）",
      [
        EVENTS_RUN_TASK_ROLE,
        "",
        'resource "aws_iam_role_policy" "events_run_task" {',
        '  name = "run-oneoff-scheduler-health"',
        "  role = aws_iam_role.events_run_task.id",
        "",
        "  policy = jsonencode({",
        '    Version = "2012-10-17"',
        "    Statement = [",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "ecs:RunTask"',
        '        Resource = "${aws_ecs_task_definition.oneoff.arn_without_revision}:*"',
        "      },",
        "      {",
        '        Effect   = "Allow"',
        '        Action   = "iam:PassRole"',
        "        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]",
        "        Condition = {",
        "          StringEquals = {",
        '            "iam:PassedToService" = "ecs-tasks.amazonaws.com"',
        "          }",
        "        }",
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      eventsRunTaskRoleViolations,
      "RunTask 没限定在本集群",
    ],
    [
      "「无输出」告警关掉 treat_missing_data",
      [
        'resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {',
        '  alarm_name          = "labors-prod-scheduler-health-missing"',
        '  namespace           = "labors/prod/scheduler-health"',
        '  metric_name         = "scheduler-health-ran"',
        '  statistic           = "Sum"',
        "  period              = 900",
        "  evaluation_periods  = 1",
        '  comparison_operator = "LessThanThreshold"',
        "  threshold           = 1",
        '  treat_missing_data  = "notBreaching"',
        "  alarm_actions       = [aws_sns_topic.alerts.arn]",
        "}",
      ].join("\n"),
      schedulerHealthMissingAlarmViolations,
      "没有数据点不算违规，告警永远不响",
    ],
    [
      "「无输出」告警窗口拉到 1 小时",
      [
        'resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {',
        '  alarm_name          = "labors-prod-scheduler-health-missing"',
        '  namespace           = "labors/prod/scheduler-health"',
        '  metric_name         = "scheduler-health-ran"',
        '  statistic           = "Sum"',
        "  period              = 3600",
        "  evaluation_periods  = 1",
        '  comparison_operator = "LessThanThreshold"',
        "  threshold           = 1",
        '  treat_missing_data  = "breaching"',
        "  alarm_actions       = [aws_sns_topic.alerts.arn]",
        "}",
      ].join("\n"),
      schedulerHealthMissingAlarmViolations,
      "period 不是 900（15 分钟）",
    ],
    [
      "target 用错了角色",
      [
        'resource "aws_cloudwatch_event_target" "scheduler_health" {',
        '  rule     = "labors-prod-scheduler-health"',
        "  arn      = aws_ecs_cluster.app.arn",
        "  role_arn = aws_iam_role.github_deploy.arn",
        "",
        "  ecs_target {",
        "    task_definition_arn = aws_ecs_task_definition.oneoff.arn",
        '    launch_type         = "FARGATE"',
        "    task_count          = 1",
        "    network_configuration {",
        "      subnets          = aws_subnet.private[*].id",
        "      security_groups  = [aws_security_group.ecs.id]",
        "      assign_public_ip = false",
        "    }",
        "  }",
        "",
        "  input = jsonencode({",
        "    containerOverrides = [",
        "      {",
        '        name    = "oneoff"',
        '        command = ["node", "build/scheduler/scheduler-health-cli.js"]',
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "target 没用 events_run_task 角色",
    ],
    [
      "target 改走公有子网",
      [
        'resource "aws_cloudwatch_event_target" "scheduler_health" {',
        '  rule     = "labors-prod-scheduler-health"',
        "  arn      = aws_ecs_cluster.app.arn",
        "  role_arn = aws_iam_role.events_run_task.arn",
        "",
        "  ecs_target {",
        "    task_definition_arn = aws_ecs_task_definition.oneoff.arn",
        '    launch_type         = "FARGATE"',
        "    task_count          = 1",
        "    network_configuration {",
        "      subnets          = aws_subnet.public[*].id",
        "      security_groups  = [aws_security_group.ecs.id]",
        "      assign_public_ip = false",
        "    }",
        "  }",
        "",
        "  input = jsonencode({",
        "    containerOverrides = [",
        "      {",
        '        name    = "oneoff"',
        '        command = ["node", "build/scheduler/scheduler-health-cli.js"]',
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "target 没走私有子网的网络配置",
    ],
    [
      "containerOverrides 容器名写成 scheduler",
      [
        'resource "aws_cloudwatch_event_target" "scheduler_health" {',
        '  rule     = "labors-prod-scheduler-health"',
        "  arn      = aws_ecs_cluster.app.arn",
        "  role_arn = aws_iam_role.events_run_task.arn",
        "",
        "  ecs_target {",
        "    task_definition_arn = aws_ecs_task_definition.oneoff.arn",
        '    launch_type         = "FARGATE"',
        "    task_count          = 1",
        "    network_configuration {",
        "      subnets          = aws_subnet.private[*].id",
        "      security_groups  = [aws_security_group.ecs.id]",
        "      assign_public_ip = false",
        "    }",
        "  }",
        "",
        "  input = jsonencode({",
        "    containerOverrides = [",
        "      {",
        '        name    = "scheduler"',
        '        command = ["node", "build/scheduler/scheduler-health-cli.js"]',
        "      },",
        "    ]",
        "  })",
        "}",
      ].join("\n"),
      schedulerHealthEventViolations,
      "containerOverrides 的容器名不是 oneoff",
    ],
    [
      "「无输出」告警阈值写成 10",
      [
        'resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {',
        '  alarm_name          = "labors-prod-scheduler-health-missing"',
        '  namespace           = "labors/prod/scheduler-health"',
        '  metric_name         = "scheduler-health-ran"',
        '  statistic           = "Sum"',
        "  period              = 900",
        "  evaluation_periods  = 1",
        '  comparison_operator = "LessThanThreshold"',
        "  threshold           = 10",
        '  treat_missing_data  = "breaching"',
        "  alarm_actions       = [aws_sns_topic.alerts.arn]",
        "  ok_actions          = [aws_sns_topic.alerts.arn]",
        "}",
      ].join("\n"),
      schedulerHealthMissingAlarmViolations,
      "threshold 不是 1",
    ],
    [
      "「无输出」告警恢复时不发 SNS",
      [
        'resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {',
        '  alarm_name          = "labors-prod-scheduler-health-missing"',
        '  namespace           = "labors/prod/scheduler-health"',
        '  metric_name         = "scheduler-health-ran"',
        '  statistic           = "Sum"',
        "  period              = 900",
        "  evaluation_periods  = 1",
        '  comparison_operator = "LessThanThreshold"',
        "  threshold           = 1",
        '  treat_missing_data  = "breaching"',
        "  alarm_actions       = [aws_sns_topic.alerts.arn]",
        "}",
      ].join("\n"),
      schedulerHealthMissingAlarmViolations,
      "恢复时不发 SNS",
    ],
    [
      "「无输出」告警窗口写成 9000 秒（词边界）",
      [
        'resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {',
        '  alarm_name          = "labors-prod-scheduler-health-missing"',
        '  namespace           = "labors/prod/scheduler-health"',
        '  metric_name         = "scheduler-health-ran"',
        '  statistic           = "Sum"',
        "  period              = 9000",
        "  evaluation_periods  = 1",
        '  comparison_operator = "LessThanThreshold"',
        "  threshold           = 1",
        '  treat_missing_data  = "breaching"',
        "  alarm_actions       = [aws_sns_topic.alerts.arn]",
        "  ok_actions          = [aws_sns_topic.alerts.arn]",
        "}",
      ].join("\n"),
      schedulerHealthMissingAlarmViolations,
      "period 不是 900（15 分钟）",
    ],
  ])("抓到 5c 基础设施写坏：%s", (_label, tf, fn, expected) => {
    expect(fn(tf)).toContain(expected);
  });
});

describe("RDS 告警与告警总表约定坏样例（去掉对应检查就要变红）", () => {
  it("alarmActionViolations 报出漏写 alarm_actions 与发去别的主题的告警块", () => {
    const withoutActions = [
      'resource "aws_cloudwatch_metric_alarm" "rds_cpu_high" {',
      '  alarm_name          = "labors-prod-rds-cpu-high"',
      '  namespace           = "AWS/RDS"',
      '  metric_name         = "CPUUtilization"',
      "}",
    ].join("\n");
    expect(alarmActionViolations(withoutActions)).toEqual([
      "rds_cpu_high 的 alarm_actions 不发 SNS 告警主题",
    ]);
    const otherTopic = [
      'resource "aws_cloudwatch_metric_alarm" "rds_cpu_high" {',
      '  alarm_name          = "labors-prod-rds-cpu-high"',
      '  alarm_actions       = [aws_sns_topic.other.arn]',
      "}",
    ].join("\n");
    expect(alarmActionViolations(otherTopic)).toEqual([
      "rds_cpu_high 的 alarm_actions 不发 SNS 告警主题",
    ]);
  });

  it("alarmNameSuffixes 只取字面量告警名，for_each 的 ops_alert 不混进来", () => {
    const tf = [
      'resource "aws_cloudwatch_metric_alarm" "alb_5xx_ratio" {',
      '  alarm_name = "${var.project}-${var.environment}-alb-5xx-ratio"',
      "}",
      'resource "aws_cloudwatch_metric_alarm" "ops_alert" {',
      '  alarm_name = "${var.project}-${var.environment}-ops-alert-${each.key}"',
      "}",
    ].join("\n");
    expect(alarmNameSuffixes(tf)).toEqual(["alb-5xx-ratio"]);
  });

  it("alarmTableViolations 报出缺的告警行、多的行与不存在的 tf 文件", () => {
    const table = [
      "| 告警名 | 含义 | 第一步处理 | 所在 tf 文件 |",
      "| --- | --- | --- | --- |",
      "| `rds-cpu-high` | CPU 连续 15 分钟高于 80% | 看 Performance Insights | `infra/monitoring-rds.tf` |",
      "| `rds-free-storage-low` | 剩余存储低于 20% | 看增长趋势 | `infra/monitoring-nope.tf` |",
    ].join("\n");
    // 两行都在清单里：只报「所在 tf 文件」不存在。
    expect(
      alarmTableViolations(
        table,
        ["`rds-cpu-high`", "`rds-free-storage-low`"],
        ["monitoring-rds.tf"],
      ),
    ).toEqual([
      "告警总表「所在 tf 文件」不是 infra/ 下的文件：infra/monitoring-nope.tf",
    ]);
    // 少一行的表：报出缺的名字。
    expect(
      alarmTableViolations(
        table,
        ["`rds-cpu-high`", "`rds-free-storage-low`", "`rds-connections-high`"],
        ["monitoring-rds.tf"],
      ),
    ).toEqual([
      "告警总表缺一行：`rds-connections-high`",
      "告警总表「所在 tf 文件」不是 infra/ 下的文件：infra/monitoring-nope.tf",
    ]);
    // tf 里没有的告警写进表：报出多的行。
    expect(
      alarmTableViolations(
        table.replace("infra/monitoring-nope.tf", "infra/monitoring-rds.tf"),
        ["`rds-cpu-high`"],
        ["monitoring-rds.tf"],
      ),
    ).toEqual([
      "告警总表多出一行 tf 里没有的告警：`rds-free-storage-low`",
    ]);
    // 一节整个没了：直接报缺一节，不空过。
    expect(alarmTableViolations("", ["`rds-cpu-high`"], [])).toEqual([
      "runbook 里没有「告警总表」一节",
    ]);
  });
});

// ── 4e：ECS Exec 建第一个运营账号（#1754，方案 B）────────────────────
// 手机号不进 AWS API 记录：CLI 命令在容器里手动输入（--overrides 只覆盖成
// sleep），task 角色只放行 ssmmessages 会话通道，集群与服务都不配 Exec
// 会话日志，部署角色不拿 ecs:ExecuteCommand。约定见 runbook「创建第一个
// 运营账号（#1710）」的「在 ECS 上执行（方案 B）」与 infra/README.md 第 8 步。

// task_ecs_exec policy：只许这一条、恰四个 ssmmessages 动作（不支持资源级
// 权限）、Resource "*"、role 写 aws_iam_role.task.id 引用。
export function taskEcsExecPolicyViolations(tf: string): string[] {
  const blocks = resourceBlocks(stripHclComments(tf), "aws_iam_role_policy").filter(
    (block) => block.name === "task_ecs_exec",
  );
  if (blocks.length !== 1) {
    return [`aws_iam_role_policy.task_ecs_exec 应恰好一个，现在 ${blocks.length} 个`];
  }
  const { body } = blocks[0];
  const violations: string[] = [];
  if (!/\brole\s*=\s*aws_iam_role\.task\.id\b/.test(body)) {
    violations.push("task_ecs_exec：role 要写 aws_iam_role.task.id 引用（字符串读不出挂给了谁）");
  }
  const policies = [...body.matchAll(POLICY_BLOCK)].map((match) => match[1]);
  if (policies.length !== 1) {
    return [...violations, "task_ecs_exec：解析不到一份 policy = jsonencode({...})"];
  }
  const statements = [...policies[0].matchAll(STATEMENT_BLOCK)].map(
    (match) => match[1],
  );
  if (statements.length !== 1) {
    return [...violations, `task_ecs_exec：Statement 应恰好一条，现在 ${statements.length} 条`];
  }
  const actions = statementValues(statements[0], "Action");
  const expected = [
    "ssmmessages:CreateControlChannel",
    "ssmmessages:CreateDataChannel",
    "ssmmessages:OpenControlChannel",
    "ssmmessages:OpenDataChannel",
  ];
  const missing = expected.filter((action) => !actions.includes(action));
  const extra = actions.filter((action) => !expected.includes(action));
  if (missing.length > 0 || extra.length > 0) {
    violations.push(
      `task_ecs_exec：Action 应恰为四个 ssmmessages 会话通道动作（缺：${missing.join(" / ") || "无"}；多：${extra.join(" / ") || "无"}）`,
    );
  }
  const resources = statementValues(statements[0], "Resource");
  if (resources.length !== 1 || resources[0] !== "*") {
    violations.push(`task_ecs_exec：Resource 应为 ["*"]，现在是 ${resources.join(" / ") || "空"}`);
  }
  return violations;
}

// 部署角色不给 ecs:ExecuteCommand：Exec 进容器是运维人员手动执行 CLI 的
// 能力，只给人自己的身份（deployExecuteCommandViolations 缺 deploy 块或
// 解析不到 Action 时先报，不会空过）。
export function deployExecuteCommandViolations(tf: string): string[] {
  const deploy = resourceBlocks(stripHclComments(tf), "aws_iam_role_policy").filter(
    (block) => block.name === "deploy",
  );
  if (deploy.length !== 1) {
    return [`aws_iam_role_policy.deploy 应恰好一个，现在 ${deploy.length} 个`];
  }
  const actions = [...deploy[0].body.matchAll(POLICY_BLOCK)]
    .flatMap((match) => [...match[1].matchAll(STATEMENT_BLOCK)].map((s) => s[1]))
    .flatMap((statement) => statementValues(statement, "Action"));
  if (actions.length === 0) {
    return ["deploy 策略解析不到任何 Action"];
  }
  if (actions.includes("ecs:ExecuteCommand")) {
    return ["deploy 策略被授了 ecs:ExecuteCommand（Exec 只给运维人员自己的身份）"];
  }
  return [];
}

// ECS Exec 会话日志显式关掉：集群不写 execute_command_configuration 时
// logging 默认是 DEFAULT——会话记录按任务定义的 awslogs 配置投递（oneoff
// 配了 scheduler 日志组），现在只因 task 角色没有 logs:* 权限才写不进去；
// 以后谁给 task 角色加了 logs 权限，会话里回显的手机号就进日志（ADR
// 0013）。所以集群必须显式 logging = "NONE"、不带 log_configuration。服务
// 块开了 enable_execute_command 会让 web / scheduler 的常驻任务可被 Exec
// （Exec 只给 run-task 时带 --enable-execute-command 的一次性任务）。
export function ecsExecConfigurationViolations(tf: string): string[] {
  const stripped = stripHclComments(tf);
  const violations: string[] = [];
  const clusters = resourceBlocks(stripped, "aws_ecs_cluster");
  if (clusters.length === 0) {
    violations.push("解析不到 aws_ecs_cluster 块");
  }
  for (const cluster of clusters) {
    const body = cluster.body;
    const loggingNone =
      /execute_command_configuration\s*\{[^{}]*\blogging\s*=\s*"NONE"/;
    if (!loggingNone.test(body)) {
      violations.push(
        `aws_ecs_cluster.${cluster.name}：execute_command_configuration 要显式 logging = "NONE"（不写时默认 DEFAULT，会话按 awslogs 落日志）`,
      );
    }
    if (body.includes("log_configuration")) {
      violations.push(
        `aws_ecs_cluster.${cluster.name}：配了 log_configuration（Exec 会话会落 CloudWatch / S3）`,
      );
    }
  }
  const services = resourceBlocks(stripped, "aws_ecs_service");
  const serviceNames = services.map((service) => service.name);
  for (const expected of ["web", "scheduler"]) {
    if (!serviceNames.includes(expected)) {
      violations.push(`解析不到 aws_ecs_service.${expected} 块`);
    }
  }
  for (const service of services) {
    if (service.body.includes("enable_execute_command")) {
      violations.push(
        `aws_ecs_service.${service.name}：开了 enable_execute_command（Exec 只给一次性 run-task）`,
      );
    }
    if (service.body.includes("execute_command_configuration")) {
      violations.push(
        `aws_ecs_service.${service.name}：配了 execute_command_configuration（Exec 会话会落日志）`,
      );
    }
  }
  return violations;
}

// runbook「创建第一个运营账号（#1710）」一节（markdownSection 切出的文本）：
// 方案 B 的 ECS Exec 步骤、会话日志不开的说明都要在；--overrides 直接带
// operator-create-cli.js（方案 A，手机号进 overrides 与 CloudTrail）不许出现。
export function operatorCreateRunbookViolations(section: string): string[] {
  if (section.trim() === "") {
    return ["runbook 缺「创建第一个运营账号（#1710）」一节"];
  }
  const violations: string[] = [];
  for (const needle of [
    "--enable-execute-command",
    "execute-command",
    "--interactive",
    "stop-task",
    "sleep",
    "手动输入",
    "Session Manager plugin",
    "CloudTrail",
    "awslogs",
    "ecs:ExecuteCommand",
  ]) {
    if (!section.includes(needle)) {
      violations.push(`runbook 建运营账号一节缺少「${needle}」`);
    }
  }
  // busybox ash 只在启动时读 HISTFILE：进会话后 unset 不起作用，输入照样
  // 追加进 ~/.ash_history（node:24-alpine 实测），所以要在启动 sh 时置空。
  if (!section.includes("env HISTFILE= sh")) {
    violations.push(
      'runbook 建运营账号一节要用 --command "env HISTFILE= sh" 启动 sh（不写 shell 历史）',
    );
  }
  if (section.includes("unset HISTFILE") && !section.includes("不起作用")) {
    violations.push(
      "runbook 建运营账号一节把 unset HISTFILE 当成防护：ash 启动后 unset 不起作用",
    );
  }
  if (!/不开[^。\n]*会话日志/.test(section)) {
    violations.push("runbook 建运营账号一节要写明不开 ECS Exec 会话日志");
  }
  // --overrides 到 operator-create-cli.js 的小窗口：真命令里两者隔着
  // execute-command 块与 wait 命令，远超窗口；方案 A 的覆盖命令几十字符
  // 内就把 CLI 塞进 command。
  if (/--overrides[\s\S]{0,160}operator-create-cli\.js/.test(section)) {
    violations.push(
      "runbook 建运营账号一节出现 --overrides 直接带 operator-create-cli.js（方案 A：手机号进 overrides 与 CloudTrail）",
    );
  }
  return violations;
}

describe("infra/ 约定：ECS Exec 建第一个运营账号（4e，#1754）", () => {
  function readRunbook(): string {
    return readFileSync(new URL("runbook.md", docsUrl), "utf8");
  }

  it("task_ecs_exec：恰四个 ssmmessages 动作、Resource *、挂在 task 角色（删掉授权或改坏都变红）", () => {
    const tf = readTfSources();
    // 防空跑：task 角色解析得到，下面的空数组断言才不是空过。
    expect(
      resourceBlocks(stripHclComments(tf), "aws_iam_role").map(
        (block) => block.name,
      ),
    ).toContain("task");
    expect(taskEcsExecPolicyViolations(tf)).toEqual([]);
  });

  it("部署角色不授 ecs:ExecuteCommand（先断言 deploy 块存在且唯一，防空跑）", () => {
    const tf = readTfSources();
    expect(
      resourceBlocks(stripHclComments(tf), "aws_iam_role_policy").filter(
        (block) => block.name === "deploy",
      ),
    ).toHaveLength(1);
    expect(deployExecuteCommandViolations(tf)).toEqual([]);
  });

  it("集群显式 logging = NONE（不落 Exec 会话日志）、服务不开 enable_execute_command（先断言块都在，防空跑）", () => {
    const stripped = stripHclComments(readTfSources());
    expect(
      resourceBlocks(stripped, "aws_ecs_cluster").map((block) => block.name),
    ).toContain("app");
    const serviceNames = resourceBlocks(stripped, "aws_ecs_service").map(
      (block) => block.name,
    );
    expect(serviceNames).toContain("web");
    expect(serviceNames).toContain("scheduler");
    expect(ecsExecConfigurationViolations(readTfSources())).toEqual([]);
  });

  it("runbook「创建第一个运营账号（#1710）」：方案 B 的执行步骤、手机号不进 API 记录的清单、不开会话日志都在", () => {
    const section = markdownSection(readRunbook(), "## 创建第一个运营账号（#1710）");
    // 防空跑：小节切得到、方案 B 小节存在，下面的断言才不是空过。
    expect(section).toContain("### 在 ECS 上执行（方案 B");
    expect(operatorCreateRunbookViolations(section)).toEqual([]);
  });

  it("runbook 建运营账号一节不出现方案 A：--overrides 直接带 operator-create-cli.js", () => {
    const section = markdownSection(readRunbook(), "## 创建第一个运营账号（#1710）");
    expect(section).not.toMatch(/--overrides[\s\S]{0,160}operator-create-cli\.js/);
  });
});

describe("4e 约定坏样例（去掉对应检查就要变红）", () => {
  const TASK_EXEC_GOOD = [
    'resource "aws_iam_role_policy" "task_ecs_exec" {',
    '  name = "task-ecs-exec"',
    "  role = aws_iam_role.task.id",
    "",
    "  policy = jsonencode({",
    '    Version = "2012-10-17"',
    "    Statement = [",
    "      {",
    '        Effect   = "Allow"',
    "        Action   = [",
    '          "ssmmessages:CreateControlChannel",',
    '          "ssmmessages:CreateDataChannel",',
    '          "ssmmessages:OpenControlChannel",',
    '          "ssmmessages:OpenDataChannel",',
    "        ]",
    '        Resource = ["*"]',
    "      }",
    "    ]",
    "  })",
    "}",
  ].join("\n");

  const DEPLOY_GOOD = [
    'resource "aws_iam_role_policy" "deploy" {',
    '  name = "github-deploy"',
    "  role = aws_iam_role.deploy.id",
    "",
    "  policy = jsonencode({",
    '    Version = "2012-10-17"',
    "    Statement = [",
    "      {",
    '        Effect   = "Allow"',
    '        Action   = "ecs:RunTask"',
    '        Resource = ["${local.ecs_arn_prefix}:task-definition/oneoff:*"]',
    "      }",
    "    ]",
    "  })",
    "}",
  ].join("\n");

  it.each([
    [
      "task_ecs_exec 加进第五个动作",
      TASK_EXEC_GOOD.replace(
        '          "ssmmessages:OpenDataChannel",',
        '          "ssmmessages:OpenDataChannel",\n          "secretsmanager:GetSecretValue",',
      ),
      taskEcsExecPolicyViolations,
      "四个",
    ],
    [
      "task_ecs_exec 缺一个 ssmmessages 动作",
      TASK_EXEC_GOOD.replace('          "ssmmessages:OpenDataChannel",\n', ""),
      taskEcsExecPolicyViolations,
      "缺",
    ],
    [
      "task_ecs_exec 的 role 写成字符串",
      TASK_EXEC_GOOD.replace(
        "  role = aws_iam_role.task.id",
        '  role = "labors-prod-ecs-task"',
      ),
      taskEcsExecPolicyViolations,
      "role",
    ],
    [
      "task_ecs_exec 的 Resource 收窄到具体 ARN",
      TASK_EXEC_GOOD.replace('        Resource = ["*"]', '        Resource = [aws_ssm_document.exec.arn]'),
      taskEcsExecPolicyViolations,
      "Resource",
    ],
    [
      "task_ecs_exec 整条没了",
      "resource \"aws_iam_role\" \"task\" {\n  name = \"labors-prod-ecs-task\"\n}",
      taskEcsExecPolicyViolations,
      "应恰好一个",
    ],
    [
      "deploy 加一条 ecs:ExecuteCommand",
      DEPLOY_GOOD.replace(
        "      }",
        [
          "      },",
          "      {",
          '        Effect   = "Allow"',
          '        Action   = "ecs:ExecuteCommand"',
          '        Resource = ["*"]',
          "      }",
        ].join("\n"),
      ),
      deployExecuteCommandViolations,
      "ecs:ExecuteCommand",
    ],
    [
      "deploy 块整个没了",
      'resource "aws_iam_role_policy" "other" {\n  name = "other"\n  role = aws_iam_role.other.id\n}',
      deployExecuteCommandViolations,
      "应恰好一个",
    ],
    [
      "集群会话日志改成 OVERRIDE",
      [
        'resource "aws_ecs_cluster" "app" {',
        '  name = "${var.project}-${var.environment}-app"',
        "",
        "  configuration {",
        "    execute_command_configuration {",
        '      logging = "OVERRIDE"',
        "    }",
        "  }",
        "}",
      ].join("\n"),
      ecsExecConfigurationViolations,
      'logging = "NONE"',
    ],
    [
      "集群删掉 execute_command_configuration（默认 DEFAULT，按 awslogs 落会话日志）",
      [
        'resource "aws_ecs_cluster" "app" {',
        '  name = "${var.project}-${var.environment}-app"',
        "}",
      ].join("\n"),
      ecsExecConfigurationViolations,
      'logging = "NONE"',
    ],
    [
      "web 服务开了 enable_execute_command",
      [
        'resource "aws_ecs_service" "web" {',
        '  name = "web"',
        "  enable_execute_command = true",
        "}",
      ].join("\n"),
      ecsExecConfigurationViolations,
      "enable_execute_command",
    ],
    [
      "runbook 一节整个删掉",
      "Operator 没有自助注册。",
      operatorCreateRunbookViolations,
      "缺少",
    ],
    [
      "runbook 写成方案 A：--overrides 的 command 直接带 CLI 命令",
      [
        "起任务：",
        "aws ecs run-task --overrides '{\"containerOverrides\":[{\"name\":\"oneoff\",\"command\":[\"node\",\"build/scheduler/operator-create-cli.js\",\"<手机号>\"]}]}'",
        "任务在私有子网，awslogs 只收 stdout。",
      ].join("\n"),
      operatorCreateRunbookViolations,
      "方案 A",
    ],
    [
      "runbook 改成开 ECS Exec 会话日志",
      [
        "aws ecs execute-command --interactive --command \"sh\"",
        "会话日志开到 CloudWatch，awslogs 收 stdout，CloudTrail 记 RunTask，跑完 stop-task，--enable-execute-command 起任务，手动输入命令，装 Session Manager plugin，需要 ecs:ExecuteCommand。",
      ].join("\n"),
      operatorCreateRunbookViolations,
      "不开",
    ],
    [
      "runbook 进会话后才 unset HISTFILE（ash 启动后改不了历史文件）",
      [
        'aws ecs execute-command --interactive --command "sh"',
        "进会话后先 unset HISTFILE，再手动输入 CLI。不开 ECS Exec 会话日志，awslogs 收 stdout，CloudTrail 记 RunTask，跑完 stop-task，--enable-execute-command 起任务，sleep 3600，装 Session Manager plugin，需要 ecs:ExecuteCommand。",
      ].join("\n"),
      operatorCreateRunbookViolations,
      "HISTFILE",
    ],
  ])("抓到 %s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
  });
});
