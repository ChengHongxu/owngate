FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap util-linux ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

RUN corepack enable && pnpm install --frozen-lockfile --offline || pnpm install --frozen-lockfile
RUN pnpm --filter @owngate/core build && pnpm --filter @owngate/network-policy build && pnpm --filter @owngate/runtime-mcp build

USER nobody
ENV NODE_ENV=production
ENV MCP_RUNTIME_HOST=0.0.0.0
ENV MCP_RUNTIME_PORT=5100
EXPOSE 5100

CMD ["node", "packages/runtime-mcp/dist/main.js"]
