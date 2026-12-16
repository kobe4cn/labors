// 签到 / 完工表单提交前的定位采集（#1403，从路由组件里抽出来以便单元
// 测试）：给 getCurrentPosition 传 timeout 并另起一个同长的兜底定时器。
// 浏览器的 timeout 在权限框还开着时不开始计时，权限框一直没人理时只有
// 兜底定时器能把页面从「采集中」放出来。超时、失败或浏览器不支持都按
// 「未提供定位」回调一次（#40 人工确认）；settled 标志保证 done 只调
// 一次——超时之后再到的 success / error 回调一律忽略，否则晚到的坐标
// 会写进已经提交过的表单、resubmitRef 也会被再次置位。只在浏览器里
// 调用（本模块顶层不访问 navigator / window），SSR 路径不要 import 后
// 在服务端执行。
export function requestLocation(
  geo: Pick<Geolocation, "getCurrentPosition"> | undefined,
  done: (position?: GeolocationPosition) => void,
  timeoutMs = 10_000,
): void {
  if (geo === undefined) {
    done(undefined);
    return;
  }
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = (position?: GeolocationPosition) => {
    if (settled) {
      return;
    }
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    done(position);
  };
  timer = setTimeout(() => settle(undefined), timeoutMs);
  geo.getCurrentPosition(settle, () => settle(undefined), {
    timeout: timeoutMs,
  });
}
