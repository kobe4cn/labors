import { InMemoryPhotoStore, InMemoryRepository } from "./fakes";
import { photoStoreContract } from "./photo-store-contract";
import { repositoryContract } from "./repository-contract";

// ADR 0005：内存 fake 也跑同一套契约（app/core/repository-contract.ts），
// 保证它与 PostgreSQL 适配器行为一致；业务规则测试继续用 fake。
repositoryContract("InMemoryRepository", async () => ({
  repo: new InMemoryRepository(),
  reset: async () => {},
}));

// PhotoStore 同理（app/core/photo-store-contract.ts）：fake 与磁盘适配器
// 行为一致；S3 适配器不连真实服务，只有单元测试（#78）。
photoStoreContract("InMemoryPhotoStore", async () => ({
  store: new InMemoryPhotoStore(),
  reset: async () => {},
}));
