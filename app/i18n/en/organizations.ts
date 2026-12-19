// English dictionary, keys for /requester/organizations (organizations.*,
// #2177), its registration page /requester/organizations/new
// (organizations.new.*, #2178), the per-Organization jobs page
// /requester/organizations/:orgId/jobs (organizations.jobs.*, #2182) and the
// Requester nav item that links there.
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "organizations.nav": "Organization",
  "organizations.metaTitle": "My Organizations · Labors",
  "organizations.title": "My Organizations",
  "organizations.description":
    "Organizations you belong to and your role in each.",
  "organizations.empty": "You haven't joined any Organization yet",
  "organizations.role.admin": "Admin",
  "organizations.role.member": "Member",
  "organizations.paymentMethodLink": "Payment method",
  "organizations.jobsLink": "Jobs",
  "organizations.jobs.metaTitle": "Organization jobs · Labors",
  "organizations.jobs.title": "Organization jobs",
  "organizations.jobs.description":
    "All jobs published under this Organization, newest first.",
  "organizations.jobs.empty": "No jobs in this Organization yet",
  "organizations.new.metaTitle": "Register an Organization · Labors",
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
  "organizations.new.error.gstNumber": "GST number must be 8 or 9 digits",
  "organizations.new.submit": "Register",
  "organizations.new.submitting": "Registering…",
} as const;
