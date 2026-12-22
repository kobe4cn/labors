import { identityVerificationStoreContract } from "./identity-verification-contract";
import { InMemoryIdentityVerificationStore } from "./identity-verification";

// 每条用例 make() 一个全新实例：内存状态互不串（PG 侧由 reset 清表）。
identityVerificationStoreContract("InMemoryIdentityVerificationStore", async () => {
  const store = new InMemoryIdentityVerificationStore();
  return { store, reset: async () => {} };
});
