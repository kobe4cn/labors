# 安全组最小放行（#1423 拆 3a）：ALB 收公网 80 / 443，ECS 只收 ALB，
# RDS 只收 ECS。规则逐条用独立的 aws_vpc_security_group_ingress_rule /
# _egress_rule 资源，不用内联块，约定测试（app/infra-conventions.test.ts）
# 才能逐条检查。
#
# 安全组 description 只能用 AWS 允许的 ASCII 字符（中文说明写在注释里），
# 而且改 description 会替换整个安全组，所以首次 apply 前就定下来。

# ALB：对外收 80 / 443。
resource "aws_security_group" "alb" {
  name        = "${var.project}-${var.environment}-alb"
  description = "ALB: public 80/443"
  vpc_id      = aws_vpc.main.id

  tags = {
    Name = "${var.project}-${var.environment}-alb"
  }
}

# ECS 任务：只收 ALB 转发来的应用端口。
resource "aws_security_group" "ecs" {
  name        = "${var.project}-${var.environment}-ecs"
  description = "ECS tasks: app port from ALB only"
  vpc_id      = aws_vpc.main.id

  tags = {
    Name = "${var.project}-${var.environment}-ecs"
  }
}

# RDS：只收 ECS 任务的 PostgreSQL。
resource "aws_security_group" "rds" {
  name        = "${var.project}-${var.environment}-rds"
  description = "RDS: PostgreSQL from ECS tasks only"
  vpc_id      = aws_vpc.main.id

  tags = {
    Name = "${var.project}-${var.environment}-rds"
  }
}

# 公网 HTTP / HTTPS（IPv4 + IPv6）。
resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "alb_http_ipv6" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv6         = "::/0"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_vpc_security_group_ingress_rule" "alb_https_ipv6" {
  security_group_id = aws_security_group.alb.id
  cidr_ipv6         = "::/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "ecs_from_alb" {
  security_group_id            = aws_security_group.ecs.id
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = var.app_port
  to_port                      = var.app_port
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_ecs" {
  security_group_id            = aws_security_group.rds.id
  referenced_security_group_id = aws_security_group.ecs.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

# 出站：ALB 只往 ECS 的应用端口转发；ECS 要出网（Stripe、AWS 短信等），
# 全放出；RDS 不主动出网，不建出站规则。
resource "aws_vpc_security_group_egress_rule" "alb_to_ecs" {
  security_group_id            = aws_security_group.alb.id
  referenced_security_group_id = aws_security_group.ecs.id
  ip_protocol                  = "tcp"
  from_port                    = var.app_port
  to_port                      = var.app_port
}

resource "aws_vpc_security_group_egress_rule" "ecs_all" {
  security_group_id = aws_security_group.ecs.id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}
