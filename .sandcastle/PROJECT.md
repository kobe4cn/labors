# PROJECT.md（labors）

## 概况

Worko：面向新西兰市场的劳务撮合平台。Requester 发布带一口价的 Job，Worker 按价 Grab 并完成，平台托管资金、按阶段打款。领域术语以根目录 `GLOSSARY.md` 为准。

代码已走出 create-react-router 模板阶段，现有能力：

- 手机号验证码登录（`app/auth/otp*.ts`，路由 `login`、`logout`）。开发和生产都走 AWS 短信，`AWS_SMS_REGION`、`AWS_SMS_ACCESS_KEY_ID`、`AWS_SMS_SECRET_ACCESS_KEY` 缺一个就拒绝启动（#1454），dev 不再把验证码打印到日志；开发和验收取码一律用 `scripts/dev-login-code-cli.ts`（见「浏览器验收」）。
- cookie 会话（`app/auth/session.server.ts`）：cookie 名 `labors_session`，用 `SESSION_SECRET` 签名，跳转地址走 `safeRedirectTo`；改状态 POST 的同源校验在 `app/http.server.ts`。
- 账号与角色：`requireUser` / `requireRole`，各角色命令走 `app/auth/commands.ts` 的 `commandsFor`；测试账号由 `app/db/seed.ts` 建。
- 照片存储（`app/photos/photo-store.server.ts`）：开发和生产都只走 S3 兼容存储，`S3_ENDPOINT`、`S3_BUCKET`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY` 缺一个就拒绝启动（#1357，`S3_REGION` 可选），没有本地磁盘退路；对外路由 `photos/:ref`。
- 界面语言偏好（`app/i18n/`）：目前有 en 和 zh-CN，已登录写 `users.lang`，未登录写 cookie。
- 领域核心在 `app/core/`（marketplace、ledger、payable、money、chat、acceptance，以及 ports 和 fakes——fakes 只给测试用），业务代码只依赖 ports。
- 数据库 PostgreSQL + Drizzle（迁移 `drizzle/0000`–`0005`，`npm run db:migrate`）：适配器 `app/db/postgres-repository.ts`，表有 jobs、assignments、ledger_entries、payouts、system_state、users、chat_messages、otp_challenges。
- UI 在 `app/ui/`：三个角色（Worker / Requester / Operator）的应用外壳和基础组件。
- CI（`.github/workflows/ci.yml`）：push 到 main 和开 PR 时触发，带 PostgreSQL 服务，依次跑 `npm ci`、typecheck、`npm test`、build、`smoke:prod`、e2e（`npm run e2e`，失败时上传 `test-results/`、`playwright-report/` 到 Actions artifact）；另有并行 job 对 `app/auth` 跑 Stryker 变异测试（`npm run test:mutation`）；不跑 docker build。

- 技术栈：TypeScript（strict）、React 19、React Router 8 框架模式（SSR，`react-router.config.ts` 里 `ssr: true`）、Vite 8、Tailwind CSS 4（`@tailwindcss/vite`）、Vitest。包管理用 npm（提交 `package-lock.json`，安装用 `npm ci`）。
- `app/root.tsx`：根布局、全局 ErrorBoundary；`app/routes.ts`：路由表，新页面必须在这里登记；`app/routes/`：路由模块；`app/app.css`：Tailwind 入口。
- 其余模块目录：`app/auth/`（登录与会话）、`app/db/`（数据库）、`app/photos/`（照片）、`app/i18n/`（语言）、`app/core/`（领域核心）、`app/ui/`（组件与外壳），详见上面概况。
- 路径别名 `~/*` 指向 `app/*`（`tsconfig.json`）。
- 路由类型由 `react-router typegen` 生成到 `.react-router/types/`（已忽略，不提交），路由模块用 `import type { Route } from "./+types/<名字>"`。
- `public/`：静态资源。`docs/adr/`：架构决定。`docs/research/`：调研报告（支付托管、CCA Retention、微信小程序）。`docs/agents/`：agent skills 的约定（issue tracker、triage 标签、领域文档）。
- `Dockerfile`：生产镜像（`npm ci` → `npm run build` → `npm run start`）。构建时必须传 `--build-arg APP_ORIGIN=https://host`（不传构建直接失败）；运行阶段带 `NODE_ENV=production`。

## 开发命令

- 类型检查：`npm run typecheck`（先 `react-router typegen` 再 `tsc`；新增或改名路由后必须跑，否则 `./+types/*` 找不到）。
- 跑全部测试：`npm run test`；跑单个测试文件：`npx vitest run --reporter=dot <file>`（只打失败用例，少占上下文）。
- 构建：`npm run build`（提交前跑一次，确认 SSR 构建通过）。
- schema 与迁移快照一致性：`npm run db:check-drift`（CI 的 check job 在 typecheck 之前也跑这一步）。在临时目录副本上跑一次 `drizzle-kit generate`，schema 改了没跑 `db:generate` 时以非零码退出。局限：查不出手改的**旧**快照（例如只改 `drizzle/meta/0005_snapshot.json` 且结构仍合法——快照 id 是随机 UUID 不是内容哈希，改完照样报一致），`drizzle-kit check` 也查不出来，只能靠 review（为什么选「写明局限」而不是补跑 `drizzle-kit check`，见 #218 的 `sandcastle:decided` 评论）。
- 不使用 lint / formatter（已决定，暂不引入 ESLint、Prettier），以 typecheck 和测试为准；不要自行引入，也不要引入票里没要求的新依赖。

## 测试

- 框架是 Vitest，没有单独的 `vitest.config.*`，沿用 `vite.config.ts`。测试文件分布在 `app/` 各模块旁；PostgreSQL 用例的共用夹具（`describePg`、`pgTestUrl`、`truncateAll`）在 `app/db/test-db.ts`。
- 测试文件与被测模块放在同一目录，命名 `<模块>.test.ts(x)`（门槛按 `*.test.*` / `*.spec.*` 识别测试文件）。
- 业务规则（金额拆分、状态流转等）先抽成 `app/` 下的纯函数再测，不要只靠页面测试覆盖。
- 处理不可信输入的票（跳转地址、手机号、语言、照片 ref、文件名、金额……），准备阶段就在验收标准里逐条列出要挡的输入类别和预期结果，至少包括：控制字符（TAB/LF/CR/NUL 等 C0 和 DEL）、反斜杠、`//` 开头、全角或其他非 ASCII 的近形字符（全角斜杠等）、空串、超长串、非字符串。实现时直接复用共用的恶意输入用例集 `app/test/malicious-inputs.ts`：按类别导出带 `label` 的只读用例数组——`controlChars`（C0 控制字符和 DEL）、`slashBackslash`（反斜杠和斜杠组合）、`protocolAndAt`（协议和 `@` 形式）、`nonAsciiLookalikes`（非 ASCII 近形字符）、`emptyAndLong`（空串、只有空白、超长串）、`nonStrings`（非字符串，含只有一个合法值的数组），另有合并的 `allMaliciousStrings`。新校验函数的测试照 `app/test/malicious-inputs.test.ts` 接：每个函数一个 `describe`、每个类别一个 `it.each`，断言回落到安全值或校验失败；不要在别的模块测试里再抄一套用例。
- 安全检查的测试要「去掉检查就变红」：只测正常输入、或只测框架本身会挡的输入，不算覆盖。
- 新增路由时，同一张票里把它加进 `scripts/smoke-prod.ts` 的地址泄露检查清单 `leakPaths`（`smoke:prod` 会比对 `app/routes.ts`，漏加直接失败，#179）。
- 权限门禁的测试至少覆盖：每个不该进的角色得 403，页面请求和对应的 `.data` 请求都要测；同一角色的每个权限档位（Operator 目前是 general / finance）各测一次放行或 403；权限列为空值和脏值（大小写不同、带空格、未知值）时按最小权限处理（造脏值需临时去约束，见下一条）。`requireOperator` 不要传 `"general"`——它等于不传，区分不出权限。
- 迁移里给已有数据加 CHECK / NOT NULL / UNIQUE 约束时，PR 说明里附一条预检 SQL（找出会让迁移失败的行）：`drizzle-kit migrate` 撞上约束只返回 exit 1、不打印原因（#216）。
- 测试里要临时改共享测试库的结构（DROP / ADD 约束等）时，放进事务或 `finally` 里恢复，进程中途被杀也不能让测试库一直缺约束。
- 生产里走不到的路径（例如支付网关未接入时发布直接 503），在 PR 的 Browser check 里写明「生产走不到、截图来自开发服务」，并在对应 issue 记一条接入后补 `smoke:prod` 的后续项（如 #169）。
- 正式代码（`app/`、`scripts/` 的非测试源码）不能引用 `core/fakes`：替身只给测试用，由 `app/no-fakes-in-production.test.ts` 守住，允许名单和理由写在该测试里。
- 找相似用例：`Glob` 搜 `app/**/*.test.*`；没有时按上面的约定新建。
- 断言要能失败（验收时反复补过）：
  - 否定断言（`not.toContainText`、`not.toContain` 这类「不包含」）之前，先断言目标存在且唯一（如 `toHaveCount(1)`），否则定位不到时断言会空过（#1101）。
  - 界面文案、表头、徽章按元素断言（如 `<th>`、`getByRole`），不要在整段 HTML 里 `toContain` 搜字，别处碰巧出现同样的词时漏渲染也不会变红（#1101）。
  - 票面每条验收标准都要有对应的断言；验收标准里写了「不发通知」「账本不变」「没有 Assignment」「顺序」「时间先后」这类条件的，逐条断言，不要只断言主结果（#1090、#1099）。
  - 断言日志或错误信息时，比对完整的固定文案和调用次数，不要只断言「被调用过」（#1096）。
- 查库次数：loader、action 和列表接口的查库次数不能随全表数据量（全平台 Job、用户、Organization 的数量）增长；需要按用户查关联数据时，在 Repository 加一个一次查出的方法（InMemory 与 PG 同时实现、进契约测试），不要对全表候选逐个查（#1101）。准备阶段写实现指引时同样按这条自查。
- 出 PR 前：自审或审查提出的问题里，凡是属于「测试强度」（断言可能空过、漏了验收标准对应的断言、断言过弱）、「和本文件规范不符」或「和 GLOSSARY / 译名表不一致」的，即使标为非阻断也在本票里改掉再出 PR，不要只写进 PR 说明。确实不在本票范围的，在 PR 说明里写明理由。

## 编码规范

- 标识符、类型名、路由名用 `GLOSSARY.md` 里的英文术语（`Job`、`Worker`、`Grab`、`Assignment`、`Secured Amount`……），不要用 _Avoid_ 列出的同义词（如 `Order`、`Task`、`Bid`、`Deposit`、`Commission`）。
- 金额相关的命名区分清楚：Job 价格（Worker 到手）与 Service Fee（平台收）分开存、分开展示，不要合并成一个总价字段（ADR 0004 价格透明）。
- 新页面在 `app/routes.ts` 登记，路由模块导出 `meta` / `loader` / `default`，类型用生成的 `Route.*`。
- 资源路由（既没有 `default` 也没有 `ErrorBoundary` 导出）的 loader / action 抛出的 4xx 原样返回，不经过 root 的 `ErrorBoundary`（响应体为空时浏览器只显示自带的错误页）；需要本项目错误页的路由要导出 `default`（参考 `app/routes/not-found.tsx`）。资源路由抛出的响应头（如 `Allow`）原样带出，不需要额外处理；改成导出 `default` 后，错误由 root 的 `ErrorBoundary` 渲染，抛出的响应上除 `Set-Cookie` 以外的头都会丢掉，路由自己的 `headers` 导出也不起作用，要带出去得在 root 加 `headers` 导出并返回 `errorHeaders`（root 目前没有，需要时再加）。
- 样式用 Tailwind 工具类，不另加 CSS 框架。
- 界面规范以 `design-system/labors/MASTER.md` 为准，做某个角色的页面还要读 `design-system/labors/pages/<worker|requester|operator>.md`（冲突时以 pages 为准）。视觉效果以 `design-system/labors/preview.html` 为准（用户已确认的静态稿，浏览器打开，`#worker` / `#requester` / `#operator` 切换角色，加 `-en` 看英文），做页面时对照它的布局、间距和组件样子。页面放进对应角色的应用外壳，只用 `app/ui/` 的基础组件和 `app/app.css` 的语义 token，不写裸 hex、不用 Tailwind 原色类（`bg-blue-600` 等），不在页面里另起一套按钮、卡片样式。改了页面的票按 MASTER.md 第 10 节的交付检查截图（中英文各一张，Worker / Requester 另加手机 390）。
- 界面多语言：首期支持英文、简体中文两种，**默认英文**。界面文案不要写死在组件里，集中放在按语言分开的字典里；领域术语按 `app/i18n/terms.ts` 的译名表翻译（如 Grab →「抢单」，由 `app/i18n/terms.test.ts` 检查），GLOSSARY 的英文术语只用于代码和文档。用户内容（Job 描述、聊天、完工说明、Variation 说明）保存原文和原文语言，界面上始终可以查看原文。#5 起先搭字典结构并提供英文和简体中文。
- 数据库：PostgreSQL，ORM 用 Drizzle（见 ADR 0005）。业务代码只依赖 Repository 接口，Drizzle 只出现在 PostgreSQL 适配器和迁移里。
- 本地开发用到的中间件（PostgreSQL、以后的缓存、对象存储等）都用 Apple container（`container` CLI）运行，不用 Docker，也不写 docker-compose。本机已有共用的中间件容器（`postgres-server`、`seaweedfs` 等）：开发、验收和临时实验一律复用它们，只在里面新建库或 bucket，不要另起新容器。连接信息从环境变量读（如 `DATABASE_URL`），不要写死地址和账号。
- 本地开发把 `S3_*` 指向宿主机 Apple container 里的 S3 兼容服务（`S3_ENDPOINT=http://localhost:<端口>`，客户端固定 path-style，bucket 要先在服务里建好）。沙箱连不到宿主机的对象存储：门槛（e2e、smoke:prod）自己起进程内 S3 桩，浏览器验收用 `scripts/s3-stub-cli.ts` 起桩（见「浏览器验收」）。
- 沙箱网络是 internal，连不到宿主机上的 Apple container。门槛里需要 PostgreSQL 的测试连 sandpipe `isolation.services` 提供的库（Podman 里的共享容器，每张票独立的库，连接串在 `DATABASE_URL`）；其他外部服务（对象存储、短信、支付）在门槛里用 fake 或本地磁盘，不能依赖宿主机上的中间件。业务规则测试照旧用内存 fake。

