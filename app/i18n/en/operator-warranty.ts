// English dictionary, keys for the Operator warranty claim pages
// (operator.warranty.*: the queue list and the read-only detail page,
// #1544) plus the sidebar label common.nav.operator.warranty. The sidebar
// entry itself is wired in #1545; its key lives here so that ticket does not
// need to touch the i18n files. Key sets across languages are kept identical
// via Record<keyof typeof en, string>. Claim and repair statuses use their
// own keys here: common.status.* names Job / Assignment statuses, where
// open / accepted mean something else.
export default {
  "common.nav.operator.warranty": "Warranty claims",
  "operator.warranty.metaTitle": "Warranty claims · Labors",
  // Queue list page: read-only. Handling forms come in #1546.
  "operator.warranty.title": "Warranty claims",
  "operator.warranty.description":
    "Warranty claims waiting for an Operator: refused by the original Worker, timed out, or reassigned to another Worker.",
  "operator.warranty.column.job": "Job",
  "operator.warranty.column.requester": "Requester",
  "operator.warranty.column.worker": "Original Worker",
  "operator.warranty.column.status": "Status",
  "operator.warranty.column.raisedAt": "Raised",
  "operator.warranty.empty": "No warranty claims waiting for an Operator.",
  "operator.warranty.claimStatus.refused": "Refused",
  "operator.warranty.claimStatus.timedOut": "Timed out",
  "operator.warranty.claimStatus.reassigned": "Reassigned",
  // Detail page: the claim and its reassigned repair, read-only.
  "operator.warranty.detail.metaTitle": "Warranty claim · Labors",
  "operator.warranty.detail.title": "Warranty claim",
  "operator.warranty.detail.back": "Back to warranty claims",
  "operator.warranty.detail.claim": "Claim",
  "operator.warranty.detail.description": "Description",
  "operator.warranty.detail.descriptionLang": "Original language",
  "operator.warranty.repair.title": "Reassigned repair",
  "operator.warranty.repair.worker": "Worker",
  "operator.warranty.repair.fee": "Repair fee",
  "operator.warranty.repair.status": "Status",
  "operator.warranty.repair.assignedAt": "Assigned at",
  "operator.warranty.repair.status.assigned": "Assigned",
  "operator.warranty.repair.status.submitted": "Submitted",
  "operator.warranty.repair.status.completed": "Completed",
  "operator.warranty.repair.status.timedOut": "Timed out",
  "operator.warranty.repair.status.cancelled": "Cancelled",
};
