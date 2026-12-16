// infra/ 约定守卫（#1713，#1423 拆 3a），静态扫描 infra/ 下的 Terraform 文件，
// 随 npm run test 一起跑。terraform 本身的 fmt / validate 由 CI 的 terraform
// job 跑（沙箱里没有 terraform，这里也不解析 HCL，只用正则按块切）：
// 1) 不许硬编码密钥、账号 id、真实域名——这些值一律走 variable 由人传入；
// 2) 安全组最小放行：RDS 入站只收 ECS、ECS 入站只收 ALB，都不开 CIDR 段。
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative } from "node:path";
import { describe, expect, it } from "vitest";

const infraUrl = new URL("../infra/", import.meta.url);
const infraPath = fileURLToPath(infraUrl);

// 参加约定扫描的文件：Terraform 源文件、tfvars 样例和说明文档。
// .terraform/ 是 init 后的插件缓存目录，跳过。
function listInfraFiles(): string[] {
  return readdirSync(infraUrl, { encoding: "utf8", recursive: true })
    .filter(
      (entry) =>
        /\.(tf|example|md)$/.test(entry) &&
        !entry.split(/[\\/]/).includes(".terraform"),
    )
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

// 只放行 RFC 2606 保留作示例的域名。
const ALLOWED_DOMAIN_SUFFIXES = [".example.com", ".example.org"];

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
      if (!ALLOWED_DOMAIN_SUFFIXES.some((suffix) => domain.endsWith(suffix))) {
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
  /resource\s+"aws_vpc_security_group_ingress_rule"\s+"[^"]+"\s*\{([\s\S]*?)\n\}/g;
// security_group_id 前加词边界：referenced_security_group_id 里也含这个
// 子串，不能混。owner 正则不给 /g，exec 用完即弃，避开 lastIndex 问题。
const RULE_OWNER = /\bsecurity_group_id\s*=\s*aws_security_group\.(\w+)\.id/;
const RULE_REFERENCED =
  /\breferenced_security_group_id\s*=\s*aws_security_group\.(\w+)\.id/g;
const RULE_CIDR = /\bcidr_ipv[46]\s*=\s*"([^"]+)"/g;

/**
 * 在一段 Terraform 文本里找出某个安全组的全部入站来源：
 * referenced 是它引用的安全组名（referenced_security_group_id），
 * cidrs 是它直接放行的 CIDR 段（cidr_ipv4 / cidr_ipv6）。
 * 没有规则时两个列表都为空。
 */
export function ingressSources(
  tf: string,
  sgName: string,
): { referenced: string[]; cidrs: string[] } {
  const referenced: string[] = [];
  const cidrs: string[] = [];
  for (const block of tf.matchAll(INGRESS_RULE_BLOCK)) {
    const body = block[1];
    if (RULE_OWNER.exec(body)?.[1] !== sgName) continue;
    for (const match of body.matchAll(RULE_REFERENCED)) {
      referenced.push(match[1]);
    }
    for (const match of body.matchAll(RULE_CIDR)) {
      cidrs.push(match[1]);
    }
  }
  return { referenced, cidrs };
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
  });

  it("ECS 入站只引用 ALB 安全组，不开 CIDR", () => {
    const sources = ingressSources(readTfSources(), "ecs");
    expect(sources.referenced).toEqual(["alb"]);
    expect(sources.cidrs).toEqual([]);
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
    expect(hits.some((hit) => hit.includes(needle)), hits.join("；")).toBe(
      true,
    );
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
