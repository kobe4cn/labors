// 预计公开时间（#396）：发布页与确认步骤展示 Job 何时对 Worker 公开。
// 开放阶段（Favorite 专属期、Priority Window，见 GLOSSARY.md）还没实现
// （#15），当前口径是「发布后立即公开」。本模块无 `.server` 依赖，客户端
// 可直接导入。

/**
 * Job 的预计公开时间：开放阶段（#15）未实现，发布即对全体 Worker 公开，
 * 所以原样返回发布时刻；#15 会按开放阶段压缩规则（Favorite 专属期、
 * Priority Window）改这里，返回值不早于发布时刻。
 */
export function expectedPublicAt(publishedAt: Date): Date {
  return new Date(publishedAt.getTime());
}
