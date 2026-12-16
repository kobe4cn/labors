# 应用敏感变量（#1423 拆 3b）：全部任务共用的一个 secret，JSON 键值。
# 只建 secret 本身：值由人在控制台填（DATABASE_URL、SESSION_SECRET 这些
# 进 state 就泄了），所以这里不建 aws_secretsmanager_secret_version。
# 任务通过执行角色读它（infra/iam.tf），任务定义里只出现在 secrets。
resource "aws_secretsmanager_secret" "app" {
  name        = "${var.project}/${var.environment}/app"
  description = "All tasks shared sensitive variables, JSON key-value pairs"
}

# 与 app/config/external-services.ts 的必填项核对过的 12 个键（含
# DATABASE_URL / SESSION_SECRET / BANK_ACCOUNT_ENCRYPTION_KEYS / S3 两个、
# AWS 短信两个、Stripe 两个、翻译一个、AddressFinder 两个）。键名变了
# 要同步改任务定义（app_secrets）与执行角色授权。
locals {
  secret_keys = [
    "DATABASE_URL",
    "SESSION_SECRET",
    "BANK_ACCOUNT_ENCRYPTION_KEYS",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "AWS_SMS_ACCESS_KEY_ID",
    "AWS_SMS_SECRET_ACCESS_KEY",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "GOOGLE_TRANSLATE_API_KEY",
    "ADDRESSFINDER_KEY",
    "ADDRESSFINDER_SECRET",
  ]
}