### 安全与部署约定（属于编码规范）

这一小节的规则票面上不一定写，但每张票都要遵守；审核时把违反这一节的问题当阻断，不当「以后再说」。

- **部署方式**：生产环境跑自带的 Web 入口（`npm run start`，即 `app/web-server-cli.ts` 的构建产物；#3987 前是 `react-router-serve`，只监听 HTTP），HTTPS 在前面的反向代理终止。因此服务端看到的 `request.url` 永远是 `http://...`，不能拿它当本站来源；也不要读 `X-Forwarded-*` 头或开 trust proxy（可被伪造）。本站的规范来源用环境变量 `APP_ORIGIN`（形如 `https://host`，不带路径）：生产环境必须设置且格式合法，否则抛错；开发和测试里没设时回退到 `new URL(request.url).origin`。公网 host 同时要加进 `react-router.config.ts` 的 `allowedActionOrigins`，否则框架自己的 CSRF 检查会先返回 400。
- **改状态的 POST 要校验同源**：登录、登出以及之后所有会写数据、发短信、动钱的 action，开头用共用的同源检查 `rejectCrossSitePost`（与 `APP_ORIGIN` 对照：有 Origin 就比 Origin，`null` 或解析不了直接 403、不回退看 Referer；没有 Origin 时比 Referer；两个头都没有时只认 `Sec-Fetch-Site: same-origin`，否则 403，即拿不到同源证据就拒绝，#1067），跨站返回 403（例外：/lang、/logout、地址查询 requester.address-lookup、城区名单 worker.suburbs 这四个资源路由在 Origin 为外站或 `null` 时返回空体 400，见 #3632；只带外站 Referer 或拿不到同源证据时仍是 403；`app/resource-routes-cross-site.test.ts` 会拦住新增的资源路由），且不能产生副作用（不发短信、不写或清 cookie、不写库）。不要以为 SameSite=Lax 能挡住跨站 POST 的副作用。
- **判断生产环境只用 `isProduction()`**（`import.meta.env.PROD` 或 `NODE_ENV=production`，调用时再读，不在模块加载时读）。不要各处自己写 `process.env.NODE_ENV === ...`。
- **生产环境缺配置就失败**：密钥（如 `SESSION_SECRET`）、`APP_ORIGIN`、外部服务凭据在生产环境缺失或等于开发回退值时直接抛错，不能静默回退。开发用的替身不能在生产兜底：Fake 支付网关只给 Vitest（由 `PAYMENT_GATEWAY=fake` 选用，生产环境设了任何非空值拒绝启动），开发和生产走同一套真实适配器、差别只在 key（ADR 0016），不能把验证码、个人信息打进日志。
- **安全检查自己负责，不靠框架兜底**：我们自己的校验放行、只是被框架或运行时碰巧挡下（例如 React Router 的 redirect 拒绝外站、Headers.set 拒绝非法字符），算没挡住，按阻断处理。
- **恶意输入不能造成 5xx 加副作用**：先校验完所有输入，再做有副作用的操作（用掉验证码、写库、发短信、动钱）。恶意输入导致 5xx，并且已经产生了副作用，按阻断处理。审核时对每个发现都写清：失败时用户那边会看到什么、留下了什么副作用。
- **同一种校验全仓只有一份**：跳转地址统一用 `app/auth/session.server.ts` 的 `safeRedirectTo`，不要在路由里另写；其他不可信输入的校验同理，放在共用模块里。
- **新增环境变量**写进 `.env.example`，并注明生产环境是否必填。
- **验证要覆盖生产模式**：动了认证、会话、CSRF、环境判断的票，除了单元测试，还要用 `npm run build` 后 `NODE_ENV=production npm run start`（生产入口）起服务，带 `Host`、`X-Forwarded-Proto: https`、`Origin: https://<host>` 等反向代理场景下的请求头，用 curl 验证正常请求能通过、跨站请求被拒，并把命令和结果写进 PR。

