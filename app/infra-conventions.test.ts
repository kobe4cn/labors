// infra/ 约定守卫（#1713，#1423 拆 3a），静态扫描 infra/ 下的 Terraform 文件，
// 随 npm run test 一起跑。terraform 本身的 fmt / validate 由 CI 的 terraform
// job 跑（沙箱里没有 terraform，这里也不解析 HCL，只用正则按块切）：
// 1) 不许硬编码密钥、账号 id、真实域名——这些值一律走 variable 由人传入；
// 2) 安全组最小放行：RDS 入站只收 ECS、ECS 入站只收 ALB，都不开 CIDR 段；
// 3) 应用运行层（#1714，拆 3b）：敏感变量只走 Secrets Manager（值不进
//    state），Web 至少 2 个任务按 CPU 伸缩、健康检查打 /healthz，调度进程
//    固定 1 个任务、更新时不同时跑两份，一次性任务定义不挂服务。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

const infraUrl = new URL("../infra/", import.meta.url);
const infraPath = fileURLToPath(infraUrl);

// 参加约定扫描的文件：infra/ 下全部文件（3b / 3c 的任务定义模板、JSON、
// 脚本也要扫），只跳过 .terraform/（init 后的插件缓存目录）。
function listInfraFiles(): string[] {
  return readdirSync(infraUrl, { encoding: "utf8", recursive: true })
    .filter((entry) => !entry.split(/[\\/]/).includes(".terraform"))
    .filter((entry) => statSync(new URL(entry, infraUrl)).isFile())
    .map((entry) => fileURLToPath(new URL(entry, infraUrl)));
}

function listTfFiles(): string[] {
  return listInfraFiles().filter((file) => file.endsWith(".tf"));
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
];

// 域名形状：末段只认字母（避开 IP、版本号这类数字结尾的写法）。
const DOMAIN_LIKE =
  /\b[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}\b/g;

// 放行 RFC 2606 保留作示例的域名（本身和子域），以及 AWS 服务和
// Terraform 注册表的固定域名（IAM 服务主体 ecs-tasks.amazonaws.com、
// ECR 公共仓库、lock 文件里的 registry.terraform.io）——这些不是本项目
// 的域名，写死是正常用法。
const ALLOWED_DOMAINS = [
  "example.com",
  "example.org",
  "amazonaws.com",
  "ecr.aws",
  "registry.terraform.io",
];
// 文件名（README.md、task.json 等）也长得像域名：按常见扩展名排除。
const FILE_NAME_LIKE =
  /\.(?:md|tf|tftpl|tfvars|json|ya?ml|sh|ts|js|mjs|hcl|txt)$/;

function isAllowedDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  return (
    FILE_NAME_LIKE.test(lower) ||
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

  it("AWS 服务域名、示例域名本身、文件名不误报", () => {
    const clean = [
      'principal = "ecs-tasks.amazonaws.com"',
      'logs = "logs.ap-southeast-6.amazonaws.com"',
      'image = "public.ecr.aws/x/y"',
      'source = "registry.terraform.io/hashicorp/aws"',
      'domain_name = "example.com"',
      'doc = "infra/README.md"',
    ].join("\n");
    expect(findHardcodedSecrets(clean)).toEqual([]);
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
 * 含 secretsmanager:GetSecretValue 的策略块：Resource 必须引用
 * aws_secretsmanager_secret.app.arn，块里不许出现通配 "*"。
 * 一个这样的策略块都没有也算违规（fail-closed）。
 */
export function getSecretValuePolicyViolations(tf: string): string[] {
  const violations: string[] = [];
  let found = false;
  for (const match of tf.matchAll(POLICY_BLOCK)) {
    const body = match[1];
    if (!body.includes("secretsmanager:GetSecretValue")) continue;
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
 * 挂了一次性任务定义的服务：oneoff 供 run-task --overrides 用，挂上
 * 服务就会常驻多份，跑重复的命令。
 */
export function servicesRunningOneoff(tf: string): string[] {
  const violations: string[] = [];
  for (const service of resourceBlocks(tf, "aws_ecs_service")) {
    if (service.body.includes("aws_ecs_task_definition.oneoff")) {
      violations.push(`${service.name}：服务挂了一次性任务定义`);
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

describe("infra/ 约定：应用运行层（3b：ECR / ALB / ECS / Secrets Manager）", () => {
  // 先防空跑：解析出的块数、名字数都 >0，下面的否定断言才不是空过。
  it("解析出的任务定义、服务与监听器都齐（防空跑）", () => {
    const tf = readTfSources();
    expect(taskDefinitionNames(tf)).toEqual(["oneoff", "scheduler", "web"]);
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

  it("目标组健康检查打 /healthz、成功码 200", () => {
    expect(targetGroupHealthCheckViolations(readTfSources())).toEqual([]);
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
  ])("抓到 %s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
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
