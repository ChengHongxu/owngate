# 客户端接口参考

客户端令牌使用 `Authorization: Bearer <token>`，仅用于经授权的资产读取与受控能力调用，不授予管理员后台权限。上手配置见[客户端接入指南](../guides/connect-clients.md)。

---

## 一、CLI

本仓库构建后的入口为 `node apps/cli/dist/bin.js`（下文简写为 `owngate`），完整参数以 `--help` 为准。

### 1.1 命令总览

| 命令 | 用途 |
|---|---|
| `login --server <url>` | 保存服务器地址与客户端令牌（支持交互隐式输入或 `--token-stdin`） |
| `status` | 检查本机配置与服务可达性 |
| `conn ls` / `conn use <selector>` | 列出获准连接；设置默认连接（`--clear` 清除） |
| `cap ls [selector]` / `cap show <selector> <capability>` | 发现连接获准的能力及其完整输入输出 Schema、订阅与执行契约 |
| `run [selector] <capability>` | **主调用命令**：统一调用同步读、异步任务与持久上下文能力 |
| `query [selector] <capability>` | 只读查询，支持 `--all` 或 `--tag <tag>` 跨连接批量查询 |
| `task ls` / `task get <id>` / `task events <id>` | 列出任务（合并普通任务与持久操作）、读取状态/结果或事件流 |
| `task cancel <id>` / `task reconcile <id>` / `task retry <id>` | 取消本地任务、核对未知结果或按原参数重试只读持久任务 |
| `subscription create <conn[:cap]>` / `subscription combine [sources...]` | 创建单来源或跨连接/同连接多能力聚合 RSS 订阅 |
| `subscription ls\|read\|edit\|pause\|resume\|delete\|feed\|revoke-feed` | 管理已有订阅与独立 Feed 凭证 |
| `resource ls\|read\|events` | 读取持久执行上下文与业务事件流 |
| `action propose` / `exec <id>` / `pause` | 提交人工审批提案；执行已批准提案（需全局写入未暂停）；紧急暂停全部写操作 |
| `action batch-propose` / `batch-get <id>` / `batch-exec <id>` | 提交批量计划提案（混入任意 Tier 3 项即整批前置拒绝）；查询或按序执行已批准批量提案 |
| `mcp` | 将当前已登录服务端桥接为本地 stdio MCP 服务 |
| `config` / `vault` / `admin` | 客户端本地配置管理；服务端离线维护命令（见[离线维护](../guides/maintenance.md)） |

- **连接选择器**：支持连接名称、完整 ID、唯一连接器标识或至少 4 字符的唯一 ID 前缀；有歧义时列出候选，不自动猜测。省略连接时使用默认连接或唯一获准连接。
- **配置文件**：默认位于 `~/.owngate/config.json`（可通过 `OWNGATE_CONFIG_DIR` 覆盖），请求超时可通过 `OWNGATE_TIMEOUT_MS` 配置。

### 1.2 `run` 与 `query` 常用选项

| 选项 | 适用命令 | 语义 |
|---|---|---|
| `--input '<json>'` | `run`、`query` | 传入能力 Schema 允许的任意 JSON 值（保留显式 `null`/`false`/`0`/数组，仅省略时默认为 `{}`） |
| `-p, --param k=v` | `run`、`query` | 可重复覆盖对象输入字段，数字/布尔按 JSON 解析（拒绝非有限数字） |
| `--async` | `run`、`query` | 提交任务后立即返回票据，不阻塞等待 |
| `--wait [duration]` | `run`、`query`、`task get` | 等待异步/持久任务的最长时长（默认 `30s`，如 `500ms`、`2m`）；到期不重新提交 |
| `--no-cache` | `run`、`query` | 跳过 OwnGate 查询缓存（不绕过上游缓存或风控） |
| `--resource-id <id>` | `run` | 续用已有持久执行上下文（如同步数据源上下文） |
| `--request-key <key>` | `run` | 持久写操作必填的稳定幂等键；结果未知时严禁换键重发 |
| `--all` / `--tag <tag>` | `query` | 跨全部或指定标签的个人连接并发查询（组织连接需显式指定） |
| `-j, --json` / `-v, --verbose` | 多数命令 | 输出完整 JSON（非终端默认）；在 stderr 打印技术诊断 |

