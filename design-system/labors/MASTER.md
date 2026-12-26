# Worko 界面总规范（MASTER）

所有网页界面的唯一依据。做某个角色的页面时，先读本文件，再读 `pages/<角色>.md`；两者冲突时以 `pages/` 为准。

视觉来源：原型分支 `prototype/worker-job-grab`、`prototype/requester-post-job`（已评审）。UI UX Pro Max 的检索结论也指向 Minimalism & Swiss 风格、深蓝 + 暖色强调的配色，与原型一致。

## 1. 产品与终端

| 角色 | 终端 | 设计基准宽度 | 主要场景 |
|---|---|---|---|
| Worker | 手机网页（小程序是单独项目，沿用本规范的 token 与组件语义） | 390px，向上兼容到 768px | 户外、单手、可能戴手套、光线强；要快、要大、要清楚 |
| Requester | PC 网页 + 手机响应式网页 | 1280px 与 390px 都要好看 | 办公室发单、现场验收；要可信、金额透明 |
| Operator | PC 运营后台 | 1280px 起，最小支持 1024px | 审核、裁决、对账；要信息密度和防误操作 |

## 2. 风格

- **Minimalism & Swiss**：网格对齐、留白、清晰层级、无装饰性渐变 / 玻璃 / 拟物。
- 只用浅色模式（暂不做暗色）。
- 图标：Lucide 风格线性 SVG（1.5–2px 描边，24px 网格），不用 emoji。纯装饰图标 `aria-hidden`；只有图标的按钮必须有 `aria-label`。
- 动效：只做状态反馈。hover / 按下 150–200ms，展开 / 抽屉 200–250ms，退出比进入快；尊重 `prefers-reduced-motion`。不做滚动动画、视差、轮播。

## 3. 设计 token（`app/app.css` 的 `@theme`）

组件里只用语义类名（`bg-primary`、`text-muted-foreground`、`border-border`……），**禁止裸 hex 和 Tailwind 原色类（`bg-blue-600`、`text-slate-500` 等）**。

| Token | 值 | 用途 | 对比度 |
|---|---|---|---|
| `primary` / `on-primary` | `#1E40AF` / `#FFFFFF` | 主按钮、链接、选中态、焦点框 | 8.6:1 |
| `accent` / `on-accent` | `#C2410C` / `#FFFFFF` | **只用于 Worker 的「抢单」**，全站其他地方不用 | 5.2:1 |
| `background` | `#F8FAFC` | 页面底色 | — |
| `card` | `#FFFFFF` | 卡片、表格、表单容器 | — |
| `foreground` | `#0F172A` | 正文、标题 | 17:1 |
| `muted` | `#F1F5F9` | 次级底色（表头、标签底） | — |
| `muted-foreground` | `#475569` | 辅助文字、说明 | 7.2:1 |
| `border` | `#E2E8F0` | 分割线、卡片边框 | — |
| `input` | `#CBD5E1` | 表单控件边框（比 border 深，保证可辨认） | — |
| `success` | `#15803D` | 已验收、已打款 | 5.0:1 |
| `warning` | `#B45309` | 即将超时、价格偏低提示 | 5.0:1 |
| `destructive` | `#B91C1C` | 错误、拒绝、取消 | 6.5:1 |
| `info` | `#1D4ED8` | 进行中状态 | 6.7:1 |

每个语义色另配浅底：`success-soft #DCFCE7`、`warning-soft #FEF3C7`、`destructive-soft #FEE2E2`、`info-soft #DBEAFE`，用于状态标签和提示条底色，文字用对应深色。

圆角：控件 `rounded-lg`（8px），卡片 `rounded-xl`（12px），标签 `rounded-full`。阴影：卡片只用 1px `border`，浮层（抽屉、弹窗、下拉）用一层柔和阴影。间距用 4px 网格，页面区块间距 24–32px，卡片内边距 16px（手机）/ 24px（PC）。

## 4. 字体与排版

