// 内存 Repository 的 Worker 资料部分（#466 从 fakes.ts 拆出）。

import type { WorkerProfile, WorkerProfileRepository } from "../../ports";
import { InMemoryOrganizationStore } from "./organization";

/** Worker 资料的两个数组存取都复制（#378），调用方改副本不动存储。 */
function copyWorkerProfile(profile: WorkerProfile): WorkerProfile {
  return {
    ...profile,
    categoryIds: [...profile.categoryIds],
    equipment: [...profile.equipment],
  };
}

/** Worker 资料层（#466）。 */
export class InMemoryWorkerProfileStore extends InMemoryOrganizationStore implements WorkerProfileRepository {
  /** Worker 资料（#378）：键是 userId，每个 Worker 至多一条。 */
  private readonly workerProfiles = new Map<string, WorkerProfile>();

  async getWorkerProfile(userId: string): Promise<WorkerProfile | undefined> {
    const stored = this.workerProfiles.get(userId);
    return stored === undefined ? undefined : copyWorkerProfile(stored);
  }

  async saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile> {
    // 按 userId 覆盖（与 PG 的 upsert 同语义）。
    this.workerProfiles.set(profile.userId, copyWorkerProfile(profile));
    return copyWorkerProfile(profile);
  }
}