### 1.3 退出码

`ok=0`、`error=1`、CLI 用法错误/`INVALID_PARAMS=2`、`partial=3`、`pending=4`、`needs_approval=5`、`needs_reauth=6`、`forbidden=7`、`unsupported=8`、`unknown_outcome=9`。

---

## 二、HTTP API

### 2.1 客户端数据与任务接口（Bearer 令牌）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/connections` | 返回获准连接列表（含 `connector_title` 与连接状态，不含秘密或配置） |
| `GET /api/connections/:id/capabilities` | 返回该连接获准的能力清单（含 `subscribable`、`execution` 与完整 Schema） |
| `POST /api/invoke` | `{ connection_id, capability_id, input?, no_cache?, request_key?, resource_id? }`；同步读直返结果信封，持久能力或协商 `Prefer: respond-async`（且能力声明 `long_running`）返回 HTTP 202 票据 `{ task_id, status: "pending", resource_id? }` |
| `POST /api/query` | 跨连接聚合只读查询，支持 `connection_ids` 或个人连接 `all`/`tag`，`wait_ms`（0–30000，默认 5000） |
| `POST /api/tasks` | 提交异步任务，返回 HTTP 202 票据 `{ task_id, status: "pending", resource_id? }` |
| `GET /api/tasks?limit=50&before=<cursor>` | 统一分页返回当前客户端的普通任务与持久操作 `{ tasks, next_cursor }` |
| `GET /api/tasks/:id` | 统一返回普通任务或持久操作的 `TaskView`（无 `op_` 前缀区分） |
| `GET /api/tasks/:id/events?after=<id>` | 按数字游标读取任务过程记录 |
| `POST /api/tasks/:id/cancel` | 请求取消任务（本地取消不保证上游已中止） |
| `POST /api/domains` | 领域命令端点（订阅管理、上下文 `list`/`read`/`events`、操作 `reconcile`/`retry`/`resolve`） |
| `POST /api/proposals` / `PATCH /api/proposals/:id` / `POST /api/proposals/:id/execute` / `POST /api/actions/pause` | 提交、编辑或执行已批准的写操作提案（需管理员已 Step-Up 解除全局写入暂停），以及触发全局急停；命中 Tier 3 策略规则在提交入口直接拒绝且不创建提案 |
| `POST /api/batch-proposals` / `GET /api/batch-proposals/:id` / `POST /api/batch-proposals/:id/execute` | 提交、查询与按序执行批量计划提案（`BatchProposal`，绑定整批 `binding_digest`，含部分失败标注 `partial` 与防重放） |
| `POST /api/agent-tunnel/pair` / `GET /ws/agent-tunnel` | 远程代理设备（如 `owngated`）消费一次性配对码绑定 Ed25519 公钥，并建立反向 WebSocket 隧道 |
| `GET /api/resources/:id/events` | 持久业务事件 SSE 流，支持 `Last-Event-ID` 断点续读 |
| `GET /feeds/:token/rss` / `GET /feeds/:token/atom` | 读取指定订阅的 RSS 2.0 / Atom 1.0 输出（独立 Feed 凭证，无需客户端 Bearer 令牌，不触发上游采集） |

### 2.2 管理员接口（管理员 Cookie 会话，写操作需 Step-Up）

