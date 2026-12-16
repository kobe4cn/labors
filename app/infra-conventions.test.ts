// infra/ 约定守卫（#1713，#1423 拆 3a），静态扫描 infra/ 下的 Terraform 文件，
// 随 npm run test 一起跑。terraform 本身的 fmt / validate 由 CI 的 terraform
// job 跑（沙箱里没有 terraform，这里也不解析 HCL，只用正则按块切）：
// 1) 不许硬编码密钥、账号 id、真实域名——这些值一律走 variable 由人传入；
// 2) 安全组最小放行：RDS 入站只收 ECS、ECS 入站只收 ALB，都不开 CIDR 段。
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
