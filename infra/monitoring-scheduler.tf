# 调度进程心跳定时检查（#1741，#1425 拆 3/5）：EventBridge 每 5 分钟用
# 一次性任务定义（infra/ecs.tf 的 oneoff，日志也写 scheduler 组）跑一次
# scheduler-health-cli。不健康 / 出错由应用侧打 [ops-alert]，经
# monitoring.tf 按 key 告警；本文件另守「健康检查根本没跑起来」——
# metric filter 数 formatHealthLine 的输出行（两种输出都含「阈值」，见
# app/scheduler-health.ts；出错行不含），15 分钟窗口里一行都没有就告警。
# 阈值依据与两种告警的第一步处理见 docs/runbook.md「调度进程健康检查
# （#790）」。
resource "aws_cloudwatch_event_rule" "scheduler_health" {
  name                = "${var.project}-${var.environment}-scheduler-health"
  schedule_expression = "rate(5 minutes)"
}

resource "aws_cloudwatch_event_target" "scheduler_health" {
  rule     = aws_cloudwatch_event_rule.scheduler_health.name
  arn      = aws_ecs_cluster.app.arn
  role_arn = aws_iam_role.events_run_task.arn

  ecs_target {
    task_definition_arn = aws_ecs_task_definition.oneoff.arn
    launch_type         = "FARGATE"
    task_count          = 1

    # 照抄 infra/ecs.tf 里 scheduler 服务的网络配置：私有子网、不出公网。
    network_configuration {
      subnets          = aws_subnet.private[*].id
      security_groups  = [aws_security_group.ecs.id]
      assign_public_ip = false
    }
  }

  # input 是 target 顶层参数（ecs_target 块里不认）。只覆盖 command；
  # 环境变量与 secret 沿用任务定义里的 app_environment / app_secrets
  # （DATABASE_URL 等）。
  input = jsonencode({
    containerOverrides = [
      {
        name    = "oneoff"
        command = ["node", "build/scheduler/scheduler-health-cli.js"]
      },
    ]
  })
}

# EventBridge 调 RunTask 的专用角色：只许启动 oneoff 这个任务定义、只在
# 本集群（arn_without_revision 不含集群，条件补上），PassRole 只传任务
# 用到的 execution / task 两个角色——多一个都是扩权。RunTask 授权时 ECS
# 先把任务定义解析成带 revision 的 ARN（…/family:N）再比 Resource，
# 所以 Resource 必须是 family:*，不带 :* 的 arn_without_revision 匹配不上、
# 每次 RunTask 都 AccessDenied。
resource "aws_iam_role" "events_run_task" {
  name = "${var.project}-${var.environment}-events-run-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Action    = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "events_run_task" {
  name = "run-oneoff-scheduler-health"
  role = aws_iam_role.events_run_task.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecs:RunTask"
        Resource = "${aws_ecs_task_definition.oneoff.arn_without_revision}:*"
        Condition = {
          ArnEquals = {
            "ecs:cluster" = aws_ecs_cluster.app.arn
          }
        }
      },
      {
        Effect   = "Allow"
        Action   = "iam:PassRole"
        Resource = [aws_iam_role.execution.arn, aws_iam_role.task.arn]
        Condition = {
          StringEquals = {
            "iam:PassedToService" = "ecs-tasks.amazonaws.com"
          }
        }
      },
    ]
  })
}

resource "aws_cloudwatch_log_metric_filter" "scheduler_health_ran" {
  name           = "${var.project}-${var.environment}-scheduler-health-ran"
  log_group_name = aws_cloudwatch_log_group.scheduler.name

  # formatHealthLine 的 stdout 行（距上次推进 / 从未推进）都含「阈值」，
  # 数这一行就知道健康检查有没有跑出结果；引号词组按子串匹配。
  pattern = "\"阈值\""

  # 独立 namespace，不混进 ops-alert：这里的指标是「健康检查跑过几次」，
  # 不是失败计数。
  metric_transformation {
    name      = "scheduler-health-ran"
    namespace = "${var.project}/${var.environment}/scheduler-health"
    value     = "1"
  }
}

# 健康检查 15 分钟没有输出：定时规则被禁用、RunTask 起不来（events 角色
# 权限、子网容量）等——应用侧一行都打不出来，[ops-alert] 那条告警对
# 这种情况是静默的，靠「没有数据点也算违规」补上。
resource "aws_cloudwatch_metric_alarm" "scheduler_health_missing" {
  alarm_name          = "${var.project}-${var.environment}-scheduler-health-missing"
  alarm_description   = "调度健康检查 15 分钟没有输出：EventBridge 规则没跑起来或 RunTask 失败，第一步处理见 docs/runbook.md「调度进程健康检查（#790）」的「无输出」告警一条。"
  namespace           = "${var.project}/${var.environment}/scheduler-health"
  metric_name         = "scheduler-health-ran"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}
