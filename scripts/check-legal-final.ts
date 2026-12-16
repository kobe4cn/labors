// 法务文案定稿检查（#1717）：仍有 status: "draft" 的文案时以非 0 退出并
// 列出是哪几份，全部 final 时退出 0。供上线切换清单（#1430）在部署前跑，
// 防止占位文案带着「待律师定稿」标记上线。运行：npx tsx scripts/check-legal-final.ts
// （不进 package.json：protectedPaths 锁着它）。
//
// 判定与输出拆成纯函数（buildDraftReport）供单测，main 只负责打印与退出码
// （同 scripts/check-drift.ts 的写法）。
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { draftLegalDocs } from "../app/legal";

export type DraftReport = { ok: boolean; exitCode: number; lines: string[] };

/** 有 draft 时列出完整文案名（如 privacy.en）并给退出码 1，全 final 时退出 0。 */
export function buildDraftReport(drafts: readonly string[]): DraftReport {
  if (drafts.length === 0) {
    return { ok: true, exitCode: 0, lines: ["全部法务文案已定稿（status: final）"] };
  }
  return {
    ok: false,
    exitCode: 1,
    lines: [
      `仍有 ${drafts.length} 份法务文案是草稿（status: "draft"），上线前需律师定稿后改为 final：`,
      ...drafts.map((name) => `- ${name}`),
    ],
  };
}

function main(): void {
  const report = buildDraftReport(draftLegalDocs());
  const log = report.ok ? console.log : console.error;
  for (const line of report.lines) log(line);
  process.exitCode = report.exitCode;
}

/** 只有直接 `tsx scripts/check-legal-final.ts` 时才执行检查，被测试 import 时不跑。 */
function isDirectRun(argv1: string | undefined): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun(process.argv[1])) {
  main();
}
