/**
 * Marketplace Core：纯 TypeScript，不 import react / react-router。
 * 调用方（命令、查询）只通过 createMarketplace 返回的接口驱动，
 * 外部能力全部来自注入的 ports（ADR 0005）。
 */

/**
 * #466：按业务拆到 ./marketplace/ 下的各模块，本文件只负责组装与
 * re-export，原有导出名与 import 路径不变。新增命令只改对应模块的
 * 接口与工厂，这里不用改。
 */

import {
  createAcceptanceCommands,
  type AcceptanceCommands,
  type ApproveVariationResult,
} from "./marketplace/acceptance";
import { createAdvanceCommands, type AdvanceCommands } from "./marketplace/advance";
import {
  createAssignmentCommands,
  type AssignmentCommands,
  type ReliabilityDetail,
} from "./marketplace/assignments";
import {
  createMarketplaceContext,
  type MarketplaceDeps,
} from "./marketplace/context";
import { createDisputeCommands, type DisputeCommands } from "./marketplace/disputes";
import {
  createGuaranteeOfflineTransferCommands,
  GuaranteeOfflineTransferError,
  isGuaranteeOfflineTransferError,
  type GuaranteeOfflineTransferCommands,
} from "./marketplace/guarantee-offline-transfer";
import { createJobCommands, type JobCommands } from "./marketplace/jobs";
import { createPayoutCommands, type PayoutCommands } from "./marketplace/payouts";
import {
  createRecoveryActionCommands,
  type RecoveryCommands,
  type RecoverySummary,
} from "./marketplace/recovery-actions";
import {
  createRequesterMarkCommands,
  type RequesterMarkCommands,
} from "./marketplace/requester-marks";
import {
  createRefundRegistrationCommands,
  RefundRegistrationError,
  isRefundRegistrationError,
  type RefundRegistrationCommands,
} from "./marketplace/refund-registration";
import {
  createRefundVoidCommands,
  type RefundVoidCommands,
} from "./marketplace/refund-void";
import {
  createWorkerBanCommands,
  isWorkerBanError,
  WorkerBanError,
  type WorkerBanCommands,
  type WorkerBanWriteResult,
} from "./marketplace/worker-ban";

export type { MarketplaceDeps, PhotoUpload } from "./marketplace/context";
export type {
  GrabRejectedCode,
} from "./marketplace/assignments";
export {
  GrabRejectedError,
  isGrabRejectedError,
} from "./marketplace/assignments";
export {
  cancelNoShowJob,
  CATEGORY_ID,
  isJobPriceChangedError,
  isJobStatusChangedError,
  isPaymentLimitExceededError,
  isPublishJobRejectedError,
  isReopenEndInvalidError,
  isTopUpAlreadyPaidError,
  isTopUpAlreadyPendingError,
  JobPriceChangedError,
  JobStatusChangedError,
  PaymentLimitExceededError,
  PublishJobRejectedError,
  ReopenEndInvalidError,
  TopUpAlreadyPaidError,
  TopUpAlreadyPendingError,
  type ChangeJobPriceResult,
  type PublishJobInput,
  type PublishJobRejectedCode,
} from "./marketplace/jobs";
export { currentAssignmentForJob } from "./marketplace/shared";
export {
  isNothingToPayError,
  isPayoutPreviewChangedError,
  NothingToPayError,
  PayoutPreviewChangedError,
} from "./marketplace/payouts";
export { RequesterMarkWorkerNotFoundError } from "./marketplace/requester-marks";
export {
  RefundRegistrationError,
  isRefundRegistrationError,
  parseStripeRefundId,
} from "./marketplace/refund-registration";
export {
  GatewayRefundVoidError,
  isGatewayRefundVoidError,
  voidableAt,
  type GatewayRefundVoidErrorCode,
} from "./marketplace/refund-void";
export { isWorkerBanError, WorkerBanError } from "./marketplace/worker-ban";
export {
  GuaranteeOfflineTransferError,
  isGuaranteeOfflineTransferError,
  MAX_NOTE_LENGTH,
  type GuaranteeOfflineTransferErrorCode,
} from "./marketplace/guarantee-offline-transfer";
export type {
  AcceptanceCommands,
  AdvanceCommands,
  ApproveVariationResult,
  AssignmentCommands,
  DisputeCommands,
  GuaranteeOfflineTransferCommands,
  JobCommands,
  PayoutCommands,
  RecoveryCommands,
  RecoverySummary,
  RefundRegistrationCommands,
  RefundVoidCommands,
  RequesterMarkCommands,
  WorkerBanCommands,
  WorkerBanWriteResult,
  // #2820 运营 Worker 详情页的 Reliability 明细。
  ReliabilityDetail,
};

/** Marketplace Core 的全部命令：各业务模块命令接口的组合（#466）。 */
export interface Marketplace
  extends JobCommands,
    AssignmentCommands,
    AcceptanceCommands,
    DisputeCommands,
    AdvanceCommands,
    PayoutCommands,
    RecoveryCommands,
    GuaranteeOfflineTransferCommands,
    RefundRegistrationCommands,
    RefundVoidCommands,
    RequesterMarkCommands,
    WorkerBanCommands {}

export function createMarketplace(deps: MarketplaceDeps): Marketplace {
  const ctx = createMarketplaceContext(deps);
  return {
    ...createJobCommands(ctx),
    ...createAssignmentCommands(ctx),
    ...createAcceptanceCommands(ctx),
    ...createDisputeCommands(ctx),
    ...createAdvanceCommands(ctx),
    ...createPayoutCommands(ctx),
    ...createRecoveryActionCommands(ctx),
    ...createGuaranteeOfflineTransferCommands(ctx),
    ...createRefundRegistrationCommands(ctx),
    ...createRefundVoidCommands(ctx),
    ...createRequesterMarkCommands(ctx),
    ...createWorkerBanCommands(ctx),
  };
}
