// Sandcastle 项目配置：编排脚本里随项目变的部分（由 sandpipe onboard 生成，按需修改）。
// 字段说明见 sandpipe 的 docs/config.zh-CN.md。
import { defineProject } from "sandpipe";

export default defineProject({
  // forge: githubForge(),  默认 GitHub（宿主机的 gh）
  // agent 用的 GitHub 机器人账号（.sandcastle/.env 的 GH_TOKEN 属于它），用来区分 agent 和人的评论、标签
  agentLogin: "kyanglei0309-gif",
  // issue、PR、评论和终端输出用什么语言（"zh" / "en"）
  language: "zh",
  // 自动合并：#89（smoke:prod 进 gate 与 CI）、#98（恶意输入用例集与 app/auth 变异测试）完成后打开。
  // 登录、权限、钱、CI、迁移、依赖、页面的改动由下面的 protectedPaths 确定地拦下留 PR，不靠 reviewer 判断。
  autoMerge: true,
  // 合并只等分支保护要求的检查（check），不等 mutation 等非必需检查；CI 中位 22 分钟、最长 29 分钟，
  // 默认 30 分钟上限太紧（同步 main 会让 CI 重跑），放宽到 45 分钟
  mergeRequires: { checks: "required", timeoutMinutes: 45 },
  // 同时实现几张票：受测试依赖的服务（连接数）与机器负载限制
  maxParallel: 6,
  runPolicy: {
    // 限制模式：配了的运行策略落实不了就拒绝启动；删掉这行即兼容模式
    mode: "enforce",
    // 挂载收窄：宿主 .git 只读（只放开提交要写的部分），prep 看不到 .env；删掉这行回到现在的挂载
    mounts: { mode: "minimal" },
    // 内网隔离：只经出口代理访问白名单域名（模型 API、forge、常见包仓库），宿主机上的服务连不上；删掉这行回到现在的网络
    network: { mode: "internal" },
    // 阶段凭据允许清单：写了的阶段只拿列出的键，没写的阶段照旧拿全集。这里只写 gate（门槛、rebase 后的 typecheck 和 main 兜底检查都算）：它只跑 shell 命令，拿不到 GH_TOKEN，也拿不到 .sandcastle/.env 里的其他键，测试要用的键得自己加进清单；install 只拿所有阶段都允许的键，这时拿不到 .env 的键（比如私有包源的 token）。自定义 sandbox 下这一项是「未验证」，enforce 会拒绝启动。
    // 阶段凭据拒绝清单：deny 里写了的阶段从本该拿到的键里再去掉列出的键。review / re-review 用不到 GH_TOKEN——票正文、评论和 PR 意见由编排器在宿主机读好注入，代拍板评论由编排器代发，push 由宿主机做；删掉 deny 即回滚。
    credentials: { allow: { gate: [] }, deny: { review: ["GH_TOKEN"], "re-review": ["GH_TOKEN"] } },
  },

  install: {
    // 沙箱建好后装依赖（容器是 linux，宿主机拷进来的原生包可能用不了）
    onSandboxReady: "npm ci",
    // 不再把宿主机 node_modules 拷进工作目录：npm ci 会先删掉它重装，拷贝白做，并发开工时还会偶尔超过 60 秒限时（CopyToWorktreeTimeoutError）
  },

  isolation: {
    env: (runId) => ({
      // 测试依赖外部服务（数据库、缓存、对象存储）时，在这里给每张票独立的库名 / 前缀（加 runId）。
      SANDCASTLE_RUN_ID: runId,
    }),
    // 测试用 PostgreSQL（#6）：sandpipe 在 Podman 里起一个共享容器，每张票建独立的库和账号，
    // 连接串注入为 DATABASE_URL。镜像与本地开发（Apple container）一致。沙箱网络仍是 internal。
    services: {
      postgres: { image: "docker.io/pgvector/pgvector:pg17-trixie", mode: "shared" },
    },
    // cleanup: async (runId) => { /* 关沙箱后删掉这张票的测试库 */ },
  },

  gate: {
    // 合并门槛：退出码 0 算通过。输出约定（GATE_TIER / GATE_FLAKY，可以不用）见 docs/config.zh-CN.md。
    // GATE_FULL=1（baseline、main 兜底、PR 验收门槛会设）时编排脚本要求全量跑。
    // A 级（纯文案）快速通道（#3326）：scripts/change-tier.mjs 判定 A 时只跑
    // typecheck、字典测试与 build，并输出一行 GATE_TIER；脚本判定不出会自己
    // 回落 full，照旧全量。判定用「本分支相对 main 的工作区改动」。
    // full 末尾跑全量 e2e（scripts/gate-e2e.mjs：和 CI 一样分 4 片依次 npm run e2e -- --shard=i/4，
    // 每片清库重来；一次跑完不分片时 spec 间数据残留会让 main-flow 超时，CI 却是绿的）：改页面没同步
    // main-flow 断言、改数据归属后读取页面坏了这类问题在门槛里就变红、进 fix
    // 会话，不再等 CI 挂了留 PR 给人。失败的 spec 单独重跑一次，重跑通过输出
    // GATE_FLAKY（退出码 0），仍失败则非 0 并逐行列出 spec 路径。
    // full 里不单独跑 npm run build：smoke:prod 第一步（APP_ORIGIN=https://app.example）
    // 和 e2e/run.ts（APP_ORIGIN=随机端口）各自带 APP_ORIGIN 构建，构建坏了两处都会报出来。
    script: () => {
      const full = "npm run typecheck && npm run test && npm run smoke:prod && node scripts/gate-e2e.mjs";
      const i18nOnly =
        'echo "GATE_TIER: selected i18n-only" && npm run typecheck && npx vitest run app/i18n && npm run build';
      return `if [ "$GATE_FULL" != "1" ] && [ "$(node scripts/change-tier.mjs --gate)" = "A" ]; then ${i18nOnly}; else ${full}; fi`;
    },
    testFile: /\S+\.(test|spec)\.[cm]?[jt]sx?/,
    typecheck: "npm run typecheck",
  },

  // 页面文件的路径（按探测到的前端框架给的默认值，按项目实际目录改）：票改到这些文件就算「改了页面」，要做浏览器验收。
  // 测试文件（*.test.* / *.spec.*）不算页面：只改测试不需要重新截图验收
  browser: { pagePaths: [/^app\/(routes|ui)\/(?!.*\.(test|spec)\.[cm]?[jt]sx?$)/, /^app\/root\.tsx$/] },

  // 受保护路径（按探测结果给的默认值：快照、CI workflow、迁移目录……）：票改到命中的文件就不自动合并，留 PR 给人看。lockfile 等需要的自己加，见 sandpipe 的 docs/config.zh-CN.md。
  protectedPaths: [
    /-snapshots\//,
    // CI、流水线配置与项目约定、构建配置
    /^\.github\//,
    /^\.sandcastle\//,
    /^(react-router\.config|vite\.config)\.ts$/,
    // 生产镜像
    /^(Dockerfile|\.dockerignore)$/,
    /^stryker\.config\.mjs$/,
    // 新依赖（供应链）
    /^package(-lock)?\.json$/,
    // 迁移
    /^drizzle\//,
    // 登录、会话、权限、同源检查、环境判断
    /^app\/auth\//,
    /^app\/(http|env)\.server\.ts$/,
    // 钱：账本、金额、状态机（Acceptance / 打回 / Dispute）、应付。
    // marketplace/ 是 #466 从 marketplace.ts 拆出的业务模块目录，保护范围与拆分前一致
    /^app\/core\/(ledger|money|marketplace|acceptance|payable)(\.ts$|\/)/,
    // 页面不在这里：浏览器验收全部通过（无 ❌/⚠、截图未过期、review browser-check 为 done）就自动合并，
    // 不通过时流水线照样留 PR。合并后截图补给人过目。碰到上面登录、钱、迁移、依赖的仍留 PR。
  ],

  // 几张票会同时往末尾追加的索引文件（CHANGELOG、测试目录……），列在这里的不算「改同一个文件」，可以并行。
  appendOnlyFiles: [],
});
