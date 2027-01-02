# ECS（#1423 拆 3b）：Web 多实例（至少 2、按平均 CPU 伸缩），调度进程固定
# 1 个（多实例约定：Web 进程不留跨请求状态，定时规则只在调度进程推进），
# 一次性任务只建任务定义、不挂服务——迁移等命令在 run-task 时 --overrides
# 覆盖（运行镜像里没有 drizzle/ 和 tsx，迁移入口由 #1424 补）；建运营账号
# 的命令带手机号，不走 --overrides，改用 ECS Exec 进容器手动输入（#1754，
# 见 runbook「创建第一个运营账号」）。
resource "aws_ecs_cluster" "app" {
  name = "${var.project}-${var.environment}"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  # ECS Exec 会话不落日志（#1754，ADR 0013）：不写这块时 logging 默认
  # DEFAULT，会话记录按任务定义的 awslogs 投递，终端回显的手机号会进日志
  # 组（现在只因 task 角色没有 logs 权限才没写进去）。显式 NONE 不依赖这点。
  configuration {
    execute_command_configuration {
      logging = "NONE"
    }
  }
}

resource "aws_cloudwatch_log_group" "web" {
  name              = "/${var.project}/${var.environment}/web"
  retention_in_days = var.log_retention_days
}

# 调度进程与一次性任务共用一个日志组：都是命令进程，不用分开查。
resource "aws_cloudwatch_log_group" "scheduler" {
  name              = "/${var.project}/${var.environment}/scheduler"
  retention_in_days = var.log_retention_days
}

locals {
  # 非敏感变量全部在这里，敏感的只在 app_secrets（任务定义里两者都引用
  # local，约定测试逐条查）。PORT 显式给成 app_port，和端口映射保持一致：
  # Web 入口（#3987，app/web-server-cli.ts）缺 PORT 时用 3000，app_port 不是
  # 3000 就监听错了端口，ALB 的健康检查打不中。
  app_environment = [
    { name = "PORT", value = tostring(var.app_port) },
    { name = "APP_ORIGIN", value = "https://${var.domain_name}" },
    { name = "S3_ENDPOINT", value = "https://s3.${var.region}.amazonaws.com" },
    { name = "S3_REGION", value = var.region },
    { name = "S3_BUCKET", value = var.photo_bucket_name },
    { name = "AWS_SMS_REGION", value = var.sms_region },
    { name = "AWS_SMS_ORIGINATION_IDENTITY", value = var.sms_origination_identity },
    { name = "STRIPE_PUBLISHABLE_KEY", value = var.stripe_publishable_key },
    { name = "LINZ_BASEMAPS_API_KEY", value = var.linz_basemaps_api_key },
    { name = "NODE_ENV", value = "production" },
  ]

  # `${arn}:${key}::` 是 Secrets Manager JSON 键值按单个键取值的固定写法。
  app_secrets = [for key in local.secret_keys : { name = key, valueFrom = "${aws_secretsmanager_secret.app.arn}:${key}::" }]
}

resource "aws_ecs_task_definition" "web" {
  family                   = "${var.project}-${var.environment}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  # ap-southeast-6 对 ARM 的支持没确认，先固定 X86_64。
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name        = "web"
      image       = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      environment = local.app_environment
      secrets     = local.app_secrets
      portMappings = [
        {
          containerPort = var.app_port
          hostPort      = var.app_port
          protocol      = "tcp"
        }
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.web.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "web"
        }
      }
    }
  ])
}

resource "aws_ecs_task_definition" "scheduler" {
  family                   = "${var.project}-${var.environment}-scheduler"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.scheduler_cpu
  memory                   = var.scheduler_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name        = "scheduler"
      image       = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      command     = ["node", "build/scheduler/scheduler-cli.js"]
      environment = local.app_environment
      secrets     = local.app_secrets
      # 直接用 node 当主进程（等同 npm run scheduler），SIGTERM 不经 npm
      # 转发。调度进程最多等 25 秒收尾（app/scheduler.server.ts），
      # stopTimeout 40 给它留够。健康检查同样直接跑 node（等同 npm run
      # scheduler:health），省掉 npm 冷启动，0.25 vCPU 上 timeout 给 10 秒。
      stopTimeout = 40
      healthCheck = {
        command     = ["CMD", "node", "build/scheduler/scheduler-health-cli.js"]
        interval    = 30
        timeout     = 10
        retries     = 3
        startPeriod = 120
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.scheduler.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "scheduler"
        }
      }
    }
  ])
}

