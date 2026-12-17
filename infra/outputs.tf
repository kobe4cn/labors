# 给 3b（ECS / ALB）与 3c（RDS / S3）引用的输出（#1423 拆 3a）。

output "vpc_id" {
  description = "VPC id。"
  value       = aws_vpc.main.id
}

output "public_subnet_ids" {
  description = "公有子网 id 列表（ALB 与 NAT 用）。"
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "私有子网 id 列表（ECS 任务与 RDS 用）。"
  value       = aws_subnet.private[*].id
}

output "alb_security_group_id" {
  description = "ALB 安全组 id。"
  value       = aws_security_group.alb.id
}

output "ecs_security_group_id" {
  description = "ECS 安全组 id。"
  value       = aws_security_group.ecs.id
}

output "rds_security_group_id" {
  description = "RDS 安全组 id。"
  value       = aws_security_group.rds.id
}

# ── 3b：应用运行层（ECR / ALB / ECS / Secrets Manager）────────────────

output "ecr_repository_url" {
  description = "ECR 仓库地址，构建推送镜像用。"
  value       = aws_ecr_repository.app.repository_url
}

output "alb_dns_name" {
  description = "ALB 的 DNS 名：域名（不在 Route53 时）CNAME 或 Alias 指向它。"
  value       = aws_lb.app.dns_name
}

output "acm_validation_records" {
  description = "ACM 证书的 DNS 验证记录：域名托管位置未定，由人拿到 DNS 服务商加上，验证通过后 apply 才能走完。"
  value = {
    for dvo in aws_acm_certificate.app.domain_validation_options : dvo.domain_name => {
      name  = dvo.resource_record_name
      type  = dvo.resource_record_type
      value = dvo.resource_record_value
    }
  }
}

output "app_secret_arn" {
  description = "应用敏感变量的 secret ARN：12 个键的值由人在控制台填，不进 state。"
  value       = aws_secretsmanager_secret.app.arn
}

output "ecs_cluster_name" {
  description = "ECS 集群名，run-task 与查看服务用。"
  value       = aws_ecs_cluster.app.name
}

output "web_service_name" {
  description = "Web 服务名。"
  value       = aws_ecs_service.web.name
}

output "scheduler_service_name" {
  description = "调度进程服务名。"
  value       = aws_ecs_service.scheduler.name
}

output "oneoff_task_definition_family" {
  description = "一次性任务定义的 family：跑迁移与运营账号命令时 run-task --overrides 用它。RunTask 权限等同用任务注入的 DATABASE_URL 跑任意命令（--overrides 能换 command），只给有管理权限的人。"
  value       = aws_ecs_task_definition.oneoff.family
}

output "refund_backfill_task_definition_family" {
  description = "资金对账补录任务定义的 family：run-task 跑 db:refund-backfill 用它，授权走 refund_backfill_run_task_policy_arn 临时挂载（见 runbook「恢复后的外部资金对账」）。"
  value       = aws_ecs_task_definition.refund_backfill.family
}

output "refund_backfill_run_task_policy_arn" {
  description = "资金对账补录的 RunTask / PassRole 授权 policy ARN：默认不挂给任何人，管理员执行前临时挂、用完立即卸下并核对为空（见 runbook「恢复后的外部资金对账」）。"
  value       = aws_iam_policy.refund_backfill_run_task.arn
}

# ── 3c：数据层（RDS / S3）────────────────────────────────────────────

output "db_endpoint" {
  description = "RDS 实例主机名（不含端口，端口固定 5432）：拼 DATABASE_URL 用。"
  value       = aws_db_instance.main.address
}

output "db_master_user_secret_arn" {
  description = "RDS 托管主密码的 secret ARN（manage_master_user_password 由 RDS 建进 Secrets Manager），拼 DATABASE_URL 时从中取用户名密码。"
  value       = aws_db_instance.main.master_user_secret[0].secret_arn
}

output "photo_bucket_name" {
  description = "照片桶名，与任务的 S3_BUCKET 一致。"
  value       = aws_s3_bucket.photos.bucket
}

output "photo_iam_user_name" {
  description = "照片 IAM 用户名：首次部署在控制台给这个用户生成 access key 填进 secret。"
  value       = aws_iam_user.photos.name
}

output "sms_iam_user_name" {
  description = "短信 IAM 用户名：首次部署在控制台给这个用户生成 access key 填进 secret。"
  value       = aws_iam_user.sms.name
}

# ── 5a：告警（#1739）────────────────────────────────────────────────

output "alerts_topic_arn" {
  description = "运维告警 SNS 主题 ARN：到 SNS 控制台核对 alert_email 的订阅状态（要点确认邮件）用。"
  value       = aws_sns_topic.alerts.arn
}

# ── 4b：部署（GitHub OIDC，#1751）───────────────────────────────────

output "deploy_role_arn" {
  description = "GitHub Actions 部署角色 ARN：部署工作流 assume 它推镜像、注册任务定义、跑一次性迁移、更新两个服务，不用长期 AWS key。"
  value       = aws_iam_role.deploy.arn
}
