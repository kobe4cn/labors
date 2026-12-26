# Operator 运营后台（覆盖 MASTER）

PC，最小 1024px。信息密度高于另两端：表格行高 44px，卡片内边距 16px，正文 14px（表格内）/ 16px（表单）。

## 布局

- 左侧固定侧栏（可折叠），顶栏显示 Operator 名字、权限（普通 / 财务）、语言。
- 页面 = PageHeader（标题 + 主操作）+ 筛选条 + DataTable + 右侧详情抽屉（宽 480px，不跳页）。

## 打款与对账（Payout，#50 起）

> 界面文案按语言显示：中文界面按 `app/i18n/terms.ts` 的译名表（打款、履约、Credential 审核；Dispute、Recovery、Credential 等专有名词保留英文）；英文界面用英文（Payouts、Assignments、Disputes、Credential review）。下面的 Payout 等英文术语只用于文档和代码。

- 顶部三张统计卡：待打款总额（只统计这次能入批、有银行账户的 Worker，#1309；缺银行账户的待付见对账页）、待打款 Worker 数、上次 Payout 时间。
- 「执行打款」（英文 Run payout）是 primary 按钮，**必须二次确认**：弹窗列出将打款的 Worker 数和总金额，确认按钮文字写明金额（「确认打款 NZ$1,234.00」）。执行中禁用、防重复点击。
- 下方 Payout 历史表格：时间、执行人、Worker 数、总金额、状态；点行打开抽屉，看每位 Worker 的金额与网关引用号。
- 金额列右对齐、`tabular-nums`；表格空态写「还没有打款记录」+ 说明。

## 通用

- 所有改动资金或状态的操作：二次确认 + 写明对象与金额 + 操作后 Toast + 记录执行人。
- 危险操作（暂停用户、拒绝 Credential）用 destructive 按钮，且需填写原因。
