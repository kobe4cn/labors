// 启动判定用的环境变量（#1397 验收）：process.env 加上 .env 文件里的键。
// 各服务模块在变量缺省时会 process.loadEnvFile(".env")（生产也一样，见
// marketplace.server.ts 等），所以只看 process.env 判定，写在 .env 里的
// 开关就能绕过启动判定、在之后被模块读到。这里按同样的语义合并：已在
// process.env 里的键优先（loadEnvFile 不覆盖已有键），.env 只补缺的键。
// 只读、不写 process.env，不缓存。
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export function startupEnv(
  env: Record<string, string | undefined> = process.env,
  dotenvPath = ".env",
): Record<string, string | undefined> {
  if (!existsSync(dotenvPath)) return env;
  return { ...parseEnv(readFileSync(dotenvPath, "utf8")), ...env };
}
