// Worker 资料类型与 WorkerProfileRepository（#466 从 ports.ts 拆出）。

import type { EquipmentId } from "../equipment";

/**
 * Worker 资料（#378，GLOSSARY「Service Area」）：常驻 suburb + city、
 * 接单半径（km）决定能看到哪些 Job（ADR 0009）；categoryIds / equipment
 * 是可见性过滤的另两个条件。每个 Worker 至多一条，按 userId 覆盖保存。
 * 常驻 suburb 属于位置隐私数据，不写进日志。
 */
export interface WorkerProfile {
  userId: string;
  homeSuburb: string;
  homeCity: string;
  /** 接单半径，正整数（km）。 */
  radiusKm: number;
  /** 感兴趣的 Category（categories.id）；是否存在由设置页校验，仓库不查。 */
  categoryIds: string[];
  /** 拥有的 Equipment，取值在 EQUIPMENT_IDS 白名单里。 */
  equipment: EquipmentId[];
}

/** Worker 资料的持久化（#466 从 Repository 拆出）。 */
export interface WorkerProfileRepository {
  /**
   * Worker 资料（#378）：每个 Worker 至多一条，按 userId 覆盖保存；
   * 没存过时返回 undefined。本片只做存取，页面与可见性过滤在后续票。
   */
  getWorkerProfile(userId: string): Promise<WorkerProfile | undefined>;
  saveWorkerProfile(profile: WorkerProfile): Promise<WorkerProfile>;
}
