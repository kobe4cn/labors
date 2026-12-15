// 沙箱浏览器验收用的 S3 兼容桩（#1357）：照片存储在 dev 也必须配齐 4 个
// S3_*，沙箱连不到宿主机的对象存储，就在沙箱里起这个桩，把 db:seed-demo
// 和 npm run dev 的 S3_* 指过来（写法见 .sandcastle/PROJECT.md「浏览器验收」）。
// 对象只存在内存里，桩退出即清空；只监听 127.0.0.1。
//
// 用法：npx tsx scripts/s3-stub-cli.ts [端口，默认 9000]
// 起来后 stdout 打一行「S3 桩已就绪」和桩的 4 个 S3_*（都是桩自己的占位
// 值，不是密钥），收到 SIGINT / SIGTERM 时关掉退出。
import { s3Env, startS3Stub } from "./s3-stub";

const port = Number(process.argv[2] ?? "9000");
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error("端口要是 1–65535 的整数");
  process.exit(1);
}

const stub = await startS3Stub(port);
const env = s3Env(stub);
console.log("S3 桩已就绪");
for (const [name, value] of Object.entries(env)) {
  if (value !== "") console.log(`${name}=${value}`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void stub.close().then(() => process.exit(0));
  });
}
