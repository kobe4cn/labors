// 部署工作流契约（#1424 拆 4c，对应 .github/workflows/deploy.yml）：只能
// 手动触发、输入确认字串、OIDC 不引长期 key、APP_ORIGIN 一致性先于构建、
// 先迁移再更新服务、更新后确认 rolloutState、第三方 action 固定到 sha。
// 仓库没有 yaml 解析库，照 app/dockerfile.test.ts 的做法按行 / 正则断言
// 文本；每条断言写成接收文本的纯函数，下面配坏样例（删掉 / 换掉对应内容）
// 证明会变红，写法同 app/infra-conventions.test.ts 的 README 契约。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);

const linesOf = (text: string) => text.split("\n");

// on: 块里的顶层触发器（两格缩进的键）：只许 workflow_dispatch。
function onTriggers(text: string): string[] {
  const lines = linesOf(text);
  const start = lines.indexOf("on:");
  if (start === -1) return [];
  const triggers: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[A-Za-z_]/.test(lines[i])) break;
    const key = /^ {2}([A-Za-z_-]+):/.exec(lines[i])?.[1];
    if (key) triggers.push(key);
  }
  return triggers;
}

// 部署只能人来按：出现 push / pull_request / schedule 都报。
export function triggerViolations(text: string): string[] {
  const violations: string[] = [];
  const triggers = onTriggers(text);
  if (!triggers.includes("workflow_dispatch"))
    violations.push("on: 没有 workflow_dispatch：部署工作流必须只能手动触发");
  for (const banned of ["push", "pull_request", "schedule"]) {
    if (triggers.includes(banned))
      violations.push(`on: 出现 ${banned}：部署工作流只许手动触发`);
  }
  return violations;
}

export function confirmCheckViolations(text: string): string[] {
  const violations: string[] = [];
  if (!/^ {6}confirm:/m.test(text))
    violations.push("workflow_dispatch 没有定义 input confirm（部署必须输入确认字串）");
  if (!text.includes("inputs.confirm"))
    violations.push("没有步骤读取 inputs.confirm");
  if (!text.includes('!= "deploy"'))
    violations.push("没有校验 confirm 必须等于 deploy 的分支");
  return violations;
}

// 只用 OIDC：id-token 写权限 + role-to-assume，全文不许出现长期 key。
export function oidcViolations(text: string): string[] {
  const violations: string[] = [];
  if (!/^ {6}id-token: write$/m.test(text))
    violations.push("job 权限没有 id-token: write（OIDC 换临时凭据必需）");
  if (!text.includes("role-to-assume"))
    violations.push("configure-aws-credentials 没有用 role-to-assume（OIDC 角色）");
  for (const banned of [
    "aws-access-key-id",
    "aws-secret-access-key",
    "AWS_SECRET_ACCESS_KEY",
  ]) {
    if (text.includes(banned))
      violations.push(`出现 ${banned}：部署不引入长期 AWS key`);
  }
  return violations;
}

// 部署角色信任策略按 environment:production 精确匹配（infra/github-oidc.tf）。
export function environmentViolations(text: string): string[] {
  const violations: string[] = [];
  if (!/^ {4}environment: production$/m.test(text))
    violations.push("job 没有写 environment: production（部署角色只信任 production environment）");
  return violations;
}

export function buildViolations(text: string): string[] {
  const violations: string[] = [];
  if (!text.includes("${{ github.sha }}"))
    violations.push("镜像 tag 没有用 github.sha（镜像与提交一一对应）");
  // 构建参数与一致性检查读同一个 env（= vars.APP_ORIGIN），不直接插值进脚本。
  if (!/^ {6}EXPECTED_APP_ORIGIN: \$\{\{ vars\.APP_ORIGIN \}\}$/m.test(text))
    violations.push(
      "job env 没有 EXPECTED_APP_ORIGIN: ${{ vars.APP_ORIGIN }}（三处同值的来源）",
    );
  const buildArgLine = linesOf(text).find((line) =>
    line.includes("--build-arg"),
  );
  if (
    !buildArgLine ||
    !buildArgLine.includes('"APP_ORIGIN=$EXPECTED_APP_ORIGIN"')
  )
    violations.push(
      '构建命令没有用 "APP_ORIGIN=$EXPECTED_APP_ORIGIN" 作为 --build-arg（三处同值、不插值）',
    );
  if (!text.includes('[ -z "$EXPECTED_APP_ORIGIN" ]'))
    violations.push("一致性检查没有先拦下空的 APP_ORIGIN");
  const lines = linesOf(text);
  const consistency = lines.findIndex((line) =>
    /^ *- name: APP_ORIGIN 一致性检查$/.test(line),
  );
  const build = lines.findIndex((line) =>
    /^ *- name: 构建并推镜像$/.test(line),
  );
  if (consistency === -1)
    violations.push("没有 APP_ORIGIN 一致性检查步骤");
  if (build === -1)
    violations.push("没有构建并推镜像步骤");
  if (consistency !== -1 && build !== -1 && consistency > build)
    violations.push("一致性检查必须在构建之前（不一致就失败、不推镜像）");
  return violations;
}

