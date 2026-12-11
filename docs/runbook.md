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

## 定位保存期限清理（#212）

Acceptance 满或 Dispute 结案满 90 天的 Assignment，把两组定位
（Check-in 与 Completion Evidence）清空；照片、状态、金额等一概不动
（#462、#463）。清理是手动入口（#464），不接 CI：

```sh
npm run db:purge-locations
```

- **在哪个环境、怎么执行**：在带开发依赖的仓库检出里执行（`npm ci`
  之后）——生产镜像只有 `build/` 和生产依赖，没有 `tsx` 和 `app/`
  源码，容器里跑不了。`DATABASE_URL` 指向目标库，跑法同
  `npm run db:migrate`；清理本身可以带 `NODE_ENV=production` 运行。
  没设 `DATABASE_URL` 时脚本会读仓库检出里的 `.env`，执行前先确认
  指向的是哪个库。
- **建议的触发方式**：主机 cron 或部署平台的定时任务，建议每天一次。
- **可以重复执行**：已清空的 Assignment 不再命中，重复执行打印并返回
  0 条，没有副作用；不需要赶在某个时间点前执行。

成功只打一行清理条数（`已清空 N 条 Assignment 的定位`），不含坐标和
Assignment / Job 的 id；失败时退出码 1，错误信息不带连接串。
