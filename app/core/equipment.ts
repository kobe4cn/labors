/**
 * Equipment 预置清单（#378，GLOSSARY「Equipment」）：Worker 拥有、可用
 * 于完成 Job 的交通工具。Job 可要求其中零到多项，Worker 拥有全部要求
 * 的 Equipment 才能看到该 Job。取值由平台预置，没有后台新增入口；
 * 要加新项时改这里的白名单（校验在 core 层，表结构只存 jsonb）。
 */

export const EQUIPMENT_IDS = ["car", "ute", "van", "trailer"] as const;

export type EquipmentId = (typeof EQUIPMENT_IDS)[number];

const EQUIPMENT_ID_SET: ReadonlySet<string> = new Set(EQUIPMENT_IDS);

/** 是否为预置的 Equipment id；表单提交的值先过这一关再用。 */
export function isEquipmentId(x: unknown): x is EquipmentId {
  return typeof x === "string" && EQUIPMENT_ID_SET.has(x);
}
