# Eligibility 收口为一个模块，各 Surface 的差异集中在一张策略表

本决定（2026-12-25，用户拍板，#2789 / 决策 D5）规定：「哪个 Worker 能看到、能 Grab、会收到推送的是哪张 Job」只在一个地方判断。术语 Eligibility、Surface、Matching、Open Phase 见 GLOSSARY。

现状：这个判断有大约 6 份各自写的副本，分布在列表、详情、照片、Grab、Auto-Grab、新单推送、阶段边界推送、开放阶段候选人这些地方。每加一个条件（比如工作权利核验 #2750）都要改好几处。副本之间已经出现了不一致，见下文「已知不一致」。

## 模块边界

- **管的范围**：Worker × 还开着的 Job，包括 No-show 后重新放出的 Job。Grab 时由 Tier 决定的可同时持有 Assignment 上限也算在里面。Warranty Claim 另派返修、Operator 指派这类「不是开着的 Job」的场景不在范围内，以后有需要再接进来。
- **形状**：
  - Eligibility 是一个纯函数：输入事实快照、Job 和时刻 t，输出不满足的规则列表（原因）。
  - 事实快照包括 Worker 资料、Credential、Equipment、Tier、Reliability、Ban、工作权利、Requester 的 Favorite / Block、Open Phase、Assignment 数量。
  - 事实由一个加载端口批量读取。两个方向都批量：一个 Worker 对一批 Job（列表、地图），一张 Job 对一批 Worker（推送、Auto-Grab、阶段候选人）。
  - 调用方不再各自拼查询。
- **策略表**：一张「Surface × 原因 → 拦不拦」的表决定每个 Surface 上的结果。例如缺 Credential：列表里看不到，详情可见，Grab 被拒；缺 Equipment：哪里都看不到。这些差异以前散在各处，现在都在这张表里。加一条新规则就是在表里加一行。
- **原因的可见性**：每条规则自带标记，要么能告诉 Worker（缺某项 Credential、被 Ban、工作权利到期早于 Time Window 结束），要么只给 Operator 看（Block，以后的就业项目专属阶段）。对 Worker 隐藏的原因，在 Worker 那边一律表现为这张 Job 不存在：列表里没有，详情 404。模块能为任意一个 Worker × Job 给出完整原因，供 Operator 端解释用。
- **时间维度**：原因可以带「到 T 为止」。Open Phase 是一条规则，结果有两种：`hidden`（不在 Favorite 专属时间的受众里）和 `waiting(until T)`（Priority Window 期间 Tier 不够）。
  - 阶段边界推送：比较边界前一刻和边界时刻两次 Eligibility 的结果，把新变成合格的 Worker 推送出去。
  - 发布、付款确认、加价时判断「有没有 Favorite / Priority 候选人」：直接问「这个阶段结束时，这个 Worker 能不能 Grab」。
- **事务内复查保留**：Grab 事务里的原子检查（并发上限、时段重叠、Ban、价格）不删。Eligibility 是事前判断，防竞争还得靠事务里这道复查。

## 不属于 Eligibility 的条件

下面这些条件属于某个 Surface 自己的投递或偏好，不回答「这个 Worker 够不够格」，所以留在各自的 Surface 里，在 Eligibility 通过之后再筛：

- 推送：免打扰时段、每日短信上限、短信白名单。
- Auto-Grab Rule：价格、时段、每日上限、两单间隔；排除放弃过这张 Job 的 Worker；Auto-Grab 自己的 Reliability 门槛（只能比 Grab 门槛更严）。

Auto-Grab Rule 只能在 Eligibility 的基础上再收窄，不能放宽。

## 排序

Matching 分两段：Eligibility（硬条件），然后排序。排序这次只定接口：输入 Eligibility 通过的 (Worker, Job) 对，输出顺序。实现只放一个保持现有顺序的默认版本，包括列表按开始时间 / 距离排序、Auto-Grab 候选人的顺序。经验、公平机会这些排序因子等 M11 有数据了再做。

## 规则在代码里，生效范围读配置

规则的增删要改代码、走测试，因为它们涉及安全和合规。后台不能拼装规则。规则的参数，以及规则对哪类 Job、哪个项目生效，由配置决定。比如就业项目配置了允许的 Category 和专属阶段，代码里的阶段规则读取这份配置。这样既满足「新机构只靠配置接入」，又不让运营随意改动安全规则。

### Considered Options

- 每个 Surface 各自一个布尔函数（`canSee` / `canGrab` / `shouldPush`）：差异照样分散在各处，没被采纳。
- 后台可以组合规则：安全和合规规则不应该由运营随意拼装，没被采纳。

## Open Phase 的目标模型

Open Phase 是一串有序的阶段，每段有受众和时长。受众可以是 Favorite、Tier 达到资深的 Worker、某个就业项目的参与者，或者所有人。阶段规则按这个序列来写。存储从现在的 `favorite_until` / `priority_until` 两列改成按阶段一行，这一步留给 R6。收口阶段沿用现有 schema。

## 性能

收口阶段不把条件下推到 SQL，规则只在内存里判，这是唯一权威的判断。以后实测出性能问题时，加载端口可以加粗筛来缩小候选集，比如 `status='open'`、按地区包围盒。粗筛只能比规则宽，不能替规则做决定。

## 已知不一致与处理

收口时先把下面这些现状原样写进策略表，保证行为不变、现有测试全绿，然后逐条单独修：

| # | 现状 | 处理 |
|---|---|---|
| a | 缺 Credential 时详情可见，照片不可见 | 照片跟详情走，也可见 |
| b | 被 Ban：列表和详情可见，不能 Grab，不推送 | 有意为之，保留 |
| c | 身份未核验：列表和详情可见，不能 Grab，不推送 | 有意为之，保留 |
| d | 推送不检查签证到期是否早于 Time Window 结束 | 推送的口径改成「此刻能 Grab」，Open Phase 的部分照旧按边界推送 |
| e | 阶段候选人判断不查身份、工作权利、Reliability，比 Grab 宽 | 改为「阶段结束时能否 Grab」 |
| f | Auto-Grab 的 maxDistance 模式能抢 Service Area 外、Worker 没选的 Category 的单 | Auto-Grab 只能抢 Worker 手动也能看到、能 Grab 的单 |
| g | 两个 Reliability 门槛：人工 Grab 用常量，Auto-Grab 用可配置值 | Grab 门槛是一条 Eligibility 规则；Auto-Grab 的门槛是 Surface 自己的额外条件，只能更严 |
| h | 有过 No-show 的 Job 不预先判断，Worker 点了 Grab 才收到 409 | 并入 Eligibility，作为对 Worker 可见的原因 |
| i | 排除自己发的 Job：有的地方只查 `requesterId`，有的还查 `publishedBy` | 统一为：本人发布的和本人所在 Organization 发布的都排除 |

## 迁移

按「先收口、行为不变，再修复，最后加新功能」三批推进，每张票都要能在一次实施会话里做完：

1. **收口，行为不变**：
   1. 模块骨架、事实加载端口、策略表，接列表和地图；
   2. 详情页和 Grab；
   3. 照片；
   4. 新单推送和阶段边界推送；
   5. Auto-Grab；
   6. 开放阶段候选人，包括 Requester 发布页的预估。
2. **修复**：上表 a、d、e、f、g、h、i，每项一张票，大多只改策略表的一行。
3. **新功能**：Operator 端的可见性解释页。在 Job 详情页选一个 Worker，显示他在各 Surface 上能不能看到、能不能 Grab，以及原因。
