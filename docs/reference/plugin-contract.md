# 插件契约 v1

本文定义 OwnGate 插件清单、`.ogp` 归档与签名校验、`@owngate/plugin-sdk`（HTTP/Code 与 Browser L1/L2 纯只读）、能力级订阅、OpenAPI 3.0 导入、管理 API、生命周期与远程签名目录的技术契约。架构背景见[架构与信任边界](../explanation/architecture.md)，宿主版本兼容性见[宿主兼容性参考](plugin-compatibility.md)，开发与发布步骤见[插件安装与开发手册](../guides/plugins.md)。

## 1. 身份模型与统一入口

- **插件身份（`id`）**：`<publisher>/<name>`，每段匹配 `^[a-z][a-z0-9-]{0,63}$`。
- **连接器目录 ID**：`<publisher>/<name>:<connector_id>`，局部 `connector_id` 匹配 `^[a-z][a-z0-9_-]{0,63}$`。
- **版本（`version`）**：合法 SemVer（允许预发布与构建标记），最长 200 字符；归档内各连接器声明的 `version` 必须与顶层插件 `version` 一致。
- **统一入口**：已安装插件自动注册到统一连接器目录，不引入平台专属路由、UI 菜单或 CLI/MCP 命令。所有接口按发现结果调用。

## 2. `owngate.plugin/v1` 清单格式

支持 YAML 或 JSON，拒绝重复键、YAML 锚点/别名滥用及未知字段；插件清单与单个连接器清单均不得超过 128 KiB。

### 2.1 顶层字段

