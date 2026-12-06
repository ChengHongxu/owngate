# OwnGate

OwnGate 是自托管的**个人数字资产管理平台**。你在自己的服务器上集中管理各平台连接与多账号凭据，再通过统一的 **MCP、CLI 或 HTTP API** 向 AI Agent 与自动化脚本开放受控能力，既让 AI 高效调用个人资产，又能按连接、能力与字段敏感度精细保护数据与写操作。

## 核心设计

- **零内置全插件化**：OwnGate 本体不内置任何平台。全新实例从零平台起步，全部平台能力以标准 `.ogp` 插件形式从签名插件目录或本地上传按需安装，也可直接导入 OpenAPI 3.0 文档生成声明式只读 HTTP 插件。
- **连接即统一上游入口**：以「连接 = 平台 + 账号（支持多账号）」为核心，无平台专属菜单或分支逻辑。账号凭据、远程登录、能力发现、客户端授权与任务追踪全部使用统一机制。
- **能力级 RSS / Atom 订阅**：任意平台声明了 `subscribable`（`feed-item/v1`）的只读能力均可自由订阅，支持跨平台聚合与同一连接多能力并存（互不覆盖），生成带独立凭证的 RSS / Atom 订阅链接。
- **统一网关接口**：16 个语义正交的 MCP 工具、`owngate run` / `task` / `subscription` 统一 CLI 以及标准 REST API 共用同一认证、权限校验、输出过滤、缓存、持久化任务与审计流水线。
- **纵深安全底座**：
  - **加密存储**：SQLite + Vault 逐记录信封加密（AES-256-GCM + 记录/字段级 AAD）；
  - **强身份认证**：Argon2 密码哈希、Passkey / TOTP 双因素认证与敏感操作 Step-Up 二次验证；
  - **独立隔离执行**：`code` 插件运行在无公网、无数据库、无主密钥的独立 `runtime-http` 容器（`bubblewrap` + `prlimit`），浏览器插件通过 L1/L2 只读 Broker 隔离运行并经 `egress-proxy` 出网；
  - **双层 Ed25519 信任与防 SSRF**：目录签名与发布者签名独立双层验签，全路径 DNS 固定防 SSRF 与 DNS 重绑定，不可篡改的哈希链安全审计日志。

## 当前范围

项目处于积极演进阶段，面向单人自用与可信内网部署，尚不提供多租户隔离或公网托管承诺。

- 仓库 `connectors/` 目录提供官方示例平台插件源码（如 New API、Bilibili、知乎、小红书、X、ChatGPT），可通过脚本一键打包为签名 `.ogp` 目录供实例安装，但不内置于主服务镜像。
- 支持写入的 HTTP 与代码插件通过安装计划授权。非只读能力默认关闭，写入请求受策略和幂等保护。
- 服务器可通过独立部署的 `owngated` 接入。部署、配对和可用能力见 [owngated 指南](cmd/owngated/README.md)。
- 外部平台接口与风控可能随时变化，自动化测试夹具不代表所有真实账号环境均已通过验收，详情见[产品范围与实现边界](docs/explanation/product-scope.md)。

## 快速开始

需要 Linux amd64、Docker Engine 24+、Docker Compose 2.24+，以及正式使用时提供 HTTPS 的反向代理。

```sh
curl -fsSL https://raw.githubusercontent.com/ChengHongxu/owngate/main/deploy/install.sh | bash
```

1. **部署启动**：使用上方交互式脚本（详见[发布包部署指南](deploy/release-README.md#交互式安装推荐)），或按[源码部署指南](deploy/README.md)自行构建四个服务镜像（`server`、`browser`、`http-runtime`、`egress`）。
2. **安装首个平台插件并创建连接**：按[首次使用指南](docs/guides/first-query.md)初始化管理员、在「插件市场」安装平台插件（或导入 OpenAPI 3.0）、创建连接并验证能力。
3. **接入客户端或配置订阅**：创建最小权限客户端令牌，按[客户端接入指南](docs/guides/connect-clients.md)接入 MCP / CLI / HTTP API，或按[能力调用与 RSS 订阅指南](docs/guides/domain-resources.md)创建跨平台聚合订阅。

## 文档导航

完整目录按 Diataxis 四象限组织，见 [docs/README.md](docs/README.md)。

| 目标 | 推荐文档 |
|---|---|
| 浏览完整文档索引 | [文档导航（Diataxis）](docs/README.md) |
| 安装部署与离线维护 | [发布包部署](deploy/release-README.md) · [源码部署](deploy/README.md) · [离线维护与恢复](docs/guides/maintenance.md) |
| 接入 MCP / CLI / HTTP API | [客户端接入](docs/guides/connect-clients.md) · [客户端接口参考](docs/reference/client-interfaces.md) |
| 安装、开发与发布平台插件 | [插件安装与开发手册（唯一入口）](docs/guides/plugins.md) · [插件契约 v1](docs/reference/plugin-contract.md) |
| 理解安全架构与产品范围 | [架构与信任边界](docs/explanation/architecture.md) · [产品范围与实现边界](docs/explanation/product-scope.md) |
| 参与代码开发与测试 | [贡献指南](CONTRIBUTING.md) · [测试指南](docs/guides/testing.md) |

## 本地开发

需要 Node.js 24+ 与 pnpm 11（准确版本以 [package.json](package.json) 为准）：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm typecheck:tests
pnpm test
```

启动本地开发服务前请按[贡献指南](CONTRIBUTING.md)配置持久主密钥与数据路径；运行浏览器连接插件还需同时启动 `apps/browser` 与 `services/egress-proxy`。
