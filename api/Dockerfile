# Relation 后端镜像（多阶段构建）
FROM node:24-alpine AS build
WORKDIR /app
COPY .npmrc ./
COPY package.json package-lock.json* ./
# 构建阶段只需 typescript 与类型定义，跳过 esbuild 等依赖的二进制下载，避免网络抖动。
RUN npm install --ignore-scripts --no-audit --no-fund --fetch-retries=5
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
# 升级前备份依赖 pg_dump；官方 node 镜像不自带 PostgreSQL 客户端。
RUN apk add --no-cache postgresql-client
COPY .npmrc ./
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund --fetch-retries=5
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
RUN mkdir -p /app/backups
EXPOSE 3000
# 先跑迁移再启动服务
CMD ["sh", "-c", "node dist/migrate.js && node dist/index.js"]
