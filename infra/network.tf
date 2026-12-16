# 网络层（#1423 拆 3a）：VPC + 每个 AZ 一对公有 / 私有子网。
# 公有子网放 ALB 和 NAT 网关，私有子网放 ECS 任务与 RDS。Web 和调度进程
# 要出网调 Stripe、AddressFinder、Google、AWS 短信，私有子网必须经 NAT 出网。

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = {
    Name = "${var.project}-vpc"
  }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${var.project}-igw"
  }
}

resource "aws_subnet" "public" {
  count = var.az_count

  vpc_id            = aws_vpc.main.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index)

  tags = {
    Name = "${var.project}-public-${count.index}"
  }
}

# 私有子网从第 10 个 /24 起编号，不跟着 az_count 走：以后加 AZ 时公有
# 子网向后扩，不会撞上已有的私有子网，私有子网的 CIDR 也不会整体后移
#（那会替换挂着 RDS / ECS 网卡的子网）。
resource "aws_subnet" "private" {
  count = var.az_count

  vpc_id            = aws_vpc.main.id
  availability_zone = data.aws_availability_zones.available.names[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index + 10)

  tags = {
    Name = "${var.project}-private-${count.index}"
  }
}

# NAT：single_nat_gateway（默认 true）时全部私有子网共用一个、省成本；
# false 时每个 AZ 一个，出网不跨 AZ。

resource "aws_eip" "nat" {
  count = var.single_nat_gateway ? 1 : var.az_count

  domain = "vpc"

  tags = {
    Name = "${var.project}-nat-${count.index}"
  }
}

resource "aws_nat_gateway" "main" {
  count = var.single_nat_gateway ? 1 : var.az_count

  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id

  tags = {
    Name = "${var.project}-nat-${count.index}"
  }

  depends_on = [aws_internet_gateway.main]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${var.project}-public"
  }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "public" {
  count = var.az_count

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# 私有路由表：single_nat_gateway 时 1 张全 VPC 共用，否则每 AZ 一张，
# 出网走本 AZ 的 NAT。

resource "aws_route_table" "private" {
  count = var.single_nat_gateway ? 1 : var.az_count

  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${var.project}-private-${count.index}"
  }
}

resource "aws_route" "private_nat" {
  count = var.single_nat_gateway ? 1 : var.az_count

  route_table_id         = aws_route_table.private[count.index].id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.main[count.index].id
}

resource "aws_route_table_association" "private" {
  count = var.az_count

  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = var.single_nat_gateway ? aws_route_table.private[0].id : aws_route_table.private[count.index].id
}
