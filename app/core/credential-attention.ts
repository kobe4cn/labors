// 「我的」页 Credential 提醒标记的判定（#761，Credential 11b/11）。
// 与 credentials 页的顶部提醒不同（那里只看 expiringSoon），这里还要
// 处理续期后的旧过期记录：同一 typeId 下已有 valid / expiringSoon /
// pending 的新记录时，旧记录的过期不再触发标记（#502 的代拍板决定）；
// rejected 不算新记录——驳回后旧记录照常提醒。
import type { WorkerCredential } from "./ports/worker-profile";
import { credentialState } from "./credential";

/**
 * Worker 是否有需要处理的 Credential（#761）：任一记录在提醒期
 * （expiringSoon），或某个 typeId 存在 expired 记录且该类型下没有
 * valid / expiringSoon / pending 记录。只返回布尔，记录本身（含
 * photoRef、licenceNumber）不离开服务端。
 */
export function credentialAttention(
  credentials: WorkerCredential[],
  now: Date,
): boolean {
  // typeId → 该类型下有没有「新记录」（valid / expiringSoon / pending）。
  const renewed = new Map<string, boolean>();
  for (const credential of credentials) {
    const state = credentialState(credential, now);
    if (state === "valid" || state === "expiringSoon" || state === "pending") {
      renewed.set(credential.typeId, true);
    }
  }
  return credentials.some((credential) => {
    const state = credentialState(credential, now);
    if (state === "expiringSoon") return true;
    return state === "expired" && !renewed.get(credential.typeId);
  });
}
