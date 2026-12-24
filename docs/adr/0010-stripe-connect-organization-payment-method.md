# 收款与打款用 Stripe Connect，Organization 共享一个已保存的付款方式

> **部分被取代**：打款走 Stripe Connect、Worker 开通 Stripe 收款账户以及「平台不保存银行账号」的部分已被 [ADR 0015](0015-worker-bank-account-manual-payout.md) 取代，Payout 改为打到 Worker 的银行账户并由财务手工转账后回系统登记。Requester 与 Organization 通过 Stripe 收款、共享付款方式及 Member 权限的部分仍然有效。

真实收款和打款都走 Stripe Connect 的 separate charges and transfers，平台是收款方（settlement merchant），不使用 `on_behalf_of`。Worker 的收款账户用 Accounts v2 创建（`/v2/core/accounts`），只开 `recipient` 配置（接收平台转账），`dashboard` 设为 `express`，`losses_collector` 和 `fees_collector` 都是平台（`application`）。身份核验和银行账号由 Stripe 托管的 onboarding 页面（v2 account link）收集，平台不保存银行账号。Stripe 已不允许新平台用 Accounts v1 的 `type=express` 建账户，2026-12 在 sandbox 实测确认。

个人 Requester 在发布 Job 时当场付款，支持卡、Apple Pay 和 Google Pay。

每个 Organization 对应一个 Stripe Customer。Organization 的管理员先绑定付款方式（公司卡或 NZ BECS Direct Debit），绑定时用 SetupIntent 取得离线扣款授权。之后 Member 以 Organization 名义发布 Job 时，平台用这个已保存的付款方式离线扣款，Member 本人不接触卡号。哪些 Member 可以用这个付款方式、单张 Job 金额上限多少，都由平台自己的 Member 权限控制，不依赖 Stripe。（修订：[ADR 0025](0025-organization-types-and-app-layer-scoping.md) 把 Organization 扩展为多种类型，本 ADR 只适用于带 Requesting 类型的 Organization。）

BECS 是延迟到账的付款方式，结算大约需要 T+2 个工作日。用 BECS 付款的 Job，要等扣款成功后才进入可抢状态。卡付款成功后，Job 立即可抢。离线扣卡如果被发卡行要求验证，Job 不发布，平台通知 Organization 管理员回来完成一次验证。

## 为什么

- Stripe Connect 是 #2 调研（`docs/research/payment-escrow-90-days.md`）里唯一确认支持「新西兰平台、新西兰收款方、separate charges and transfers」的方案。
- ADR 0004 取消 Retention 之后，资金在平台余额里停留的时长等于 Time Window 开始前的等待时间、施工时间和最多 72 小时 Acceptance 之和，不会再碰到 90 天的上限。
- 「Organization 共享付款方式和账单」（GLOSSARY、ADR 0007）需要一个能离线扣款、又归属于公司而不是个人的付款方式。Stripe Customer 加 SetupIntent 正好对应这种需求。物业公司常用银行直接扣款，NZ BECS Direct Debit 也能覆盖。
- Stripe 的 sandbox 提供测试卡、BECS 测试账号和测试用 connected account，能在不产生真实交易的情况下手工验证整条流程。

## Member 使用共享付款方式的权限（2026-12-11 补充，人已拍板，见 #23）

- 默认只有 Organization 的管理员能用 Organization 的付款方式发布 Job。
- 管理员可以逐个授权 Member 使用，并给每个被授权的 Member 设单张 Job 的金额上限。
- 超过上限直接拒绝发布，不做审批流程。审批流程以后需要时再加。
- 上限不只管发布：以 Organization 名义加价（#390）和发布一样，只有管理员和已授权的 Member 能以 Organization 名义操作，并受**操作者本人**的单张上限约束（#867、#1038 决定 B，人已拍板 2026-12-13）——加价按新价 + 按新价重算的 Service Fee 的总额比较，超过直接拒绝；降价不受限。
- 批准 Variation（#401）任何 Member 都可以，不受单张上限约束（#1038 决定 B1，人已拍板 2026-12-13）。

## 考虑过的其他方案

- **Windcave 等本地网关**：有测试环境，但没有平台分账和给 Worker 打款的能力，打款要另外接银行批量转账，还要自己收集和保存 Worker 的银行账号。
- **Airwallex Platform APIs**：调研时没能确认平台主体能否设在新西兰。
- **每个 Member 各自绑卡**：做起来更简单，但公司付款就落到个人卡上，和 ADR 0007「付款方是 Organization」矛盾，Member 离职后的扣款和对账也难处理。
- **Worker 账户由 Stripe 承担损失（`losses_collector: stripe`）**：Stripe 对只开 `recipient` 配置的账户不允许这样设（sandbox 实测）。而且平台本来就是收款方，拒付风险在平台这边，所以这一项不影响 Worker。
- **Worker 用 Custom 类型的 connected account**：界面完全由平台控制，但身份核验和银行账号的收集、合规责任都落到平台身上，初期不值得。

## 代价

- 用 BECS 付款时，从付款到 Job 可抢要多等大约两个工作日；而且 Stripe 初始给的单笔和每周额度都是 10,000 NZD，大单需要申请提额。
- 离线扣款要处理「需要验证」「余额不足」等异步失败，Job 发布流程因此多出一个「待付款」状态。
- 平台作为收款方，要承担拒付（chargeback）和 BECS 未授权争议（最长 9 个月）的风险。
- 切换支付服务商需要重新收集 Worker 的收款信息，以及 Organization 的付款授权。
