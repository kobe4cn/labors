/**
 * Worker 头像链接（#2522，ADR 0021「头像的可见窗口」）：头像就是 seq
 * 最大的 verified 核验记录的自拍，直接用记录的 selfieRef 拼 /photos/<ref>，
 * 不把 ref 复制进 Job、Assignment、Dispute 等照片字段——/photos 里那些
 * 分支排在身份核验分支前，复制进去就绕过 7 天窗口。可见窗口由调用方
 * 判断（Requester 用 selfieWindowOpen，Operator 不受限），窗口关着就不要
 * 调本函数。ref 形状不合格（如种子数据的非 UUID ref）按没有头像处理，
 * 不拼进链接。
 */
import type { IdentityVerificationStore } from "../core/identity-verification";
import { isValidPhotoRef } from "./photo-ref";

export async function workerAvatarSrc(
  store: Pick<IdentityVerificationStore, "currentAvatarRef">,
  workerId: string,
): Promise<string | null> {
  const ref = await store.currentAvatarRef(workerId);
  return isValidPhotoRef(ref) ? `/photos/${ref}` : null;
}
