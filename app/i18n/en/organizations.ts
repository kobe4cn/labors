// English dictionary, keys for /requester/organizations (organizations.*,
// #2177), its registration page /requester/organizations/new
// (organizations.new.*, #2178), the per-Organization jobs page
// /requester/organizations/:orgId/jobs (organizations.jobs.*, #2182), the
// members page /requester/organizations/:orgId/members
// (organizations.members.*, #2179) and the Requester nav item that links
// there.
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "organizations.nav": "Organization",
  "organizations.metaTitle": "My Organizations · Worko",
  "organizations.title": "My Organizations",
  "organizations.description":
    "Organizations you belong to and your role in each.",
  "organizations.empty": "You haven't joined any Organization yet",
  "organizations.role.admin": "Admin",
  "organizations.role.member": "Member",
  "organizations.paymentMethodLink": "Payment method",
  "organizations.jobsLink": "Jobs",
  "organizations.membersLink": "Members",
  "organizations.jobs.metaTitle": "Organization jobs · Worko",
  "organizations.jobs.title": "Organization jobs",
  "organizations.jobs.description":
    "All jobs published under this Organization, newest first.",
  "organizations.jobs.empty": "No jobs in this Organization yet",
  "organizations.members.metaTitle": "Organization members · Worko",
  "organizations.members.title": "Organization members",
  "organizations.members.description":
    "Everyone in this Organization. Add registered Requesters by phone number.",
  "organizations.members.column.member": "Member",
  "organizations.members.column.phone": "Phone",
  "organizations.members.column.role": "Role",
  "organizations.members.column.actions": "Actions",
  "organizations.members.noDisplayName": "No name set",
  "organizations.members.empty": "No members in this Organization yet",
  "organizations.members.remove": "Remove",
  "organizations.members.removing": "Removing…",
  // ORG-011：移除成员先过确认框。body 带 {name}（点开后填被移除成员的
  // 显示名）；consequence 不带占位，SSR 才能输出完整外壳。确认按钮与
  // 行内「Remove」不同名，避免点错连发。
  "organizations.members.confirmRemove.title": "Remove member?",
  "organizations.members.confirmRemove.body":
    "Remove {name} from this Organization?",
  "organizations.members.confirmRemove.consequence":
    "After removal, they will no longer be able to publish Jobs or view Organization Jobs on behalf of this Organization.",
  "organizations.members.confirmRemove.confirm": "Remove member",
  "organizations.members.add.heading": "Add a member",
  "organizations.members.field.phone": "Phone number",
  "organizations.members.field.phoneHelp":
    "Number of a registered Requester, e.g. 021 234 5678",
  "organizations.members.submit": "Add member",
  "organizations.members.submitting": "Adding…",
  "organizations.members.added": "Member added",
  "organizations.members.removed": "Member removed",
  "organizations.members.error.alreadyMember":
    "This phone number is already a member",
  "organizations.members.error.addFailed":
    "Couldn't add this member. Check the number belongs to a registered Requester who isn't in this Organization yet.",
  "organizations.members.error.lastAdmin":
    "Can't remove the last admin of this Organization",
  "organizations.members.error.removeFailed": "Couldn't remove this member.",
  "organizations.members.column.paymentLimit":
    "Payment limit",
  "organizations.members.limit.admin":
    "Not limited (admin)",
  "organizations.members.limit.none":
    "Not authorised",
  "organizations.members.limit.field":
    "Payment limit per job (NZD)",
  "organizations.members.limit.set":
    "Set limit",
  "organizations.members.limit.saving":
    "Saving…",
  "organizations.members.limit.revoke":
    "Revoke",
  "organizations.members.limit.revoking":
    "Revoking…",
  "organizations.members.limit.updated":
    "Payment limit updated",
  "organizations.members.limit.revoked":
    "Payment limit revoked",
  "organizations.members.error.limitInvalid":
    "Enter an amount in NZD between NZ$0.01 and NZ$2,000,000.00, with at most 2 decimal places",
  "organizations.members.error.limitAdmin":
    "Admins are not subject to a payment limit",
  "organizations.members.error.limitFailed":
    "Couldn't update this member's payment limit.",
  "organizations.new.metaTitle": "Register an Organization · Worko",
  "organizations.new.title": "Register an Organization",
  "organizations.new.description":
    "You will be the admin of the Organization you register.",
  "organizations.new.field.name": "Organization name",
  "organizations.new.field.nzbn": "NZBN",
  "organizations.new.field.nzbnHelp":
    "13-digit New Zealand Business Number (format check only)",
  "organizations.new.field.gstNumber": "GST number (optional)",
  "organizations.new.field.gstNumberHelp": "8 or 9 digits, if registered for GST",
  "organizations.new.error.name": "Enter a valid organization name",
  "organizations.new.error.nzbn": "NZBN must be 13 digits",
  "organizations.new.error.nzbnTaken": "This NZBN is already registered",
  "organizations.new.error.gstNumber": "GST number must be 8 or 9 digits",
  "organizations.new.submit": "Register",
  "organizations.new.submitting": "Registering…",
} as const;