- **资金操作的状态和记账在同一个事务里**：改 Assignment / Job 状态和写 ledger_entries、payouts 必须在同一个数据库事务里完成，不能出现状态变了账没记（或反过来）。
- **到期推进里单条失败不拖垮其他规则**：`advanceToNow` 一类的到期处理，每条规则、每个对象单独兜住异常（记日志），一条失败（如短信发不出去）不能让其他到期规则不执行或整轮回滚。
- **条件更新要防 ABA**：按「读出来的状态」做条件更新时，条件里要带上能区分同一状态两次出现的字段（如 Assignment 的打回次数、会话版本号），不能只比状态值。
- **按页面所见扣钱、退钱或改状态的提交要防页面过期**：确认框或页面上展示了金额、档位、阶段、序号，用户据此提交的 action，表单要带回页面当时看到的关键值（阶段、序号、档位等），action 用当前时刻和最新状态重新计算并比对，不一致返回 409 并提示按新数据再确认，不能按新状态直接执行。截止时间一类的判断用「调用 Core 前的当前时刻」，不用页面加载时的时刻。要有测试：页面加载后状态变化再提交，返回 409 且没有副作用（没扣款、没写账、状态没变）。来源：#602、#529、#784、#914 的验收都在这里补过阻断。
- **权限判断在 Core 门面和命令层自己做**：命令层或 Core 门面的每个写操作，自己核对调用者是不是这张单的当事人（本单 Requester / 本单 Worker / Organization 授权的 Member / 有对应权限的 Operator）和对象状态，不依赖路由层已经检查过。别人的单返回 404（不暴露是否存在）或 403，要有越权用例：换一个同角色的其他用户调用同一命令被拒，且没有副作用。来源：#787 的验收（Dispute 门面没有自检本单 Worker 与状态）。
- **新测试要能抓住改坏**：每条新增或修改的测试，作者要能说出它锁住的是哪一种改坏；涉及钱、权限、状态机的测试，审核时至少挑一处实现故意改坏（删掉校验、翻转条件、去掉 409 分支），确认测试会变红，并在审核结论里写明改了哪里、哪条测试变红。只断言正例、改坏后仍然全绿的测试不算覆盖，按阻断处理。e2e 断言要排除假通过：断言等页面真正完成跳转或水合之后再查，金额等文本断言只匹配可见元素，计数类断言用 `expect.poll` 而不是一次性读取。来源：最近约 190 个流水线 PR 里，约 65 个在验收时只补了测试，主要是这一类问题。

