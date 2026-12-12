/**
 * 外部接口的内存 fake，只给测试用。id 由 Repository 类 fake 分配
 * （与 #6 的 PostgreSQL 适配器一致：id 是持久层的职责）。
 */

/*
 * #466：按类拆到 ./fakes/ 下（InMemoryRepository 按聚合分层在
 * ./fakes/repository/），本文件只做 re-export 入口，原有导出名与
 * import 路径不变。
 */

export * from "./fakes/clock";
export { InMemoryRepository } from "./fakes/repository/in-memory-repository";
export * from "./fakes/payments";
export * from "./fakes/messaging";
export * from "./fakes/photo-store";
export * from "./fakes/address-lookup";
