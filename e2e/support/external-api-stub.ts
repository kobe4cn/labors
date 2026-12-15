// 读进程内外部服务桩（scripts/external-api-stub.ts，#1358，#1302 的 E2）
// 的请求记录。桩由 e2e/run.ts 起在 runner 进程里，测试进程是另一个进程：
// 桩地址经 EXTERNAL_API_STUB_URL 传进来，这里读它的控制路由
// GET /__stub/requests。记录只有上游请求的 pathname，按到达顺序——没有
// 查询串（里面有 API key）和请求头，可以进测试输出。
// 整场 e2e 串行、共用一个桩，记录跨用例累积：只断言某个用例前后的增量。

const stubUrl = process.env.EXTERNAL_API_STUB_URL;
if (!stubUrl) {
  throw new Error(
    "e2e 缺少 EXTERNAL_API_STUB_URL：应由 npm run e2e（e2e/run.ts）注入",
  );
}

/** 桩到目前为止收到的上游请求的 pathname。 */
export async function stubRequests(): Promise<string[]> {
  const response = await fetch(`${stubUrl}/__stub/requests`);
  if (response.status !== 200) {
    throw new Error(`外部服务桩的请求记录读取失败：HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (
    !Array.isArray(payload) ||
    !payload.every((item): item is string => typeof item === "string")
  ) {
    throw new Error("外部服务桩的请求记录不是字符串数组");
  }
  return payload;
}