// 迁移先于第一次 update-service，且要检查迁移任务的退出码（非 0 即失败、
// 不更新服务）。
export function migrationOrderViolations(text: string): string[] {
  const violations: string[] = [];
  const lines = linesOf(text);
  // 只认真正起任务的 run-task 那一行，注释里提到 migrate-cli.js 不算。
  const migrate = lines.findIndex(
    (line) =>
      !line.trimStart().startsWith("#") && line.includes("aws ecs run-task"),
  );
  const firstUpdate = lines.findIndex((line) => line.includes("update-service"));
  if (migrate === -1)
    violations.push("没有 aws ecs run-task 起一次性迁移任务");
  if (!text.includes('"command":["node","build/scheduler/migrate-cli.js"]'))
    violations.push(
      "一次性任务的 command 不是 node build/scheduler/migrate-cli.js",
    );
  if (firstUpdate === -1)
    violations.push("没有 update-service（不更新服务的工作流没有意义）");
  if (migrate !== -1 && firstUpdate !== -1 && migrate > firstUpdate)
    violations.push("迁移任务必须在第一次 update-service 之前（迁移失败不更新服务）");
  if (
    !/if \[ "\$exit_code" != "0" \]; then\n(?:[^\n]*\n)?\s*exit 1$/m.test(text)
  )
    violations.push("没有检查迁移任务的 exitCode（非 0 判部署失败并 exit 1）");
  if (!text.includes("jq -r '.exitCode // \"null\"'"))
    violations.push("exitCode 为空（任务没起来）时没有当成失败");
  if (!text.includes("aws ecs wait tasks-stopped"))
    violations.push("没有等迁移任务停止（wait tasks-stopped）就判结果");
  if (!/\[ "\$task_arn" = "None" \]; then\n(?:[^\n]*\n)?\s*exit 1$/m.test(text))
    violations.push("run-task 没返回任务（tasks 为空）时没有判失败");
  return violations;
}

// services-stable 在 circuit breaker 回滚后也返回成功，必须另查 rolloutState。
export function rolloutCheckViolations(text: string): string[] {
  const violations: string[] = [];
  if (!text.includes("rolloutState"))
    violations.push("没有检查部署的 rolloutState（circuit breaker 回滚后 services-stable 也成功）");
  if (!text.includes('"COMPLETED"'))
    violations.push('rolloutState 没有比对 "COMPLETED"');
  if (!text.includes('[ "$primary_arn" != "$new_arn" ]'))
    violations.push(
      "没有核对 PRIMARY 部署指向刚注册的新版本（回滚后 PRIMARY 是旧版本）",
    );
  return violations;
}

// 同一时间只跑一个部署，后来的排队、不取消进行中的部署（迁移跑一半被取消）。
export function concurrencyViolations(text: string): string[] {
  const violations: string[] = [];
  if (
    !/^concurrency:\n {2}group: deploy-production\n {2}cancel-in-progress: false$/m.test(
      text,
    )
  )
    violations.push(
      "没有 concurrency（group: deploy-production、cancel-in-progress: false）",
    );
  if (!/^permissions:\n {2}contents: read\n\n/m.test(text))
    violations.push("顶层 permissions 不是只有 contents: read");
  return violations;
}

// 只从 main 部署（工作流侧兜底；真正的约束是 environment 的分支策略）。
export function branchViolations(text: string): string[] {
  const violations: string[] = [];
  if (
    !/if \[ "\$GITHUB_REF" != "refs\/heads\/main" \]; then\n(?:[^\n]*\n)?\s*exit 1$/m.test(
      text,
    )
  )
    violations.push("没有拦下非 main 分支的部署");
  return violations;
}

