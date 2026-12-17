# 资金对账补录的执行授权（#1827，父票 #1806）：一条独立的托管策略，只
# 允许对 refund_backfill 任务定义 RunTask 与传 execution / task 两个角色，
# 不允许读 secret。默认不挂给任何角色 / 用户 / 组：IAM 管不住 run-task
# --overrides 换命令，拿到这条授权的人等同能用任务注入的 DATABASE_URL 跑
# 任意命令，所以「管理员执行前临时挂、用完立即卸下」是唯一控制，步骤见
# runbook「恢复后的外部资金对账（事故切换）」。
resource "aws_iam_policy" "refund_backfill_run_task" {
  name        = "${var.project}-${var.environment}-refund-backfill-run-task"
  description = "资金对账补录一次性任务的 RunTask / PassRole：默认无人挂载，执行前临时挂给执行人、用完卸下。"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # RunTask 只给补录任务定义 family：任务定义 ARN 带 revision，
      # family:* 才覆盖得住；ecs:cluster 条件再限到本集群。
      {
        Sid      = "EcsRunRefundBackfillTask"
        Effect   = "Allow"
        Action   = "ecs:RunTask"
        Resource = ["${local.ecs_arn_prefix}:task-definition/${aws_ecs_task_definition.refund_backfill.family}:*"]
        Condition = {
          StringEquals = { "ecs:cluster" = aws_ecs_cluster.app.arn }
        }
      },
      # DescribeTasks 只能看本集群里的任务：看任务起没起来。
      {
        Sid      = "EcsDescribeRefundBackfillTasks"
        Effect   = "Allow"
        Action   = "ecs:DescribeTasks"
        Resource = ["${local.ecs_arn_prefix}:task/${aws_ecs_cluster.app.name}/*"]
      },
      # 补录结果打 stdout，日志与调度进程共用一个日志组，只读不写。
      # GetLogEvents 的资源类型是 log-stream：aws_cloudwatch_log_group 的
      # arn 不带 :*，只写组 ARN 时这条授权不生效，要同时列出 "arn:*"。
      # FilterLogEvents 只能按组授权，执行人能读到整个 scheduler 日志组
      #（含调度进程与 oneoff 的输出），属可接受的范围。
      {
        Sid      = "LogsReadRefundBackfill"
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents", "logs:FilterLogEvents"]
        Resource = [aws_cloudwatch_log_group.scheduler.arn, "${aws_cloudwatch_log_group.scheduler.arn}:*"]
      },
      # RunTask 要引用 execution / task 角色：PassRole 只到这两个角色，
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