这一节里能机器检查的条目由 `npm run smoke:prod`（gate 里在 e2e 之前，CI 里同样在 e2e 之前）和约定测试 `app/conventions.test.ts`（随 `npm test` 运行）自动检查，按条目对应：「部署方式 / APP_ORIGIN」——smoke:prod（构建产物里的 allowedActionOrigins、反向代理请求头下同站请求通过、APP_ORIGIN 为空时 5xx）；「改状态的 POST 要校验同源」——smoke:prod（跨站 Origin、`Origin: null`、外站 Referer 返回 4xx，不带任何来源头返回 403，均无 Set-Cookie）加 conventions.test.ts（导出 action 的路由都调 `rejectCrossSitePost`）；「判断生产环境只用 `isProduction()`」——conventions.test.ts（`process.env.NODE_ENV` 只出现在 `app/env.server.ts`）；「生产环境缺配置就失败」——smoke:prod 只覆盖一部分（APP_ORIGIN；缺 `AWS_SMS_*` 时 Web 启动即退出），SESSION_SECRET 没有覆盖；「验证要覆盖生产模式」——smoke:prod 就是这条的自动化。

## 领域与文档

- 动手前读 `GLOSSARY.md`，再读和改动相关的 ADR（`docs/adr/`，没有索引文件，按文件名挑）。注意 ADR 0002 的 Retention 部分已被 ADR 0004 取代。
- 改动与某条 ADR 冲突时，在 PR 里明确写出冲突的 ADR 编号，不要悄悄绕过（约定见 `docs/agents/domain.md`）。
- 引入新的领域概念时先查 `GLOSSARY.md`；术语表里没有的，在 PR 里说明，不要自造近义词。
- 涉及资金、合规的背景见 `docs/research/`。
- Issue 用 `gh` 操作，约定见 `docs/agents/issue-tracker.md`；标签见 `docs/agents/triage-labels.md`。
- 拆票要保住业务场景（prep 拆票时照做；只适用于有用户可见行为的票，重构、基础设施、纯技术票不用）：
  - 父票正文要有 `## Scenario`：哪个角色、从哪个页面进、做哪几步、看到什么结果。没有就在拆票时按父票和规格 #1 补上；业务规则查不到的按缺意图信息交给人，不许猜。
  - 拆之前核对父票的正文、验收标准和评论里未勾选的待办。正文或待办里有、验收标准里没有的内容，也要落进某张子票，或在父票评论里写明不做的原因。
  - 第一张子票尽量从页面到数据库打通最薄的一条路径，后面的子票再加规则。大小上限放不下、必须先做存储或命令层时，同一次拆票就要开好接页面的子票，并在后端子票里写明由哪张票接上。
  - 页面要有入口：从该角色的导航或相关详情页能点进去，不能只靠手动输入地址。
  - 最后一张子票的验收标准包含照 `## Scenario` 从入口走到结果的 e2e，它和别的子票一样写进父票的 `## Split into`。子票全关后父票会自动关闭，漏写的内容不会再有人做。这条 e2e 属于场景验收，可以单独成票，不受「只补 e2e 不单独成票」限制。

