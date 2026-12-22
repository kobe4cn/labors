# 输入变量（#1423 拆 3a）：会随环境变的值都从这里进。infra/ 里不许
# 硬编码密钥、账号 id、真实域名（app/infra-conventions.test.ts 扫描）。

variable "region" {
  description = "AWS 区域。#1419 定了默认 ap-southeast-6（奥克兰）。"
  type        = string
  default     = "ap-southeast-6"
}

variable "project" {
  description = "项目名，进资源命名与默认标签。"
  type        = string
  default     = "labors"
}

variable "environment" {
  description = "部署环境，进资源命名与默认标签。"
  type        = string
  default     = "production"
}

variable "domain_name" {
  description = "对外域名（例如 app.example.com），3b 的 ALB 与证书用它。"
  type        = string
}

variable "vpc_cidr" {
  description = "VPC 的 IPv4 CIDR。"
  type        = string
  default     = "10.0.0.0/16"
}

variable "az_count" {
  description = "可用区数量，公有 / 私有子网各建这么多。"
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 10
    error_message = "可用区数量要在 2 到 10 之间：至少 2 个，单 AZ 故障时服务不断；公有子网占前 10 个 /24，最多 10 个。"
  }
}

variable "app_port" {
  description = "容器监听的应用端口，与 npm run start 的 PORT 默认值一致。"
  type        = number
  default     = 3000
}

variable "single_nat_gateway" {
  description = "true 时全部私有子网共用一个 NAT 网关（省成本），false 时每个可用区一个。"
  type        = bool
  default     = true
}

# ── 应用运行层（#1423 拆 3b）──────────────────────────────────────────

variable "image_tag" {
  description = "要部署的镜像 tag，与推到 ECR 的 tag 一致。"
  type        = string
}

variable "web_cpu" {
  description = "Web 单任务的 CPU 单位（256 = 0.25 vCPU）。"
  type        = number
  default     = 512
}

variable "web_memory" {
  description = "Web 单任务的内存 MiB。"
  type        = number
  default     = 1024
}

variable "web_min_tasks" {
  description = "Web 服务的目标任务数下限，也是 initial desired_count（多实例约定）。"
  type        = number
  default     = 2

  validation {
    condition     = var.web_min_tasks >= 2
    error_message = "Web 任务数至少 2 个：单实例挂掉或部署时服务不断。"
  }
}

variable "web_max_tasks" {
  description = "Web 伸缩的任务数上限。"
  type        = number
  default     = 4

  validation {
    condition     = var.web_max_tasks >= 2
    error_message = "Web 伸缩上限至少 2 个，否则下限 2 个的任务起不来。"
  }
}

variable "web_cpu_target" {
  description = "Web 按平均 CPU 伸缩的目标值（百分比）。"
  type        = number
  default     = 60
}

variable "scheduler_cpu" {
  description = "调度进程单任务的 CPU 单位。"
  type        = number
  default     = 256
}

variable "scheduler_memory" {
  description = "调度进程单任务的内存 MiB。"
  type        = number
  default     = 512
}

variable "log_retention_days" {
  description = "CloudWatch 日志组保留天数。"
  type        = number
  default     = 30
}

variable "ecr_keep_images" {
  description = "ECR 生命周期策略保留的最近镜像数。"
  type        = number
  default     = 20
}

variable "photo_bucket_name" {
  description = "照片桶名（3c 用同一个变量建桶），任务定义的 S3_BUCKET 用它。"
  type        = string
}

# 允许读应用 secret 的人工运维身份 ARN（#1429）：写进
# aws_secretsmanager_secret_policy 的例外名单，本机跑轮换 CLI 时靠它过
# GetSecretValue。值放 terraform.tfvars（不提交，样例见
# terraform.tfvars.example）；名单里要有执行 apply 和在控制台填值的身份，
# 不填会被 Deny 锁在外面读不了值。填 IAM role / user 的 ARN，不要填
# sts 的 assumed-role 会话 ARN（aws:PrincipalArn 取的是 role ARN，填会话
# ARN 等于没填）；IAM Identity Center 的角色带 aws-reserved/sso.amazonaws.com/
# 路径（可能还有一段 <region>/），以 IAM 控制台显示的完整 ARN 为准；重新
# 分配 permission set 后角色名的随机后缀会变，可以用 AWSReservedSSO_<名>_*
# 这样的通配。
variable "secret_admin_principal_arns" {
  description = "允许读应用 secret（GetSecretValue）的人工运维身份 ARN。"
  type        = list(string)

  validation {
    condition     = length(var.secret_admin_principal_arns) > 0
    error_message = "至少要有一个运维身份：resource policy 把名单外的 GetSecretValue 全部 Deny，空名单会把人锁在外面。"
  }

  validation {
    condition     = alltrue([for arn in var.secret_admin_principal_arns : can(regex("^arn:aws[a-z-]*:iam::[0-9]{12}:(role|user)/.+$", arn))])
    error_message = "每一项都要是 IAM role 或 user 的完整 ARN（12 位账号 id）：不能留示例里的账号占位，也不能填 sts 的 assumed-role 会话 ARN。"
  }
}

