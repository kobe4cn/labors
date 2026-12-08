// English dictionary, page-shared keys under `common.*`.
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  // Dev switcher
  "common.switcher.user": "User",
  "common.switcher.lang": "Language",
  "common.switcher.submit": "Switch",
  "common.lang.en": "English",
  "common.lang.zh-CN": "简体中文",
  // Punctuation（标点也走字典，避免英文界面出现全角符号）
  "common.punct.colon": ": ",
  "common.punct.openParen": " (",
  "common.punct.closeParen": ")",
  // Dev users
  "common.user.requester-1": "Requester 1",
  "common.user.worker-1": "Worker 1",
  "common.user.worker-2": "Worker 2",
  "common.user.operator-1": "Operator 1",
  "common.user.unknown": "Unknown user",
  // Roles
  "common.role.requester": "Requester",
  "common.role.worker": "Worker",
  "common.role.operator": "Operator",
  // Dev home
  "common.dev.title": "Dev home",
  "common.dev.currentUser": "Current user",
  "common.dev.entry.requester": "Requester page",
  "common.dev.entry.worker": "Worker page",
  "common.dev.entry.operator": "Operator page",
  // Shared UI
  "common.ui.loading": "Loading",
  // Domain terms（译名表见 #39 sandcastle:decided）
  "common.term.job": "Job",
  "common.term.grab": "Grab",
  "common.term.assignment": "Assignment",
  "common.term.checkIn": "Check-in",
  "common.term.beforePhoto": "Before Photo",
  "common.term.completionEvidence": "Completion Evidence",
  "common.term.acceptance": "Acceptance",
  "common.term.accept": "Accept",
  "common.term.jobPrice": "Job price",
  "common.term.serviceFee": "Service Fee",
  "common.term.payout": "Payout",
  "common.term.timeWindow": "Time Window",
  // Job statuses
  "common.status.open": "Open",
  "common.status.grabbed": "Grabbed",
  "common.status.checkedIn": "Checked in",
  "common.status.evidenceSubmitted": "Evidence submitted",
  "common.status.accepted": "Accepted",
} as const;
