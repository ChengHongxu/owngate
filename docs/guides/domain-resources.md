# 能力调用、会话上下文与 RSS 订阅

在 OwnGate 中，**连接**是所有外部平台的统一上游入口，**订阅**是基于任意连接的可订阅能力对外输出的聚合 RSS / Atom Feed。查询、持久操作与有状态会话均经统一能力接口调用，订阅在独立的「订阅」页面和统一命令下管理。

## 1. 准备连接与权限

1. 在「插件市场」安装所需平台插件，前往「连接 → 添加连接」配置连接名称、平台参数并完成凭据录入或远程登录。
2. 在「客户端与 MCP → 连接权限」为客户端勾选具体能力：
   - 创建订阅需授予对应来源连接的 `gateway.subscribe` 以及目标可订阅能力的权限；
   - 读取业务事件与执行任务恢复/取消分别由 `gateway.events` 与 `gateway.manage` 控制。
3. 管理员可在连接详情选择已授权客户端试调能力；业务调用统一通过 MCP、CLI 或 HTTP API 完成。

HTTP 运行时默认仅允许连接声明的端点，禁止私网访问与自动重定向；修改目标端点会清除已存凭据以防凭据泄露，需重新录入。

## 2. 统一能力调用与持久任务

使用 `owngate cap show <连接> <能力>` 查看能力输入 Schema 与执行契约，再用统一命令 `owngate run` 调用：

```sh
owngate run <connection-id> <capability-id>
owngate run <connection-id> <capability-id> --input '{"page":1}'
```

- **完整 JSON 输入**：`--input` 接受 Schema 允许的任意 JSON（包括显式 `null`、布尔、数字、字符串、数组或对象）；仅省略输入时默认传 `{}`。对象输入可用 `-p key=value` 覆盖字段。
- **异步与持久任务**：持久能力（或传入 `--async` / HTTP `Prefer: respond-async`）立即返回任务票据 `{ task_id, status: "pending", resource_id? }`。
- **观察与等待**（不会重复触发上游调用）：

```sh
owngate task ls
owngate task get <任务ID> --wait 30s
owngate task events <任务ID> --after 0
```

- **取消、重试与核对**：

```sh
owngate task cancel <任务ID>
owngate task retry <任务ID>       # 仅限终态只读持久任务
owngate task reconcile <任务ID>   # 核对 unknown_outcome 远端状态
```

MCP 使用 `invoke_capability`、`task_list`、`task_get`、`task_cancel`、`task_reconcile`；HTTP 使用 `POST /api/invoke`、`GET /api/tasks`、`GET /api/tasks/:id`、`GET /api/tasks/:id/events`、`POST /api/tasks/:id/cancel`。

> **状态说明**：排队与运行中返回 `result: null`；部分成功返回 `partial`；远端结果不确定时返回 `unknown_outcome`，**严禁更换 `--request-key` 自动重发**，须先核对远端状态或人工决议。本地取消不保证上游已中止执行。

## 3. 能力级 RSS / Atom 订阅与跨平台聚合

任何平台连接只要其某项只读能力声明了 `subscribable: { format: 'feed-item/v1' }`，即可作为订阅来源：

- **同一连接多能力并存**：一个连接下声明了多个可订阅能力时（例如某视频平台的关注动态、观看历史与稍后再看），可同时加入同一聚合订阅；宿主使用 `${connection_id}:${capability_id}` 命名空间隔离条目，互不覆盖。
- **跨平台自由聚合**：不同平台、不同账号连接的可订阅能力可自由汇聚到同一个订阅，统一按时间排序、关键词/作者筛选并输出包含真实订阅标题、作者、标签与媒体信息的 RSS 2.0（`/feeds/<token>/rss`）或 Atom 1.0（`/feeds/<token>/atom`）。
- **最小安全间隔保护**：同步间隔受各来源能力声明的 `min_interval_seconds` 下限约束，防止过频采集触发平台风控。

### 3.1 通过 CLI 管理订阅

创建单来源订阅（支持 `<connection>:<capability>` 或 `--capability`）：

