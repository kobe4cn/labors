// English dictionary for the Worker warranty repair page
// (/worker/warranty-repairs/:claimId, worker.warrantyRepair.*, #1593), plus
// the two list keys that #1594 uses on /worker/assignments: the "Repairs"
// group title (list.title) and its "Open repair" link text (list.open). The
// repair statuses get their own keys here: common.status.* names Job and
// Assignment statuses, where open / accepted mean something else. Key sets
// across languages are kept identical via Record<keyof typeof
// enWorkerWarrantyRepair, string>.
const enWorkerWarrantyRepair = {
  "worker.warrantyRepair.metaTitle": "Warranty repair · Labors",
  "worker.warrantyRepair.title": "Warranty repair",
  "worker.warrantyRepair.job": "Job",
  "worker.warrantyRepair.suburb": "Suburb",
  "worker.warrantyRepair.address": "Address",
  "worker.warrantyRepair.addressPurged":
    "Address cleared under the retention period. Please contact Operations.",
  "worker.warrantyRepair.dropoffAddress": "Drop-off address",
  "worker.warrantyRepair.fee": "Repair fee",
  "worker.warrantyRepair.feeHelp":
    "Paid by the platform when the requester confirms the repair.",
  "worker.warrantyRepair.status": "Status",
  "worker.warrantyRepair.status.assigned": "Assigned",
  "worker.warrantyRepair.status.submitted": "Submitted",
  "worker.warrantyRepair.status.completed": "Completed",
  "worker.warrantyRepair.status.timedOut": "Timed out",
  "worker.warrantyRepair.status.cancelled": "Cancelled",
  "worker.warrantyRepair.description": "What needs fixing",
  "worker.warrantyRepair.submit": "Submit repair",
  "worker.warrantyRepair.submitting": "Submitting…",
  "worker.warrantyRepair.submittedHint":
    "Submitted. Waiting for the requester to confirm the repair.",
  "worker.warrantyRepair.error.conflict":
    "This repair has changed since you opened the page. Refresh it to see the current state.",
  "worker.warrantyRepair.error.invalid_intent":
    "The form wasn't submitted correctly. Refresh the page and try again.",
  "worker.warrantyRepair.list.title": "Repairs",
  "worker.warrantyRepair.list.open": "Open repair",
};

export default enWorkerWarrantyRepair;