## 必须停下

- 改动会让平台扣留、延后支付 Worker 的 Job 价格（无论叫什么名字都算 Retention，见 ADR 0004 与 `GLOSSARY.md`「Retention」）。
- 改动触碰 ADR 0004「必须守住的边界」任一条：Service Fee 按单留存或退还、Additional Bonus 与单个 Job 金额挂钩、Guarantee 从 Worker 未结金额预扣、Job 价格与 Service Fee 不分开展示。
- 涉及真实支付（Stripe 等）、Payout、税务发票（buyer-created tax invoice、GST）的实现。
- 改动登录、身份认证与权限判断（包括 Operator 的普通运营 / 财务权限划分）。
- 改动 Credential 核验结果的写入或判定（谁能把 Worker 标为持牌、Police Vetting 通过）。
- 新增或改变个人隐私数据（地址、电话、证件照片、银行账号）的存储、日志输出或对外接口。
- 会删除或不可逆改写已有数据的数据库迁移。
- 改动与任一 ADR 冲突，或需要新增 ADR。

## 安全与部署

- prep 判断票是否涉及登录、会话、权限门禁、跨站防护（CSRF、XSS、响应头加固）、凭证、支付、打款、账本或费用计算；涉及就给票打 `sandcastle:human-merge` 标签（`gh issue edit <n> --add-label sandcastle:human-merge`），拆票时每张子票分别判断。这类改动常写在普通页面路由里，`protectedPaths` 拦不住；带这个标签的票全部通过后也只留 PR，等人合并。