```sh
owngate subscription create <connection-id>:<capability-id> \
  --label '关注动态' --every 300 --contains '关键词'
```

跨平台或同连接多能力聚合订阅：

```sh
owngate subscription combine --label '每日精选' --every 600 \
  <connection-a>:<capability-1> \
  <connection-a>:<capability-2> \
  <connection-b>:<capability-1>
```

需要为单个来源传入额外能力参数（`config`）时使用 `--sources` JSON 数组：

```sh
owngate subscription combine --label '自定义聚合' --every 600 \
  --sources '[{"connection":"<connection-a>","capability":"<capability-1>","config":{"limit":20}},{"connection":"<connection-b>","capability":"<capability-1>","config":{}}]'
```

读取、编辑（含替换 `sources`）、启停与签发独立 Feed 凭证：

```sh
owngate subscription ls
owngate subscription read <订阅ID>
owngate subscription edit <订阅ID> --patch '{"label":"新名称","interval_ms":900000}'
owngate subscription pause <订阅ID>
owngate subscription resume <订阅ID>
owngate subscription feed <订阅ID>
owngate subscription revoke-feed <凭证ID>
```

### 3.2 通过 MCP 与 HTTP 管理订阅

MCP 使用正交工具 `subscription_list`、`subscription_read`、`subscription_create` 与 `subscription_manage`（`action: "update" | "delete" | "enable" | "feed_token" | "revoke_feed"`）。例如替换订阅来源时，向 `subscription_manage` 提交完整保留列表 `patch.sources`；HTTP 侧向 `POST /api/domains` 提交对应命令。

### 3.3 订阅权限隔离与撤销

在「客户端与 MCP → 订阅权限」按订阅授予三类独立权限：

| 权限 | 作用范围 |
|---|---|
| `read` | 读取订阅元数据、已同步内容与业务事件；**无需**来源连接权限，也不返回明文 Feed URL |
| `manage` | 编辑、启停、删除订阅；修改筛选、间隔或替换来源时额外校验对各来源连接的 `gateway.subscribe` 与对应能力权限 |
| `feed` | 签发与撤销独立 Feed 链接（凭证属秘密，不自动授予读取内容权限） |

- 订阅归用户账户所有，后台同步由账户持久委托驱动。撤销客户端时可选择是否「同时停止此客户端创建的订阅同步」；客户端被撤销或移除 `feed` 权限时，其签发的全部 Feed 链接立即永久失效（管理员在后台签发的链接独立保留）。
- Feed 阅读器请求仅读取 OwnGate 本地持久快照，不触发上游平台采集；暂停订阅时保留该订阅独立快照。

## 4. 有状态上下文与连续调用

对于声明了有状态上下文的持久能力（例如连续对话），首次调用无需预建资源，由服务端返回 `resource_id`，后续通过 `--resource-id`（CLI）或 `resource_id`（MCP/HTTP）续用：

```sh
owngate run <connection-id> <capability-id> --request-key req-001 --input '{"text":"你好"}'
owngate task get <任务ID> --wait 30s
owngate resource read <上下文ID>
owngate run <connection-id> <capability-id> --resource-id <上下文ID> --request-key req-002 --input '{"text":"请继续"}'
```

- 上下文严格按创建客户端隔离，跨客户端移交必须通过显式 `transfer`；
- 业务事件流可通过 HTTP `GET /api/resources/:id/events`（支持 `Last-Event-ID`）、CLI `owngate resource events <上下文ID> --after 0` 或 MCP `context_manage`（`action: "events"`）按游标续读。

## 5. 当前容量边界

- 单内部同步源最多保留 10,000 条、单次同步上限 1,000 条、订阅展示上限 500 条、RSS/Atom Feed 输出上限 200 条；单次网络响应上限 8 MiB、单次操作上限 120 秒。
- 管理员与客户端的任务列表、详情、事件与取消入口均已统一合并普通任务与持久操作；真实平台验证范围见[领域框架验收与边界](../reference/domain-validation.md)。
