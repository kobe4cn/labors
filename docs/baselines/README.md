# 基线截图

改版前后留档用的整页截图，按「票号-阶段-机型-语言」命名。截图是临时产物，
只为对比布局用：对比完结后可以直接删掉整个目录（不进长期维护）。

## 2621-before-*.png（#2621 拆 1/4，#2626）

抢单列表「位置行」改版前的基线：改版前说明句整行显示、按钮整行显示，
两张卡叠在一起时列表顶部离页面顶部很远。改版（#2626）后收成一行。
2026-12-23 摄于 commit `95e3cbbe`（改动前干净树），demo 数据、水合完成后：

- 机型：iPhone 15（393×852，DPR 3）与 Pixel 8（412×915，DPR 2.625）；
- 语言：en 与 zh-CN（zh 说明句一行放得下、en 折两行，所以首卡 y 不同）；
- 量法：水合完成后（「使用当前位置」按钮可见）列表第一张卡的顶端 y——
  iPhone 15 / Pixel 8 都是 en 348px、zh-CN 328px；说明句顶端 128px。
  数值与分析发在 [#2621 的留言](https://github.com/kobe4cn/labors/issues/2621#issuecomment-7975027101)。

## 2621-after-*.png（#2621 拆 4/4，#2629）

两行工具条改版后（#2626 位置行 + #2627 工具行 + #2628 两行布局 / 吸顶）
同一口径的对比：`e2e/worker-jobs-toolbar-scenario.spec.ts` 在生产构建 +
e2e 数据（worker-1、3 张开放单）上拍的整页截图，列表 / 地图各一张，
文件名 `2621-after-<机型>-<语言>-<list|map>.png`。首卡顶边（第一张卡片
li 的 `boundingBox().y`，水合完成后等 500ms，量法与 before 一致）：

| 机型 | 语言 | 改前 | 改后 | 上移 | 目标（#2629 拍板） |
|---|---|---|---|---|---|
| iPhone 15（DPR 3） | en | 348 | 226 | **122px** | ✓ ≥ 120px |
| iPhone 15（DPR 3） | zh-CN | 328 | 226 | **102px** | ✓ ≥ 100px |
| Pixel 8（DPR 2.625） | en | 348 | 226 | **122px** | ✓ ≥ 120px |
| Pixel 8（DPR 2.625） | zh-CN | 328 | 226 | **102px** | ✓ ≥ 100px |

改后首卡顶边 226px 与语言、机型无关：外壳 128px（语言条 56 + 顶栏 56 +
滚动区上内边距 16）+ 位置行 44 + gap 4 + 工具行 46 + gap 4（工具行多出
的 2px 是分段切换 nav 的行盒下降部，纯渲染细节）。改前的 en / zh 差
20px 来自说明句折行，改版把说明句收进 sr-only 后消失——zh 基线本来
就比 en 低 20px，可省的空间天生少 20px；控件已压在 44px 触控区下限
（#2628），就算两行与 gap 全贴死，数学上限也只有 112px。

2026-12-23 拍板（#2629 留言）：票面的「120px」是按 en 的改前布局估的，
zh-CN 在「两行 + 44px 触控区」约束下到不了，接受实测值、不再压布局——
验收 1 的目标改为 en 上移 ≥ 120px、zh-CN 上移 ≥ 100px，另加一条与语言
无关的绝对断言「改后首卡顶边 ≤ 230px」（实测 226px）防布局回退；e2e
按此断言（`TARGET_SHIFT` / `TARGET_SHIFT_ZH` / `AFTER_FIRST_CARD_Y_MAX`）。
截图按
e2e 的量法自动产出（run.ts：生产构建 + 真实服务 + playwright，瓦片
拦截回 1×1 PNG，不访问外网），复现命令：
`npm run e2e e2e/worker-jobs-toolbar-scenario.spec.ts`。

## 2633-after-*-map.png / 2633-after-*-popup.png（#2633 拆 3/3，#2726）

地图大类标注的场景截图（#2724 标注、#2725 图例与卡片图标之后）：
`e2e/worker-jobs-category-groups-scenario.spec.ts` 在生产构建 + e2e 数据
（自建 worker-2726，Onehunga 2 张 general-repair、Mount Roskill 1 张
house-cleaning、Panmure delivery + house-cleaning + gardening 各一张，
worker 常驻 Ōtāhuhu）上拍的视口截图（PNG 是物理像素：视口 × DPR，iPhone 15
为 1179×2556、Pixel 8 为 1082×2402；不整页：Leaflet 的 pane 溢出量会
把整页截图拉成细长条），地图视图 / 弹出卡片各一张，文件名
`2633-after-<机型>-<语言>-<map|popup>.png`。spec 里同时断言：图例 5 项
两两不重叠、都在地图框内；单类标注（repairInstall / cleaning）颜色与
图标正确、数量角标只在多于 1 单的 Onehunga 出现；混合点显示总数 3、
三个色点按归类表顺序（movingDelivery / cleaning / outdoor）；点开混合
点，弹出卡片 3 张工单前各有一个对应大类图标。

地图视图截图前先放大：初始 20 km 视野（iPhone 15 为 9 级、Pixel 8 为
10 级）下三个标注叠在一起，spec 点地图左下角「+」放大到 **11 级**（两
机型同一级，读 `job-map-canvas` 的 `data-zoom`），再从地图右上角空白处
向右拖 60px，并断言三个标注的 `.leaflet-marker-icon` 两两不重叠、都在
地图框内后才截图；弹出卡片截图在点开混合点、等 autoPan 停稳
（`waitForMapIdle`）后截。

截图按 e2e 的量法自动产出（run.ts：生产构建 + 真实服务 + playwright，
瓦片拦截回 1×1 PNG，不访问外网），复现命令：
`npm run e2e e2e/worker-jobs-category-groups-scenario.spec.ts`（截图落在
`test-results/baselines/`，交付时复制进本目录）。

## 2709-after-*-map.png（#2709 拆 2/2，#2738）

抢单页地图合并聚合点的场景截图（#2737 合并逻辑落地之后）：
`e2e/worker-jobs-map-merge.spec.ts` 在生产构建 + e2e 数据（自建
worker-2738 / requester-2738，worker 常驻 Ōtāhuhu，发 Ellerslie 1 张、
Mount Wellington 2 张、Grey Lynn 1 张、Mount Eden 2 张）上拍的视口截图
（PNG 是物理像素：视口 × DPR，iPhone 15 为 1179×2556、Pixel 8 为
1082×2402；不整页：Leaflet 的 pane 溢出量会把整页截图拉成细长条），两
机型 × en / zh-CN 各一张**选 10 km 后**的地图视口图，文件名
`2709-after-<机型>-<语言>-map.png`。

spec 里同时断言：iPhone 15 / Pixel 8 × 10 / 20 / 50 km 下画布内每个可见
聚合点（中心不在缩放控件、署名区矩形里）的 `elementFromPoint` 自命中
（`icon.contains(el)`，没有被互相盖住点不到的点——去掉合并逻辑这条会
变红）；iPhone 15 选 10 km 后 Ellerslie 与 Mount Wellington、Grey Lynn
与 Mount Eden 各并成一个合并点，合计单数等于各成员在列表里的单数之和，
aria-label 在 en 是完整「{N} jobs in …; …」、zh-CN 是完整「…、…共有
{N} 张单」；点开合并点先放大（`data-zoom` 变大）、成员各自成标注、不弹
合并列表。Pixel 8 在 10 km（z11）下两对 suburb 相距 45–48px、贴着 44px
合并阈值，spec 不断言它合并与否，只断自命中并截图。

截图按 e2e 的量法自动产出（run.ts：生产构建 + 真实服务 + playwright，
瓦片拦截回 1×1 PNG，不访问外网），复现命令：
`npm run e2e -- e2e/worker-jobs-map-merge.spec.ts`（截图落在
`test-results/baselines/`，交付时复制进本目录）。

截图怎么拍（before 的复现用，脚本是一次性的、不入库）：dev server +
demo 数据，原生表单 POST 登录 worker、POST /lang 切语言，等
`[data-testid="use-current-location"]` 可见（按钮只在挂载后渲染）再等
500ms 布局稳定，量第一个 `ul > li` 的 `boundingBox().y`，`page.screenshot`
整页。

## 3051-*.png（#3051，#3015 拆 4/4）

开始前放弃退 Variation 后改派验收、SECURED 归零四方一致的场景截图：
`e2e/variation-abandon-refund.spec.ts` 在生产构建 + e2e 数据（本轮
RUN_KEY 生成 requester / finance operator / worker A / worker B 四个
专用号）上拍的视口截图（PNG 是物理像素：视口 × DPR，iPhone 15 为
1179×2556、Pixel 8 为 1082×2402），英文界面，共四张：

- `3051-requester-card-<机型>.png`：发单方详情页「Variation refunds」
  卡，三行 Additional amount NZ$30.00 / Additional Service Fee
  NZ$1.50 / Additional payment fee NZ$1.15 与 Refund total NZ$32.65，
  三行状态都是「Refunded」（`advanceRefunds()` 派发后）；
- `3051-operator-abandon-<机型>.png`：运营 Job 详情页 Events 区块的
  Abandoned 条目，Detail 全文「Less than 24 hours before the time
  window · Variation refund NZ$30.00 · Variation Service Fee refund
  NZ$1.50 · Variation payment fee refund NZ$1.15 · Total refund
  NZ$32.65」，操作人是 worker A。

同一张 e2e 里断言四方同口径：账本三条放弃退款分录（金额、来源账户、
at = abandonedAt）＝ 手算；A2 按原价 12000 验收后 `SECURED:<jobId>`
净额 0；资金流水 Refunded to requester NZ$32.65、Collected NZ$162.35，
与 Refunded + Paid to workers + 平台收入（毛流入扣已退的追加费）平衡。
复现命令：`npm run e2e -- e2e/variation-abandon-refund.spec.ts`（截图
落在 `test-results/<用例目录>/`，交付时复制进本目录）。