- 字体栈：`Inter Variable, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif`。Inter 用 npm 包自托管（沙箱和国内网络都连不上 Google Fonts）；中文用系统字体，不打包中文字体（太大）。
- 字号：正文 16px（手机不小于 16px，避免 iOS 输入放大），辅助文字 14px，最小 12px 只用于表格脚注。标题 20 / 24 / 30px，字重 600。行高正文 1.5，标题 1.25。
- **金额、时间、数量用 `tabular-nums`**，金额右对齐（表格内）。
- 中英文长度差异：按钮、标签、表头不设固定宽度，允许换行或截断加 `title`；同一按钮的中英文都要在截图里检查不溢出。

## 5. 双语规则

- 界面文案全部走字典（`app/i18n/<lang>/<page>.ts`），包括标点（中文全角、英文半角）。领域术语按统一译名表（`app/i18n/terms.ts`）。
- 用户内容（Job 描述、完工说明、聊天、Variation 说明）显示为当前语言的译文，旁边固定有「查看原文 / View original」切换，标注原文语言。翻译未完成时显示原文并标「翻译中」。
- 金额 `formatNzd`（en → en-NZ，zh-CN → zh-CN 格式，币种始终 NZD）；日期时间用 `Intl.DateTimeFormat`，时区显示为新西兰本地时间；中文用 24 小时制补零。
- 语言切换：Worker 在「我的」页和顶栏；Requester 和 Operator 在顶栏右侧用户菜单。

## 6. 应用外壳

### Worker（手机优先）
- 顶栏 56px：左侧 Worko 标识（W 方块 + 文字）、竖线、当前屏幕标题，右侧语言 / 通知图标。窄屏时只截断标题，标识不缩。
- **底部标签栏（4 项）**：抢单 Jobs / 我的工单 Assignments / 收入 Earnings / 我的 Me。图标 + 文字，选中态 `primary`。适配安全区（`env(safe-area-inset-bottom)`）。
- 详情页的主操作放在**底部固定操作栏**（单手可达），按钮整宽、高度 ≥ 48px。

### Requester（PC + 手机）
- PC：顶栏 64px，左侧 Worko 标识 + 主导航（我的工单 / 发布工单 / 收藏的工人 / 账单），右侧用户菜单（语言、切换组织、退出）。内容区最大宽度 1200px 居中。通知图标（未读角标）位于发布工单与用户菜单之间。
- 手机：顶栏 + 底部标签栏（工单 / 发布 / 收藏 / 我的）。通知图标（未读角标）常驻顶栏（发布按钮手机隐藏时紧邻用户菜单）。
- 「发布工单」是 Requester 的主要行动，PC 顶栏常驻一个 primary 按钮。

### Operator（PC）
- 左侧固定侧栏 240px（可折叠到 64px 只显示图标）：概览 / 工单 / 履约 / Dispute / Credential 审核 / 打款与对账 / 配置 / 用户（英文界面：Overview / Jobs / Assignments / Disputes / Credential review / Payouts & reconciliation / Settings / Users）。顶栏显示当前 Operator 与权限（普通 / 财务）。
- 内容区全宽，以表格 + 筛选条 + 右侧详情抽屉为主。

### 开发切换条（只在开发环境）
- 页面最上方 36px 深色细条（`foreground` 底、白字），左侧「DEV」标记，右侧用户和语言下拉。视觉上明确不是产品的一部分，不占用产品顶栏。

## 7. 基础组件（`app/ui/`）

