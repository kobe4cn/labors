# ECR（#1423 拆 3b）：Web / 调度 / 一次性任务共用的应用镜像仓库。
# tag 不可覆盖（IMMUTABLE）：部署的镜像与 tag 一一对应，配合任务定义里的
# var.image_tag 才能确定线上跑的是哪一次构建；留最近 N 个，旧的自动过期。
resource "aws_ecr_repository" "app" {
  name                 = "${var.project}-${var.environment}-app"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "keep last N images"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = var.ecr_keep_images
        }
        action = {
          type = "expire"
        }
      }
    ]
  })
}
