// 简体中文字典，Worker 侧开放阶段（#743）的文案 namespace（#1049 建
// 起）。键与 app/i18n/en/workerOpenPhase.ts 一致（zh-CN 的类型要求键和
// en 相同）。用语按 #39 译名表：Job 写「工单」、Worker 写「工人」；Priority
// Window（发布后只对高 Tier 工人开放的一段时间）与 Tier 保留英文术语，{minutes} 由调用方
// 替换（t 不支持插值，先 split 再拼，写法同 worker.ts 的 {count}）。
const zhCN = {
  "workerOpenPhase.grabRejected":
    "这张工单目前只对更高 Tier 的工人开放，请稍后再试。",
  "workerOpenPhase.opensInMinutes": "{minutes} 分钟后开放",
};

export default zhCN;
