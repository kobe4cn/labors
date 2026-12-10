# Runbook

部署 / 迁移的操作手册。条目按「先跑什么、结果不对怎么办」写，每条只放
当下确实会遇到的事，不预演将来。

## 迁移 0011 前的预检（users.operator_permission CHECK）

迁移文件 `drizzle/0011_users_operator_permission_check.sql` 给
`users.operator_permission` 加两条 CHECK：值只能是 `general` / `finance`
（或 NULL），且设了权限的行 `role` 必须是 `operator`。线上若有脏值，
`ADD CONSTRAINT` 会因 23514 失败。

执行迁移前先在目标库跑这条预检 SQL（#216 的约定）：

```sql
SELECT id FROM users
WHERE operator_permission IS NOT NULL
  AND (operator_permission NOT IN ('general', 'finance') OR role <> 'operator');
```

- 查出 0 行：直接 `npm run db:migrate`。
- 查出行：先人工处理这些行（改正或清空 `operator_permission`，以业务
  判断为准），确认预检返回 0 行后再迁移。不要绕过预检硬跑。

注意（#216 / #267 评审结论）：`drizzle-kit migrate` 撞上 CHECK 约束时
只返回 exit 1、**不打印原因**（23514 整批回滚，表结构不变），别到日志里
找解释——先跑上面的预检。