| 组件 | 要点 |
|---|---|
| Button | variant：primary / secondary（白底描边）/ ghost / destructive / accent（只给抢单）。size：md 44px、lg 48px。loading 时显示 spinner 并禁用，防重复提交。 |
| Card | 白底 + 1px border + 12px 圆角；可带标题行和右上角操作。 |
| Field + Input / Textarea / Select | 可见 label（不用 placeholder 代替）、帮助文字、就近错误（`aria-describedby`）；提交失败保留用户输入，表单顶部有可聚焦的错误汇总。 |
| MoneyInput | NZD 前缀、两位小数、`inputmode="decimal"`。 |
| StatusBadge | 状态 = 颜色 + 图标 + 文字，不只靠颜色。映射见第 8 节。 |
| Money | `formatNzd` + `tabular-nums`；可选「标签：金额」行布局。 |
| PriceBreakdown | Job 价格与 Service Fee **分两行**，合计单独一行加粗（ADR 0004）。Worker 端只显示 Job 价格（他的到手金额）。 |
| Timeline / Stepper | Assignment 进度：已抢单 → 已签到 → 已提交完工凭证 → 已验收 → 已打款，当前步高亮，带时间戳。 |
| PhotoUploader / PhotoGrid | 拍照优先（`capture="environment"`），缩略图网格，开工前 / 完工后分组，支持前后对比查看。 |
| DataTable（Operator） | 表头 sticky、行 hover、数字右对齐、空态、分页；手机宽度下保持横向滚动，首列固定，并有可横向滚动的提示。Job 列表页（`/operator/jobs`）例外：小于 1280px（xl）就转卡片。 |
| Drawer / Dialog | Operator 详情用右侧抽屉；**涉及资金的操作必须二次确认弹窗**，写明金额与对象。 |
| PageHeader | 标题 + 说明 + 右侧主操作。 |
| EmptyState | 图标 + 一句话 + 下一步操作按钮。 |
| Alert / Toast | 页面级提示用 Alert（内联）；操作成功用 Toast（`role="status"`），错误不只用 Toast。 |
| TranslatedText | 显示译文 + 「查看原文」切换 + 原文语言标注。 |

## 8. 状态映射

| 状态 | 中文 | 颜色 | 图标 |
|---|---|---|---|
| open | 可抢 | info | circle-dot |
| grabbed | 已抢单 | info | hand |
| checkedIn | 已签到 | info | map-pin-check |
| evidenceSubmitted | 已提交完工凭证 | warning（等 Requester 验收） | camera |
| accepted | 已验收 | success | check-circle |
| paidOut | 已打款 | success | banknote |
| cancelled / rejected | 已取消 / 被打回 | destructive | x-circle |
| withdrawn | 已退出 | neutral（`muted` 底 + `muted-foreground` 字，不算过错） | x-circle |
| disputed | Dispute 中 | destructive | alert-triangle |

## 9. 交互与可访问性底线

- 可点元素 ≥ 44×44px，相邻可点元素间距 ≥ 8px；`cursor-pointer`；hover 和按下都有反馈。
- 键盘可完成所有操作，焦点外框 2px `primary`、offset 2px，不能去掉。
- 正文对比度 ≥ 4.5:1（上表 token 已满足）。
- 异步操作 300ms 内给反馈（按钮 loading）；列表加载用骨架屏并预留高度（避免布局跳动）。
- 表格在窄屏不出现整页横向滚动：Operator 表格容器内横滚，Requester 列表在手机上转卡片。Job 列表页（`/operator/jobs`）例外：小于 1280px（xl）就转卡片。
- 不做无限滚动；列表用分页或「加载更多」。

## 10. 交付检查（每个改页面的票）

- [ ] 只用语义 token 和 `app/ui/` 组件，无裸 hex / 原色类
- [ ] 中英文各一张截图（桌面 1280）；Worker / Requester 页面另加手机 390 截图
- [ ] 中英文按钮、表头不溢出
- [ ] Tab 键能走完所有操作，焦点可见
- [ ] 金额与 Service Fee 分开展示（Requester），Worker 只看到到手金额
- [ ] 加载、空态、错误态都有设计
- [ ] 截图在最后一次改页面之后重拍（revise / fix 改过页面，旧截图作废）
- [ ] 改了 `app/ui/` 共用组件：列出所有调用方，逐个确认没有被连带改坏（标题层级、间距、文案）
- [ ] 每页只有一个 `h1`，并设置页面 `<title>`（错误页也一样），标题里不出现内部错误信息
- [ ] 有权限门禁的页面：每个权限档位各一张截图，再加一张无权角色看到的 403