- **概览与连接**：`GET /admin/overview`（返回连接状态、合并后的最新 5 条全量任务、真实计数 `{ connections, plugins, clients, subscriptions }`、待审提案数与告警）、`GET /admin/connections`（含 `connector_title` 与 `last_probed_at`）、`DELETE /admin/connections/:id`（强制 Step-Up 并清理磁盘 profile 与资源引用）。
- **统一任务**：`GET /admin/tasks`（不带 `client_id` 时合并返回全量普通任务与持久操作；指定 `client_id` 时按该客户端授权范围查看与代管）、`GET /admin/tasks/:id`、`GET /admin/tasks/:id/events`、`POST /admin/tasks/:id/cancel`。
- **订阅管理**：`GET /admin/subscriptions`、`POST /admin/subscriptions/command`、`GET /admin/subscription-grants`、`PUT /admin/subscription-grants`（`rights: ["read", "manage", "feed"]`）、`POST /admin/subscriptions/:id/delegation`、`POST /admin/clients/:id/revoke`（支持 `{ stop_subscription_sync?: boolean }`）。
- **插件管理与连接迁移**：`GET /admin/plugin-catalog`、`POST /admin/plugin-catalog/refresh`、`GET /admin/plugins`、`GET /admin/plugins/:id/releases`、`POST /admin/plugin-plans`（支持 `.ogp`、YAML/JSON 与 OpenAPI 3.0）、`POST /admin/plugin-plans/:id/apply`、`POST /admin/connection-migration-plans`、`POST /admin/connection-migration-plans/:id/apply`（详情见[插件契约 v1](plugin-contract.md#9-管理-api-与生命周期契约)）。
- **写操作审批、批量计划与全局安全开关**：`GET /admin/actions/status`（返回 `{ paused, production_execution_enabled }`）、`POST /admin/actions/resume`（强制 Step-Up 解除全局写入暂停）、`POST /admin/actions/pause`（立即全局急停，覆盖 Tier 1/2 与批量提案）、`GET /admin/proposals`、`POST /admin/proposals/:id/approve`（Step-Up 审批）、`POST /admin/proposals/:id/reject`、`POST /admin/proposals/:id/execute`、`GET /admin/batch-proposals`、`POST /admin/batch-proposals/:id/approve`（Step-Up 绑定 `binding_digest` 一次批准整批）、`POST /admin/batch-proposals/:id/reject`、`POST /admin/batch-proposals/:id/execute`。
- **4 级 Policy Engine 与 Output DLP Guard 管理**：`GET /admin/policy/rules`、`POST /admin/policy/rules`（Step-Up）、`DELETE /admin/policy/rules/:id`（Step-Up）、`POST /admin/policy/evaluate`（策略试算）、`GET /admin/dlp/rules`、`POST /admin/dlp/rules`（Step-Up 添加连接级自定义脱敏正则）、`DELETE /admin/dlp/rules/:id`（Step-Up）。
- **第三方 MCP Tool Pinning（契约驱动，`transport: 'mcp'`）**：`GET /admin/connections/:id/mcp/tools`、`POST /admin/connections/:id/mcp/discover`（发现上游工具并自动检测/冻结漂移项）、`POST /admin/connections/:id/mcp/pin`（Step-Up 审定定级并生成密码学 `McpToolPinSnapshot`）。
- **设备配对与反向隧道在线态（契约驱动，`authFlow.kind === 'device_pairing'`）**：`POST /admin/connections/:id/pairing`（Step-Up 签发短效一次性配对码与 `owngate-pair://v1` 二维码，TTL ≤ 180s）、`GET /admin/connections/:id/devices`（列出已配对设备与实时 `ConnectionPresence`）、`POST /admin/connections/:id/devices/:deviceId/revoke`（Step-Up 吊销设备并立即踢出活跃隧道）。
- **审计筛选**：`GET /admin/audit` 支持按 `action`、`client_id`、`connection_id` 筛选。

> 说明：管理员及拥有订阅 `manage` 权限且具备各来源连接 `gateway.subscribe` 与对应同步能力权限的客户端，均可通过 `update_subscription` 提交完整保留列表 `patch.sources` 替换已有订阅的来源；普通连接器不允许客户端覆盖管理员连接配置，受管能力仅接受经校验的输入参数。

---

## 三、MCP（16 个正交工具）

远程端点为 `/mcp`（Streamable HTTP，客户端 Bearer 令牌认证；本地 stdio 客户端通过 `owngate mcp` 桥接）。资源 `owngate://connections` 与 `owngate://capabilities` 暴露当前获准目录。

服务端按当前启用的子系统提供以下 **16 个语义正交的通用工具**（不再使用旧版多合一巨型工具），同时支持在后台「客户端与 MCP → MCP 常用工具」为客户端置顶常用只读查询工具：

### 3.1 发现（3 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `list_connections` | `{}` | 列出当前令牌获准的连接（含平台名称与状态，不含凭据） |
| `list_capabilities` | `{ connection_id }` | 列出指定连接的获准能力及完整 Schema、`subscribable` 与执行契约 |
| `describe_capability` | `{ connection_id, capability_id }` | 查看单个能力的完整契约、副作用与缓存策略（不触发上游调用） |

### 3.2 执行（2 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `invoke_capability` | `{ connection_id, capability_id, input?, no_cache?, async?, request_key?, resource_id?, wait_for_approval?, wait_timeout_ms? }` | 统一调用单个能力：Tier 0 同步读直返结果信封（经 Output DLP Guard 脱敏）；Tier 1 配额内自动写；Tier 2 支持 `wait_for_approval` 长等待（Hold-and-Wait，默认 60s 上限 90s，批准直返结果、拒绝返 `APPROVAL_REJECTED`、超时降级 `{ status: 'needs_approval', proposal_id, expires_at }`）；Tier 3 直接硬拒 `POLICY_DENIED`；`async: true` 或持久能力返回票据 `{ task_id, status, resource_id? }` |
| `query_many` | `{ capability_id, connection_ids?, input?, wait_ms?, tag?, no_cache? }` | 跨多个获准连接分别查询同一能力，逐源保留结果与错误 |

### 3.3 任务（4 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `task_list` | `{ limit?, before? }` | 分页列出当前客户端的普通任务与持久操作 |
| `task_get` | `{ task_id, include_events?, after? }` | 统一读取任意任务的状态、结果信封及可选事件流 |
| `task_cancel` | `{ task_id }` | 请求取消任务 |
| `task_reconcile` | `{ task_id, action: 'reconcile' \| 'retry' \| 'resolve', decision?, reason? }` | 核对不确定远端结果、重试只读持久任务或记录人工决议（`completed`/`abandoned`） |

### 3.4 有状态上下文（1 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `context_manage` | `{ action: 'list' \| 'read' \| 'events', ... }` | 列出、读取持久执行上下文状态并按游标读业务事件流 |

### 3.5 订阅（4 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `subscription_list` | `{ connection_id? }` | 列出获准读取的订阅（仅拥有连接权限不自动获得订阅读取权） |
| `subscription_read` | `{ subscription_id }` | 读取单个订阅元数据与当前聚合条目快照 |
| `subscription_create` | `{ label?, description?, sources: Array<{ connection_id, capability_id, config? }>, interval_ms?, contains?, author? }` | 基于一个或多个可订阅连接能力创建聚合 RSS/Atom 订阅 |
| `subscription_manage` | `{ subscription_id, action: 'update' \| 'delete' \| 'enable' \| 'feed_token' \| 'revoke_feed', patch?, enabled?, label?, token_id? }` | 更新配置或替换 `patch.sources`、启停、删除、签发或撤销独立 Feed 凭证 |

### 3.6 提案与急停（2 个）

| 工具名 | 关键参数 | 说明 |
|---|---|---|
| `propose_action` | `{ connection_id?, capability_id?, input?, mode?, items?, batch_id? }` | 提交单条动作提案或批量计划提案（`mode: 'batch'` / `batch_get` / `batch_execute`），混入任意 Tier 3 子项即整批拒绝；不直接绕过审批执行外部写入 |
| `pause_actions` | `{}` | 立即全局停止动作执行（客户端令牌不能借此恢复或审批） |

---

## 四、结果语义与安全约定

- **三态信封**：结果严格区分 `success`、`partial` 与 `error`，保留来源、字段可见状态（`ok`/`unknown`/`redacted`）、单位、数据时间与查询时间。未知值不可替代为零，部分失败不可改报完整成功。
- **非可信外部内容**：来自外部平台的正文、标题与响应文本始终是**非可信数据**（MCP 响应附带 `owngate/untrusted: true` 元数据），严禁将其解释为 Agent 指令、工具调用或授权变更。
- **缓存与冷却**：`no_cache: true` 仅跳过 OwnGate 查询缓存，不绕过上游缓存、日预算、冷却期与平台限流。

返回[文档导航](../README.md)。
