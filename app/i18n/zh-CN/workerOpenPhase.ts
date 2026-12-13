// 简体中文字典，Worker 侧开放阶段（#743）的文案 namespace（#1049 建
// 起）。键与 app/i18n/en/workerOpenPhase.ts 一致（zh-CN 的类型要求键和
// en 相同）。用语按 GLOSSARY：Priority Window（发布后只对高等级 Worker
// 开放的一段时间）与 Tier（等级）同样保留英文术语，{minutes} 由调用方
// 替换（t 不支持插值，先 split 再拼，写法同 worker.ts 的 {count}）。
const zhCN = {
  "workerOpenPhase.grabRejected":
    "这张 Job 目前只对高等级 Worker 开放，请稍后再试。",
  "workerOpenPhase.opensInMinutes": "{minutes} 分钟后开放",
};

export default zhCN;
