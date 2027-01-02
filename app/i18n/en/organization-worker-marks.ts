// English dictionary, keys for the Organization admin's worker marks page
// /requester/organizations/:orgId/worker-marks (organizationWorkerMarks.*,
// #3918, split 1 of #3711) and the link to it on the "My Organizations"
// list. Each row shows the mark kind, the member who made it, when it was
// made and the Organization job that identifies the worker — never the
// worker's id, name or phone (ADR 0013). Wording follows the Requester's own
// list page (en/requester-workers.ts): Favorite / Block, "Marked on".
// The revoke button and its error messages are for split 2 (#3919).
// Key sets across languages are kept identical via Record<keyof typeof …>.
export default {
  "organizationWorkerMarks.link": "Worker marks",
  "organizationWorkerMarks.metaTitle": "Worker marks · Worko",
  "organizationWorkerMarks.title": "Worker marks",
  "organizationWorkerMarks.description":
    "Favorite and Block marks that members have made on this Organization's jobs, with the member who made each one.",
  "organizationWorkerMarks.column.kind": "Mark",
  "organizationWorkerMarks.column.markedBy": "Marked by",
  "organizationWorkerMarks.column.markedAt": "Marked on",
  "organizationWorkerMarks.column.job": "Organization job",
  "organizationWorkerMarks.kind.favorite": "Favorite",
  "organizationWorkerMarks.kind.block": "Block",
  "organizationWorkerMarks.noJob": "No organization job to show",
  "organizationWorkerMarks.markerUnknown": "Unknown member",
  "organizationWorkerMarks.empty.title": "No worker marks yet",
  "organizationWorkerMarks.empty.description":
    "Marks that members make on this Organization's jobs will show up here.",
  // Split 2 (#3919): the per-row revoke button and the errors its action
  // returns. "Remove" matches the Requester's own list page.
  "organizationWorkerMarks.revoke": "Remove",
  "organizationWorkerMarks.error.revokeInvalid":
    "That request isn't valid. Refresh the page and try again.",
  "organizationWorkerMarks.error.revokeNotFound":
    "This row no longer matches a worker on this Organization's jobs, so it can't be removed here.",
  "organizationWorkerMarks.error.revokeConflict":
    "This list has changed since you opened it. Check the refreshed list and try again.",
} as const;