| 字段 | 适用形式 | 类型 / 约束 |
|---|---|---|
| `apiVersion` | 全部 | 必填，固定值 `owngate.plugin/v1` |
| `id` | 全部 | 必填，`<publisher>/<name>` |
| `version` | 全部 | 必填，SemVer（≤ 200 字符） |
| `name` | 全部 | 必填，非空字符串（≤ 200 字符） |
| `publisher` | 全部 | 可选，若提供必须等于 `id` 的命名空间段 |
| `summary` | 全部 | 可选，最长 2,000 字符 |
| `host` | 全部 | 可选，`{ contract: 'owngate.plugin-host/v1' }`；详见[宿主兼容性](plugin-compatibility.md#宿主契约) |
| `engines` | 全部 | 可选，`{ owngate: '<semver-range>', sdk?: '<semver-range>' }`；详见[宿主兼容性](plugin-compatibility.md#owngate-软件版本) |
| `connector` | 单文件源 | 单连接器内嵌对象 `{ id, format: 'owngate.restricted/v1', runtime: 'http', definition }` |
| `connectors` | `.ogp` 归档 | 连接器条目数组，每项 `{ id, manifest, runtime }` |

### 2.2 归档连接器 `runtime` 声明

`@owngate/connector-runtime` 导出 `pluginRuntimeRequirementSchema`（JSON Schema `$id: owngate.runtime-requirement/v1`）：

| `runtime.name` | 必填字段 | 可选字段 | 约束 |
|---|---|---|---|
| `http` | `name` | 无 | 连接器清单必须声明 `http` 配置；禁止 `ADAPTER` 方法 |
| `code` | `name`、`entrypoint` | `requires`、`config` | `entrypoint` 须为归档内 `dist/*.mjs`；`requires` 仅支持 `['http']`（声明时连接器须有 `http` 配置）；`config` 为允许暴露给代码的非敏感配置键白名单 |
| `browser` | `name`、`entrypoint`、`browser` | 无 | `entrypoint` 须为归档内 `dist/*.mjs`；transport 必须为 `browser`；`browser` 为按能力 ID 索引的 `PluginBrowserGrant` 字典 |
| `mcp` | `name` | 无 | 托管治理第三方 MCP Server（模式 A 远程 Streamable HTTP/SSE + 模式 B 隔离 `runtime-mcp` Stdio 沙箱）；新发现工具默认禁用，须经管理员 Step-Up Tool Pinning 锁定后可见，漂移自动冻结为 `disabled (TOOL_DRIFT_DETECTED)` |
| `agent-tunnel` | `name` | 无 | 面向零入站端口的反向隧道代理（如 `cmd/owngated`）；支持 `authFlow: { kind: 'device_pairing' }` 与 `presenceMode: 'push_heartbeat'`，离线时显式返回 `UPSTREAM_UNAVAILABLE` |
| `remote` | `name` | 无 | 预留标识；可预览但当前宿主拒绝激活（`RUNTIME_UNAVAILABLE`） |

### 2.3 连接器定义关键字段

- **`config`**：连接配置字段字典，支持 `string` / `integer` / `number` / `boolean`，可声明 `enum`、`default`、`format`、`required`、`label`。
- **`auth` / `authFlow`**：认证表单声明（`none` / `bearer` / `header` / `cookie` / `custom`）或通用认证流契约（`credentials` / `browser_session` / `oauth2` / `device_pairing`），密钥字段标注 `secret: true`，禁止提供默认值或示例真值；凭据由 Vault 加密保管，不写入清单或传入插件代码。声明 `authFlow.kind === 'device_pairing'` 时，通用连接详情页自动渲染一次性配对码、二维码与设备吊销面板。
- **`presenceMode`**：可选在线态模式（`pull_probe` / `push_heartbeat` / `hybrid`）；启用推送心跳的运行时将实时 `ConnectionPresence`（在线/离线、设备信息、最近心跳、`session_id`）统一投影到 `ConnectionHealth.presence`。
- **`login`**（仅 `browser`）：声明 `url`、`allowed_domains` 与 `success_when`（`cookie` 或 `url_not_contains`，最多 20 项，JSON Schema `$id: owngate.login-conditions/v1`）。
- **`components.schemas`**：清单内本地共享 JSON Schema，能力 `input` 或输出字段 `schema` 可通过 `{ "$ref": "#/components/schemas/<Name>" }` 引用；禁止远程、文件与循环引用，编译期完全展开。
- **`verification`**：默认验证计划 `{ capabilities: string[], auth?: string }`；未声明时浏览器连接默认使用 `login.whoami`，其余连接自动挑选无必填参数的只读查询。
- **`capabilities[]`**：每项声明 `id`、`title`、`description`、`kind`（`query | action`）、`effect`（`read | write | destructive | external_send | financial`）、`approval`（`never | always | policy`）、`request`（`GET | HEAD | POST | PUT | PATCH | DELETE | ADAPTER`）、`input`、`output`、`presentation?`、`subscribable?`、`cache?`、`long_running?`、`cancel?`、`idempotency?`、`execution?`（持久执行契约）。
  - 仅 `kind === 'query' && effect === 'read'` 的能力允许声明 `cache` 与 `subscribable`。
  - 展示声明 `presentation` 支持 `auto | stats | table | list | feed | json`，纯静态路径绑定（相对 `data`），不可执行脚本。

## 3. 能力级订阅与 `feed-item/v1` 契约

订阅不再绑定在连接器顶层，而是由每个支持同步聚合的能力自行声明 `subscribable`：

```yaml
capabilities:
  - id: feed.list
    title: 关注动态
    kind: query
    effect: read
    subscribable:
      format: feed-item/v1
      min_interval_seconds: 300
```

- **Schema 约束**（`@owngate/core` `capabilitySubscribableSchema`）：
  - `format`：必填，固定值 `'feed-item/v1'`；
  - `min_interval_seconds`：可选整数，范围 `10..86400`，宿主调度器强制执行下限保护上游限流；
  - 非只读能力声明 `subscribable` 在编译与 Schema 校验期直接拒绝。
- **`feed-item/v1` 输出结构**（`data.items[]`，对应 `contentItemSchema`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string`（必填） | 在同一连接 + 能力内稳定的条目唯一标识 |
| `title` / `text` | `string`（至少其一） | 标题与正文文本（外部文本始终视作非可信数据） |
| `url` | `string`（可选） | 原始条目链接 |
| `author` | `{ name: string, id?: string, url?: string }`（可选） | 作者信息，透传至 RSS/Atom 输出 |
| `published_at` | `string \| null`（可选） | ISO 8601 发布时间 |
| `platform` | `string`（可选） | 开放字符串标识，严禁写死平台枚举 |
| `media` | `Array<{ url, type?: 'image'\|'video'\|'audio', mime?, alt? }>`（可选，最多 16 项） | 媒体附件列表 |
| `tags` | `string[]`（可选，最多 32 项，单项 ≤ 64 字符） | 标签列表 |
| `kind` | `string`（可选，≤ 40 字符） | 内容子类标识 |

- **单连接多能力聚合**：宿主为每个声明 `subscribable` 的能力注册独立 `sync` 操作；聚合订阅写入条目时采用 `${connection_id}:${operation}` 作为源命名空间，同一连接的多个可订阅能力（例如 `feed.list`、`history.list`、`watchlater.list`）在同一订阅中互不覆盖。

## 4. OpenAPI 3.0.x 导入契约

OpenAPI 导入已统一并入插件计划接口（`POST /admin/plugin-plans`，`{ format: 'openapi', source, connector_id?, enabled_capabilities? }`），生成声明式只读 HTTP 插件，原有旧版扩展接口已移除。

| 项目 | 约束与规则 |
|---|---|
| 规范版本 | 仅支持 OpenAPI `3.0.x`（3.1 需预先转换） |
| 服务地址 | 取首个固定、绝对 HTTP(S) `servers[0].url` 并保留路径前缀；不支持 URL 变量及操作级 `servers` 覆盖 |
| 认证方案 | 整个连接器共用单一 Bearer 或 Header API Key；不支持查询参数凭据、Cookie 或 OAuth |
| 允许操作 | **仅允许只读 `GET`**；写操作、带请求体或路径/名称存在副作用风险的操作保持不可选 |
| 输入参数 | `path` / `query` 中的标量（`string`/`integer`/`number`/`boolean`），省略未填可选项，保留 Schema 默认值 |
| 响应映射 | HTTP `200`/`201` 的 `application/json`，必须声明响应 Schema，统一映射到 `data.result` |
| Schema 限制 | 支持标量、对象、数组、`nullable` 与本地 `#/components/schemas/...`；拒绝 `oneOf`/`anyOf`/`allOf`、循环与外部引用 |
| 扩展注解 | 顶层支持 `x-owngate-config`、`x-owngate-verification`；操作级支持 `x-owngate-presentation`（路径相对 `$.result`）；字段级保留 `x-sensitivity`、`x-secret`、`writeOnly`、`x-unit` |
| 体量限制 | 原始文档与展开清单各 ≤ 128 KiB，最多 50 个操作，嵌套 ≤ 24 层，引用展开 ≤ 8 层 |

## 5. `.ogp` 归档格式与双层签名校验

### 5.1 归档物理格式与硬上限

`.ogp` 是**未压缩 POSIX ustar** 归档（非 ZIP/gzip），仅包含普通文件，根目录必须包含 `plugin.yaml`（或 `plugin.json`）与 `release.json`，签名包附带 `release.sig`。

- **拒绝项**：目录条目、符号链接/硬链接、重复路径、绝对路径、`.`/`..`、反斜线、冒号、控制字符、非 NFC 路径、非法 UTF-8 文本、错误 tar 校验和、非零填充与尾随数据。
- **硬上限**：单归档 ≤ 20 MiB；内容文件合计 ≤ 100 MiB；文件总数 ≤ 2,000（含元数据）；`plugin.yaml` 与单个连接器清单各 ≤ 128 KiB。

### 5.2 发行清单（`release.json`）与发布者签名（`release.sig`）

`@owngate/connector-runtime` 导出 `pluginReleaseSchema`（`$id: owngate.release/v1`）：

```json
{
  "apiVersion": "owngate.release/v1",
  "id": "example/library",
  "version": "1.0.0",
  "publisher": "example",
  "files": [
    { "path": "connectors/library.yaml", "size": 123, "sha256": "<64 位小写十六进制>" },
    { "path": "plugin.yaml", "size": 234, "sha256": "<64 位小写十六进制>" }
  ]
}
```

- `files` 按路径字典序排列，覆盖除 `release.json` 与 `release.sig` 外的全部文件，逐项校验字节数与 SHA-256。
- `release.sig` 为 64 字节原始 Ed25519 签名，签名字节串为：
  `Buffer.concat([Buffer.from('owngate.release.v1\n', 'utf8'), rawReleaseJsonBytes])`。
- 发布者公钥配置在 `OWNGATE_PLUGIN_TRUST_FILE`（Schema `$id: owngate.plugin-trust/v1`），格式为 `{ "<publisher>": ["-----BEGIN PUBLIC KEY-----\n..."] }`。无效或不受信任的签名在任何模式下均被拒绝。

## 6. `@owngate/plugin-sdk` 与执行协议

独立包 `@owngate/plugin-sdk` 导出与宿主版本对齐的 `PLUGIN_SDK_VERSION`、`definePlugin`、`defineBrowserPlugin`、`PluginError` 及全部类型，零第三方运行时依赖。

### 6.1 标准错误码（`PLUGIN_ERROR_CODES`）

`AUTH_REJECTED` | `LOGIN_REQUIRED` | `CAPTCHA_PRESENT` | `RISK_CONTROL_DETECTED` | `RATE_LIMITED` | `UPSTREAM_ERROR` | `UPSTREAM_TIMEOUT` | `PARSE_FAILED` | `OUTCOME_UNKNOWN`

### 6.2 HTTP / Code 插件协议

```ts
export interface PluginHttpRequest {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
}

export interface PluginHttpContext {
  readonly config?: Readonly<Record<string, string | number | boolean>>;
  readonly http: {
    readonly targets: readonly Readonly<{ method: string; url: string }>[];
    readonly request: (request: PluginHttpRequest) => Promise<unknown>;
  };
}

export interface PluginResult {
  data: unknown;
  data_time?: string | null;
  status?: 'ok' | 'partial';
  warnings?: string[];
}
```

- `definePlugin(handlers)` 返回冻结的 ESM 默认导出 `{ invoke(capabilityId, input, context) }`，宿主独立校验返回值包装 `{ kind: 'plugin-result', value: PluginResult }` 并严格执行输出 Schema 与字段敏感度过滤；非法模块结果统一映射为 `PARSE_FAILED`。
- **受控非只读 HTTP 方法**：`POST` / `PUT` / `PATCH` / `DELETE` 与 `body` 仅对在 `.ogp` 归档中声明并经管理员显式启用的能力开放；`apps/server` 的 HTTP Broker（`/internal/http-runtime/:handle`）逐请求核对 `(method, url)` 匹配本次能力的已授权目标白名单，随后注入凭据并执行 DNS 固定防 SSRF 校验。

### 6.3 独立 `runtime-http` 容器协议与 OS 隔离配额

`apps/server` 通过独立密钥 `HTTP_RUNTIME_SECRET`（HMAC-SHA256）调用 `packages/runtime-http`：

- `GET /v1/runtime-status` → `{ ok: true, code_plugins: boolean }`
- `POST /v1/execute-plugin`（请求体 ≤ 10 MiB）接收 `CodePluginJob`：
  ```ts
  export interface CodePluginJob {
    release_digest?: string;
    entrypoint: string;
    capability_id: string;
    input: unknown;
    execution?: { operation_id: string; idempotency_key: string };
    config?: Record<string, string | number | boolean>;
    requires?: ('http')[];
    http_targets?: Array<{ method: string; url: string }>;
    files: Record<string, string>; // 相对路径 -> base64
    broker_url?: string;           // 须满足 origin === brokerOrigin 且 /^\/internal\/http-runtime\/[a-f0-9]{64}$/
    timeout_ms: number;
  }
  ```
- 返回 `{ outcome: 'ok', value: PluginResult }` | `{ outcome: 'plugin_error', code }` | `{ outcome: 'module_error', code }` | `{ outcome: 'error', code }`。
- **沙箱实现与缓存**：使用 Linux `/usr/bin/bwrap` + `/usr/bin/prlimit` + `/usr/bin/ldd`，隔离网络/挂载/PID 命名空间、清空环境变量、移除 Linux capabilities、挂载只读包目录与私有 tmpfs；缓存宿主 Node 动态库列表与按 `release_digest` 索引的只读解包目录（LRU 上限 32 项）。

| 资源限制 | `executePlugin` 默认上限 | 服务端调用默认 |
|---|---|---|
| 单次总超时 | 5 秒（最高 60 秒） | 按连接 HTTP timeout 推导（上限 60 秒） |
| 输入及 Broker 回包累计 | 256 KiB（最高 1 MiB） | 256 KiB |
| stdout + stderr 累计 | 256 KiB（最高 1 MiB） | 256 KiB |
| Broker 请求次数 | 32 次（最高 256 次） | 12 次 |

- **私网出站策略**：HTTP Broker 与领域 HTTP 运行时共用 `@owngate/network-policy`，默认拒绝私网/回环/保留地址并固定已核验 DNS 解析结果。需访问自托管内网服务时，由管理员在服务端环境变量设置精确白名单 `HTTP_PRIVATE_ORIGINS`（逗号分隔的完整 `http(s)://host[:port]` Origin，禁止通配符、路径、查询与用户信息，重启生效）。

## 7. Browser Plugin Broker 协议（L1-L2 纯只读）

### 7.1 `PluginBrowserGrant` 授权声明

`@owngate/connector-runtime` 导出 `pluginBrowserGrantSchema`（`$id: owngate.browser-grant/v1`，严格 `.strict()`）：

```ts
export interface PluginBrowserInterceptGrant {
  url_patterns: string[];      // 1..16 项，精确 URL 前缀或单段 *，须属 granted origins
  max_responses?: number;      // 1..20
  max_scrolls?: number;        // 0..10
  scroll_wait_ms?: number;     // 100..5000
  scroll_selectors?: string[]; // 1..8 项精确 CSS 选择器白名单（禁止 >> 与控制字符），用于局部容器滚动
}

export interface PluginBrowserGrant {
  origins: string[];                       // 规范 HTTP(S) Origin 白名单
  selectors: string[];                     // L1 text 选择器白名单（声明 intercept 时可为 []）
  target: string;                          // 主目标 URL（须属 origins）
  navigations?: string[];                  // 允许导航的 URL 前缀/模板（最多 16 项，须属 origins）
  intercept?: PluginBrowserInterceptGrant; // L2 授权
}
```

校验不变量：
1. `selectors.length > 0 || intercept !== undefined`；
2. `target`、全部 `url_patterns` 与 `navigations` 必须解析为无 userinfo 的规范 HTTP(S) URL，且其 `origin` 必须出现在 `origins` 中；
3. 浏览器插件仅允许声明只读查询能力（`kind === 'query' && effect === 'read'`），所有 L3 DOM 写交互原语已移除；非只读 `action` 能力支持在已验证 `.ogp` 的 `http` / `code` 运行时以及托管 `mcp` / `agent-tunnel` 驱动中执行，并统一受 4 级 Policy Engine、审批门禁与 Output DLP Guard 管控。

### 7.2 `PluginBrowserRequest` 与响应协议

适配器通过 `defineBrowserPlugin(handlers)` 使用 `context.browser.request(req)`：

| 级别 | 请求体 | 响应体 | 宿主强制校验 |
|---|---|---|---|
| **L1** | `{ operation: 'text', selector }` | `{ text: string }` | `selector` 须在 `grant.selectors` 中 |
| **L2** | `{ operation: 'intercept_json', target?, url_patterns?, max_responses?, max_scrolls?, scroll_wait_ms?, scroll_selector? }` | `{ responses: Array<{ url, status, body }>, page_url }` | 独立新页（`finally` 关闭）；`target` 匹配 `grant.target`/`navigations`；`url_patterns` 为授权子集；`scroll_selector` 须在 `intercept.scroll_selectors` 白名单内并经 `boundingBox` + `mouse.move` + `mouse.wheel` 滚动（零页面 JS 求值）；单响应 ≤ 5 MiB；自动执行登录/验证码/风控检测 |

- **浏览器 IPC 描述符**：`browserPluginDescriptorSchema`（`$id: owngate.browser-plugin-descriptor/v1`）包含 `version: 1`、`connector_id`、`capability_id`、`entrypoint`、`release_digest`、`digest`、`grant` 及 `files`（总计 ≤ 8 MiB），由工作器独立验签核对后送入 `bwrap` 执行。
- **浏览器出网边界**：`services/egress-proxy` 仅允许公网地址且分别校验 A/AAAA 记录，不继承 `HTTP_PRIVATE_ORIGINS`。自动执行与探活在声明了 `allowed_domains` 时默认开启严格域名白名单（除非连接显式配置 `egress_strict: false`）；人工远程登录不启用域名严格模式以兼容 OAuth/SSO/Turnstile 重定向。

## 8. 宿主运行时边界与安装许可

### 8.1 安装许可（`owngate.installation-grant/v1`）

`pluginInstallationGrantSchema` 校验每个成员连接器的安装许可：`{ version: 1, plugin_id, release_digest, connector_id, capabilities: Record<string, sha256> }`。其中 `capabilities` 仅列出管理员在计划中明确批准的能力，每个摘要绑定该能力的完整声明（不含可变 `support`）、配置/认证定义、HTTP 模板、运行时入口、可读配置键与 Browser Grant。

- **非只读能力准入**：`.ogp` 归档中的非只读能力在 `PluginPlan.operations` 带有 `high_risk: true`、`kind`、`effect`、`risk_warning`，默认不被选中，且若清单未指定 `approval` 则强制落为 `approval: 'always'`。
- **保护托管连接器**：`POST /admin/capabilities` 对任何已安装插件占用的连接器 ID 返回 `409 CONNECTOR_MANAGED`，禁止绕过安装计划修改能力或许可。

### 8.2 宿主兼容性

可选顶层 `host.contract`（`owngate.plugin-host/v1`）与 `engines`（`owngate` 必填、`sdk` 可选）的完整规则、错误码 `HOST_INCOMPATIBLE` 及启动保留策略见[宿主兼容性参考](plugin-compatibility.md)。

## 9. 管理 API 与生命周期契约

所有管理端点需管理员会话；全部 `/apply` 端点强制要求 Step-Up 二次认证。

| 端点 | 用途与载荷 |
|---|---|
| `GET /admin/plugin-catalog` | 返回当前已加载目录条目（`plugins`）、`boundaries` 与 `catalog_error` |
| `POST /admin/plugin-catalog/refresh` | 显式扫描本地目录并下载校验远程签名目录；任一远程目录失败保留上一次有效快照 |
| `GET /admin/plugins` | 列出已安装插件、状态（`active` / `disabled` / `quarantined` / 暂不可用原因）与元数据 |
| `GET /admin/plugins/:id/releases` | 返回指定插件（`id` 需 URL 编码）的历史已安装发行版列表供回滚 |
| `POST /admin/plugin-plans` | 生成安装或生命周期计划（有效期 10 分钟、重启失效），返回 `PluginPlan`（`$id: owngate.install-plan/v1`） |
| `POST /admin/plugin-plans/:id/apply` | 请求 `{ digest: "<64 位计划摘要>" }`，Step-Up 认证后原子提交，返回 HTTP 201 |
| `POST /admin/connection-migration-plans` | 请求 `{ connection_id, target_connector_id }`，生成历史内置连接等价迁移计划 |
| `POST /admin/connection-migration-plans/:id/apply` | 请求 `{ digest }`，Step-Up 认证后原子迁移连接并重置能力验证证据 |

### `POST /admin/plugin-plans` 请求形态

| `action` | 必填字段 | 说明 |
|---|---|---|
| `install`（默认） | `enabled_capabilities` + (`source` \| `archive_base64` \| `catalog_digest`)；或 `{ format: 'openapi', source, connector_id?, enabled_capabilities? }` | 预览并生成安装计划；`format` 可选 `'bundle'`（默认）或 `'openapi'` |
| `replace` / `upgrade` | `action`、`plugin_id`、`release_digest` + 同上来源与 `enabled_capabilities` | 更换发行摘要；存在引用时强制排空在途调用并校验契约/运行时声明/能力选择等价 |
| `rollback` | `action: 'rollback'`、`plugin_id`、`release_digest`、`target_release_digest` | 回滚至历史已存快照并按当前信任策略重新验签，保留启停状态 |
| `disable` / `enable` / `remove` | `action`、`plugin_id`、`release_digest` | 禁止携带来源或能力列表；`remove` 受连接/领域资源/未结操作引用保护（`409 PLUGIN_REFERENCED`） |

有引用切换时的排空校验允许任务终态为 `success`/`partial`/`failed`/`cancelled`，提案终态为 `rejected`/`executed`/`expired`/`cancelled`，领域操作终态为 `success`/`cancelled`；`unknown_outcome` 阻断切换。

## 10. 发布目录与宿主信任配置（`owngate.catalog/v1`）

### 10.1 服务端环境变量

| 环境变量 | 说明 |
|---|---|
| `OWNGATE_PLUGIN_CATALOG_DIR` | 本机目录路径，读取 `.json`、`.yaml`、`.yml`、`.ogp` 普通文件；支持 refresh 热扫描 |
| `OWNGATE_PLUGIN_CATALOGS_FILE` | JSON 文件路径，数组最多 10 项 `{ "url": "https://.../index.json", "trustedKeys": ["PEM..."] }`（目录公钥） |
| `OWNGATE_PLUGIN_TRUST_FILE` | JSON 文件路径，对象 `{ "<publisher>": ["PEM..."] }`（发布者公钥，与目录公钥独立） |
| `OWNGATE_ALLOW_UNSIGNED_PLUGIN_PACKAGES` | 仅精确值 `true` 允许本机未签名 `.ogp` 归档（默认关闭；对远程目录无效） |
| `OWNGATE_BUILTIN_CONNECTORS_DIR` | 仅限本地开发调试的显式目录加载开关；未设置时宿主严格保持零内置 |

### 10.2 远程签名目录索引格式

索引 URL 与全部归档 URL 必须为无用户信息、无片段的 `https://`；签名地址为索引路径追加 `.sig`（保留查询参数）。签名消息为 `owngate.catalog.v1\n` + `index.json` 原始字节（64 字节原始 Ed25519）。

```json
{
  "apiVersion": "owngate.catalog/v1",
  "expires_at": "2026-12-31T00:00:00Z",
  "releases": [
    {
      "id": "owngate/newapi",
      "version": "1.1.0",
      "url": "https://plugins.example/newapi-1.1.0.ogp",
      "sha256": "<64 位小写十六进制>"
    }
  ]
}
```

- **拉取策略与限额**：启动时仅扫描本地目录，不自动下载远程目录；仅在显式调用 `POST /admin/plugin-catalog/refresh` 时拉取。单索引 ≤ 1 MiB、≤ 100 条发行版；单包 ≤ 20 MiB；单目录源累计下载 ≤ 100 MiB，共享 120 秒超时。下载禁止重定向，拒绝私网与特殊地址并固定 DNS，不使用 `HTTP_PRIVATE_ORIGINS`。
- **失败隔离**：所有配置目录全部校验通过后才替换当前内存快照；任一失败保留上次有效快照并上报 `catalog_error`，不影响已安装插件运行。
