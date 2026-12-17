# GitHub Actions 的 OIDC 部署身份（#1424 拆 4b）：部署工作流不拿长期
# AWS key，每次运行用 GitHub 签发的 OIDC token 换临时凭据。角色只信任
# 本仓库 var.github_repository 跑在 var.github_environment environment
# 的工作流（StringEquals 精确匹配，不用通配），权限只到本项目资源，
# 逐条原因见内联策略各 Statement 的注释（约定测试逐条查）。

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

locals {
  # 部署角色策略里的 ARN 模板只差 region 与账号 id：从 provider 会话取，
  # 不写死（infra/ 不许硬编码账号 id，app/infra-conventions.test.ts 扫描）。
  ecs_arn_prefix = "arn:aws:ecs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}"
}

# thumbprint_list 自 provider 5.x 起可省略：换取凭据时由 AWS 自行取并
# 校验颁发方的 TLS 根证书指纹。
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "deploy" {
  name = "${var.project}-${var.environment}-github-deploy"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
        Action    = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub" = "repo:${var.github_repository}:environment:${var.github_environment}"
          }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "deploy" {
  name = "github-deploy"
  role = aws_iam_role.deploy.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # ecr:GetAuthorizationToken 不支持资源级权限，Resource 只能是 "*"。
      {
        Sid      = "EcrGetAuthorizationToken"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      # 推送与清单读取限本项目的镜像仓库（GetAuthorizationToken 已在上面
      # 单独放行，同样不支持资源级）。
      {
        Sid    = "EcrPushAppRepository"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
          "ecr:BatchGetImage",
        ]
        Resource = [aws_ecr_repository.app.arn]
      },
      # RegisterTaskDefinition / DescribeTaskDefinition 不支持资源级权限，
      # Resource 只能是 "*"。
      {
        Sid      = "EcsRegisterTaskDefinition"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition"]
        Resource = "*"
      },
      # RunTask 只给一次性任务定义 family（迁移与运营账号命令）：任务定义
      # ARN 带 revision，family:* 才覆盖得住；ecs:cluster 条件再限到本集群。
      {
        Sid      = "EcsRunOneoffTask"
        Effect   = "Allow"
        Action   = "ecs:RunTask"
        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.oneoff.family}:*"]
        Condition = {
          StringEquals = { "ecs:cluster" = aws_ecs_cluster.app.arn }
        }
      },
      # DescribeTasks 只能看本集群里的任务。
      {
        Sid      = "EcsDescribeTasks"
        Effect   = "Allow"
        Action   = "ecs:DescribeTasks"
        Resource = ["${local.ecs_arn_prefix}:task/${aws_ecs_cluster.app.name}/*"]
      },
      # 更新与查看限 web / scheduler 两个服务：部署就是给它们换新任务定义。
      {
        Sid      = "EcsUpdateAndDescribeServices"
        Effect   = "Allow"
        Action   = ["ecs:UpdateService", "ecs:DescribeServices"]
        Resource = [aws_ecs_service.web.id, aws_ecs_service.scheduler.id]
      },
      # 注册任务定义要引用 execution / task 角色：PassRole 只到这两个角色，
      # 且只传给 ECS，传给别的服务一律拒绝。
      {
        Sid      = "IamPassTaskRoles"
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]
        Condition = {
          StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" }
        }
      },
    ]
  })
}
