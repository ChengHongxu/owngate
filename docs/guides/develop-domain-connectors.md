# 宿主内核领域契约说明（`@owngate/connector-runtime/domains`）

> **阅读前注意**：如果你希望为 OwnGate 开发、打包或发布一个新平台连接器（HTTP、Code 或 L1/L2 纯只读浏览器插件），请直接前往唯一插件开发入口 **[插件安装、开发与发布手册](plugins.md)**。
>
> 本文**仅面向宿主内核与领域运行时贡献者**，说明 `@owngate/connector-runtime/domains` 内部领域契约（持久查询、后台同步、有状态会话、租约与事件流）的接口规范与契约测试方法。在零内置架构下，宿主不再内置任何平台模块，也不鼓励以宿主同权 JS 模块方式接入第三方平台。

先阅读[领域框架原理解析](../explanation/domain-framework.md)与[连接能力与订阅指南](domain-resources.md)。最小测试夹具示例见 [json-object.mjs](../../connectors/reference/json-object.mjs)。

## 1. 内核边界与零内置约定

- **严禁平台特例**：`DomainService`、`DomainApplication`、HTTP/MCP/CLI 分发层与前端通用页面只依赖经过校验的契约与能力声明，不得按平台 ID 分支。
- **零静态导入**：`packages/connector-runtime/src/` 与 `apps/browser/src/` 严禁静态 `import` 仓库根目录 `connectors/` 下的任何具体平台代码。测试用的参考连接器夹具统一维护在 `test/fixtures/`，仅在单元测试中通过 `options.domainConnectors` 显式注入。
- **受管查询桥接**：宿主仅保留纯抽象内部连接器 `managedQueryConnector()`（不暴露在公开连接器目录中），用于将任意已安装插件声明的 `subscribable` 能力或受管查询桥接到持久领域执行引擎。
- **内核级本地加载（仅限调试/特殊自建部署）**：环境变量 `OWNGATE_DOMAIN_CONNECTORS_DIR` 指定的 `.mjs` 模块与服务端进程同权，仅允许操作员加载经完整审查的可信代码，不可用于第三方插件分发。

## 2. 领域连接器与操作声明（Contract v2）

内核 SDK 从 `@owngate/connector-runtime/domains` 导出 `DomainConnector`、`DomainRegistry`、`compileDomainConnector`、`operationCapability` 与 `verifyConnectorOperation`。定义须声明 `contract: 2` 与合法 SemVer；重复 ID、非法 JSON Schema 或未知契约版本会在注册时直接拒绝。

| 字段 | 约束与语义 |
|---|---|
| `domain` | `query`（持久查询）、`sync`（订阅同步）或 `conversation`（有状态会话） |
| `execution` | `request`（单次请求）、`stream`（流式增量）或 `receive`（事件接收） |
| `effect` | `read` 或 `remote_mutation`，决定重试上限与幂等策略 |
| `approval` | 可选 `never`、`always`、`policy`；声明为 `always` 或 `policy` 且缺乏审批凭证时，调用在提交前返回 `APPROVAL_REQUIRED` |
| `idempotency` | `none`、`native`、`reconcile`；副作用操作始终要求调用方提供 `request_key` |
| `cancel` | `local` 或 `remote`（后者必须实现 `cancel` 处理器） |
| `concurrency` | `resource`（默认资源级串行）或 `connection`（整连接串行） |
| `runtime` | `http` 或已注册宿主运行时 |
| `input` / `output` / `config` | 严格 JSON Schema，分别在提交、落盘和构建内部状态时校验 |
| `materialized` | 独立物化通道（`reply`/`delta`/`messages`/`items`/`cursor`/`remote`/`mapping`）的完整值 Schema |
| `retry` | 只读操作最多 5 次；副作用操作固定最多 1 次 |
| `cache` | 仅只读查询可声明 `ttl_ms`/`coalesce`；副作用禁止缓存 |

操作提交时持久化版本及输入/输出/物化 Schema 策略摘要；若服务重启或版本升级导致摘要变化，尚未执行的操作转入人工处理，不会静默沿用新契约执行。

## 3. 投影到统一能力目录

宿主通过 `operationCapability(operation, declared?)` 与 `compileDomainConnector(definition, declared?)` 将领域操作投影为统一连接器能力：

- `effect === 'read'` 始终投影为 `kind: 'query', effect: 'read'`；
- `effect === 'remote_mutation'` 投影为 `kind: 'action'`，保留已有能力声明的非只读 `effect`（`write` / `destructive` / `external_send` / `financial`），缺省落为 `external_send`；
- 保留标题、描述、呈现（`presentation`）、`subscribable` 与非 `never` 审批策略，返回独立深拷贝快照。

## 4. 能力级订阅桥接（`subscribable`）

宿主 `managed-feed` 运行时自动遍历所有已安装插件连接器中声明了 `subscribable: { format: 'feed-item/v1', min_interval_seconds? }` 的只读查询能力：

- 为每个可订阅能力注册独立的 `sync` 操作（操作 ID 即能力 ID，输入 Schema 直接复用该能力 `input`）；
- 聚合订阅按 `${connection_id}:${operation}` 划分条目命名空间，使同一连接的多个可订阅能力在同一订阅中共存且互不覆盖；
- `normalizeManagedFeed` 统一按 `contentItemSchema` 校验并透传 `id`、`title`、`text`、`url`、`author`、`published_at`、`media`、`tags`、`kind`（`platform` 为开放字符串）；
- 定时同步使用用户账户持久委托，不依赖创建客户端令牌的生命周期；Feed 读取仅读取落盘快照，不触发上游调用。

## 5. 内核契约测试

修改领域运行时或编写内核夹具时，使用 `verifyConnectorOperation` 对真实本地 HTTP 端点执行契约校验：

```js
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { verifyConnectorOperation } from '@owngate/connector-runtime/domains';
import connector from './my-fixture.mjs';

const server = createServer((_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({
    items: [{ id: 'item-1', title: 'Release notes', text: 'A stable article.' }],
    next_cursor: null,
  }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
try {
  const endpoint = `http://127.0.0.1:${server.address().port}/items`;
  const result = await verifyConnectorOperation(connector, 'articles.sync', {
    operation_id: 'contract-check',
    idempotency_key: 'contract-check',
    resource_id: 'source',
    input: {},
    state: { config: { endpoint } },
    signal: new AbortController().signal,
    request: (url, init) => fetch(url, init),
    protocol: async () => { throw new Error('Protocol unused'); },
    attachment: async () => { throw new Error('Attachments unused'); },
    emit: async () => { throw new Error('Events unused'); },
  });
  assert.equal(result.output.count, 1);
  assert.equal(result.items[0].id, 'item-1');
} finally {
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}
```

完整服务端集成与故障注入夹具（租约竞争、原子回滚、撤权、SSE 续读、多源聚合）见 [domains.test.ts](../../apps/server/test/domains.test.ts) 与[领域验收边界](../reference/domain-validation.md)。
