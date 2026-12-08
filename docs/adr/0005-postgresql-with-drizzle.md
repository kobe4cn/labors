# 持久化使用 PostgreSQL，ORM 使用 Drizzle

数据存在 PostgreSQL，查询和迁移用 Drizzle ORM（`drizzle-orm` 加 `drizzle-kit`）。业务代码只依赖 Marketplace Core 的 Repository 接口；Drizzle 只出现在 PostgreSQL 适配器和迁移里，测试可以继续用内存 fake。

## 为什么

- 资金相关的数据（Secured Amount、账本、Payout）需要事务、行锁和约束。Grab 必须是原子操作，账本表只允许插入。PostgreSQL 都能直接做到。
- Drizzle 的 schema 就是 TypeScript 代码，类型直接从 schema 推出来，不需要单独的生成步骤，和项目的 `typecheck` 门槛配合得好。
- Drizzle 的写法贴近 SQL，`SELECT … FOR UPDATE`、条件更新这类并发控制写得出来，也看得清。
- 迁移文件是普通 SQL，可以审阅，也可以手改。删除数据的迁移需要人看过（见 `.sandcastle/PROJECT.md`「必须停下」）。

## 考虑过的其他方案

- **Prisma**：生态成熟，但需要单独生成客户端代码，加锁和复杂查询常常要退回原生 SQL。
- **Kysely 或手写 SQL**：更轻，但没有 schema 和迁移工具，这些都得自己维护。
