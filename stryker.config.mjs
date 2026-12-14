// Stryker 变异测试配置：对 app/auth 跑（#120），#1180 起加上收款开关的
// 配置判定 app/payments/stripe-config.ts——两者都是安全检查，作为反向
// 验证（去掉检查时测试应该变红）。纯函数文件才进 mutate：带 IO 的大文件
//（如 app/core/marketplace.server.ts）体量大、分数会被无关变异体拉低，
// 不收。不进 sandcastle 门槛，也不挂进 npm test，由 CI 的 mutation job
// 单独跑。
//
// 不把 vitest 的测试范围限定到 app/auth：app/test/malicious-inputs.test.ts
// 也在测 normalizePhone、safeRedirectTo，靠 perTest 覆盖分析挑相关测试。
export default {
  testRunner: "vitest",
  mutate: [
    "app/auth/**/*.ts",
    "!app/auth/**/*.test.ts",
    "app/payments/stripe-config.ts",
  ],
  coverageAnalysis: "perTest",
  reporters: ["clear-text", "progress"],
  thresholds: {
    // 2026-12-09 实测 mutation score 89.46（app/auth 全量，main b612a76：
    // 331 killed / 33 survived / 6 no coverage）；向下取整再留 5 分余量。
    // 低于阈值时 Stryker 以非 0 退出码结束。
    break: 84,
  },
};
