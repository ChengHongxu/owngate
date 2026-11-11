# 开发契约 v2 连接器

先阅读[领域架构](../explanation/domain-framework.md)与[使用指南](domain-resources.md)。可直接运行的最小模块是 [json-object.mjs](../../connectors/reference/json-object.mjs)，内置协议实现在 [references.ts](../../packages/connector-runtime/src/domains/references.ts)。

## 新平台的边界

新增平台通常只添加可信连接器模块：认证声明、资源 schema、能力、请求构造、分页、解析和恢复策略在模块中完成。通过 `OWNGATE_DOMAIN_CONNECTORS_DIR` 指定 `.mjs` 目录，启动时按文件名加载 default export。不要修改 DomainService、HTTP/MCP 分发或按平台 ID 判断。模块代码与进程同权，只允许操作员安装经过审查的代码；用户上传的声明式扩展继续使用受限运行时，不能借此加载任意 JS。

契约 SDK 从 `@owngate/connector-runtime/domains` 导出。TypeScript 开发者可使用 `DomainConnector` 类型；JS 示例不依赖构建器。定义必需 `contract: 2` 与语义版本，重复 ID、非法 JSON Schema、不认识的契约版本或扩展会阻止启动。操作接受时记录版本，升级期间未执行操作进入人工处理，避免悄悄改变语义。

## 连接入口

连接器注册后自动出现在统一连接目录和客户端授权页面。`config` 是连接的配置 schema；endpoint、model 等配置一次填写。查询由连接+operation+input 直接调用；订阅自动创建/复用内部来源；会话从连接配置初始化。不要要求调用者创建资产。框架保留内部资源模型作为持久状态与并发边界，不能把它变成新增网站的第二套连接。

## 声明操作

| 字段 | 意义 |
|---|---|
| domain | `query`、`sync`、`conversation`；分别映射直接查询、订阅所用的后台同步和会话操作 |
| execution | `request`、`stream`、`receive`，区别一次请求、流和接收推送 |
| effect | `read` 或 `remote_mutation`，决定重试和幂等策略 |
| idempotency | `none`、`native`、`reconcile`；并不免除请求键要求 |
| cancel | `local` 或 `remote`；后者必须有 cancel handler |
| concurrency | `resource` 默认细粒度串行；上游会话确实不可并行时用 `connection` |
| runtime | `http` 或已注册运行时；不把协议实现塞入业务服务 |
| input/output/config | JSON Schema，分别在提交、结果落盘和构建内部状态时校验 |
| retry | 只读操作最多 5 次；副作用只能 1 次 |
| cache | 只读查询的 ttl_ms/coalesce；副作用不可声明缓存 |
| features | 可选附件、模型、历史导入、修订、回补、推送等，不支持的不要声明 |

扩展名称须为 `x-vendor.name`，值为 `{version, data}`。模块可导出 `extensions: {"x-vendor.name": {version: 1, schema: {...}}}` 注册 schema；未知版本、未知名称和非法 data 拒绝加载。扩展只向认识该语义的适配器提供数据，不能覆盖领域授权与幂等规则。

`execute(operation, context)` 通过 `context.request()` 访问操作员允许的网络路径，HTTP runtime 注入凭据、固定 DNS 目标、拒绝重定向并限制响应大小。不要在资源 config 放 token，不要直接使用全局 fetch 绕过网络代理。可信模块执行这些约束依赖代码审查；它不是任意不可信代码沙箱。

`context.emit('delta', text)` 将回答增量与事件原子保存；`mapping` 保存稳定远端标识，建议使用操作 ID 命名键。返回 `reply` 可在结果核对时替换该生成的完整回答。返回远端 messages 必须声明 `history_import`，普通生成不自动覆盖历史。用 `context.attachment(id)` 读取附件，框架再次校验权利。

同步返回 `{output, items, cursor}`，item 必须稳定 ID，并可带 revision/deleted。不要用数组位置当 ID；上游没有删除语义时不可声称支持完整删除同步。失败时不要先移动游标。推送使用 `receive` 操作接收经授权客户端提交的输入；平台 webhook 的签名验证、重放防护须在连接器／协议适配器中实现，不能直接暴露无验证入口。

结果未知时，`reconcile` 只进行安全查询，绝不重新发送原请求；HTTP 核对仅允许 GET/HEAD。remote cancel 返回 true 必须基于上游确认。没有相应协议的连接器使用本地取消与人工恢复，不能靠模拟成功通过验收。

