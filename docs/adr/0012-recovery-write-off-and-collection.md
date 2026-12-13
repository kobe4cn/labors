# Recovery 的核销与收回按 Worker 欠款余额处理，核销由平台坏账专户承担

落实 ADR 0004「再从该 Worker 以后的 Payout 中追偿」留下的追偿规则（#162）。

财务 Operator 处理的单位是某个 Worker 在 `RECOVERY:<workerId>` 上的欠款余额，不是单张 Claim 或返修单。每次处理可以是余额的全部或一部分，金额必须为正且不超过当时的余额（在 Payout 同一把锁内重读余额后判断）。

- **Write-off（核销）**：记 `WRITEOFF → RECOVERY:<workerId>`。`WRITEOFF` 是新的平台专户，余额为负，表示平台累计承担的坏账，和 `GUARANTEE`、`FEE` 分开。核销掉的金额从欠款余额中消失，以后的 Payout 不再扣回。
- **Collection（收回）**：Worker 在平台外把钱还给平台，财务人工登记到账，记 `EXTERNAL_RECEIPT → RECOVERY:<workerId>`。`EXTERNAL_RECEIPT` 是平台专户，表示平台外收到、未经平台支付网关的款项。登记本身不发起任何资金流动。
- **Collecting（催收中）**：只是标记状态，不记账。

每次核销或收回都写一条只追加的处理记录（Worker、类型、金额、原因、操作人、时间），和账本条目在同一个事务里写入。只有财务权限能操作（ADR 0006）。

## 为什么

- `RECOVERY:<workerId>` 本来就按 Worker 汇总，「待处理」标记（#759）也按 Worker 判断；按余额处理不需要把扣回金额再分摊回每张 Claim。
- 坏账单独记一个账户，平台承担的损失可以直接查到，不会和 Guarantee 赔付、Service Fee 收入混在一起。
- 平台外收款单独记一个账户，对账时能和网关流水区分开。
- 允许部分处理，覆盖「谈妥只还一部分、剩下的核销」这类常见情况。

## 考虑过的其他方案

- **用 `GUARANTEE → RECOVERY` 核销**：账面上能平，但 Guarantee 账户会同时表示「赔付支出」和「坏账」，事后分不清。
- **按单张 Claim 或返修单处理**：要把 Payout 的分次扣回逐笔分摊到单据上，现有账本没有这层关系，改动大。
- **核销后继续从 Payout 扣回**：和「核销」的含义矛盾；如果欠款以后又能收回，用 Collection 登记即可。