- Web 服务必须支持多实例（人已决定，2026-12-11）：同一份代码会以多个实例跑在负载均衡后面，将来 Requester、Worker、Operator 也可能分开部署。所以 Web 进程里不能保存跨请求的业务状态（进程内 Map / 数组 / 计数器、限流、锁、订阅列表；推送连接的例外见下）、不能把文件写到本地磁盘给后续请求读（照片走 S3）、不能启动定时器或后台任务。需要互斥用数据库锁（`exclusive` / advisory lock），需要定时执行的规则放进独立调度进程（`npm run scheduler`，#560）。审查时发现违反这条的写法按阻断处理。
  - 唯一例外是推送连接（人已决定，2026-12-13）：只适用于「只发变化信号」的 SSE 接口（目前只有 Worker 抢单列表，#1108）；要推带业务数据的事件，或者别的推送形式，要先请人决定。允许的范围逐条列出，超出的按阻断处理：
    - 登记：Web 进程可以在内存里登记本实例当前开着的 SSE 连接，登记里只放连接句柄和身份（userId）。不缓存 Category、Service Area、开放阶段等可见性条件，不在服务端按 Job 过滤。事件只是变化信号，不带 Job id、价格、地址等业务数据，谁能看到什么仍由 loader 判断。
    - 清理：连接的 `close`、`error` 和请求 `abort` 都要删除登记，同时清掉这条连接的心跳定时器和事件监听。登记不是事实来源，丢了不影响正确性，页面重连后重新加载数据就能补齐。
    - LISTEN：每个 Web 实例最多保持一条 PostgreSQL `LISTEN` 连接，用独立的 `pg.Client`，不从业务连接池里借。跨实例的事件只能经 `NOTIFY` 传递，不能假设发事件和收事件的是同一个实例。`NOTIFY` 要在业务事务里发（PG 提交后才投递），或者在提交之后发，不能在提交前发。LISTEN 连接断开后要重连；重连成功后，给本实例所有 SSE 连接发一次变化信号，补上断开期间漏掉的事件。
    - 定时器：只允许两种。一是每条 SSE 连接自己的心跳定时器，连接关闭时必须 clear；二是 LISTEN 连接的重连退避定时器。服务端不许有别的定时器，包括服务端防抖和定期扫描登记；防抖在浏览器端做。
    - 退出：实例退出时主动关闭所有 SSE 连接和 LISTEN 连接，浏览器靠自动重连和重新加载补齐。

## 合并冲突

- `package-lock.json`：不要手工合并。先解决 `package.json` 的冲突，再跑 `npm install --package-lock-only` 重新生成锁文件，提交信息写「重新生成 package-lock.json」。
- `app/routes.ts`：两边都新增路由时，两边的条目都保留。
- `GLOSSARY.md`：两边都新增术语时都保留，放回各自所属的小节。

## 浏览器验收

1. 准备：先跑 `npm run db:migrate`（需要 `.env` 里的 `DATABASE_URL`），再跑 `npm run db:seed` 建测试账号（可重复运行），需要现成工单时接着跑 `db:seed-demo`（要带第 2 步的 S3 桩变量，先起桩再灌：`S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=labors-test-photos S3_ACCESS_KEY_ID=s3-stub S3_SECRET_ACCESS_KEY=s3-stub-secret npm run db:seed-demo`，大部分在 `requester-1` 名下灌一批各状态的演示 Job：等待接单、已接单、已签到、已提交凭证、打回、已验收、Dispute 中等、已过期（Worker 开始后 Abandonment，只剩已放弃的 Assignment）；另有一张属于 Demo Organization Ltd 的 Organization 单（worker-1 在岗））。测试账号：`requester-1`（+64210000001）、`worker-1`（+64210000002）、`worker-2`（+64210000003）、`operator-1`（+64210000004，财务权限 finance）、`operator-2`（+64210000005，普通运营 general）、`requester-2`（+64210000006，显示名 Demo Member，Demo Organization Ltd 的 Member，requester-1 是该组织 admin）。要验收 Organization 场景用 `requester-2` 登录（用它登录也能看到组织单）；这个账号 `db:seed` 不建（`db:seed` 只建组织），要跑 `db:seed-demo` 才有。
   - 演示数据的并发与 Reliability 限制：worker-1 已有 3 张在岗 Assignment（「花园修剪与绿植垃圾清运」grabbed、「Fix leaking bathroom tap」evidenceSubmitted、Organization 单「Office garden tidy-up before client visit」grabbed），到了 newcomer 档并发上限 3，**不能再 Grab**；要验收 Grab 用 worker-2（在岗 2 张）。worker-2 因放弃单已按开始后 Abandonment 扣过 30 分 Reliability（100→70，抢单门槛 60），还能 Grab，但验收里别再让它放弃，验收 Reliability 时以 70 为起点。老库重跑 `db:seed-demo`：requester-1 名下的整批演示 Job 按标题去重、已有就整批跳过，Organization 单和放弃单不受整批开关控制、缺了会单独补建，不用清库。
