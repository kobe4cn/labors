// app/operator/warranty-dispute-evidence.ts 的单元测试（#2025，质保
// 3a/3）：视图的字段组装、状态兜底与查数入口在这里测；路由接线（门禁、
// 404、照片 src 前缀）在 app/routes/operator.disputes.warranty.$claimId.
// test.ts。
import { beforeEach, describe, expect, it } from "vitest";

import {
  FakeClock,
  InMemoryPhotoStore,
  InMemoryRepository,
} from "../core/fakes";
import {
  createWarrantyClaims,
  InMemoryWarrantyClaimStore,
  type NewWarrantyClaim,
  type NewWarrantyDispute,
  type WarrantyClaim,
  type WarrantyClaimStatus,
} from "../core/warranty-claim";
import { t } from "../i18n";
import {
  confirmabilityOf,
  loadWarrantyDisputeEvidence,
  warrantyDisputeEvidenceView,
  type WarrantyDisputeVerdictView,
} from "./warranty-dispute-evidence";

// 整条 WarrantyClaim（含 id）：视图用例直接展开传参；seed 里也兼容
// store.insert（NewWarrantyClaim 的超集）。
const CLAIM: WarrantyClaim = {
  id: "claim-1",
  assignmentId: "asg-1",
  jobId: "job-1",
  requesterId: "requester-1",
  workerId: "worker-1",
  description: { text: "Tap still leaking", lang: "en" },
  status: "refused",
  raisedAt: new Date("2026-12-10T10:00:00Z"),
  // 没提交返修凭证的 Claim 就是空数组（#2802）
  repairPhotoRefs: [],
};

const DISPUTE: NewWarrantyDispute = {
  claimId: "claim-1",
  assignmentId: "asg-1",
  jobId: "job-1",
  raisedBy: "requester-1",
  raisedAt: new Date("2026-12-11T09:30:00Z"),
  statement: { text: "Worker refused to fix it.", lang: "en" },
  photoRefs: ["dispute-photo-1", "dispute-photo-2"],
};

