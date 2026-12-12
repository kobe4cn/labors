// Repository：按聚合拆分的各子仓库接口的组合（#466）。新增方法加到对应子接口，这里不用改。

import type { AssignmentRepository } from "./assignment";
import type { CategoryRepository } from "./category";
import type { JobRepository } from "./job";
import type { LedgerRepository } from "./ledger";
import type { OpenPhaseRepository } from "./open-phase";
import type { OrganizationRepository } from "./organization";
import type { OtpRepository } from "./otp";
import type { PayoutRepository } from "./payout";
import type { ExclusiveRepository, SystemStateRepository } from "./system";
import type { UserRepository } from "./user";
import type { WorkerProfileRepository } from "./worker-profile";

/**
 * 持久化仓库。账本只追加：没有 update / delete；
 * Job 状态用 updateJob 普通更新覆盖，Grab 的原子性由 claimJob 保证，
 * Assignment 推进的原子性由 transitionAssignment 的条件更新保证。
 * 方法一律 async：#6 会写 PostgreSQL 适配器。
 */
export interface Repository
  extends JobRepository,
    CategoryRepository,
    AssignmentRepository,
    LedgerRepository,
    PayoutRepository,
    SystemStateRepository,
    UserRepository,
    OrganizationRepository,
    WorkerProfileRepository,
    OtpRepository,
    OpenPhaseRepository,
    ExclusiveRepository {}
