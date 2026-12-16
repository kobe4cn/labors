# 应用敏感变量（#1423 拆 3b）：全部任务共用的一个 secret，JSON 键值。
# 只建 secret 本身：值由人在控制台填（DATABASE_URL、SESSION_SECRET 这些
# 进 state 就泄了），所以这里不建 aws_secretsmanager_secret_version。
# 任务通过执行角色读它（infra/iam.tf），任务定义里只出现在 secrets。
# 其中 BANK_ACCOUNT_ENCRYPTION_KEYS（银行账号加密密钥，#1429）只在任务
# 启动时由执行角色读进环境变量，运行中的进程拿不到 AWS 凭据再去读；
# 轮换流程见 docs/runbook.md「密钥轮换」。
resource "aws_secretsmanager_secret" "app" {
  name        = "${var.project}/${var.environment}/app"
  description = "All tasks shared sensitive variables, JSON key-value pairs"
}

# 不在名单里的身份一律读不了（Deny 优先于任何 Allow）：名单 = 执行角色 +
# var.secret_admin_principal_arns（人工运维身份，本机跑轮换 CLI 用）。
# Deny 只收 GetSecretValue，不挡 PutSecretValue（人往控制台填值）。
resource "aws_secretsmanager_secret_policy" "app" {
  secret_arn = aws_secretsmanager_secret.app.arn

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyGetSecretValueOutsideAllowlist"
        Effect    = "Deny"
        Principal = "*"
        Action    = "secretsmanager:GetSecretValue"
        Resource  = aws_secretsmanager_secret.app.arn
        Condition = {
          ArnNotLike = {
            "aws:PrincipalArn" = concat([aws_iam_role.execution.arn], var.secret_admin_principal_arns)
          }
        }
      }
    ]
  })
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
