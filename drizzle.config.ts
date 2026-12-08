import { existsSync } from "node:fs";

import { defineConfig } from "drizzle-kit";

// 本地开发从 .env 读连接串（.env 已被 gitignore）；沙箱由环境变量注入。
if (existsSync(".env")) process.loadEnvFile(".env");

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error("请在 .env 或环境变量里设置 DATABASE_URL");
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./app/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url },
});
