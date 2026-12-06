# 架构与信任边界

OwnGate 是自托管的个人数字资产管理平台，将多平台账户凭据集中隔离在自有服务中，再以独立的受限客户端身份通过 **MCP、CLI 和 HTTP API** 对外提供授权能力。上游凭据与客户端令牌完全分离：前者仅在服务端或受控代理边界内使用，后者仅决定客户端能访问哪些连接、能力与字段范围。

## 调用路径

Web 管理后台使用管理员会话（写操作要求 Step-Up 二次认证）；HTTP API、MCP（16 个正交工具）与 CLI（`owngate run` / `query` / `task` / `subscription` / `action`）统一使用客户端 Bearer 令牌。CLI 调用 REST API，`owngate mcp` 将远端 `/mcp` 端点桥接为本地 stdio。所有数据与写操作调用经由 `@owngate/core`、`PolicyService`、`ActionService` 与 `RuntimeDriverRegistry` 统一执行认证、连接/能力/字段授权、输入校验、4 级 Policy Engine 裁决（Tier 0 自动放行 / Tier 1 配额放行与超额升级 / Tier 2 审批门禁与 MCP Hold-and-Wait / Tier 3 硬拒绝前置剪枝）、调度执行、字段脱敏与统一 Output DLP Guard 扫描及哈希链审计。

- **结果信封**：严格区分 `success`、`partial` 与 `error`，保留来源、字段可见状态（`ok`/`unknown`/`redacted`）、单位、数据时间与查询时间。未知值绝不用零替代，部分失败绝不改报完整成功。
- **读取时再鉴权**：缓存命中与持久化任务结果在每次读取时均按当前客户端权限重新投影，撤销令牌或收回字段范围立即生效。
- **契约驱动界面**：平台配置、认证方式（`auth` / `authFlow` 如 `device_pairing`）、在线态（`presenceMode` / `ConnectionPresence`）、能力输入输出、展示布局（`presentation`）、MCP Tool Pinning 审阅与可订阅标记（`subscribable`）均由连接器契约声明。前端与分发层按声明渲染，不按平台 ID 写分支。详细契约见[插件契约 v1](../reference/plugin-contract.md)。

## 进程与容器边界

OwnGate 在生产环境中以多隔离容器/进程协同运行，宿主本体保持**零内置平台**：

| 组件 | 职责 | 安全边界 |
|---|---|---|
| `apps/server` | Fastify 管理后台、REST、MCP、4 级 Policy Engine、BatchProposal、DLP Guard、客户端授权、HTTP Broker、MCP Host、Agent Tunnel 网关与哈希链审计 | 唯一持有 SQLite、Vault 主密钥与解密凭据的控制面；镜像不含 `bwrap` 与内置平台源码，**绝不在进程内直接 `spawn` 第三方 Stdio MCP** |
| `apps/web` | React 管理后台静态资源（由 `server` 托管） | 管理员 Cookie 会话 + Step-Up 二次验证；按契约通用渲染策略规则、批量审批、MCP Tool Pinning、设备配对二维码与实时在线态 |
| `packages/runtime-http` | 声明式 HTTP 执行与 `code` 插件隔离执行容器（`bwrap` + `prlimit`） | 仅挂内部网络，**无外网、无数据库、无主密钥、无凭据**；经 `HTTP_RUNTIME_SECRET` HMAC 签名 RPC 通信，通过 `server` 一次性 Broker 句柄访问白名单端点 |
| `packages/runtime-mcp` | 第三方 MCP Server 托管客户端（模式 A 远程 Streamable HTTP/SSE + 模式 B 隔离 Stdio 工作器沙箱） | 远程 HTTP 经 `@owngate/network-policy` DNS 固定防 SSRF；Stdio 工作器经 `MCP_RUNTIME_SECRET` HMAC 签名 RPC 运行在隔离进程/容器中，清空服务端敏感环境变量，绝不接触 SQLite / Vault / 主密钥 |
| `apps/browser` | 受管 Chromium 会话、远程登录与 L1/L2 纯只读 Plugin Browser Broker | 每连接独立持久 profile；插件代码运行在无网 `bwrap` 沙箱，永不接触 `Page`/`BrowserContext`/Cookie；生产仅经 `egress-proxy` 出网 |
| `services/egress-proxy` | 浏览器出网域名、目标地址与租约代理 | 校验连接代理凭证与域名白名单，分别核查 A/AAAA 记录，拒绝私网/保留地址及 DNS 重绑定 |
| `cmd/owngated` | 极简纯 Go 零依赖服务器反向隧道守护进程（独立部署于目标主机） | 零入站端口；Ed25519 双向鉴权反向 WebSocket 隧道；物理无裸 Shell、`docker.ps` 剥离全部 `Env`、本地配置维护独立能力与容器/unit 双白名单，吊销即刻断链 |
| `apps/cli` | 客户端命令、stdio MCP 桥接、离线维护 | 离线维护命令要求停止 `server` 并获取数据库租约 |