describe("warrantyDisputeEvidenceView：字段组装", () => {
  it("Claim 说明、原 Worker 名、Dispute 说明、照片 refs 与发起时间逐字段下发", () => {
    const claim = { ...CLAIM, id: "claim-1" };
    const dispute = { ...DISPUTE, id: "dispute-1" };
    const view = warrantyDisputeEvidenceView(claim, dispute, "Alice", "en");

    expect(view.claimId).toBe("claim-1");
    expect(view.description).toBe("Tap still leaking");
    expect(view.workerName).toBe("Alice");
    expect(view.statement).toBe("Worker refused to fix it.");
    expect(view.photoRefs).toEqual(["dispute-photo-1", "dispute-photo-2"]);
    expect(view.raisedAt).toBe(dispute.raisedAt);
    // 原始 Claim 状态给 loader 算确认入口用（#2145），不下发到页面。
    expect(view.claimStatus).toBe("refused");
  });

  it("refused 状态按语言取文案：en Refused，zh-CN 已拒绝", () => {
    const claim = { ...CLAIM, id: "claim-1" };
    const dispute = { ...DISPUTE, id: "dispute-1" };
    expect(warrantyDisputeEvidenceView(claim, dispute, "Alice", "en").statusLabel).toBe(
      t("en", "operator.warranty.claimStatus.refused"),
    );
    expect(
      warrantyDisputeEvidenceView(claim, dispute, "Alice", "zh-CN").statusLabel,
    ).toBe(t("zh-CN", "operator.warranty.claimStatus.refused"));
  });

  // #2950 起 claimStatusLabelKey 九种状态都有键：closed 走统一键，不再
  // 下发 null（页面兜底文案只对 statusLabel 为 null 的历史调用生效）。
  it("closed 状态走统一的 claimStatus 键，不下发 null", () => {
    const claim = { ...CLAIM, id: "claim-1", status: "closed" as const };
    const dispute = { ...DISPUTE, id: "dispute-1" };
    const view = warrantyDisputeEvidenceView(claim, dispute, "Alice", "en");
    expect(view.statusLabel).toBe(t("en", "operator.warranty.claimStatus.closed"));
    expect(view.statusLabel).toBe("Closed");
  });

  // 退款裁决经财务确认后 Claim 变成 guaranteed（#2109）：文案与
  // Requester / Worker 页面的 requester.jobDetail.warranty.status.guaranteed
  // 一致，不能回落 null（页面会显示「其他状态」）。
  it("guaranteed 状态有文案：en、zh-CN 都与 Requester 页面的 guaranteed 文案一致", () => {
    const claim = { ...CLAIM, id: "claim-1", status: "guaranteed" as const };
    const dispute = { ...DISPUTE, id: "dispute-1" };
    expect(
      warrantyDisputeEvidenceView(claim, dispute, "Alice", "en").statusLabel,
    ).toBe("Refunded under the Guarantee");
    expect(
      warrantyDisputeEvidenceView(claim, dispute, "Alice", "zh-CN").statusLabel,
    ).toBe("已由 Guarantee 赔付");
    expect(t("en", "operator.warranty.dispute.claimStatus.guaranteed")).toBe(
      t("en", "requester.jobDetail.warranty.status.guaranteed"),
    );
    expect(t("zh-CN", "operator.warranty.dispute.claimStatus.guaranteed")).toBe(
      t("zh-CN", "requester.jobDetail.warranty.status.guaranteed"),
    );
  });

  it.each([
    ["refused", "Refused", "已拒绝"],
    ["timedOut", "Timed out", "超时"],
    ["reassigned", "Reassigned", "已另派"],
  ] as const)("队列状态 %s 的文案不变：en %s，zh-CN %s", (status, en, zh) => {
    const claim = { ...CLAIM, id: "claim-1", status };
    const dispute = { ...DISPUTE, id: "dispute-1" };
    expect(
      warrantyDisputeEvidenceView(claim, dispute, "Alice", "en").statusLabel,
    ).toBe(en);
    expect(
      warrantyDisputeEvidenceView(claim, dispute, "Alice", "zh-CN").statusLabel,
    ).toBe(zh);
  });

  // photoRefs 是副本（store 的读路径返回副本，这里再拷一层）：改返回值
  // 不能穿透到调用方的对象。
  it("photoRefs 是副本：改动视图数组不影响原记录", () => {
    const dispute = { ...DISPUTE, id: "dispute-1" };
    const view = warrantyDisputeEvidenceView(
      { ...CLAIM, id: "claim-1" },
      dispute,
      "Alice",
      "en",
    );
    view.photoRefs.push("mutated");
    expect(dispute.photoRefs).toEqual(["dispute-photo-1", "dispute-photo-2"]);
  });
});

