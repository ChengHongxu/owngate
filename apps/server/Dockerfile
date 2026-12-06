# syntax=docker/dockerfile:1
# owngate-server 多阶段构建
# runner 阶段保持精简，只含编译产物与生产依赖（含 better-sqlite3 原生模块）

# ─── dependencies ───────────────────────────────────────────────────────────
FROM node:24-slim AS dependencies

# 启用 corepack 并准备 pnpm（与 root package.json 的 packageManager 字段一致）
ENV PNPM_HOME=/usr/local/share/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@11.15.1 --activate

# better-sqlite3 / argon2 编译需要 native 构建工具
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 make g++ libsqlite3-dev \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /repo

# 先复制 workspace 描述文件，最大化层缓存
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY patches ./patches
COPY apps/server/package.json apps/server/tsconfig.json ./apps/server/
COPY apps/browser/package.json apps/browser/tsconfig.json ./apps/browser/
COPY apps/cli/package.json apps/cli/tsconfig.json ./apps/cli/
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/network-policy/package.json ./packages/network-policy/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY packages/vault/package.json packages/vault/tsconfig.json ./packages/vault/
COPY packages/schema-meta/package.json packages/schema-meta/tsconfig.json ./packages/schema-meta/
COPY packages/plugin-sdk/package.json packages/plugin-sdk/tsconfig.json ./packages/plugin-sdk/
COPY packages/connector-runtime/package.json packages/connector-runtime/tsconfig.json ./packages/connector-runtime/
COPY packages/browser-runtime/package.json packages/browser-runtime/tsconfig.json ./packages/browser-runtime/
COPY packages/runtime-http/package.json packages/runtime-http/tsconfig.json ./packages/runtime-http/
COPY packages/runtime-mcp/package.json packages/runtime-mcp/tsconfig.json ./packages/runtime-mcp/
COPY apps/web/package.json ./apps/web/
COPY services/egress-proxy/package.json ./services/egress-proxy/

RUN --mount=type=cache,id=owngate-pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --fetch-timeout=120000 --fetch-retries=5 --network-concurrency=8

# ─── builder ────────────────────────────────────────────────────────────────
FROM dependencies AS builder

# 复制全部源码并构建所有包
COPY . .
RUN pnpm -r build

# 保留 pnpm 的虚拟存储与各工作区 node_modules 链接，只安装生产依赖。
# 不能只复制根 node_modules：直接依赖的入口位于各包自己的 node_modules。
RUN --mount=type=cache,id=owngate-pnpm-store,target=/root/.local/share/pnpm/store \
    CI=true pnpm install --frozen-lockfile --prod --offline

# ─── runner ────────────────────────────────────────────────────────────────
FROM node:24-slim AS runner

# SQLite 原生模块已在 builder 编译；代码插件在独立 http-runtime 容器内隔离执行。
RUN apt-get update \
 && apt-get install -y --no-install-recommends libsqlite3-0 ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown 1000:1000 /data

WORKDIR /app

# 复制生产依赖与编译产物
COPY --from=builder /repo/node_modules ./node_modules
COPY --from=builder /repo/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder /repo/apps/server/dist ./apps/server/dist
COPY --from=builder /repo/apps/server/package.json ./apps/server/package.json
COPY --from=builder /repo/apps/cli/node_modules ./apps/cli/node_modules
COPY --from=builder /repo/apps/cli/dist ./apps/cli/dist
COPY --from=builder /repo/apps/cli/package.json ./apps/cli/package.json
COPY --from=builder /repo/packages/core/node_modules ./packages/core/node_modules
COPY --from=builder /repo/packages/core/dist ./packages/core/dist
COPY --from=builder /repo/packages/core/package.json ./packages/core/package.json
COPY --from=builder /repo/packages/network-policy ./packages/network-policy
COPY --from=builder /repo/packages/db/node_modules ./packages/db/node_modules
COPY --from=builder /repo/packages/db/dist ./packages/db/dist
COPY --from=builder /repo/packages/db/package.json ./packages/db/package.json
COPY --from=builder /repo/packages/vault/node_modules ./packages/vault/node_modules
COPY --from=builder /repo/packages/vault/dist ./packages/vault/dist
COPY --from=builder /repo/packages/vault/package.json ./packages/vault/package.json
COPY --from=builder /repo/packages/schema-meta/node_modules ./packages/schema-meta/node_modules
COPY --from=builder /repo/packages/schema-meta/dist ./packages/schema-meta/dist
COPY --from=builder /repo/packages/schema-meta/package.json ./packages/schema-meta/package.json
COPY --from=builder /repo/packages/plugin-sdk/dist ./packages/plugin-sdk/dist
COPY --from=builder /repo/packages/plugin-sdk/package.json ./packages/plugin-sdk/package.json
COPY --from=builder /repo/packages/connector-runtime/node_modules ./packages/connector-runtime/node_modules
COPY --from=builder /repo/packages/connector-runtime/dist ./packages/connector-runtime/dist
COPY --from=builder /repo/packages/connector-runtime/package.json ./packages/connector-runtime/package.json
COPY --from=builder /repo/packages/runtime-http/node_modules ./packages/runtime-http/node_modules
COPY --from=builder /repo/packages/runtime-http/dist ./packages/runtime-http/dist
COPY --from=builder /repo/packages/runtime-http/package.json ./packages/runtime-http/package.json
COPY --from=builder /repo/packages/runtime-mcp/node_modules ./packages/runtime-mcp/node_modules
COPY --from=builder /repo/packages/runtime-mcp/dist ./packages/runtime-mcp/dist
COPY --from=builder /repo/packages/runtime-mcp/package.json ./packages/runtime-mcp/package.json
# 后台前端产物（WEB_ROOT），路径与 compose 中一致
COPY --from=builder /repo/apps/web/dist ./apps/web/dist

ENV NODE_ENV=production \
    DB_PATH=/data/owngate.db \
    WEB_ROOT=/app/apps/web/dist

USER 1000:1000
EXPOSE 3000
CMD ["node", "apps/server/dist/main.js"]
