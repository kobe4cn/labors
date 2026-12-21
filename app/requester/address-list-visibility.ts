// 地址候选列表底部是否被遮住（#2452，ADR 0011）：手机软键盘弹出后可见
// 区域只剩上半屏，候选下拉会落到键盘下面；调用方传列表底边与可见区域
// 下边界的视口坐标，底部超出可见区就要把街道框滚上去。可见区的下边界由
// 调用方取 visualViewport 底边与内层 main 底边中较小者——TabBar 在 main
// 之外，只看视口会漏掉被 TabBar 遮住的列表。单独成模块是为了纯函数可测
//（坐标全来自 getBoundingClientRect，非数字按不遮处理，不挡正常输入）。
export function listBottomHidden(
  listBottom: number,
  viewportBottom: number,
): boolean {
  return listBottom > viewportBottom;
}