// 裁决状态（#2106，质保 5a）：只从已读到的 Dispute 推导，判断顺序是
// resolvedAt → submittedAt → 待裁；结案时 submittedAt 也有值，顺序反了
// 会把已结案显示成待财务确认。
describe("warrantyDisputeEvidenceView：裁决状态", () => {
  const claim = { ...CLAIM, id: "claim-1" };

  it("没提交裁决：pending，不带种类、金额与经手人", () => {
    const view = warrantyDisputeEvidenceView(
      claim,
      { ...DISPUTE, id: "dispute-1" },
      "Alice",
      "en",
    );
    expect(view.verdict).toEqual({ status: "pending" });
  });

  it("提交了退款、未确认：awaitingConfirmation，kind refund、amountCents 1000", () => {
    const view = warrantyDisputeEvidenceView(
      claim,
      {
        ...DISPUTE,
        id: "dispute-1",
        verdictKind: "refund",
        amountCents: 1000,
        submittedBy: "operator-1",
        submittedAt: new Date("2026-12-12T01:00:00Z"),
      },
      "Alice",
      "en",
    );
    expect(view.verdict).toEqual({
      status: "awaitingConfirmation",
      kind: "refund",
      amountCents: 1000,
      submittedAt: new Date("2026-12-12T01:00:00Z"),
      submittedBy: "operator-1",
    });
  });

  it("提交了驳回、未确认：awaitingConfirmation，kind reject、没有 amountCents", () => {
    const view = warrantyDisputeEvidenceView(
      claim,
      {
        ...DISPUTE,
        id: "dispute-1",
        verdictKind: "reject",
        submittedBy: "operator-1",
        submittedAt: new Date("2026-12-12T01:00:00Z"),
      },
      "Alice",
      "en",
    );
    expect(view.verdict).toEqual({
      status: "awaitingConfirmation",
      kind: "reject",
      submittedAt: new Date("2026-12-12T01:00:00Z"),
      submittedBy: "operator-1",
    });
    expect(view.verdict.amountCents).toBeUndefined();
  });

  it("待确认与已结案都下发提交时刻原值 submittedAt（路由据此回传防 ABA，#3185 2/2）", () => {
    const submittedAt = new Date("2026-12-12T01:00:00Z");
    const awaiting = warrantyDisputeEvidenceView(
      claim,
      {
        ...DISPUTE,
        id: "dispute-1",
        verdictKind: "reject",
        submittedAt,
        submittedBy: "operator-1",
      },
      "Alice",
      "en",
    );
    expect(awaiting.verdict.status).toBe("awaitingConfirmation");
    expect(awaiting.verdict.submittedAt).toEqual(submittedAt);
    const resolved = warrantyDisputeEvidenceView(
      claim,
      {
        ...DISPUTE,
        id: "dispute-1",
        verdictKind: "reject",
        submittedAt,
        submittedBy: "operator-1",
        confirmedBy: "finance-2",
        resolvedAt: new Date("2026-12-12T02:00:00Z"),
      },
      "Alice",
      "en",
    );
    expect(resolved.verdict.status).toBe("resolved");
    expect(resolved.verdict.submittedAt).toEqual(submittedAt);
    const pending = warrantyDisputeEvidenceView(
      claim,
      { ...DISPUTE, id: "dispute-1" },
      "Alice",
      "en",
    );
    expect(pending.verdict.status).toBe("pending");
    expect(pending.verdict.submittedAt).toBeUndefined();
  });

  it("财务已确认：resolved，带种类、金额、提交人与确认人", () => {
    const view = warrantyDisputeEvidenceView(
      claim,
      {
        ...DISPUTE,
        id: "dispute-1",
        verdictKind: "refund",
        amountCents: 2500,
        submittedBy: "operator-1",
        submittedAt: new Date("2026-12-12T01:00:00Z"),
        confirmedBy: "finance-2",
        resolvedAt: new Date("2026-12-12T02:00:00Z"),
      },
      "Alice",
      "en",
    );
    expect(view.verdict).toEqual({
      status: "resolved",
      kind: "refund",
      amountCents: 2500,
      submittedAt: new Date("2026-12-12T01:00:00Z"),
      submittedBy: "operator-1",
      confirmedBy: "finance-2",
    });
  });
});

