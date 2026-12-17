# ECS 任务的两个角色（#1423 拆 3b）：执行角色拉镜像、写日志、读 secret；
# 任务角色表明任务身份，业务权限 3c 再按需加。
resource "aws_iam_role" "execution" {
  name = "${var.project}-${var.environment}-ecs-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

# 读应用 secret 只授权到这一个 ARN，不给通配：任务定义的 secrets 全指向
# 它，范围够了；别的 secret 读取不了。secret 自己还有一层 resource policy
# （infra/secrets.tf）：名单外的身份一律 Deny GetSecretValue，名单见
# var.secret_admin_principal_arns。
resource "aws_iam_role_policy" "execution_app_secret" {
  name = "read-app-secret"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = [aws_secretsmanager_secret.app.arn]
      }
    ]
  })
}

# 任务角色不授任何 secrets 权限：任务定义的 secrets 由执行角色在任务
# 启动时读进环境变量，应用进程没有再读 secret 的需要（#1429）。进程经
# 容器凭据端点拿得到的只有任务角色的凭据，而任务角色没有 secrets 授权，
# secret 的 resource policy 也不把它放进例外名单，两层一起挡住。
# 内联策略只有下面一条 ECS Exec 通道授权（#1754），不含任何 secrets 动作。
resource "aws_iam_role" "task" {
  name = "${var.project}-${var.environment}-ecs-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

# ECS Exec 的会话通道（#1754，只在建第一个运营账号时用，见 runbook
# 「创建第一个运营账号」）。ssmmessages 这四个动作不支持资源级权限，
# Resource 只能是 "*"。ECS Exec 靠它们让容器里的 SSM agent 建会话通道；
# 只有 run-task 带 --enable-execute-command 的任务才拿得到这条通道
# （部署工作流的 run-task 与 web / scheduler 服务都不带）。会话日志在集群
# 上显式 logging = "NONE"（infra/ecs.tf）——开了会把终端里输入的手机号写
# 进日志（ADR 0013）。
resource "aws_iam_role_policy" "task_ecs_exec" {
  name = "task-ecs-exec"
  role = aws_iam_role.task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ssmmessages:CreateControlChannel",
          "ssmmessages:CreateDataChannel",
          "ssmmessages:OpenControlChannel",
          "ssmmessages:OpenDataChannel",
        ]
        Resource = ["*"]
      }
    ]
  })
}

# 短信 IAM 用户（app/sms/aws-sms-sender.ts 用静态 access key）：key 由人在
# 控制台生成后填进 secret（aws_iam_access_key 会把 key 写进 state，不建）。
# S3 的静态 key 同理归 secret，不走角色。
resource "aws_iam_user" "sms" {
  name = "${var.project}-${var.environment}-sms"
}

resource "aws_iam_user_policy" "sms_send" {
  name = "send-text-message"
  user = aws_iam_user.sms.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "sms-voice:SendTextMessage"
        Resource = ["*"]
      }
    ]
  })
}
