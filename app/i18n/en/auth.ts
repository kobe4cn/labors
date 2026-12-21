// English dictionary, keys for /login (auth.*).
// Key sets across languages are kept identical via Record<MessageKey, string>.
export default {
  "auth.login.metaTitle": "Log in · Labors",
  "auth.login.title": "Log in",
  "auth.login.description":
    "Use your mobile number to post or grab jobs on Labors.",
  "auth.phone.label": "Mobile number",
  "auth.phone.help": "New Zealand mobile, e.g. 021 000 0002",
  "auth.requestCode.submit": "Send code",
  "auth.requestCode.sending": "Sending…",
  "auth.code.title": "Enter verification code",
  "auth.code.sentTo": "Enter the 6-digit code sent to",
  "auth.code.devHint":
    'Dev environment: get the code with npx tsx scripts/dev-login-code-cli.ts "<phone>".',
  "auth.code.smsFailedDevNotice":
    "The text message was not sent (dev environment). Get the code with dev-login-code-cli and enter it below.",
  "auth.code.submit": "Log in",
  "auth.code.changePhone": "Use a different number",
  "auth.role.title": "Choose your role",
  "auth.role.description": "This number is new to Labors. How will you use it?",
  "auth.role.requester": "Requester — post jobs with a fixed price",
  "auth.role.worker": "Worker — grab and complete jobs",
  "auth.error.invalid_phone":
    "Enter a valid mobile number, e.g. 021 000 0002.",
  "auth.error.too_soon":
    "A code was just sent. Wait a minute before requesting another.",
  "auth.error.no_challenge":
    "No code was found for this number. Request a new one.",
  "auth.error.expired": "That code has expired. Request a new one.",
  "auth.error.too_many_attempts":
    "Too many attempts. Request a new code.",
  "auth.error.wrong_code": "That code is incorrect. Check it and try again.",
  "auth.error.role_not_allowed": "This role cannot be self-registered.",
  "auth.error.sms_failed":
    "Failed to send the text message. Please try again in a minute.",
};
