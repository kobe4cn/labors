// English dictionary, keys for Identity Verification (identity.*, #2541).
// 一次预埋身份核验后续子票要用的全部文案（#2514 拆票约定），后续票不再改
// app/i18n/index.ts 与这两个字典文件；区块注释写明由哪张票接上。
// 术语按 GLOSSARY「Identity Verification / 身份核验」，不写 KYC。
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  // ── Worker 核验页 /worker/identity（#2541 状态，#2514 提交表单） ──
  "identity.metaTitle": "Identity verification · Worko",
  "identity.title": "Identity verification",
  "identity.description":
    "Verify your identity once before you grab jobs. Only Operators can see your documents.",
  "identity.status.label": "Current status",
  "identity.status.none": "Not submitted",
  "identity.status.pending": "Under review",
  "identity.status.verified": "Verified",
  "identity.status.verifiedPendingResubmission":
    "Verified · new submission under review",
  "identity.status.rejected": "Rejected",
  "identity.status.expired": "Expired",
  "identity.status.noneHelp":
    "Submit a photo of your ID and a selfie to get verified.",
  "identity.status.pendingHelp":
    "An Operator is reviewing your submission. You'll get a notification when it's done.",
  "identity.status.verifiedHelp": "Your identity is verified. You can grab jobs.",
  "identity.status.verifiedPendingResubmissionHelp":
    "Your current verification stays valid while your new submission is reviewed.",
  "identity.status.rejectedHelp":
    "Your submission was rejected. Fix the issue below and submit again.",
  "identity.status.expiredHelp":
    "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
  "identity.status.rejectReason": "Reason",
  "identity.latest.title": "Latest submission",
  "identity.latest.documentType": "Document type",
  "identity.latest.expiresOn": "Expires on",
  "identity.documentType.nz_driver_licence": "NZ driver licence",
  "identity.documentType.passport": "Passport",
  // 提交表单（#2514）
  "identity.form.title": "Submit your ID",
  "identity.form.resubmitTitle": "Submit again",
  "identity.form.documentType": "Document type",
  "identity.form.documentTypePlaceholder": "Select a document type",
  "identity.form.expiresOn": "ID expiry date",
  "identity.form.expiresOnHelp": "As printed on your ID.",
  "identity.form.idPhoto": "Photo of your ID",
  "identity.form.idPhotoHelp":
    "A clear photo of the whole document. Max 10 MB.",
  "identity.form.selfie": "Selfie",
  "identity.form.selfieHelp":
    "A clear photo of your face. It becomes your profile photo once verified.",
  "identity.form.submit": "Submit for review",
  "identity.form.submitting": "Submitting…",
  "identity.form.submitted": "Submitted. We'll review it soon.",
  // 已通过时的重新提交说明（#2665，ADR 0021）
  "identity.form.verifiedResubmitHint":
    "You're already verified. Only resubmit if you're changing your photo or your ID has expired.",
  "identity.form.error.idPhotoMissing": "Add a photo of your ID.",
  "identity.form.error.selfieMissing": "Add a selfie.",
  "identity.form.error.photoTooLarge": "The photo is too large (max 10 MB).",
  "identity.form.error.notImage": "Choose an image file.",
  "identity.form.error.documentTypeInvalid": "Choose a valid document type.",
  "identity.form.error.expiresOnInvalid":
    "Enter a valid expiry date that hasn't passed.",
  "identity.form.error.alreadyPending":
    "You already have a submission under review.",
  // ── Operator 审核队列 /operator/identity（#2517） ──
  "identity.review.metaTitle": "Identity verification queue · Worko",
  "identity.review.title": "Identity verification",
  "identity.review.description":
    "Compare the ID photo with the selfie, then approve or reject.",
  "identity.review.nav": "Identity verification",
  "identity.review.empty.title": "Nothing to review",
  "identity.review.empty.description": "New submissions will show up here.",
  "identity.review.worker": "Worker",
  "identity.review.submittedAt": "Submitted",
  "identity.review.documentType": "Document type",
  "identity.review.idPhoto": "ID photo",
  "identity.review.selfie": "Selfie",
  "identity.review.idPhotoAlt": "ID photo submitted by the Worker",
  "identity.review.selfieAlt": "Selfie submitted by the Worker",
  "identity.review.viewIdPhotoOriginal": "View full-size ID photo",
  "identity.review.viewSelfieOriginal": "View full-size selfie",
  // 重新提交标记与上次驳回理由（#2664）
  "identity.review.resubmitted": "Resubmitted",
  "identity.review.lastRejectReason": "Last rejection reason",
  "identity.review.expiresOn": "Expiry date",
  "identity.review.expiresOnHelp": "Correct it if it doesn't match the ID.",
  "identity.review.legalName": "Legal name on ID",
  "identity.review.idNumber": "ID number",
  "identity.review.approve": "Approve",
  "identity.review.reason": "Reason for rejection",
  "identity.review.reasonHelp": "The Worker will see this reason.",
  "identity.review.reject": "Reject",
  "identity.review.approved": "Verification approved.",
  "identity.review.rejected": "Verification rejected.",
  "identity.review.error.legalNameMissing": "Enter the legal name on the ID.",
  "identity.review.error.idNumberMissing": "Enter the ID number.",
  "identity.review.error.expiresOnInvalid": "Enter a valid expiry date.",
  "identity.review.error.reasonMissing": "Enter a reason for rejection.",
  "identity.review.error.reasonTooLong":
    "The reason must be 500 characters or fewer.",
  "identity.review.error.legalNameTooLong":
    "The legal name must be 200 characters or fewer.",
  "identity.review.error.idNumberTooLong":
    "The ID number must be 200 characters or fewer.",
  "identity.review.error.invalidCharacters":
    "Remove control characters or invisible characters.",
  "identity.review.error.notPending":
    "This submission has already been reviewed. Reload to see the latest.",
  // ── Grab 被拒（#2519） ──
  "identity.grab.rejected":
    "Verify your identity before you grab jobs.",
  "identity.grab.link": "Go to identity verification",
  // ── 抢单列表横幅与「我的」页入口（#2520） ──
  "identity.banner.none":
    "Verify your identity to start grabbing jobs.",
  "identity.banner.pending":
    "Your identity verification is under review. You can grab jobs once it's approved.",
  "identity.banner.rejected":
    "Your identity verification was rejected. Submit again to grab jobs.",
  "identity.banner.expired":
    "Your ID has expired. Submit a valid ID to keep grabbing jobs.",
  "identity.banner.link": "Verify now",
  // 待审核横幅的链接只是查看进度（#2681）
  "identity.banner.linkPending": "View status",
  "identity.me.entry": "Identity verification",
  // ── 头像替代文本（#2522）：{name} 由页面替换。 ──
  "identity.avatar.alt": "Profile photo of {name}",
  "identity.avatar.altFallback": "Worker profile photo",
  // ── 审核结果站内通知（#2516），不带驳回理由，理由在核验页上看。 ──
  "identity.notification.verified": "Your identity verification has been approved.",
  "identity.notification.rejected":
    "Your identity verification was rejected. See the reason and submit again.",
};
