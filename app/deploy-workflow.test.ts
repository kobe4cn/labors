// 部署工作流契约（#1424 拆 4c，#1862 加按 sha 回滚，对应
// .github/workflows/deploy.yml）：只能手动触发、输入确认字串、OIDC 不引
// 长期 key、APP_ORIGIN 一致性先于构建、先迁移再更新服务、更新后确认
// rolloutState、第三方 action 固定到 sha、checkout 不留凭据；回滚走可选
// 输入 image_tag（不构建不跑迁移）。仓库没有 yaml 解析库，照
// app/dockerfile.test.ts 的做法按行 / 正则断言文本；每条断言写成接收文本
// 的纯函数，下面配坏样例（删掉 / 换掉对应内容）证明会变红，写法同
// app/infra-conventions.test.ts 的 README 契约。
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
  // 回滚输入给了就用它、没给落到 github.sha：镜像仍与提交一一对应。
  if (!/^ {6}IMAGE_TAG: \$\{\{ inputs\.image_tag \|\| github\.sha \}\}$/m.test(text))
    violations.push(
      "IMAGE_TAG 不是 inputs.image_tag || github.sha（回滚用旧 sha、正常部署用提交 sha）",
    );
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
  // 拦下空 APP_ORIGIN 之后必须紧跟 exit 1（间隔一行 echo 也认），写法同
  // 迁移退出码那条：只有 if 没有 exit 1 等于不拦。
  if (
    !/\[ -z "\$EXPECTED_APP_ORIGIN" \]; then\n(?:[^\n]*\n)?\s*exit 1$/m.test(
      text,
    )
  )
    violations.push("空的 APP_ORIGIN 没有紧跟 exit 1（不构建、不部署）");
  if (!text.includes('[ "$origin" = "$EXPECTED_APP_ORIGIN" ]'))
    violations.push(
      "一致性检查没有比对运行时 origin 与 EXPECTED_APP_ORIGIN（比对句被改掉就会放行不一致的配置）",
    );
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
// 分支检查要排在 OIDC 登录之前：不是 main 就别去换临时凭据。
export function branchViolations(text: string): string[] {
  const violations: string[] = [];
  if (
    !/if \[ "\$GITHUB_REF" != "refs\/heads\/main" \]; then\n(?:[^\n]*\n)?\s*exit 1$/m.test(
      text,
    )
  )
    violations.push("没有拦下非 main 分支的部署");
  const lines = linesOf(text);
  const branchStep = lines.findIndex((line) =>
    line.includes("只允许从 main 部署"),
  );
  const oidcStep = lines.findIndex((line) => line.includes("用 OIDC 登录 AWS"));
  if (branchStep === -1) violations.push("没有只允许从 main 部署的步骤");
  if (oidcStep === -1) violations.push("没有用 OIDC 登录 AWS 的步骤");
  if (branchStep !== -1 && oidcStep !== -1 && branchStep > oidcStep)
    violations.push("分支检查必须排在用 OIDC 登录 AWS 之前（非 main 不换临时凭据）");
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

// checkout 不把 GITHUB_TOKEN 留在运行器上：构建上下文 COPY . 会带上
// .git，凭据跟着进了镜像。with: 与这一行之间允许夹注释。
export function checkoutViolations(text: string): string[] {
  const violations: string[] = [];
  const lines = linesOf(text);
  const step = lines.findIndex((line) => /^ *- name: 检出代码$/.test(line));
  if (step === -1) return ["没有「检出代码」步骤"];
  const withAt = lines.findIndex(
    (line, i) => i > step && i <= step + 5 && /^ {8}with:$/.test(line),
  );
  if (withAt === -1) return ["检出代码步骤没有 with: 配置"];
  const scope = lines.slice(withAt + 1, withAt + 6);
  if (!scope.some((line) => /^ {10}persist-credentials: false\s*(?:#.*)?$/.test(line)))
    violations.push(
      "checkout 没有 persist-credentials: false（不把 GITHUB_TOKEN 留在 .git/config，随构建上下文进镜像）",
    );
  return violations;
}

// 按 sha 回滚（#1862）：可选输入 image_tag（40 位小写十六进制、经 env 传
// 进脚本），查镜像在 tag 不存在时判失败（不代建）；迁移只在正常部署跑，
// 滚动更新回滚也要跑。
export function rollbackViolations(text: string): string[] {
  const violations: string[] = [];
  if (!/^ {6}image_tag:\n(?: {8}[^\n]*\n)* {8}required: false$/m.test(text))
    violations.push("workflow_dispatch 没有可选输入 image_tag（required: false，按 sha 回滚的入口）");
  // 必须用 bash 的 [[ =~ ]] 对整串匹配：grep -qE 按行匹配，多行输入里只要
  // 有一行是 40 位十六进制就会放行。
  if (
    !text.includes(
      'if [ -n "$IMAGE_TAG_INPUT" ] && ! [[ "$IMAGE_TAG_INPUT" =~ ^[0-9a-f]{40}$ ]]; then',
    )
  )
    violations.push(
      "image_tag 没有按 40 位小写十六进制对整串校验格式（只收提交 sha；要用 [[ =~ ]]，不能用按行匹配的 grep）",
    );
  if (!/^ {6}IMAGE_TAG_INPUT: \$\{\{ inputs\.image_tag \}\}$/m.test(text))
    violations.push("image_tag 输入没有经 job env 传进脚本（不能把 ${{ inputs.image_tag }} 直接插值进 run）");
  const lines = linesOf(text);
  const migrate = lines.findIndex((line) =>
    /^ *- name: 跑一次性迁移任务$/.test(line),
  );
  if (migrate === -1) {
    violations.push("没有跑一次性迁移任务步骤");
  } else if ((lines[migrate + 1] ?? "").trim() !== "if: inputs.image_tag == ''") {
    violations.push("迁移步骤没有 if: inputs.image_tag == ''（回滚时不跑迁移）");
  }
  const update = lines.findIndex((line) =>
    /^ *- name: 滚动更新 scheduler 与 web$/.test(line),
  );
  if (update === -1) {
    violations.push("没有滚动更新 scheduler 与 web 步骤");
  } else if (/^\s*if:/.test(lines[update + 1] ?? "")) {
    violations.push("滚动更新步骤不能带跳过条件（回滚也要更新服务）");
  }
  if (!/没有这个 tag[^\n]*\n\s*exit 1$/m.test(text))
    violations.push("查镜像步骤在 ECR 里没有这个 tag 时没有判失败（回滚不代建镜像）");
  // 条件也要锁住：删掉或写反，回滚就会掉进构建，把 HEAD 的代码打上旧 sha
  // 推进 IMMUTABLE 仓库，那个 tag 从此被污染。
  if (
    !/^ *if \[ -n "\$IMAGE_TAG_INPUT" \]; then\n *echo "ECR 里没有这个 tag/m.test(
      text,
    )
  )
    violations.push(
      '查镜像步骤的「没有这个 tag 就中止」没有用 [ -n "$IMAGE_TAG_INPUT" ] 限定在回滚时',
    );
  // 回滚运行顶部的提交是 main 的 HEAD，标题里要带上实际部署的 image_tag。
  if (!/^run-name: [^\n]*inputs\.image_tag/m.test(text))
    violations.push(
      "工作流没有 run-name 把 image_tag 带进运行标题（回滚运行认不出部署的是哪个镜像）",
    );
  return violations;
}

// ---- docs/runbook.md 的部署 / 回滚 / 破坏性迁移三节（#1862）--------------

const runbook = readFileSync(
  new URL("../docs/runbook.md", import.meta.url),
  "utf8",
);

const RUNBOOK_DEPLOY_HEADING = "## 部署（#1424）";
const RUNBOOK_ROLLBACK_HEADING = "## 回滚（#1424）";
const RUNBOOK_MIGRATION_HEADING = "## 破坏性迁移（#1424）";
const RUNBOOK_CONFIG_HEADING = "## 上线配置（#1422）";
const RUNBOOK_SCHEDULER_HEADING = "## 定时推进调度进程（#560）";
// 回滚一节的固定句子：只回滚代码、不动数据库，是「迁移只新增」前提的
// 对外承诺，钉死原文防止被改弱。
const ROLLBACK_FIXED_SENTENCE = "回滚只回滚代码，不回滚迁移。";
const BANK_ENCRYPTION_SECTION =
  "Worker 银行账号加密：密钥轮换、部署顺序与回滚（#1329、#1669）";

// 吃文本的切节 helper：env-production-example.test.ts 的 runbookSection
// 直接读文件、未导出，这里重写一份按参数吃文本的小版。
function runbookSectionOf(text: string, heading: string): string {
  const lines = linesOf(text);
  const start = lines.indexOf(heading);
  if (start === -1) return "";
  const end = lines.findIndex(
    (line, i) => i > start && line.startsWith("## "),
  );
  return lines.slice(start, end === -1 ? lines.length : end).join("\n");
}

export function runbookDeploySectionsViolations(text: string): string[] {
  const violations: string[] = [];
  const lines = linesOf(text);
  const configAt = lines.indexOf(RUNBOOK_CONFIG_HEADING);
  const deployAt = lines.indexOf(RUNBOOK_DEPLOY_HEADING);
  const rollbackAt = lines.indexOf(RUNBOOK_ROLLBACK_HEADING);
  const migrationAt = lines.indexOf(RUNBOOK_MIGRATION_HEADING);
  for (const [heading, at] of [
    [RUNBOOK_DEPLOY_HEADING, deployAt],
    [RUNBOOK_ROLLBACK_HEADING, rollbackAt],
    [RUNBOOK_MIGRATION_HEADING, migrationAt],
  ] as const) {
    if (at === -1) violations.push(`runbook 缺「${heading}」这一节`);
    else if (configAt !== -1 && at < configAt)
      violations.push(`「${heading}」要排在「上线配置」之后`);
  }
  if (deployAt !== -1 && rollbackAt !== -1 && deployAt > rollbackAt)
    violations.push("「部署」要排在「回滚」之前");
  if (rollbackAt !== -1 && migrationAt !== -1 && rollbackAt > migrationAt)
    violations.push("「回滚」要排在「破坏性迁移」之前");
  return violations;
}

export function runbookRollbackViolations(text: string): string[] {
  const violations: string[] = [];
  const section = runbookSectionOf(text, RUNBOOK_ROLLBACK_HEADING);
  if (!section) return ["runbook 缺「回滚（#1424）」这一节"];
  const flat = section.replace(/\n/g, "");
  if (!flat.includes(ROLLBACK_FIXED_SENTENCE))
    violations.push("回滚一节没有写明「只回滚代码，不回滚迁移」的固定句子");
  if (!flat.includes("ecr_keep_images"))
    violations.push("回滚一节没有写明范围是 ECR 保留的最近 ecr_keep_images 个镜像");
  if (!flat.includes("image_tag"))
    violations.push("回滚一节没有写用 image_tag 输入旧 sha 重跑工作流");
  if (!flat.includes("describe-task-definition"))
    violations.push(
      "回滚一节没有写怎么查线上实际在跑的镜像 tag（回滚运行顶部的提交不是部署的镜像）",
    );
  return violations;
}

// GitHub 给标题生成锚点的规则：转小写，去掉标点（含全角标点），空格换成 -。
export function githubHeadingAnchor(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

const BANK_ENCRYPTION_ANCHOR = githubHeadingAnchor(BANK_ENCRYPTION_SECTION);
const DROP_COLUMN_0063_SECTION = "删列迁移 0063 的上线方式";
const DROP_COLUMN_0063_ANCHOR = githubHeadingAnchor(DROP_COLUMN_0063_SECTION);

export function runbookDestructiveMigrationViolations(text: string): string[] {
  const violations: string[] = [];
  const section = runbookSectionOf(text, RUNBOOK_MIGRATION_HEADING);
  if (!section) return ["runbook 缺「破坏性迁移（#1424）」这一节"];
  // runbook 中文段落按固定宽度硬换行，比对前把换行去掉（链接文字可能被折行）。
  const flat = section.replace(/\n/g, "");
  // 全文所有标题转成锚点，链接目标必须落在真实存在的标题上。
  const anchors = new Set(
    linesOf(text)
      .filter((line) => /^#{1,6} /.test(line))
      .map((line) => githubHeadingAnchor(line.replace(/^#{1,6} /, ""))),
  );
  for (const [title, anchor] of [
    [BANK_ENCRYPTION_SECTION, BANK_ENCRYPTION_ANCHOR],
    [DROP_COLUMN_0063_SECTION, DROP_COLUMN_0063_ANCHOR],
  ] as const) {
    if (!flat.includes(`](#${anchor})`))
      violations.push(`破坏性迁移一节没有锚点链接 ](#${anchor})（指向「${title}」）`);
    else if (!anchors.has(anchor))
      violations.push(`破坏性迁移一节的锚点链接 #${anchor} 在 runbook 里没有对应标题「${title}」`);
  }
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

// 分支检查整段（含完整 if…exit 1）挪到 OIDC 步骤之后：退出码那条正则
// 仍命中，只有顺序断言变红。
const branchAfterOidc = [
  "jobs:",
  "  deploy:",
  "    steps:",
  "      - name: 用 OIDC 登录 AWS",
  "        uses: aws-actions/configure-aws-credentials@61815dcd50bd041e203e49132bacad1fd04d2708 # v5.1.1",
  "      - name: 只允许从 main 部署",
  "        run: |",
  '          if [ "$GITHUB_REF" != "refs/heads/main" ]; then',
  '          echo "只能从 main 部署（当前 $GITHUB_REF），部署中止。"',
  "          exit 1",
  "          fi",
].join("\n");

// 把部署 / 回滚 / 破坏性迁移三节整块挪到「上线配置」之前（runbook 坏样例）。
function runbookWithSectionsBeforeConfig(): string {
  const block = runbook.slice(
    runbook.indexOf(RUNBOOK_DEPLOY_HEADING),
    runbook.indexOf(RUNBOOK_SCHEDULER_HEADING),
  );
  return runbook
    .replace(block, "")
    .replace(RUNBOOK_CONFIG_HEADING, block + RUNBOOK_CONFIG_HEADING);
}

// 只把 runbook 某一节里的 needle 换成 replacement（别的节出现同样的词不动）。
function replaceInSection(text: string, heading: string, needle: string, replacement: string): string {
  const section = runbookSectionOf(text, heading);
  if (!section.includes(needle)) return text;
  return text.replace(section, section.replace(needle, replacement));
}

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
    expect(checkoutViolations(workflow)).toEqual([]);
    expect(rollbackViolations(workflow)).toEqual([]);
  });

  it("runbook 的部署 / 回滚 / 破坏性迁移三节全部检查通过（#1862）", () => {
    expect(runbookDeploySectionsViolations(runbook)).toEqual([]);
    expect(runbookRollbackViolations(runbook)).toEqual([]);
    expect(runbookDestructiveMigrationViolations(runbook)).toEqual([]);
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
      workflow.replace(
        "      IMAGE_TAG: ${{ inputs.image_tag || github.sha }}",
        "      IMAGE_TAG: latest",
      ),
      buildViolations,
      "github.sha",
    ],
    [
      "job env 删掉 EXPECTED_APP_ORIGIN",
      workflow.replace("      EXPECTED_APP_ORIGIN: ${{ vars.APP_ORIGIN }}\n", ""),
      buildViolations,
      "job env 没有 EXPECTED_APP_ORIGIN",
    ],
    [
      "空的 APP_ORIGIN 不判 exit 1",
      workflow.replace(
        'echo "environment var APP_ORIGIN 没有配置，中止（不构建、不部署）" >&2\n            exit 1',
        'echo "environment var APP_ORIGIN 没有配置，中止（不构建、不部署）" >&2',
      ),
      buildViolations,
      "没有紧跟 exit 1",
    ],
    [
      "一致性检查不比对 origin 与 EXPECTED_APP_ORIGIN",
      workflow.replace('[ "$origin" = "$EXPECTED_APP_ORIGIN" ]', '[ "$origin" != "" ]'),
      buildViolations,
      "比对运行时",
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
      "分支检查拦下后不 exit 1",
      workflow.replace(
        'echo "只能从 main 部署（当前 $GITHUB_REF），部署中止。"\n            exit 1',
        'echo "只能从 main 部署（当前 $GITHUB_REF），部署中止。"',
      ),
      branchViolations,
      "非 main",
    ],
    [
      "分支检查排在 OIDC 登录之后",
      branchAfterOidc,
      branchViolations,
      "排在用 OIDC 登录 AWS 之前",
    ],
    [
      "checkout 保留凭据",
      workflow.replace("persist-credentials: false", "persist-credentials: true"),
      checkoutViolations,
      "persist-credentials: false",
    ],
    [
      "删掉 image_tag 输入",
      workflow.replace("      image_tag:\n", ""),
      rollbackViolations,
      "可选输入 image_tag",
    ],
    [
      "image_tag 格式校验放宽",
      workflow.replace("=~ ^[0-9a-f]{40}$ ]]", "=~ ^[0-9a-f]{8}$ ]]"),
      rollbackViolations,
      "40 位小写十六进制",
    ],
    [
      "image_tag 格式校验按行匹配（多行输入能混过）",
      workflow.replace(
        '! [[ "$IMAGE_TAG_INPUT" =~ ^[0-9a-f]{40}$ ]]',
        "! grep -qE '^[0-9a-f]{40}$' <<<\"$IMAGE_TAG_INPUT\"",
      ),
      rollbackViolations,
      "整串",
    ],
    [
      "image_tag 直接插值进脚本",
      workflow.replace("      IMAGE_TAG_INPUT: ${{ inputs.image_tag }}\n", ""),
      rollbackViolations,
      "经 job env 传进脚本",
    ],
    [
      "迁移步骤不带跳过条件",
      workflow.replace("        if: inputs.image_tag == ''\n", ""),
      rollbackViolations,
      "回滚时不跑迁移",
    ],
    [
      "滚动更新也按回滚跳过",
      workflow.replace(
        "      - name: 滚动更新 scheduler 与 web\n",
        "      - name: 滚动更新 scheduler 与 web\n        if: inputs.image_tag == ''\n",
      ),
      rollbackViolations,
      "不能带跳过条件",
    ],
    [
      "回滚 tag 不存在不判失败",
      workflow.replace(
        'echo "ECR 里没有这个 tag：$IMAGE_TAG（回滚要求镜像已在 ECR 里，工作流不代建），部署中止。" >&2\n              exit 1',
        'echo "ECR 里没有这个 tag：$IMAGE_TAG（回滚要求镜像已在 ECR 里，工作流不代建），部署中止。" >&2',
      ),
      rollbackViolations,
      "没有这个 tag",
    ],
    [
      "没有这个 tag 的中止条件写反（正常部署被拦、回滚掉进构建）",
      workflow.replace(
        '            if [ -n "$IMAGE_TAG_INPUT" ]; then\n              echo "ECR 里没有这个 tag',
        '            if [ -z "$IMAGE_TAG_INPUT" ]; then\n              echo "ECR 里没有这个 tag',
      ),
      rollbackViolations,
      "限定在回滚时",
    ],
    [
      "删掉 run-name",
      workflow.replace(/^run-name: .*\n/m, ""),
      rollbackViolations,
      "run-name",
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
    [
      "runbook 删掉「部署」节标题",
      runbook.replace(RUNBOOK_DEPLOY_HEADING, "## 部署（旧文归档）"),
      runbookDeploySectionsViolations,
      "缺",
    ],
    [
      "runbook 三节挪到「上线配置」之前",
      runbookWithSectionsBeforeConfig(),
      runbookDeploySectionsViolations,
      "之后",
    ],
    [
      "runbook 回滚节删掉固定句子",
      replaceInSection(
        runbook,
        RUNBOOK_ROLLBACK_HEADING,
        ROLLBACK_FIXED_SENTENCE,
        "回滚只回滚代码。",
      ),
      runbookRollbackViolations,
      "固定句子",
    ],
    [
      "runbook 回滚节删掉 ecr_keep_images",
      replaceInSection(
        runbook,
        RUNBOOK_ROLLBACK_HEADING,
        "ecr_keep_images",
        "保留的镜像个数",
      ),
      runbookRollbackViolations,
      "ecr_keep_images",
    ],
    [
      "runbook 回滚节不写怎么查线上镜像",
      replaceInSection(
        runbook,
        RUNBOOK_ROLLBACK_HEADING,
        "describe-task-definition",
        "查任务定义",
      ),
      runbookRollbackViolations,
      "线上实际在跑的镜像",
    ],
    [
      "runbook 破坏性迁移节银行账号加密链接目标改错",
      replaceInSection(
        runbook,
        RUNBOOK_MIGRATION_HEADING,
        `](#${BANK_ENCRYPTION_ANCHOR})`,
        "](#不存在的节)",
      ),
      runbookDestructiveMigrationViolations,
      "锚点链接 ](#worker-银行账号加密",
    ],
    [
      "runbook 破坏性迁移节删掉「删列迁移 0063 的上线方式」链接目标",
      replaceInSection(
        runbook,
        RUNBOOK_MIGRATION_HEADING,
        `](#${DROP_COLUMN_0063_ANCHOR})`,
        "]",
      ),
      runbookDestructiveMigrationViolations,
      "锚点链接 ](#删列迁移-0063-的上线方式)",
    ],
    [
      "runbook 删列迁移 0063 标题改名（链接悬空）",
      runbook.replace(
        `### ${DROP_COLUMN_0063_SECTION}\n`,
        "### 删列迁移的上线方式\n",
      ),
      runbookDestructiveMigrationViolations,
      "没有对应标题",
    ],
  ])("抓到：%s", (_name, sample, check, needle) => {
    const violations = check(sample);
    expect(
      violations.some((violation) => violation.includes(needle)),
      violations.join("；"),
    ).toBe(true);
  });
});
