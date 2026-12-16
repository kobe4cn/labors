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