- **凭据与网络隔离**：HTTP Broker、远程 HTTP MCP 与领域运行时共用 `@owngate/network-policy`，默认拒绝私网/回环/保留地址并固定已核验 DNS 解析结果；仅在管理员显式设置 `HTTP_PRIVATE_ORIGINS`（精确 Origin 列表）时放行自托管内网 HTTP/MCP 上游。服务端 Vault 仅向目标上游注入凭据，禁止透传下游客户端 Token。浏览器代理始终不继承内网例外。
- **非可信外部内容与 Output DLP Guard**：来自外部平台、托管第三方 MCP 与服务器日志的文本始终视作非可信数据（保留 `owngate/untrusted: true`），并经统一 Output DLP Guard 递归扫描凭据与敏感 PII，命中即按客户端 `visibility` 自动替换为 `[REDACTED:secret]` / `[REDACTED:pii]` 并写入 `dlp.redacted` 审计告警。

## 持久数据与加密

SQLite 统一存储已安装插件归档与安装许可、连接配置、客户端授权、统一任务与领域操作、能力级订阅快照和哈希链审计记录。

- 凭据、任务载荷、会话历史与同步内容均采用 Vault **逐记录信封加密**（AES-256-GCM + 记录/字段上下文 AAD）；主密钥与数据库必须分开保管。
- 浏览器 profile 保存平台 Cookie，属于独立敏感数据，维护与备份须与数据库及主密钥配套管理。
- 持久操作与任务使用数据库租约、心跳和原子事务。

## 状态证据与验证

能力状态归属于具体连接的具体能力，修改配置或认证状态后自动要求重新验证。并发观察使用版本与序列围栏，防止迟到响应覆盖最新状态。管理员试调可查看有界诊断轨迹，但轨迹绝不进入共享缓存或返回给普通客户端。

## 源码分布

- `packages/core`：统一调用流水线、4 级 Policy Engine、能力/任务/信封/`RuntimeDriver`/`AuthFlow`/`ConnectionPresence` 类型与权限求值；
- `packages/db`：SQLite 架构、迁移与租约事务；
- `packages/vault`：逐记录信封加密、统一 Output DLP Guard（凭据与 PII 自动脱敏）及密钥轮换/重置；
- `packages/network-policy`：公私网地址分类与 DNS 固定校验；
- `packages/connector-runtime`：插件清单、`.ogp` 归档与双层签名校验、OpenAPI 3.0 编译、沙箱执行器与内核领域契约；
- `packages/plugin-sdk`：零依赖第三方插件开发 SDK（`definePlugin` / `defineBrowserPlugin`）；
- `packages/runtime-http` / `packages/runtime-mcp` / `packages/browser-runtime` / `apps/browser` / `services/egress-proxy`：独立执行与网络隔离运行时；
- `cmd/owngated`：极简纯 Go 零依赖服务器反向隧道守护进程（独立 Go 模块与 `deploy/` 加固部署模板）；
- `connectors/`：官方示例平台插件源码（供打包为签名 `.ogp` 目录，不内置于主服务）。

当前实现范围见[产品范围](product-scope.md)，插件协议见[插件契约](../reference/plugin-contract.md)，守护进程部署见 [owngated 指南](../../cmd/owngated/README.md)。
