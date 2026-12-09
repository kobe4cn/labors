import { InMemoryRepository } from "./fakes";
import { repositoryContract } from "./repository-contract";

// ADR 0005：内存 fake 也跑同一套契约（app/core/repository-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
repositoryContract("InMemoryRepository", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));
