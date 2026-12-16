# 打款打到 Worker 的银行账户，第一版由财务手工转账后回系统登记

本决定（2026-12-14，#24）取代 [ADR 0010](0010-stripe-connect-organization-payment-method.md) 里关于打款的部分：Worker 不再开 Stripe 收款账户，也不走 Stripe Connect；平台自己保存 Worker 的银行账号。ADR 0010 里 Requester 与 Organization 的收款（Stripe Customer、共享付款方式、Member 权限）不受影响。

Payout 打到 Worker 自己的银行账户。平台先记账，到期后再打款。

## 第一版的流程

- **不做自动转账**：系统生成付款记录和流水，由财务手工转账（或把导出文件上传到网银批量付款），转完回系统登记结果。先把流程跑起来，自动化通道以后再说。
- **生成批次**：财务触发 **Run payout** 后，按现有的 `planPayout` 汇总（到期 Job 价格 + Additional Bonus − Recovery，Recovery 每次最多扣 Payout 的 50%）。每位 Worker 一行，行状态为「待转账」；记账 `PAYABLE:<w>` → `PAYOUT_PENDING:<w>`，下一次批次不会重复打款。
- **没填银行账户的 Worker** 不进入批次，应付继续留在 `PAYABLE`；批次预览会列出这些 Worker 并提示「缺银行账户」。
- **付款文件**：按批次导出 CSV（UTF-8 带 BOM，Excel 直接打开中文不乱码；第一版不做 `.xlsx`），列为收款户名、银行账号、金额、Particulars / Code / Reference。同一页面也以表格列出，方便财务手工逐笔转账。
- **登记结果**（逐行或全批），每次登记留下操作人、时间，以及原因或流水号：
  - **已转账**：可填银行流水号（选填），记账 `PAYOUT_PENDING:<w>` → `PAIDOUT:<w>`，Worker 端显示「已打款」。
  - **失败**：必须填写原因，记账 `PAYOUT_PENDING:<w>` → `PAYABLE:<w>`，下一次批次重新纳入。
- **Payout 不调用支付网关的 `payout()`**。

## 银行账户

Worker 在「我的」页填写收款户名和银行账号，格式 `BB-bbbb-AAAAAAA-SS(S)`，第一版只校验位数，统一存成 `BB-bbbb-AAAAAAA-SSS`（2 位后缀左补 0）。保存入口另校验银行 / 支行号在登记范围内（#1511），历史账号不改，由付款批次明细标出（#1605）。

**完整账号只有财务能看到**：完整账号只出现在财务权限的页面和导出的付款文件里，其他页面只回显掩码，例如 `12-••••-•••••67-00`。完整账号和户名不进日志，也不进错误信息。

**存储方式**（#1305，2026-12-14 决定）：完整账号先明文存进单独的 `worker_bank_accounts` 表，每个 Worker 至多一条。只有财务的路由和导出能读完整账号。应用层加密另开 #1329 单独排期，不阻塞第一版。#1329 已改为加密存储：完整账号用 AES-256-GCM 加密存在密文列，另存掩码列给页面显示，#1669 删除了明文列；密钥轮换与回滚见 `docs/runbook.md`。付款批次行 `payout_lines` 的账号快照同样加密（#1694）：也只存密文和掩码，#1762（迁移 0067）删除了明文列。

**批次行也是敏感存储**（#1704，2026-12-16 补）：付款批次行 `payout_lines` 存的是建批那一刻的完整账号密文、掩码与明文户名快照（上面的付款文件要求导出文件与批次一致，所以每行留快照），同样属于敏感存储。账号快照自 #1694 起随建批以密文加掩码写入（明文列由 #1762 的迁移 0067 删除）。完整账号只有财务读法能拿到（财务权限的批次明细与导出）；Worker 侧读本人的批次行走 `listPayoutLinesForWorker`，返回的行只带掩码、类型上没有完整账号与户名字段（#1704）。快照不进日志，也不进错误信息：建批写行失败抛出的错误只带 SQLSTATE 与约束名（#1307）。

## 为什么

- 第一版的目的是先把「记账 → 批次 → 转账 → 登记」跑通。手工转账不依赖任何转账通道的接入。
- 可选的自动通道各有前提（#24，2026-12-14）：Stripe Global Payouts 不用 Connect 就能付到新西兰的银行账户，但发款方的 Stripe 账户必须在美国或英国，新西兰主体用不了；Wise Business API 要另外对接；新西兰银行的批量付款文件没有沙箱。
- Worker 不用开 Stripe 账户，少一步 onboarding，也不会因为收款能力没激活而收不到钱。
- 记账方式不变：Acceptance 时仍然只在账本记 `PAYABLE`，Recovery 的 50% 封顶规则和批次汇总规则照旧。
- 沿用 [ADR 0004](0004-no-retention-platform-funded-guarantee-and-bonus.md)：不扣留 Job 价格，不设 Retention。

## 考虑过的其他方案

- **沿用 Stripe Connect**（Acceptance 时 transfer 到 connected account，或批次时 transfer）：每个 Worker 都要开通并维护 connected account；原来的方案都依赖 Connect，已作废。
- **第一版就接自动转账通道**（Stripe Global Payouts、Wise Business API）：前提见上，等流程跑通后再评估。
- **一开始就在应用层加密**：要新增密钥配置、轮换和多实例共用密钥的方案，单独放进 #1329。
- **银行账号加做 modulus-11 校验位算法**：票面只要求校验位数，以后需要再加。

## 代价

- 平台保存 Worker 的银行账号和收款户名，要承担这份隐私数据的保护责任；在 #1329 完成之前靠「只有财务能读完整账号、不进日志和错误信息」守住边界。#1329 已改为加密存储，`worker_bank_accounts` 只存密文和掩码；付款批次行 `payout_lines` 的完整账号快照也已加密（#1694，迁移 0067 删除明文列），户名 `account_name` 仍是明文。
- 转账和登记靠人工：Payout 什么时候到账取决于财务什么时候转账，每个批次多一步登记。
