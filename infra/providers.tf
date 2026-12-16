# Provider 与默认标签（#1423 拆 3a）：全部资源自动带上 Project /
# Environment，方便按项目和环境筛账单与资源。
provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project     = var.project
      Environment = var.environment
    }
  }
}
