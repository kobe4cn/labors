FROM node:24-alpine AS development-dependencies-env
COPY . /app
WORKDIR /app
RUN npm ci

FROM node:24-alpine AS production-dependencies-env
COPY ./package.json package-lock.json /app/
WORKDIR /app
RUN npm ci --omit=dev

FROM node:24-alpine AS build-env
COPY . /app/
COPY --from=development-dependencies-env /app/node_modules /app/node_modules
WORKDIR /app
# 站点公网来源（生产必填，形如 https://host）。构建时写进 react-router.config.ts
# 的 allowedActionOrigins，运行时 rejectCrossSitePost 也读它，两处必须一致：
#   docker build --build-arg APP_ORIGIN=https://host .
ARG APP_ORIGIN
RUN test -n "$APP_ORIGIN" || (echo "缺少 --build-arg APP_ORIGIN=https://host" >&2; exit 1)
RUN npm run build

FROM node:24-alpine
# 把构建时的同一个 APP_ORIGIN 带进运行环境，保证与 bundle 里的值一致。
ARG APP_ORIGIN
ENV APP_ORIGIN=$APP_ORIGIN
# 容器里任何入口（不只有 npm run start）都按生产环境跑，isProduction()
# 为真，必填项检查生效。只设在运行阶段：前面的阶段跑 npm ci，设了会
# 跳过 devDependencies，构建失败。
ENV NODE_ENV=production
COPY ./package.json package-lock.json /app/
COPY --from=production-dependencies-env /app/node_modules /app/node_modules
COPY --from=build-env /app/build /app/build
# 迁移目录整份复制（含 meta/_journal.json）：一次性迁移任务从 WORKDIR /app
# 跑 build/scheduler/migrate-cli.js，入口按相对路径 drizzle 读迁移（#1750）。
COPY --from=build-env /app/drizzle /app/drizzle
WORKDIR /app
CMD ["npm", "run", "start"]
