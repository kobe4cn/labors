// 打款预览指纹（#3531，#3515 拆 1）：previewPayout 与 executePayout 对
// 「这次将入批的内容」算同一个指纹，执行时在 exclusive("payout") 锁内用
// 锁内读到的数据重算再比对——预览与建批之间账本变了（别人入账、另一位
// finance 打掉一批）就拒绝执行。只比合计和人数查不出金额互相抵消或构成
// 变化，所以把每人实付金额与本批将覆盖的 PAYABLE 条目 id 都编进去。
// 单独一个文件、只 import node:crypto：i18n 与组件不会引到它，
// node:crypto 进不了客户端包（写法同 translation.ts 的内容哈希）。

import { createHash } from "node:crypto";

/** 指纹输入的一行：Worker、实付金额、本批将覆盖的 PAYABLE 条目 id。 */
export interface PayoutPreviewFingerprintLine {
  workerId: string;
  amount: number;
  entryIds: readonly string[];
}

/**
 * 计算指纹（纯函数）：按 workerId 排序、每人的 entryIds 也排序后拼成
 * 规范串取 SHA-256（64 位小写 hex）。workerId / entryId 落在
 * [A-Za-z0-9_-]（USER_ID_PATTERN 的字符集），不会撞 `:` `,` `|` 分隔符，
 * 规范串无歧义。顺序无关：同一份内容的任意排列得到同一指纹。
 */
export function payoutPreviewFingerprint(
  lines: readonly PayoutPreviewFingerprintLine[],
): string {
  const canonical = [...lines]
    .sort((a, b) => a.workerId.localeCompare(b.workerId))
    .map((line) =>
      [
        line.workerId,
        String(line.amount),
        [...line.entryIds].sort().join(","),
      ].join(":"),
    )
    .join("|");
  return createHash("sha256").update(canonical).digest("hex");
}