## 新增协议运行时

`DomainRuntimeRegistry` 在组合根注册协议 handler，连接器调用 `context.protocol()`。handler 接收 owner、connection、input、AbortSignal，负责协议会话、凭据代理、出网、错误分类和中止语义；资源授权、持久操作和事件继续复用。新增协议需要更改组合根的注册与独立适配器，不修改领域业务逻辑。

`managed-query` 是第二执行方式：通过既有统一 invoke 调用受管浏览器或隔离 HTTP 查询，保留原 capability grant、可见性、审计、缓存和登录恢复。该方式当前只读，不代表已提供通用浏览器聊天控制器。其他浏览器聊天或专用协议需要实际适配器和真实账户验证。`managed-conversation` 运行时通过签名浏览器 RPC 执行已审查的会话适配器；连接器的业务声明与浏览器登录 manifest 按相同 ID 合并，保留登录与出网配置。ChatGPT 的参考实现位于 `packages/connector-runtime/src/domains/chatgpt.ts` 和 `apps/browser/src/conversation/chatgpt.ts`。新增浏览器聊天平台注册独立适配器，无须修改领域服务或 API/MCP 路由。当前桥接返回完整回答，不声明流式生成能力。

## 可复用契约与故障验证

用 `verifyConnectorOperation(connector, operationName, context)` 校验定义、输入、输出与同步 item 标识，context 指向自己的可控真实测试服务。不要用返回常量替代协议测试。测试模块加载时同时检查核心无需修改。

```ts
import { verifyConnectorOperation } from '@owngate/connector-runtime/domains';
const result = await verifyConnectorOperation(connector, 'snapshot', context);
```

[domains.test.ts](../../apps/server/test/domains.test.ts) 提供可复制的 HTTP、SSE、NDJSON、Responses、授权和数据库故障夹具。每个连接器还应验证真实返回格式、分页结束、401/429、丢连接、取消、远端未知结果与平台条款允许的账号操作。契约测试只能证明遵循 OwnGate 契约，不能证明任意平台可接入。

## 订阅与连接权限

连接器只声明上游同步能力，不声明 Feed 管理能力。gateway.subscribe 是框架的连接级委托权限；订阅 read/manage/feed 是框架管理的下游权限。同步执行使用账户持久委托，不能依赖创建客户端的长期存活。HTTP/API/MCP 的授权检查由应用服务负责，连接器无需自行解析客户端或 Feed 凭证。源内容、游标与有效订阅快照在同一事务提交，暂停订阅保留自己的快照。

### 将现有受管信息流用于订阅

已有 HTTP / 受管浏览器连接器可在 manifest 中显式声明：

```yaml
subscription:
  version: 1
  capability: feed.list
  format: social-feed-v1
```

目标能力必须是现有的只读查询。其输入 schema 同时作为订阅来源选项，
结果须符合现有标准信息流格式：`data.items` 中包含稳定的 `id`、`title` / `text`、
`url`、`author.name` 和可空的 `published_at`。浏览器、认证、出网与输出校验仍走原执行链路。
声明会将连接暴露为可同步的来源，不改变原查询 API，也不要求用户再创建连接。
定时任务由账户授权执行，内容经现有事务写入订阅快照，Feed 读取不采集上游。
推荐流 / 关注流按来源参数分别去重保存；此桥接仅采集当次页面快照，不声明历史回补、
完整分页或上游删除检测能力。新增其他输出格式需要独立、版本化的映射契约。

Bilibili 和知乎已通过该声明接入，创建订阅时可选择 `recommended`（推荐流）或
`following`（关注流）。登录失效、限流或站点验证仍可能阻止后台采集。

## 将能力用于聚合订阅

声明可拉取的 `sync` 操作后，该连接可作为订阅来源；无需实现专门的聚合能力。
一个订阅通过 `sources[]` 关联多个连接和操作，各来源保留独立游标、内容快照和运行状态。
相同连接、操作及配置复用内部同步源；不同订阅保留独立输出快照。
内容 ID 应在同一连接中稳定，聚合输出会加连接命名空间；同一连接的多个操作返回相同 ID 时视为同一条内容。
返回删除标记时只更新对应来源快照，其他来源仍包含该内容则聚合结果继续保留。
Feed 请求只读取持久快照，不触发连接器执行。