2. 起服务：先起 S3 桩 `npx tsx scripts/s3-stub-cli.ts 9000 > /tmp/s3-stub.log 2>&1 &`，等 `/tmp/s3-stub.log` 出现「S3 桩已就绪」（照片只存在桩的内存里，桩退出就没了；dev 启动时 4 个 `S3_*` 必须配，#1357）。再内联传 4 个桩的 `S3_*`、4 个假的 `AWS_SMS_*` 、3 个假的 `STRIPE_*`、2 个假的 `ADDRESSFINDER_*` 和 1 个假的 `GOOGLE_TRANSLATE_API_KEY`（都是占位值，不接真实短信、不连真实 Stripe、不连真实地址补全、不连真实翻译；dev 启动时这 3 个 `STRIPE_*` 必须配，#1452，2 个 `ADDRESSFINDER_*` 也必须配，#1360，翻译 key 也必须配，#1361，缺了拒绝启动。沙箱连不到外网，发布页的地址补全请求会失败、候选为 0，地址照常手填；翻译也会失败，页面显示原文）：`S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=labors-test-photos S3_ACCESS_KEY_ID=s3-stub S3_SECRET_ACCESS_KEY=s3-stub-secret AWS_SMS_REGION=ap-southeast-2 AWS_SMS_ACCESS_KEY_ID=dev-fake AWS_SMS_SECRET_ACCESS_KEY=dev-fake AWS_SMS_ORIGINATION_IDENTITY=dev-fake STRIPE_SECRET_KEY=sk_test_dev-fake STRIPE_PUBLISHABLE_KEY=pk_test_dev-fake STRIPE_WEBHOOK_SECRET=whsec_dev-fake ADDRESSFINDER_KEY=dev-fake ADDRESSFINDER_SECRET=dev-fake GOOGLE_TRANSLATE_API_KEY=dev-fake npm run dev -- --host 127.0.0.1 --port 5173 > /tmp/dev.log 2>&1 &`，等 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5173/` 返回 200。
   - Stripe 是假 key，**沙箱里发布不了新 Job、也付不了款**（发布和付款要真去 Stripe 建 PaymentIntent，会失败）。要看各状态的工单，用第 1 步 `db:seed-demo` 灌的演示 Job；演示数据里没有、又必须现发新单才能走到的状态，不在浏览器里硬造：由 loader / 渲染测试覆盖，在 RESULT.md 里标 ⚠️ 并写明「沙箱用假 Stripe key，发布不了新单」和覆盖它的测试名。
3. 登录：取码走脚本，全程不点页面上的「Send code」（假凭据会被 AWS 拒绝：页面提示「短信发送失败」、返回 503，而且挑战已经落库，这个号码 60 秒内脚本也发不了码）。
   - 取码：在仓库根目录跑 `npx tsx scripts/dev-login-code-cli.ts "<手机号>"`（如 `"021 000 0002"`，带空格要加引号），stdout 只输出 6 位验证码，退出码 0。脚本不发短信，走和 dev 服务同一个库、同一套校验与限频（两边读同一份 `.env`，所以要在同一个目录下跑）；验证码 5 分钟内有效、最多比对 5 次，同一号码 60 秒内只能发一次（失败时退出码 1，stderr 是固定文案）。
   - 提交：打开 `http://127.0.0.1:5173/login`，在这个页面里现建原生表单提交 POST `/login`，字段 `intent=verify`、`phone`、`code`、`redirectTo`（要落到的站内路径，如 `/worker`）；新号码还要带 `role`（`worker` 或 `requester`，不带会停在选角色那一步）。登录后落到 `redirectTo` 指向的页面（下面命令输出的 Page URL）。写法照 `e2e/support/login.ts`，`playwright-cli` 里这样提交：

     ```bash
     playwright-cli eval '() => {
       const form = document.createElement("form");
       form.method = "post";
       form.action = "/login";
       for (const [name, value] of Object.entries({ intent: "verify", phone: "021 000 0002", code: "123456", redirectTo: "/worker" })) {
         const input = document.createElement("input");
         input.type = "hidden";
         input.name = name;
         input.value = value;
         form.appendChild(input);
       }
       document.body.appendChild(form);
       form.submit();
     }'
     ```

   - 表单必须在 `/login` 页面里提交，不能用 curl 直接 POST：`/login` 的 action 做同源校验（`rejectCrossSitePost`），没有 Origin、Referer 的请求返回 403。要换账号先在页面里提交表单 POST `/logout` 退出，再取码登录。
