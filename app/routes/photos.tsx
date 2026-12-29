// 照片读取路由（#79，#236 决定 B1）：按 ref 从服务端 PhotoStore 读回
// 字节。照片可能拍到人，算隐私数据：要求登录，三类照片分开授权——
// 引用该 ref 的 Assignment（Check-in 照片两列合并 beforePhotoRefsOf、
// evidence.photoRefs，或打回记录的 photoRefs / evidencePhotoRefs）的
// 本单 Worker、本单 Requester、Operator 能读，Organization 名下工单的
// Member（含管理员）也能读（判断复用 app/core/assignment-view.ts 的
// canViewAssignmentNow，与 getAssignment、chat 同一份约定；成员关系
// 每次实时查库，ADR 0007，不缓存）；Dispute 记录里的说明照片
// （#658，disputes.photoRefs）与质保期 Dispute 的说明照片（#1335，
// warranty_disputes.photoRefs，#432 decided 第 5 条）都按对应
// Assignment 的同一份 canViewAssignmentNow 放行；Warranty Claim 的
// 返修照片（#2802，#2924，warranty_claims.repairPhotoRefs）也按同一份
// canViewAssignmentNow 放行（claim 自带当事人：requesterId 组织单是
// orgId、workerId 是原 Worker，本单 Requester 组织单含现任 Member、
// 本单 Worker、Operator）；Job 发布照片（#2266，
// job_photos）按 app/core/job-photo-access.ts 的 canViewJobPhoto 放行
//（本单 Requester、组织单的现任 Member、Operator；Worker 按 #1492
// 评论 Q1–Q3 的决定：开放且无 Assignment 时按抢单列表同一套口径、
// Grab 后按 canViewAssignmentNow 的本单 Worker，其余状态一律不放行）；
// Worker Credential 的
// 证件照片（#496，worker_credentials.photoRef）只给 Operator
//（general / finance 两档都放：审核 Credential 归普通运营），上传照片的 Worker 本人、别的
// Worker、Requester 一律 404（#14 决定 4）；身份核验照片（#2515，
// ADR 0021）分两种：证件照（idPhotoRef）同样只给 Operator，Worker
// 本人也不给（父票 #2510 decided 第 4 条）；自拍（selfieRef，即对外
// 头像）给 Operator（含被驳回、待审核、已被替代的旧自拍），
// Requester（含 Organization 的 Member）只能看当前头像（currentAvatarRef，
// #2597），且只在 selfieWindowOpen 的窗口内、对该 Worker 有一条自己
// 能看到的 Assignment 时放行，Worker 本人一律不给。打回照片与返工前的历史
// 完工照片也放行：#238 的产品决定，推翻 #49 决定 B1 中「打回照片不
// 放行」那一句，历史完工照片靠打回时快照的 evidencePhotoRefs 保留
// 引用（#321）；「无权」和「不存在」都返回同一个 404，不泄露 ref
// 是否存在。
import { data } from "react-router";
import type { Route } from "./+types/photos";

import { requireUser } from "../auth/session.server";
import type { AuditEntry } from "../core/audit-log";
import { getServerAuditLog } from "../core/audit-log.server";
import { canViewAssignmentNow } from "../core/assignment-view";
import { beforePhotoRefsOf } from "../core/before-photos";
import {
  canViewJobPhoto,
  workerPhotoAccessFor,
} from "../core/job-photo-access";
import {
  getServerDisputes,
  getServerIdentityVerificationStore,
  getServerWarrantyClaimStore,
} from "../core/marketplace.server";
import { photoResponseContentType } from "../core/photo-content-type";
import { selfieWindowOpen } from "../core/selfie-access";
import { getServerRepository } from "../db/repository.server";
import { isValidPhotoRef } from "../photos/photo-ref";
import { getServerPhotoStore } from "../photos/photo-store.server";