// 确认入口的纯函数（#2145）：判定与 core confirmDisputeVerdict 一致——
// 退款先看 Claim 状态（409）再看四眼原则（403）。每条条件都有
// 「去掉就变红」的用例：删掉任意一个条件，对应用例必然失败。
describe("confirmabilityOf", () => {
  /** 基准：退款裁决待确认、提交人是别人、Claim 在 refused、财务视角。 */
  const AWAITING_REFUND = {
    status: "awaitingConfirmation" as const,
    kind: "refund" as const,
    amountCents: 1000,
    submittedBy: "operator-1",
  };
  function input(
    overrides: Partial<{
      verdict: WarrantyDisputeVerdictView;
      claimStatus: WarrantyClaimStatus;
      viewerId: string;
      viewerPermission: "general" | "finance" | undefined;
    }> = {},
  ) {
    return {
      verdict: overrides.verdict ?? { ...AWAITING_REFUND },
      claimStatus: overrides.claimStatus ?? ("refused" as const),
      viewerId: overrides.viewerId ?? "finance-2",
      // 显式传 undefined（没设权限列）要保留，不能用 ?? 回落 finance。
      viewerPermission:
        "viewerPermission" in overrides
          ? overrides.viewerPermission
          : ("finance" as const),
    };
  }

  it("非提交人的 finance、Claim 仍在可赔付状态：canConfirm true，无说明", () => {
    expect(confirmabilityOf(input())).toEqual({
      canConfirm: true,
      canReject: true,
      selfSubmitted: false,
      blockedReason: null,
    });
  });

  // 可赔付状态是 refused / timedOut 两个（core 的快速检查同一口径）。
  it.each(["refused", "timedOut"] as const)(
    "Claim %s：同样可确认",
    (claimStatus) => {
      expect(confirmabilityOf(input({ claimStatus }))).toEqual({
        canConfirm: true,
        canReject: true,
        selfSubmitted: false,
        blockedReason: null,
      });
    },
  );

  it.each(["guaranteed", "reassigned"] as const)(
    "退款裁决但 Claim 已 %s：不可确认，blockedReason claimNotRefundable",
    (claimStatus) => {
      expect(confirmabilityOf(input({ claimStatus }))).toEqual({
        canConfirm: false,
        // 驳回不受 claimNotRefundable 影响（#3186）：Claim 不可赔付时
        // 驳回退回重填是唯一出路。
        canReject: true,
        selfSubmitted: false,
        blockedReason: "claimNotRefundable",
      });
    },
  );

  // claimNotRefundable 只对退款生效：驳回裁决不碰 Claim 的可赔付状态
  //（core 对 reject 不做状态检查），同样的 Claim 状态照样可确认。
  it("驳回裁决在同样不可赔付的 Claim 状态：仍可确认，无说明", () => {
    const reject = {
      status: "awaitingConfirmation" as const,
      kind: "reject" as const,
      submittedBy: "operator-1",
    };
    expect(
      confirmabilityOf(input({ verdict: reject, claimStatus: "guaranteed" })),
    ).toEqual({
      canConfirm: true,
      canReject: true,
      selfSubmitted: false,
      blockedReason: null,
    });
  });

  // 提交人不明的旧记录（#2145）：core 按 fail-closed 返回 403，页面
  // 不出按钮，也不出 selfSubmitted 或 claimNotRefundable 说明。
  it("submittedBy 为空（提交人不明的旧记录）：不可确认，无任何说明", () => {
    expect(
      confirmabilityOf(
        input({ verdict: { ...AWAITING_REFUND, submittedBy: undefined } }),
      ),
    ).toEqual({
      canConfirm: false,
      canReject: false,
      selfSubmitted: false,
      blockedReason: null,
    });
  });

  it("提交人本人：不可确认，selfSubmitted true", () => {
    expect(confirmabilityOf(input({ viewerId: "operator-1" }))).toEqual({
      canConfirm: false,
      canReject: false,
      selfSubmitted: true,
      blockedReason: null,
    });
  });

  // 权限严格相等（与 loader 旧口径一致）：general 与没设权限列都不出按钮。
  it.each(["general", undefined] as const)(
    "权限为 %j：不可确认，也无 selfSubmitted",
    (viewerPermission) => {
      expect(confirmabilityOf(input({ viewerPermission }))).toEqual({
        canConfirm: false,
        canReject: false,
        selfSubmitted: false,
        blockedReason: null,
      });
    },
  );

  it("待裁与已结案：都不可确认，无说明", () => {
    const pending = { status: "pending" as const };
    expect(confirmabilityOf(input({ verdict: pending }))).toEqual({
      canConfirm: false,
      canReject: false,
      selfSubmitted: false,
      blockedReason: null,
    });
    const resolved = {
      status: "resolved" as const,
      kind: "refund" as const,
      amountCents: 1000,
      submittedBy: "operator-1",
      confirmedBy: "finance-2",
    };
    expect(confirmabilityOf(input({ verdict: resolved }))).toEqual({
      canConfirm: false,
      canReject: false,
      selfSubmitted: false,
      blockedReason: null,
    });
  });
});

