// 按角色收口的命令门面（#75，#7 决定「授权」）：loader / action 先用
// requireUser / requireRole 拿到会话用户，再从这里取命令。约定：
// - 操作者 id 一律取自会话里的 user.id，调用方传不进来（publishJob 的
//   输入里即使夹带 requesterId 也会被覆盖），不信任表单。
// - 角色映射：requester → publishJob / accept / reject；worker → grab /
//   checkIn / submitCompletionEvidence / raiseDispute；operator →
//   advanceToNow；财务 Operator（operatorPermission = "finance"）→
//   runPayout / listPayouts / getLedger——这三个资金命令只有财务权限能调，
//   普通运营（含未设权限）和其他角色一律 403，advanceToNow 两种 Operator
//   权限都能调（ADR 0006，operator_permission 列见 #216）；getJob /
//   listOpenJobs / getAssignment 所有登录用户都可调，其中 getJob /
//   listOpenJobs 返回的地址按查看者裁剪（#164：Grab 前只给 Suburb 和
//   城市，见 app/core/job-view.ts），getAssignment 按查看者裁剪定位、
//   照片与备注（#167、#236，见 app/core/assignment-view.ts）。
// - 调了不属于自己角色的命令抛 data(null, {status:403})，与 requireRole
//   一致。403 只在这一层抛，app/core 保持纯 TS（ADR 0005）。
import { data } from "react-router";

import { assignmentViewFor } from "../core/assignment-view";
import type { LedgerEntry } from "../core/ledger";
import { jobViewFor } from "../core/job-view";
import type { Marketplace, PublishJobInput } from "../core/marketplace";
import type { Assignment, Job, Payout, User, UserRole } from "../core/ports";

/** 发布命令不含 requesterId：操作者取自会话，调用方不能指定。 */
export type PublishJobCommand = Omit<PublishJobInput, "requesterId">;
type CheckInInput = Parameters<Marketplace["checkIn"]>[2];
type EvidenceInput = Parameters<Marketplace["submitCompletionEvidence"]>[2];
type RejectInput = Parameters<Marketplace["reject"]>[2];

export interface Commands {
  /** Requester 发布一口价 Job 并付款。 */
  publishJob(input: PublishJobCommand): Promise<Job>;
  /** Requester 验收 Assignment：evidenceSubmitted → accepted。 */
  accept(assignmentId: string): Promise<Assignment>;
  /**
   * Requester 打回 Assignment 的完工（#102）：evidenceSubmitted → rejected，
   * 第二次打回 → disputed。理由必填、照片至少一张。
   */
  reject(assignmentId: string, input: RejectInput): Promise<Assignment>;
  /** Worker 按一口价 Grab。 */
  grab(jobId: string): Promise<Assignment>;
  /** Worker 到场 Check-in（附 Before Photo）。 */
  checkIn(assignmentId: string, input: CheckInInput): Promise<Assignment>;
  /** Worker 提交 Completion Evidence。 */
  submitCompletionEvidence(
    assignmentId: string,
    input: EvidenceInput,
  ): Promise<Assignment>;
  /**
   * Worker 在首次打回后发起 Dispute（#103）：rejected → disputed。
   */
  raiseDispute(assignmentId: string): Promise<Assignment>;
  /** 财务 Operator（ADR 0006）触发 Payout，操作者记录为会话用户。 */
  runPayout(): Promise<Payout>;
  /** Operator 推进到期规则。 */
  advanceToNow(): Promise<void>;
  /** 财务 Operator（ADR 0006）查已发生的 Payout。 */
  listPayouts(): Promise<Payout[]>;
  /** 财务 Operator（ADR 0006）查账本。 */
  getLedger(): Promise<LedgerEntry[]>;
  /**
   * 以下查询所有登录用户都可调；getJob / listOpenJobs 按查看者裁剪地址
   * （#164），getAssignment 按查看者裁剪定位、照片与备注（#167、#236，
   * 见 app/core/assignment-view.ts）。
   */
  getJob(id: string): Promise<Job | undefined>;
  listOpenJobs(): Promise<Job[]>;
  getAssignment(id: string): Promise<Assignment | undefined>;
}

/** 返回按 user.role 收口的 Marketplace 门面。 */
export function commandsFor(user: User, marketplace: Marketplace): Commands {
  function denyIfNot(...roles: UserRole[]): void {
    if (!roles.includes(user.role)) {
      throw data(null, { status: 403 });
    }
  }

  // 财务专属命令（ADR 0006）：先挡角色，再挡权限——operatorPermission
  // 不是 finance（含未设置，按普通运营对待）的 Operator 同样 403。
  function denyIfNotFinance(): void {
    denyIfNot("operator");
    if (user.operatorPermission !== "finance") {
      throw data(null, { status: 403 });
    }
  }

  return {
    async publishJob(input) {
      denyIfNot("requester");
      // requesterId 以会话为准，输入里夹带的值一律覆盖。
      return marketplace.publishJob({ ...input, requesterId: user.id });
    },
    async accept(assignmentId) {
      denyIfNot("requester");
      return marketplace.accept(user.id, assignmentId);
    },
    async reject(assignmentId, input) {
      denyIfNot("requester");
      return marketplace.reject(user.id, assignmentId, input);
    },
    async grab(jobId) {
      denyIfNot("worker");
      return marketplace.grab(user.id, jobId);
    },
    async checkIn(assignmentId, input) {
      denyIfNot("worker");
      return marketplace.checkIn(user.id, assignmentId, input);
    },
    async submitCompletionEvidence(assignmentId, input) {
      denyIfNot("worker");
      return marketplace.submitCompletionEvidence(user.id, assignmentId, input);
    },
    async raiseDispute(assignmentId) {
      denyIfNot("worker");
      return marketplace.raiseDispute(user.id, assignmentId);
    },
    async runPayout() {
      denyIfNotFinance();
      return marketplace.runPayout(user.id);
    },
    async advanceToNow() {
      denyIfNot("operator");
      return marketplace.advanceToNow();
    },
    async listPayouts() {
      denyIfNotFinance();
      return marketplace.listPayouts();
    },
    async getLedger() {
      denyIfNotFinance();
      return marketplace.getLedger();
    },
    async getJob(id) {
      const job = await marketplace.getJob(id);
      if (job === undefined) {
        return undefined;
      }
      const assignment = await marketplace.getAssignmentForJob(id);
      return jobViewFor(user, job, assignment);
    },
    async listOpenJobs() {
      // open 单没有 Assignment（Grab 即转 grabbed），不用逐条查。
      const jobs = await marketplace.listOpenJobs();
      return jobs.map((job) => jobViewFor(user, job, undefined));
    },
    async getAssignment(id) {
      const assignment = await marketplace.getAssignment(id);
      if (assignment === undefined) {
        return undefined;
      }
      return assignmentViewFor(user, assignment);
    },
  };
}
