# Terraform 与 provider 版本、远端 state 占位（#1423 拆 3a）。
# backend "s3" 留空（部分配置）：bucket、key 等值在首次 init 时用
# -backend-config 传（README 由 3c 写）；本地跑 fmt / validate 用
# terraform init -backend=false -input=false。
terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  backend "s3" {}
}