describe("loadWarrantyDisputeEvidence：查数入口", () => {
  let repo: InMemoryRepository;
  let store: InMemoryWarrantyClaimStore;

  /** 插入 Claim 与 Dispute，返回门面与 getUsersByIds 的调用记录。 */
  async function seed(claim?: Partial<NewWarrantyClaim>) {
    const inserted = await store.insert({ ...CLAIM, ...claim });
    await store.insertDispute({ ...DISPUTE, claimId: inserted.id });
    return inserted;
  }

  function deps() {
    const userCalls: string[][] = [];
    const orig = repo.getUsersByIds.bind(repo);
    repo.getUsersByIds = async (ids) => {
      userCalls.push([...ids]);
      return orig(ids);
    };
    const claims = createWarrantyClaims({
      // 门面只用 clock 记时刻，读路径（getForOperator）不碰它。
      clock: new FakeClock(new Date("2026-12-12T00:00:00Z")),
      repo,
      store,
      photos: new InMemoryPhotoStore(),
    });
    return { deps: { repo, claims, store }, userCalls };
  }

  beforeEach(() => {
    repo = new InMemoryRepository();
    store = new InMemoryWarrantyClaimStore(repo);
  });

  it("Claim 与 Dispute 都在：拼出视图，名字按 displayName 取，getUsersByIds 只调一次", async () => {
    const inserted = await seed();
    await repo.createUser({
      id: "worker-1",
      phone: "+64210000002",
      role: "worker",
      displayName: "Alice Worker",
    });
    const { deps: d, userCalls } = deps();

    const view = await loadWarrantyDisputeEvidence(d, inserted.id, "en");

    expect(view).not.toBeUndefined();
    expect(view!.claimId).toBe(inserted.id);
    expect(view!.workerName).toBe("Alice Worker");
    expect(view!.statusLabel).toBe("Refused");
    expect(view!.description).toBe("Tap still leaking");
    expect(view!.statement).toBe("Worker refused to fix it.");
    expect(view!.photoRefs).toEqual(["dispute-photo-1", "dispute-photo-2"]);
    expect(view!.raisedAt).toEqual(new Date("2026-12-11T09:30:00Z"));
    // 查库次数固定（#1101）：名字一次批量取回，只查原 Worker，不查
    // Dispute 的发起人（可能是 Organization id，页面不显示）。
    expect(userCalls).toEqual([["worker-1"]]);
  });

  it("Claim 不存在：undefined，不查名字", async () => {
    const { deps: d, userCalls } = deps();
    expect(await loadWarrantyDisputeEvidence(d, "no-such-claim", "en")).toBeUndefined();
    expect(userCalls).toEqual([]);
  });

  // Claim 在但还没发起 Dispute：同样 404（路由层把 undefined 变 404）。
  it("Claim 在但没有 Dispute：undefined", async () => {
    const inserted = await store.insert({ ...CLAIM });
    const { deps: d } = deps();
    expect(await loadWarrantyDisputeEvidence(d, inserted.id, "en")).toBeUndefined();
  });

  // 仓库按「不存在」口径漏掉的 id：名字回落 id 本身（#1689 口径）。
  // worker-1 是种子账号有预置名，回落到 id 要用非种子 id 才测得到。
  it("原 Worker 查不到用户：名字回落 id 本身", async () => {
    const inserted = await seed({ workerId: "worker-not-seeded" });
    const { deps: d } = deps();
    const view = await loadWarrantyDisputeEvidence(d, inserted.id, "en");
    expect(view!.workerName).toBe("worker-not-seeded");
  });
});
