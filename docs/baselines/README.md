# 基线截图

改版前留档用的整页截图，按「票号-阶段-机型-语言」命名。截图是临时产物，
只为对比布局用：后续子票改完可以直接删掉整个目录（不进长期维护）。

## 2621-before-*.png（#2621 拆 1/4，#2626）

抢单列表「位置行」改版前的基线：改版前说明句整行显示、按钮整行显示，
两张卡叠在一起时列表顶部离页面顶部很远。改版（#2626）后收成一行。
2026-12-23 摄于 commit `95e3cbbe`（改动前干净树），demo 数据、水合完成后：

- 机型：iPhone 15（393×852，DPR 3）与 Pixel 8（412×915，DPR 2.625）；
- 语言：en 与 zh-CN（zh 说明句一行放得下、en 折两行，所以首卡 y 不同）；
- 量法：水合完成后（「使用当前位置」按钮可见）列表第一张卡的顶端 y——
  iPhone 15 / Pixel 8 都是 en 348px、zh-CN 328px；说明句顶端 128px。
  数值与分析发在 [#2621 的留言](https://github.com/kobe4cn/labors/issues/2621#issuecomment-7975027101)。

截图怎么拍（复现用，脚本是一次性的、不入库）：dev server + demo 数据，
原生表单 POST 登录 worker、POST /lang 切语言，等
`[data-testid="use-current-location"]` 可见（按钮只在挂载后渲染）再等
500ms 布局稳定，量第一个 `ul > li` 的 `boundingBox().y`，`page.screenshot`
整页。
