# ALB 与证书（#1423 拆 3b）：公网入口。80 一律 301 跳 443，HTTPS 在 ALB
# 终止，ECS 任务只收 ALB 转发的应用端口（安全组 3a 已放行）。
#
# idle_timeout 显式写 60（#3886，和 AWS 默认值一样，行为不变）：它是 ALB
# 放弃空闲连接的时刻，必须早于实例关闭空闲连接的时刻，否则 ALB 会复用
# 实例正在关闭的连接，请求在连接阶段被重置。实例那一侧是 Web 入口的
# KEEP_ALIVE_TIMEOUT_MS（app/web-server-cli.ts，75 秒，实际约 76 秒关），
# 两个值各只有这一处来源，由 app/infra-conventions.test.ts 对照：改任何
# 一个都要过那条测试。取值还有两条约束：不能低于 30 秒（Worker 抢单页
# 的 SSE 长连接每 25 秒一帧心跳），要等于下面目标组的 deregistration_delay
# （#2469）。
resource "aws_lb" "app" {
  name                       = "${var.project}-${var.environment}"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  drop_invalid_header_fields = true
  idle_timeout               = 60
}

# 健康检查打 /healthz（连不上库或查库超时返回 503）：库挂了会把全部 Web
# 任务摘掉，interval 15 / unhealthy_threshold 5 是有意放宽，别收紧。
# deregistration_delay 取 60（#2469）：滚动部署 / 缩容时 ECS 先把任务从
# 目标组摘掉，ALB 等排空（连接自然结束，或到 deregistration_delay 掐断）
# 过完才发 SIGTERM。Worker 抢单页的 SSE 长连接不会自己结束，默认 300 秒
# 会把每个旧任务拖满，部署和缩容明显变慢。取 60 秒是和 ALB 显式写的
# idle_timeout（aws_lb.app，#3886）对齐：证据照片 multipart 直接经服务
# 端上传、没有大小上限也不压缩（每单最多 10 张），60 秒覆盖弱网下摘除
# 那一刻正在传的请求。到点 ALB 掐断仍开着的 SSE，浏览器自动重连到新任
# 务并在重连成功时补刷新一次，不会漏单。Web 容器没设 stopTimeout
# （Fargate 默认 30 秒）是有意不改：SIGTERM 在排空之后才发，应用收尾只
# 剩残留请求（#2193 的 SSE / LISTEN 关闭是同步的），30 秒足够。
# health_check 块维持上面的放宽不动。
resource "aws_lb_target_group" "web" {
  name                 = "${var.project}-${var.environment}-web"
  port                 = var.app_port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 60

  health_check {
    path                = "/healthz"
    matcher             = "200"
    interval            = 15
    healthy_threshold   = 3
    unhealthy_threshold = 5
  }
}

# 证书域名用 var.domain_name，DNS 验证。域名托管位置未定，这里不建
# Route53 记录。验证资源会一直等到记录生效（provider 默认最多 75 分钟），
# 而 acm_validation_records 输出要 apply 结束才看得到，所以分两步：先
# `terraform apply -target=aws_acm_certificate.app` 建证书并取输出（或用
# `aws acm describe-certificate` 查验证记录），到 DNS 服务商加好记录后，
# 再跑全量 apply。
resource "aws_acm_certificate" "app" {
  domain_name       = var.domain_name
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "app" {
  certificate_arn = aws_acm_certificate.app.arn
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.app.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

# 挂 validation 资源的证书：证书验证通过前不建 443 监听器，避免给一个
# 没有可用证书的入口放流量。
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.app.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = aws_acm_certificate_validation.app.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.web.arn
  }
}