4. 查错：`grep -n -i error /tmp/dev.log`。
- e2e 在 `e2e/`（主链路场景 `e2e/main-flow.spec.ts`，编排在 `e2e/run.ts`）：本地单跑 `npm run e2e`；沙箱里直接 `npm run e2e`：沙箱角色没有 CREATEDB，`e2e/run.ts` 会自动复用这张票的测试库（`sp_…`，会清空全部数据，预置参考数据除外），不用设 `E2E_REUSE_DB`；本地没有 CREATEDB 时才手设，详见 `e2e/README.md`。合并门槛（非 A 级快速通道）最后一步就是全量 e2e（`node scripts/gate-e2e.mjs`）：和 CI 一样分 4 片依次跑（每片清库重来），失败的 spec 单独重跑一次，重跑通过算偶发（输出 `GATE_FLAKY`，流水线开 flaky 议题），仍失败门槛不过、进 fix 会话，门槛输出末尾逐行列出仍失败的 spec 路径和首条错误；本地想照门槛的方式跑也用这条命令。所以改页面的票交付前要自己跑相关 spec（`npm run e2e -- e2e/<文件>.spec.ts`），改了页面文案、数据归属或读取路径的，先 grep `e2e/` 里引用到的断言一并改掉。CI 里 e2e 同样是必过步骤，失败时从 Actions artifact 下载 `test-results/`（trace、截图）和 `playwright-report/`。
- prep 写实现指引时，**改页面的票必须加 `- **Browser check**` 一项**：以什么角色打开哪个页面、做什么、应该看到什么，每一步写成可断言的结果（出现什么内容、变成什么状态），不写「看起来正常」。「改页面」按流水线的判定（`sandcastle.config.ts` 的 `browser.pagePaths`）：会改到 `app/routes/`、`app/ui/` 下任何非测试文件（含 `.ts`）或 `app/root.tsx` 的票都算，包括只改 action / loader、只改响应头、状态码、错误页或注释的；**只改 `*.test.*` / `*.spec.*` 测试文件的不算**，不用写。界面上看不出变化的票（只改 loader、注释、响应头等）也不能省略这一项：写一条请求级检查，用浏览器打开或请求页面，断言状态码、响应头或页面上已有的内容不变。没有可见页面的路由（如 `/photos/:ref` 只回图片字节）也要写：用浏览器请求它，断言状态码、响应头或下载行为。缺这一项的票改了页面就不能自动合并。
- 改页面的票把验收步骤沉淀进主链路：把 `e2e/main-flow.spec.ts` 里对应的 `test.fixme` 改成真实步骤，或在主链路上补新的步骤，不另起孤立的单页测试。
- e2e spec 的两条约定由 `app/e2e-conventions.test.ts` 守着（随 `npm test` 跑，违反直接变红）：发单不用共享种子 Requester `requester-1`（只有 `main-flow.spec.ts` 用它，别的 spec 现建本文件专用的 Requester，照 `e2e/external-refund-cancel-consistency.spec.ts`）；不写固定延时（不用 `waitForTimeout`、`setTimeout(resolve, N)` 式 sleep，等条件用自动等待断言或 `expect.poll`，撞发码限频用 `e2e/support/login.ts` 的 `loginSoon`）。存量违规在该测试的豁免清单里，只许减不许增。
- 生产环境必须设置 `SESSION_SECRET`（登录会话的签名密钥，见 `.env.example`），否则启动登录流程时会直接报错；开发环境没有它时回退到开发密钥。
- 生产环境还必须设置 `APP_ORIGIN`（站点公网来源，形如 `https://host`，不带路径、查询或 userinfo，见 `.env.example`）：运行时 `/login`、`/logout` 的跨站校验以它为本站来源（服务跑在反向代理后面，`request.url` 是 http），没设或格式不对直接报错；构建时它的 host 写进 `react-router.config.ts` 的 `allowedActionOrigins`，所以 `npm run build` 时也要设同一个值（镜像用 `docker build --build-arg APP_ORIGIN=https://host`）。开发环境没设时回退到 `request.url` 的来源。

## 人工验收

宿主机上 `npm install && npm run dev`，打开 `http://localhost:5173`。

## 提交

- 中文提交信息，格式 `<类型>: <做了什么>`，类型只用 `feat` / `fix` / `docs` / `chore` / `test` / `refactor`。分支名由 sandpipe 自动生成，不另做约定。
- 正文用 `- ` 列要点：关键决定、改动的文件、验证结果（typecheck、跑过的测试文件、build）。
- 新增 ADR 时文件名沿用 `docs/adr/NNNN-<英文短语>.md` 递增编号；被取代的 ADR 在开头加「部分被取代」引用块（参照 ADR 0002）。