# ── 3c：数据层（RDS / S3）────────────────────────────────────────────

variable "db_engine_version" {
  description = "RDS PostgreSQL 引擎大版本，与 CI 的 PostgreSQL 17 一致。"
  type        = string
  default     = "17"
}

variable "db_instance_class" {
  description = "RDS 实例类。"
  type        = string
  default     = "db.t4g.micro"
}

variable "db_allocated_storage" {
  description = "RDS 初始分配的存储 GiB。"
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "RDS 存储自动扩容的上限 GiB。"
  type        = number
  default     = 100
}

variable "db_username" {
  description = "RDS 主用户名。密码由 RDS 托管进 Secrets Manager（manage_master_user_password），不进代码与 state。"
  type        = string
  default     = "labors_admin"
}

variable "db_multi_az" {
  description = "RDS 是否开 Multi-AZ（可用性更高，实例与存储费用约翻倍）。"
  type        = bool
  default     = false
}

variable "db_backup_retention_days" {
  description = "RDS 自动备份保留天数（保留期 > 0 即开启 PITR，可恢复到保留窗口内的任意时间点）。"
  type        = number
  default     = 14

  validation {
    condition     = var.db_backup_retention_days >= 14
    error_message = "备份保留至少 14 天：恢复窗口不足两周，误删的数据可能已经找不回来。"
  }
}

variable "photo_bucket_versioning" {
  description = "照片桶是否开版本化（误删可恢复，存储费用随版本数增加）。"
  type        = bool
  default     = false
}

variable "sms_region" {
  description = "AWS 短信区域，与开发环境 AWS_SMS_REGION 的默认值一致（见环境变量样例文件）。"
  type        = string
  default     = "ap-southeast-2"
}

variable "sms_origination_identity" {
  description = "AWS 短信的 origination identity（可选，没配时应用请求里不带）。"
  type        = string
  default     = ""
}

variable "linz_basemaps_api_key" {
  description = "LINZ Basemaps 底图 key（浏览器可见、绑定域名，不是密钥；可选，没配时抢单页地图降级）。"
  type        = string
  default     = ""
}

variable "stripe_publishable_key" {
  description = "Stripe 可公开的 publishable key，不是密钥；真正的密钥在 secret 里。"
  type        = string
}

# 运维告警的订阅邮箱（#1739，部署 5a）：SNS 主题的 email 订阅端点，告警
# 触发与恢复都发到这个地址。apply 后必须有人点 AWS 发来的确认邮件订阅才
# 生效（没点之前是 PendingConfirmation），见 docs/runbook.md
# 「运维告警（ops-alert）」。
variable "alert_email" {
  description = "运维告警（[ops-alert]）SNS 邮件订阅地址。"
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+$", var.alert_email))
    error_message = "要是一个邮箱地址（local@domain，占位写 ops@example.com）。"
  }
}

# ALB 5xx 比例告警的阈值（#1740，部署 5b）：(ELB 5xx + target 5xx) 占
# RequestCount 的比例超过它就告警。低流量时比例会放大（2 个请求 1 个
# 5xx 就是 50%），这里有意不设最小请求数门槛，见 docs/runbook.md
# 「ALB 告警（#1740）」。
variable "alb_5xx_ratio_threshold" {
  description = "ALB 5xx 比例告警的阈值（比例，大于 0 小于 1，占位写 0.05）。"
  type        = number
  default     = 0.05

  validation {
    condition     = var.alb_5xx_ratio_threshold > 0 && var.alb_5xx_ratio_threshold < 1
    error_message = "要是一个比例（大于 0 且小于 1，占位写 0.05）。"
  }
}

# ── 4b：GitHub OIDC 部署角色（#1751）─────────────────────────────────

# 部署角色只信任这个仓库的工作流（信任条件的 sub 精确匹配 repo:…）。
# 没有默认值：仓库归属是部署环境的一部分，由人传入；infra/ 不写真实
# 仓库名（约定测试扫描），占位见 terraform.tfvars.example。
variable "github_repository" {
  description = "GitHub 仓库（owner/repo）：部署角色只信任它跑在 github_environment 里的工作流。"
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "要是 owner/repo 形式（占位写 example-org/example-repo）。"
  }
}

# 信任条件的 sub 按 environment 精确匹配：别的 environment（比如 staging）
# 的工作流拿的是不同的 sub，assume 不了部署角色。
variable "github_environment" {
  description = "部署工作流所在 GitHub environment 的名字（sub 精确匹配它）。"
  type        = string
  default     = "production"
}