# 一次性任务不写 command：run-task --overrides 时按用途给（建运营账号
# 只覆盖成 sleep，再用 ECS Exec 进容器手动输入，#1754）。
resource "aws_ecs_task_definition" "oneoff" {
  family                   = "${var.project}-${var.environment}-oneoff"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name        = "oneoff"
      image       = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      environment = local.app_environment
      secrets     = local.app_secrets

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.scheduler.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "oneoff"
        }
      }
    }
  ])
}

# 资金对账补录任务定义（#1827，父票 #1806）：与 oneoff 的差别是默认
# command 固定为补录命令——npm 透传参数要 `--`，run-task --overrides 会
# 整体替换 command，参数要连前缀一起写全。授权走独立的 refund-backfill.tf
# （只对本任务定义 RunTask / PassRole，默认不挂给任何人），不共用 oneoff
# 的授权：oneoff 的 RunTask 能用 --overrides 跑任意命令，权限比补录宽。
resource "aws_ecs_task_definition" "refund_backfill" {
  family                   = "${var.project}-${var.environment}-refund-backfill"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.web_cpu
  memory                   = var.web_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([
    {
      name        = "refund_backfill"
      image       = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"
      command     = ["npm", "run", "db:refund-backfill", "--"]
      environment = local.app_environment
      secrets     = local.app_secrets

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.scheduler.name
          "awslogs-region"        = var.region
          "awslogs-stream-prefix" = "refund-backfill"
        }
      }
    }
  ])
}

resource "aws_ecs_service" "web" {
  name            = "${var.project}-${var.environment}-web"
  cluster         = aws_ecs_cluster.app.id
  task_definition = aws_ecs_task_definition.web.arn
  launch_type     = "FARGATE"
  desired_count   = var.web_min_tasks

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.ecs.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = var.app_port
  }

  # 起来先缓 60 秒再算 ALB 健康检查；之后任务数归伸缩目标管，terraform
  # 不再改 desired_count（改了会和伸缩打架）。
  health_check_grace_period_seconds = 60

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # 镜像由部署工作流注册新任务定义版本并更新服务（#1751），terraform 只管
  # 首次创建：忽略 task_definition 漂移，部署后的下一次 apply 不会把服务
  # 改回旧镜像。desired_count 同理归伸缩目标管。
  lifecycle {
    ignore_changes = [desired_count, task_definition]
  }

  depends_on = [aws_lb_listener.https]
}

# 调度进程固定 1 个任务，滚动更新先杀旧的再起新的（healthy 0 / max 100）：
# 任意时刻都只有一份在推进到期规则，跑两份会重复发短信、重复记账。
resource "aws_ecs_service" "scheduler" {
  name                               = "${var.project}-${var.environment}-scheduler"
  cluster                            = aws_ecs_cluster.app.id
  task_definition                    = aws_ecs_task_definition.scheduler.arn
  launch_type                        = "FARGATE"
  desired_count                      = 1
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.ecs.id]
    assign_public_ip = false
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # 镜像由部署工作流注册新任务定义版本并更新服务（#1751），terraform 只管
  # 首次创建：忽略 task_definition 漂移，部署后的下一次 apply 不会把服务
  # 改回旧镜像。
  lifecycle {
    ignore_changes = [task_definition]
  }
}

# Web 按平均 CPU 伸缩，下限与 initial desired_count 用同一个变量：
# validation 要求 >= 2，缩不回单实例。
resource "aws_appautoscaling_target" "web" {
  max_capacity       = var.web_max_tasks
  min_capacity       = var.web_min_tasks
  resource_id        = "service/${aws_ecs_cluster.app.name}/${aws_ecs_service.web.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

resource "aws_appautoscaling_policy" "web_cpu" {
  name               = "${var.project}-${var.environment}-web-cpu"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.web.resource_id
  scalable_dimension = aws_appautoscaling_target.web.scalable_dimension
  service_namespace  = aws_appautoscaling_target.web.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = var.web_cpu_target
    scale_in_cooldown  = 300
    scale_out_cooldown = 60

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
