# Terraform 与 provider 版本、远端 state 占位（#1423 拆 3a）。
# state 桶准备、-backend-config 写法与首次 apply 顺序见 infra/README.md。
# backend "s3" 留空（部分配置）：bucket、key 等值在首次 init 时用
# -backend-config 传；锁用 S3 原生锁（use_lockfile，Terraform >= 1.10），
# 不需要 DynamoDB 锁表。本地跑 fmt / validate 用
# terraform init -backend=false -input=false。
terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  backend "s3" {}
}