// 路由级响应头：loader 自己的 Response 已带这些头，但 `/photos/<ref>.data`
// 由框架把 loader 结果包成 turbo-stream 另发，不会带上 loader 的头。这里
// 再声明一次，保证两种请求都不被共享缓存存下（#236 决定 B1）。
// nosniff（#319）：Content-Type 之外浏览器不得自行嗅探内容类型。
export function headers() {
  return {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
}

export async function loader({ params, request }: Route.LoaderArgs) {
  // 先登录、再校验不可信的 ref、再查授权：全部通过后才碰存储。
  const user = await requireUser(request);

  // 非法或未知的 ref 一律 404，不区分「格式错」和「不存在」。
  if (params.ref === undefined || !isValidPhotoRef(params.ref)) {
    throw data(null, { status: 404 });
  }
  const ref = params.ref;
  // Assignment 的引用关系不加端口方法：全表扫描就够（#236 代拍板）；
  // 引用关系认 Check-in 照片两列合并（beforePhotoRefsOf，#407）、
  // evidence.photoRefs，以及打回记录的 photoRefs / evidencePhotoRefs
  //（#238 推翻 #49 B1 中打回照片不放行的规定；旧数据的
  // evidencePhotoRefs 可能没有，用 ?.）。Dispute 说明照片的查询
  //（findByPhotoRef，#658）、质保期 Dispute 说明照片的查询
  //（findDisputeByPhotoRef，#1335）、返修照片的查询
  //（findClaimByRepairPhotoRef，#2802）、Job 发布照片的查询
  //（findJobIdByPhotoRef，#2266）和证件照片的查询
  //（findWorkerCredentialByPhotoRef，#496）各有自己的端口方法，见
  // 下面的授权分支。
  const repo = getServerRepository();
  // Member（含管理员）的成员关系每次实时查库（ADR 0007，不缓存），
  // 同步规则放行时不查（canViewAssignmentNow 内部短路）。
  const isOrgMember = (orgId: string, userId: string): Promise<boolean> =>
    repo.getOrganizationMember(orgId, userId).then((m) => m !== undefined);
  // 引用扫描只查一次（#2267）：Job 照片分支给 Worker 找本单
  // Assignment 也用这一份结果，不再查库。
  const assignments = await repo.listAssignments();
  const referencing = assignments.find(
    (a) =>
      beforePhotoRefsOf(a).includes(ref) ||
      a.evidence?.photoRefs.includes(ref) === true ||
      a.rejections.some(
        (r) =>
          r.photoRefs.includes(ref) ||
          r.evidencePhotoRefs?.includes(ref) === true,
      ),
  );
  // Assignment 命中且有权（本单 Worker / 本单 Requester / Operator /
  // Organization 的 Member）→ 放行。否则先走 Dispute 分支（#658）：按
  // ref 查一条 Dispute 记录（每请求固定 1 次，#236 的同款理由，不用
  // listAll），命中且其 Assignment 存在并可见（同一份
  // canViewAssignmentNow）就放行。再不行只有 Operator 能走证件照片分支
  //（#496）：按 worker_credentials.photoRef 查一条记录，命中放行
  //（#14 决定 4）；非 Operator 不调仓库方法，与查不到一样走同一个
  // 404，不泄露 ref 是否存在。都查不到再走身份核验照片分支
  //（#2515）：按核验记录的 photo ref 查一条记录（每请求固定 1 次），
  // 证件照只给 Operator、自拍按窗口放行（规则见下面的分支注释），
  // 记录里的两项密文不下发、拒绝时也不带 workerId。
  // 敏感读审计（#3106，ADR 0027）：只在下面 Credential 与身份核验两个
  // 分支里给 Operator 准备条目，授权全部通过后、读存储之前统一写入；
  // 走前面引用 / Dispute / 返修 / Job 分支放行的不是敏感读，不写。
  let auditEntry: AuditEntry | undefined;
  if (
    referencing === undefined ||
    !(await canViewAssignmentNow(user, referencing, isOrgMember))
  ) {
    const dispute = await getServerDisputes().findByPhotoRef(ref);
    const disputeAssignment =
      dispute === undefined
        ? undefined
        : await repo.getAssignment(dispute.assignmentId);
    if (
      disputeAssignment === undefined ||
      !(await canViewAssignmentNow(user, disputeAssignment, isOrgMember))
    ) {
      // 质保期 Dispute 说明照片（#1979，#1335 拆 2/2）：按 ref 查一条
      // warranty_disputes 记录（每请求固定 1 次），命中且其 Assignment
      // 存在并可见（同一份 canViewAssignmentNow）就放行。可见范围沿用
      // #432 decided 第 5 条：本单 Requester（组织单含现任 Member）、
      // 本单 Worker、Operator；别的用户与「不存在」同一个 404。
      const warrantyDispute =
        await getServerWarrantyClaimStore().findDisputeByPhotoRef(ref);
      const warrantyAssignment =
        warrantyDispute === undefined
          ? undefined
          : await repo.getAssignment(warrantyDispute.assignmentId);
      if (
        warrantyAssignment === undefined ||
        !(await canViewAssignmentNow(user, warrantyAssignment, isOrgMember))
      ) {
        // 返修照片（#2802，#2924）：按 ref 查一条含该 ref 的 Warranty
        // Claim（每请求固定 1 次），命中后把 claim 直接传给同一份
        // canViewAssignmentNow 放行——claim 自带当事人（requesterId
        // 组织单是 orgId、workerId 是原 Worker），不再查 Assignment。
        // 不放行或查不到继续落到 Job 发布照片分支，最终与「不存在」
        // 同一个 404。
        const repairClaim =
          await getServerWarrantyClaimStore().findClaimByRepairPhotoRef(ref);
        if (
          repairClaim === undefined ||
          !(await canViewAssignmentNow(user, repairClaim, isOrgMember))
        ) {
          // Job 发布照片（#2266 / #2267，#1492 拆）：按 ref 查一条
          // job_photos 记录（每请求固定 1 次），命中且 Job 存在、
          // canViewJobPhoto 放行（本单 Requester、组织单的现任 Member、
          // Operator；Worker 见上面的文件头注释）就取图。不放行或 Job
          // 不存在时落到证件照分支，最终与「不存在」同一个 404。
          const jobId = await repo.findJobIdByPhotoRef(ref);
          const job =
            jobId === undefined ? undefined : await repo.getJob(jobId);
          // Worker 分支的放行依据与 Worker 详情页共用 workerPhotoAccessFor
          //（#2268）：本单 Assignment 从引用扫描已取的列表里找（不额外
          // 查库；已放弃的排除——Job 回到 open 后原 Worker 不再是本单
          // Worker），开放阶段 / Credential / Block 按抢单列表口径懒查，
          // 只有 open 且无 Assignment 才发生。
          const workerAccess =
            job === undefined
              ? undefined
              : workerPhotoAccessFor(
                  repo,
                  job,
                  user,
                  assignments.find(
                    (a) => a.jobId === job.id && a.abandonedAt === undefined,
                  ),
                );
          if (
            job === undefined ||
            !(await canViewJobPhoto(user, job, isOrgMember, workerAccess))
          ) {
            const credential =
              user.role === "operator"
                ? await repo.findWorkerCredentialByPhotoRef(ref)
                : undefined;
            if (credential === undefined) {
              // 身份核验照片（#2515，ADR 0021）：findByPhotoRef 不按
              // 查看者过滤（#2540 验收补充），授权在这里自己做。记录只
              // 读 workerId 与 kind：legalNameEnc / idNumberEnc 两项密文
              // 不 return、不进 data、不打日志。
              const verification =
                await getServerIdentityVerificationStore().findByPhotoRef(ref);
              if (verification === null) {
                throw data(null, { status: 404 });
              }
              const { record, kind } = verification;
              if (kind === "id") {
                // 证件照：只给 Operator（general / finance 两档都放），
                // Worker 本人也不给（父票 #2510 decided 第 4 条，比
                // Credential 证件照更严的一种，放开也容易）。放行即
                // 敏感读（#3106），含同一 kind 的工作权利证明文件。
                if (user.role !== "operator") {
                  throw data(null, { status: 404 });
                }
                auditEntry = {
                  actor: { kind: "user", userId: user.id },
                  action: "identityPhoto.view",
                  subject: { type: "user", id: record.workerId },
                  object: { type: "identityVerification", id: record.id },
                  scopeOrganizationId: null,
                  reason: null,
                };
              } else if (user.role === "operator") {
                // 自拍：Operator 一律放行（含被驳回、待审核、已被替代
                // 的旧自拍）。Operator 的查看是敏感读（#3106），照记
                // （recordView，10 分钟窗口内同键只记一条，#3333）。
                auditEntry = {
                  actor: { kind: "user", userId: user.id },
                  action: "identityPhoto.view",
                  subject: { type: "user", id: record.workerId },
                  object: { type: "identityVerification", id: record.id },
                  scopeOrganizationId: null,
                  reason: null,
                };
              } else if (
                user.role === "requester" &&
                user.id !== record.workerId
              ) {
                // 自拍给 Requester（含 Organization 的 Member）：按窗口
                // 放行。Worker 本人不行（父票 #2510 decided 第 4 条），
                // 其余角色（别的 Worker）也不行。Requester 的查看不是
                // Operator 的敏感读，不写审计（#3106）。
                // 只放行当前头像（#2597）：被驳回、待审核、已被替代的
                // 旧自拍只给 Operator。按 ref 比、不看 record.status：
                // 重新提交可能复用当前头像的 ref，此时 findByPhotoRef
                // 返回的是新的 pending 记录，但这张仍是头像。只在
                // Requester 分支里查，且先于窗口判断与存储 get。
                const avatarRef =
                  await getServerIdentityVerificationStore().currentAvatarRef(
                    record.workerId,
                  );
                if (ref !== avatarRef) {
                  throw data(null, { status: 404 });
                }
                // 复用引用扫描已取的 assignments（不额外查库）：先按
                // workerId 内存筛，再用窗口纯函数预筛（disputed 的单
                // 才查 Dispute 取 resolvedAt，每条最多 1 次），最后按
                // canViewAssignmentNow 判当事人（本单 Requester /
                // Organization 的现任 Member），命中一条就放行。
                const now = new Date();
                let allowed = false;
                for (const a of assignments) {
                  if (a.workerId !== record.workerId) continue;
                  const dispute =
                    a.status === "disputed"
                      ? await getServerDisputes().get(a.id)
                      : undefined;
                  if (!selfieWindowOpen(a, dispute?.resolvedAt, now)) {
                    continue;
                  }
                  if (await canViewAssignmentNow(user, a, isOrgMember)) {
                    allowed = true;
                    break;
                  }
                }
                if (!allowed) {
                  throw data(null, { status: 404 });
                }
              } else {
                throw data(null, { status: 404 });
              }
            } else {
              // Operator 命中 Worker Credential 证件照（#496 授权不变，
              // general / finance 两档都放）。敏感读审计（#3106）：对象
              // 是该条 Credential，主体是上传照片的 Worker。
              auditEntry = {
                actor: { kind: "user", userId: user.id },
                action: "credentialPhoto.view",
                subject: { type: "user", id: credential.workerId },
                object: { type: "credential", id: credential.id },
                scopeOrganizationId: null,
                reason: null,
              };
            }
          }
        }
      }
    }
  }
  // 敏感读审计（#3106）：授权已过、还没碰存储，这里统一写。查看类动作
  // 走 recordView（#3333）：同一运营对同一对象同一动作 10 分钟窗口内只
  // 记一条（反复开同一张照片 / 刷新页面不再刷屏）。不 try/catch：写
  // 失败让请求 500，照片不下发。授权通过后存储里读不到文件的 404 保留
  // 这条审计（读未遂也是一次敏感读）。
  if (auditEntry !== undefined) {
    await getServerAuditLog().recordView([auditEntry]);
  }
  const photo = await getServerPhotoStore().get(ref);
  if (photo === undefined) {
    throw data(null, { status: 404 });
  }
  // 存储层可能给出 ArrayBuffer 视图（如 Buffer），BodyInit 要 ArrayBuffer
  // 背书的 Uint8Array，复制一份装进新 buffer。Content-Type 按字节魔数识别
  // （#1369 的子票，#319 的白名单与 nosniff 不变）：打回照片写入时不带
  // contentType，按魔数才认得出；存储里的 contentType 与魔数对不上就不
  // 采信，识别不出的一律当附件下载，不给浏览器当页面渲染的机会。
  return new Response(new Uint8Array(photo.data), {
    headers: {
      "Content-Type": photoResponseContentType(photo.data, photo.contentType),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
