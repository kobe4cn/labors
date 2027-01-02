import {
  type RouteConfig,
  index,
  layout,
  route,
} from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("login", "routes/login.tsx"),
  route("lang", "routes/lang.tsx"),
  route("logout", "routes/logout.tsx"),
  // 只读健康检查（#791）：资源路由，不进任何布局、不需要登录。
  route("healthz", "routes/healthz.ts"),
  route("dev/ui", "routes/dev.ui.tsx"),
  route("photos/:ref", "routes/photos.tsx"),
  // /requester 本身 302 到 /requester/jobs。这条登记在 Requester 布局之外：
  // 布局 loader（角色门禁）与页面 loader 并行执行，若重定向挂在布局下，
  // 两个 loader 各自抛 redirect / 403 时谁生效取决于完成顺序，行为不确定。
  route("requester", "routes/requester.index.tsx"),
  // Requester 的地址查询资源路由（#829，#441 拆 2/3）：POST 查 AddressFinder
  // 候选与解析，没有页面组件。登记在布局外：布局 loader 是页面门禁，资源
  // 路由不走它，角色与跨站由 action 自己挡。
  route("requester/address-lookup", "routes/requester.address-lookup.tsx"),
  layout("routes/requester.tsx", [
    route("requester/jobs", "routes/requester.jobs.tsx"),
    route("requester/jobs/new", "routes/requester.jobs.new.tsx"),
    route("requester/jobs/:jobId", "routes/requester.jobs.$jobId.tsx"),
    // Requester 的通知列表页（#654，站内通知 4b）。
    route("requester/notifications", "routes/requester.notifications.tsx"),
    // Requester 的「我的 Organization」列表（#2177，#1478 拆 1/7）。
    route("requester/organizations", "routes/requester.organizations.tsx"),
    // 注册 Organization 页（#2178，#1478 拆 2/7）：静态段 new 排在将来的
    // :orgId 动态段之前（同 operator/categories 的登记注释）。
    route("requester/organizations/new", "routes/requester.organizations.new.tsx"),
    // Organization 管理员的付款方式页（#1316，#1124 拆 1/5）：骨架、门禁与只读掩码显示。
    route(
      "requester/organizations/:orgId/payment-method",
      "routes/requester.organizations.$orgId.payment-method.tsx",
    ),
    // Organization 管理员的成员页（#2179，#1478 拆 3/7）：看成员名单、按手机号加 Member。
    route(
      "requester/organizations/:orgId/members",
      "routes/requester.organizations.$orgId.members.tsx",
    ),
    // Organization 管理员的工人标记页（#3918，#3711 拆 1）：只读查看企业名下的 Favorite / Block。
    route(
      "requester/organizations/:orgId/worker-marks",
      "routes/requester.organizations.$orgId.worker-marks.tsx",
    ),
    // Organization 名下的 Job 列表页（#2182，#1478 拆 6/7）：全体 Member 可见。
    route(
      "requester/organizations/:orgId/jobs",
      "routes/requester.organizations.$orgId.jobs.tsx",
    ),
    // Requester 的 Favorite / Block 名单页（#2260，#1479 拆 2/4）：只读查看。
    route("requester/workers", "routes/requester.workers.tsx"),
  ]),
  // 个人 Requester 的付款页（#1011，#520 拆）：登记在 Requester 布局之外——
  // 布局 loader 的 requireRole(request, "requester") 会让 Worker / Operator
  // 得 403，本页要求对非本人统一 404（不暴露 id 与状态）；布局外的页面
  // 没有通知铃铛，这一点聊天页也一样，可以接受。
  route("requester/jobs/:jobId/pay", "routes/requester.jobs.$jobId.pay.tsx"),
  // /operator 本身 302 到 /operator/categories：与 /requester 同理登记在
  // 布局之外，避免布局 loader（权限门禁）与页面 loader 的 redirect / 403
  // 竞争完成顺序（见上）。
  route("operator", "routes/operator.index.tsx"),
  layout("routes/operator.tsx", [
    route("operator/categories", "routes/operator.categories.tsx"),
    // 静态段 new 必须排在 :categoryId 之前，否则会被当作动态段；
    // 因此 id 为 "new" 的类目没有编辑页（parseNewCategoryForm 也把它列为保留字）。
    route("operator/categories/new", "routes/operator.categories.new.tsx"),
    route(
      "operator/categories/:categoryId",
      "routes/operator.categories.$categoryId.tsx",
    ),
    route("operator/payouts", "routes/operator.payouts.tsx"),
    // Payout 批次明细页与付款文件 CSV（#1310，ADR 0015）：下发完整银行
    // 账号，财务门禁。布局 loader 只挡非 Operator 且与页面 loader 并行，
    // 两个 loader 都自己 requireOperator(request, "finance")。
    route(
      "operator/payouts/:payoutId",
      "routes/operator.payouts.$payoutId.tsx",
    ),
    route(
      "operator/payouts/:payoutId/csv",
      "routes/operator.payouts.$payoutId.csv.ts",
    ),
    // Recovery 处理页（#1026，Recovery 处理 4/5）：财务 Operator 按
    // Worker 的未结欠款核销 / 收回 / 标催收中，财务门禁（ADR 0006）。
    route("operator/recoveries", "routes/operator.recoveries.tsx"),
    // 财务对账页（#1446）：四组对账数据，只读，财务门禁（ADR 0006）。
    // 布局 loader 只挡非 Operator 且与页面 loader 并行，页面 loader 自己
    // requireOperator(request, "finance")。
    route("operator/reconciliation", "routes/operator.reconciliation.tsx"),
    // 全局费率页（#2934，费率 2a/6，ADR 0033）：只读展示当前生效 / 待生效
    // / 历史排期。财务门禁（ADR 0006）：布局 loader 只挡非 Operator 且与
    // 页面 loader 并行，页面 loader 自己 requireOperator(request, "finance")。
    route("operator/fee-rates", "routes/operator.fee-rates.tsx"),
    // Bonus 候选名单页（#2871，UAT 第四轮 Q5）：财务 Operator 按月查看
    // 符合默认条件的 Worker（#2818 的计算），名单只是参考、不自动算金额
    // （ADR 0004 边界 2）。财务门禁（ADR 0006）：布局 loader 只挡非
    // Operator 且与页面 loader 并行，页面 loader 自己
    // requireOperator(request, "finance")。
    route(
      "operator/bonus-candidates",
      "routes/operator.bonus-candidates.tsx",
    ),
    // 名单的 CSV 导出（#2871）：资源路由，只导出 Worker 显示名，不含
    // 银行账号、手机号；财务门禁同上，loader 自己
    // requireOperator(request, "finance")。
    route(
      "operator/bonus-candidates/csv",
      "routes/operator.bonus-candidates.csv.ts",
    ),
    // Tier 规则配置页（#604）：四档晋升门槛与并发上限，整体保存。
    route("operator/tiers", "routes/operator.tiers.tsx"),
    // 开放阶段时长配置页（#737）：Favorite 专属期与 Priority Window 的分钟数。
    route("operator/open-phases", "routes/operator.open-phases.tsx"),
    // Job 列表页（#839，运营人工核对 1a）：只读核对，按状态筛选。
    route("operator/jobs", "routes/operator.jobs.tsx"),
    // Job 详情页（#706，运营人工核对 2/3）：双方电话、当前 Worker、404。
    route("operator/jobs/:jobId", "routes/operator.jobs.$jobId.tsx"),
    // 网关外退款登记页（#2094，退款对账 4/5）：财务 Operator 按 Stripe
    // 退款号登记网关外退款，入口是详情页的财务专属链接。
    route(
      "operator/jobs/:jobId/refunds",
      "routes/operator.jobs.$jobId.refunds.tsx",
    ),
    // 工单资金流水页（#2822，UAT R4 E-8b）：财务 Operator 只读的按单
    // 资金流水，入口是详情页的财务专属链接。
    route(
      "operator/jobs/:jobId/ledger",
      "routes/operator.jobs.$jobId.ledger.tsx",
    ),
    // Dispute 列表页（#1210，Dispute 7a/10）：只读待处理清单，链接到
    // 证据页 /operator/disputes/:assignmentId（#1211，Dispute 7b/10，
    // 历史区块只读；裁决状态区块在下一张子票）。
    route("operator/disputes", "routes/operator.disputes.tsx"),
    route(
      "operator/disputes/:assignmentId",
      "routes/operator.disputes.$assignmentId.tsx",
    ),
    // 质保期 Dispute 证据页（#2025，质保 3a/3）：以 claimId 为键的只读
    // 页（同一个 Assignment 可以有多张 Claim），两档 Operator 都放行；
    // 入口由后两张子票接（Claim 详情页链接 #2026、Dispute 列表阶段列
    // #2027）。
    route(
      "operator/disputes/warranty/:claimId",
      "routes/operator.disputes.warranty.$claimId.tsx",
    ),
    // Warranty Claim 队列（#1544，质保 4a/6）：只读，列出 refused /
    // timedOut / reassigned 的 Claim，链接到详情页；侧栏入口在 #1545
    // （质保 4b/6，两档 Operator 都显示），处理表单在 #1546。
    route("operator/warranty-claims", "routes/operator.warranty-claims.tsx"),
    route(
      "operator/warranty-claims/:claimId",
      "routes/operator.warranty-claims.$claimId.tsx",
    ),
    // Credential 类型维护页（#493）：单页列表 + 新增 + 启用 / 停用，
    // 导航入口由 #14 的最后一张子票接上。
    route(
      "operator/credential-types",
      "routes/operator.credential-types.tsx",
    ),
    // Credential 审核队列（#497）：待审核申请，通过 / 驳回，
    // 导航入口由 #14 的最后一张子票接上。
    route("operator/credentials", "routes/operator.credentials.tsx"),
    // 身份核验审核队列（#2517，身份核验 5b/14）：待审核核验，本票先做
    // 驳回，「通过」由下一张子票接上。
    route("operator/identity", "routes/operator.identity.tsx"),
    // Operator 的 Worker 列表页（#2013，Ban 1c-1）：只读。下 Ban / 解除
    // 表单由 #2014 加；导航入口由 #1940 接上。
    route("operator/workers", "routes/operator.workers.tsx"),
    // Ban 历史详情页（#2015，Ban 1c-3）：从列表页点 Worker 名进。
    route("operator/workers/:id", "routes/operator.workers.$id.tsx"),
    // 审计记录列表页（#3177，Audit Log 10b/11）：两档 Operator 都放行，
    // general 服务端排除资金类动作；筛选由 #3178 接。
    route("operator/audit-log", "routes/operator.audit-log.tsx"),
  ]),
  // /worker 本身 302 到 /worker/jobs：与 /requester 同理登记在布局之外，
  // 避免布局 loader（角色门禁）与页面 loader 的 redirect / 403 竞争完成
  // 顺序（见上）。
  route("worker", "routes/worker.index.tsx"),
  // Worker 抢单列表的 SSE 变化信号（#2192，#1108 拆 2/5）：资源路由，没有
  // 页面组件，只发固定的变化信号帧、不带任何业务数据（PROJECT.md「安全与
  // 部署 → 推送连接」）。登记在 Worker 布局之外：布局 loader 是页面门禁，
  // 资源路由不走它，未登录 401 / 非 Worker 403 由接口自己挡（先例是上面
  // 的 requester/address-lookup）。
  route("worker/job-list-events", "routes/worker.job-list-events.ts"),
  // Worker 资料页城区选择的城区名单接口（#2459，城区选择 1/4）：资源
  // 路由，POST 城市返回 LINZ 城区名，没有页面组件；页面接入由 #2460 接
  // 上。同样登记在 Worker 布局之外：布局 loader 是页面门禁，资源路由不
  // 走它，未登录 401 / 非 Worker 403 由接口自己挡（先例是上面的
  // worker/job-list-events 与 requester/address-lookup）。
  route("worker/suburbs", "routes/worker.suburbs.ts"),
  layout("routes/worker.tsx", [
    route("worker/jobs", "routes/worker.jobs.tsx"),
    route("worker/jobs/:jobId", "routes/worker.jobs.$jobId.tsx"),
    route("worker/assignments", "routes/worker.assignments.tsx"),
    route(
      "worker/assignments/:assignmentId",
      "routes/worker.assignments.$assignmentId.tsx",
    ),
    route("worker/me", "routes/worker.me.tsx"),
    // Worker 的 Auto-Grab Rule 设置页（#1907，#1113 拆 3/5）：入口在
    // 「我的」页；不做 worker/me 的子路由（worker.me.tsx 没有 <Outlet>）。
    route("worker/me/auto-grab", "routes/worker.me.auto-grab.tsx"),
    // Worker 的「我的可工作时间」设置页（#3164，#3111 拆 2/2）：入口同在
    // 「我的」页，同样不做 worker/me 的子路由。
    route("worker/me/availability", "routes/worker.me.availability.tsx"),
    // Worker 的 Credential 页（#620）：列表、到期提醒与提交申请；
    // 导航入口由 #502 接上。
    route("worker/credentials", "routes/worker.credentials.tsx"),
    // Worker 的身份核验页（#2541 只读状态；提交表单由 #2514 接上，
    // 导航入口由 #2520 接上）。
    route("worker/identity", "routes/worker.identity.tsx"),
    // Worker 的通知列表页（#654，站内通知 4b）。
    route("worker/notifications", "routes/worker.notifications.tsx"),
    // Worker 的收入页（#686 拆 1/3）：汇总四个数与本人的 Payout 记录；
    // 导航入口与外壳页头由 #910 接上。
    route("worker/earnings", "routes/worker.earnings.tsx"),
    // 被另派的 Worker 的返修单页（#1593，质保 5a/6）：查看并提交返修；入口
    // 是「我的工单」列表的返修分组（#1594）。
    route(
      "worker/warranty-repairs/:claimId",
      "routes/worker.warranty-repairs.$claimId.tsx",
    ),
  ]),
  // Assignment 的聊天页（#105）：三个角色都能进（当事人收发、Operator 只
  // 读），门禁在页面自己的 loader（canViewAssignment），所以登记在三个
  // 角色布局之外、兜底路由之前。
  route(
    "assignments/:assignmentId/chat",
    "routes/assignments.$assignmentId.chat.tsx",
  ),
  // Stripe webhook（#860，真实收款 5d/11）：Stripe 服务器调用的资源路由，
  // 只有 action、没有页面（先例 healthz）；登记在兜底路由之前。
  route("payments/stripe/webhook", "routes/payments.stripe.webhook.ts"),
  // 账号页（#1030，#708 拆 2/3）：三个角色都能进（本人改自己的姓名），
  // 门禁在页面自己的 loader（requireUser），所以登记在角色布局之外、
  // 兜底路由之前（先例是上面的 chat 路由）。
  route("account", "routes/account.tsx"),
  // 公开法务页（#1717）：/privacy、/terms 未登录可访问（不写门禁即为公
  // 开），正文在 app/legal/；登记在兜底路由之前。页脚由 #1734 接上，
  // 登录页入口由 #1735 接上。
  route("privacy", "routes/privacy.tsx"),
  route("terms", "routes/terms.tsx"),
  // 未匹配 URL 的兜底（#154）：splat 优先级最低，已登记路由不受影响；让未
  // 匹配 URL 也走 root loader（界面语言生效），loader 抛 404 冒泡到 root
  // ErrorBoundary 出正式错误页（app/routes/not-found.tsx）。
  route("*", "routes/not-found.tsx"),
] satisfies RouteConfig;
