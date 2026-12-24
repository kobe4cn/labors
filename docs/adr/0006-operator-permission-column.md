# Operator 的普通运营 / 财务权限用 Operator 上的权限字段表示

Operator 仍是 `users.role` 里的一个角色。普通运营和财务的区别，用 Operator 身上一个只对 Operator 有效的权限字段表示，取值为「普通运营」或「财务」。权限只能由种子脚本或内部脚本设置，不做界面授予。Payout、账本查询、Additional Bonus、Recovery 处理只有财务权限能调用；其余运营功能两种权限都能用。（修订：[ADR 0026](0026-permission-model-and-four-eyes.md) 把单值的权限字段改为 Operator Duty 集合，财务只含资金类 Permission、不再包含普通运营；现有财务 Operator 迁移时同时拿到两个 Duty。）

## 为什么

- 角色仍然只有 requester、worker、operator 三种，现有按 operator 判断的地方不用改，只在资金相关命令上多加一道权限判断。
- 财务权限只影响资金操作，用一个字段表示，加一道服务端判断就能收口，改动面最小。
- 权限授予是高风险操作，先不做界面，避免多出一个可以被滥用的入口；需要时再单独开票并经人批准。

## 考虑过的其他方案

- **把财务做成独立角色**（`operator-finance`）：所有按 operator 判断的地方都要重看，改动面大，也容易漏掉。
- **财务是普通运营的超集，用一个布尔值表示**：语义和本方案接近，但以后要增加第三种权限（比如只读审计）时不好扩展。
