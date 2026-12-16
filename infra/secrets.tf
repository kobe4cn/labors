# 应用敏感变量（#1423 拆 3b）：全部任务共用的一个 secret，JSON 键值。
# 只建 secret 本身：值由人在控制台填（DATABASE_URL、SESSION_SECRET 这些
# 进 state 就泄了），所以这里不建 aws_secretsmanager_secret_version。
# 任务通过执行角色读它（infra/iam.tf），任务定义里只出现在 secrets。
# 其中 BANK_ACCOUNT_ENCRYPTION_KEYS（银行账号加密密钥，#1429）只在任务
# 启动时由执行角色读进环境变量。运行中的进程能经容器凭据端点拿到 task
# role 的临时凭据，但 task role 没有任何 secrets 授权、也不在下面
# resource policy 的例外名单里，所以读不了这份 secret；轮换流程见
# docs/runbook.md「密钥轮换」。
resource "aws_secretsmanager_secret" "app" {
  name        = "${var.project}/${var.environment}/app"
  description = "All tasks shared sensitive variables, JSON key-value pairs"
}

# 不在名单里的身份一律读不了（Deny 优先于任何 Allow）：名单 = 执行角色 +
# var.secret_admin_principal_arns（人工运维身份，本机跑轮换 CLI 用）。
# Deny 只收 GetSecretValue：PutSecretValue 不挡，但控制台编辑和整份 JSON
# 写回都要先读出现值，所以填值的人实际也得在名单里。PutResourcePolicy /
# DeleteResourcePolicy 同样不挡（apply 改名单要用）：有这两个 IAM 权限的
# 身份（包括 root）能先撤掉 Deny 再读值，泄露排查时要一并查这两个事件
# （docs/runbook.md「密钥泄露时的处置」）。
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
