/**
 * Marketplace Core 的外部接口（ports）。Core 只依赖这些接口，
 * 不依赖具体实现；测试用内存 fake（./fakes.ts），
 * PostgreSQL 适配器由后续票提供（ADR 0005）。
 *
 * #466：按领域拆到 ./ports/ 下，本文件只做 re-export 入口，
 * 原有 import 路径不变。新增类型或 Repository 方法改对应的子文件。
 */

export * from "./ports/clock";
export * from "./ports/payments";
export * from "./ports/messaging";
export * from "./ports/photo-store";
export * from "./ports/common";
export * from "./ports/job";
export * from "./ports/assignment";
export * from "./ports/category";
export * from "./ports/system";
export * from "./ports/payout";
export * from "./ports/user";
export * from "./ports/organization";
export * from "./ports/otp";
export * from "./ports/worker-profile";
export * from "./ports/ledger";
export * from "./ports/repository";
export * from "./ports/address-lookup";