// AWS CLI 的 --query 是 JMESPath，不是 jq：没有 select()、字段不以 . 开头；
// describe-services / describe-tasks 的输出顶层分别是 services[] / tasks[]，
// 查询必须从这两个键开始（#1752 验收：jq 语法塞进 --query 每次都报错退出）。
export function cliQueryViolations(text: string): string[] {
  const violations: string[] = [];
  const commands = text.split(/(?=aws (?:ecs|ecr) )/);
  for (const command of commands) {
    const sub = /^aws (?:ecs|ecr) ([a-z-]+)/.exec(command)?.[1];
    for (const match of command.matchAll(/--query (['"])(.*?)\1/g)) {
      const query = match[2];
      if (/\bselect\s*\(/.test(query) || /(^|[\s|(\[,])\.[A-Za-z]/.test(query))
        violations.push(`--query 用了 jq 语法（JMESPath 没有 select / 开头的点）：${query}`);
      const top = sub === "describe-services" ? "services" : sub === "describe-tasks" ? "tasks" : null;
      if (top && !query.trimStart().startsWith(top) && !query.trimStart().startsWith("{"))
        violations.push(`aws ecs ${sub} 的 --query 必须从顶层 ${top} 开始：${query}`);
    }
  }
  if (!/deployments\[\?status\s*==\s*'PRIMARY'\]/.test(text))
    violations.push("没有用 JMESPath 过滤 PRIMARY 部署（deployments[?status=='PRIMARY']）");
  return violations;
}

// 第三方 action 固定到 40 位 commit sha，行尾注释写版本（同 ci.yml）。
export function actionPinningViolations(text: string): string[] {
  const violations: string[] = [];
  linesOf(text).forEach((line, index) => {
    if (!/^\s*(?:- )?uses:/.test(line)) return;
    const match = /uses:\s*([\w./-]+)@([0-9a-f]{40})(?:\s+#\s*(v[^\s]+))?\s*$/.exec(
      line,
    );
    if (!match)
      violations.push(`第 ${index + 1} 行 uses: 没固定到 40 位 commit sha：${line.trim()}`);
    else if (!match[3])
      violations.push(`第 ${index + 1} 行 uses: 缺行尾版本注释：${line.trim()}`);
  });
  return violations;
}

// 顺序坏样例（真实文本整块搬动做不出来，手工拼最小样例）。
const buildBeforeConsistency = [
  "jobs:",
  "  deploy:",
  "    steps:",
  "      - name: 构建并推镜像",
  "        run: docker buildx build --build-arg APP_ORIGIN=${{ vars.APP_ORIGIN }} -t img:${{ github.sha }} --push .",
  "      - name: APP_ORIGIN 一致性检查",
  "        run: aws ecs describe-task-definition",
].join("\n");

// 注释里提到 migrate-cli.js 的位置在前，真正的 run-task 挪到更新之后。
const migrateAfterUpdate = [
  "      # 先跑 build/scheduler/migrate-cli.js 再更新服务",
  "      - run: aws ecs update-service --cluster c --service s",
  "      - run: aws ecs run-task --overrides '{\"containerOverrides\":[{\"name\":\"oneoff\",\"command\":[\"node\",\"build/scheduler/migrate-cli.js\"]}]}'",
].join("\n");

describe("部署工作流契约（#1752）", () => {
  it("真实工作流全部检查通过", () => {
    expect(triggerViolations(workflow)).toEqual([]);
    expect(confirmCheckViolations(workflow)).toEqual([]);
    expect(oidcViolations(workflow)).toEqual([]);
    expect(environmentViolations(workflow)).toEqual([]);
    expect(buildViolations(workflow)).toEqual([]);
    expect(migrationOrderViolations(workflow)).toEqual([]);
    expect(rolloutCheckViolations(workflow)).toEqual([]);
    expect(actionPinningViolations(workflow)).toEqual([]);
    expect(cliQueryViolations(workflow)).toEqual([]);
    expect(concurrencyViolations(workflow)).toEqual([]);
    expect(branchViolations(workflow)).toEqual([]);
  });

  it.each<[string, string, (text: string) => string[], string]>([
    [
      "on: 混进 push 触发器",
      workflow.replace("  workflow_dispatch:", "  workflow_dispatch:\n  push:\n    branches: [main]"),
      triggerViolations,
      "push",
    ],
    [
      "on: 删掉 workflow_dispatch",
      workflow.replace("  workflow_dispatch:", "  manual_dispatch:"),
      triggerViolations,
      "workflow_dispatch",
    ],
    [
      "confirm 输入改名",
      workflow.replace("      confirm:", "      confirmed:"),
      confirmCheckViolations,
      "input confirm",
    ],
    [
      "确认字串不比对 deploy",
      workflow.replace('[ "$CONFIRM" != "deploy" ]', '[ "$CONFIRM" != "deployx" ]'),
      confirmCheckViolations,
      "必须等于 deploy",
    ],
    [
      "去掉 id-token: write",
      workflow.replace("      id-token: write\n", ""),
      oidcViolations,
      "id-token: write",
    ],
    [
      "换成长期 access key",
      workflow.replace("role-to-assume", "aws-access-key-id"),
      oidcViolations,
      "长期 AWS key",
    ],
    [
      "environment 改名",
      workflow.replace("    environment: production", "    environment: staging"),
      environmentViolations,
      "environment: production",
    ],
    [
      "镜像 tag 不用提交 sha",
      workflow.replace("      IMAGE_TAG: ${{ github.sha }}", "      IMAGE_TAG: latest"),
      buildViolations,
      "github.sha",
    ],
    [
      "构建不传 APP_ORIGIN",
      workflow.replace(
        '--build-arg "APP_ORIGIN=$EXPECTED_APP_ORIGIN"',
        "--build-arg APP_ORIGIN=placeholder",
      ),
      buildViolations,
      "--build-arg",
    ],
    [
      "构建参数改回直接插值 vars.APP_ORIGIN",
      workflow.replace(
        '--build-arg "APP_ORIGIN=$EXPECTED_APP_ORIGIN"',
        "--build-arg APP_ORIGIN=${{ vars.APP_ORIGIN }}",
      ),
      buildViolations,
      "--build-arg",
    ],
    [
      "不拦空的 APP_ORIGIN",
      workflow.replace(
        'if [ -z "$EXPECTED_APP_ORIGIN" ]; then',
        "if false; then",
      ),
      buildViolations,
      "空的 APP_ORIGIN",
    ],
    [
      "一致性检查步骤改名（找不到）",
      workflow.replace("- name: APP_ORIGIN 一致性检查", "- name: 来源检查"),
      buildViolations,
      "一致性检查",
    ],
    [
      "构建排到一致性检查之前",
      buildBeforeConsistency,
      buildViolations,
      "构建之前",
    ],
    [
      "迁移排到 update-service 之后",
      migrateAfterUpdate,
      migrationOrderViolations,
      "迁移任务必须",
    ],
    [
      "不检查迁移退出码（删掉 if 块，exitCode 字样仍在）",
      workflow.replace(
        /\n *if \[ "\$exit_code" != "0" \]; then\n[^\n]*\n *exit 1\n *fi/,
        "",
      ),
      migrationOrderViolations,
      "exitCode",
    ],
    [
      "退出码为空不当失败",
      workflow.replace(
        "jq -r '.exitCode // \"null\"'",
        "jq -r '.exitCode // 0'",
      ),
      migrationOrderViolations,
      "exitCode 为空",
    ],
    [
      "不等迁移任务停止",
      workflow.replace(/\n *aws ecs wait tasks-stopped[^\n]*/, ""),
      migrationOrderViolations,
      "wait tasks-stopped",
    ],
    [
      "run-task 没返回任务不判失败",
      workflow.replace(' || [ "$task_arn" = "None" ]', ""),
      migrationOrderViolations,
      "tasks 为空",
    ],
    [
      "不核对 PRIMARY 指向新版本",
      workflow.replace(' || [ "$primary_arn" != "$new_arn" ]', ""),
      rolloutCheckViolations,
      "新版本",
    ],
    [
      "去掉 concurrency",
      workflow.replace(/\nconcurrency:\n[^\n]*\n[^\n]*\n/, "\n"),
      concurrencyViolations,
      "concurrency",
    ],
    [
      "concurrency 改成取消进行中的部署",
      workflow.replace("cancel-in-progress: false", "cancel-in-progress: true"),
      concurrencyViolations,
      "concurrency",
    ],
    [
      "顶层 permissions 放宽",
      workflow.replace(
        "permissions:\n  contents: read\n\n",
        "permissions:\n  contents: write\n\n",
      ),
      concurrencyViolations,
      "contents: read",
    ],
    [
      "不拦非 main 分支",
      workflow.replace(
        'if [ "$GITHUB_REF" != "refs/heads/main" ]; then',
        "if false; then",
      ),
      branchViolations,
      "非 main",
    ],
    [
      "不查 rolloutState",
      workflow.replaceAll("rolloutState", "rollout"),
      rolloutCheckViolations,
      "rolloutState",
    ],
    [
      "rolloutState 不比对 COMPLETED",
      workflow.replace('"COMPLETED"', '"FINISHED"'),
      rolloutCheckViolations,
      "COMPLETED",
    ],
    [
      "--query 里写 jq 的 select",
      "aws ecs describe-services --cluster c --services s \\\n  --query 'services[0].deployments[] | select(.status == \"PRIMARY\")' --output json",
      cliQueryViolations,
      "jq 语法",
    ],
    [
      "describe-services 的 --query 不从 services 开始",
      "aws ecs describe-services --cluster c --services s \\\n  --query \"deployments[?status=='PRIMARY'] | [0].rolloutState\" --output text",
      cliQueryViolations,
      "顶层 services",
    ],
    [
      "不过滤 PRIMARY 部署",
      workflow.replace("deployments[?status=='PRIMARY']", "deployments[0]"),
      cliQueryViolations,
      "PRIMARY",
    ],
    [
      "action 用 tag 而不是 sha",
      workflow.replace("@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09", "@v5"),
      actionPinningViolations,
      "40 位 commit sha",
    ],
    [
      "uses: 缺行尾版本注释",
      workflow.replace(" # v5.1.0", ""),
      actionPinningViolations,
      "缺行尾版本注释",
    ],
  ])("抓到：%s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
  });
});
