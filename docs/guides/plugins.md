# 插件安装、开发与发布手册

本手册是 OwnGate 平台插件的**唯一权威操作与开发指南**。OwnGate 本体零内置平台，所有平台能力均通过本手册描述的插件体系安装：

- **单文件声明式 HTTP / OpenAPI 3.0 导入**：快速接入只读 REST API，零代码执行；
- **`.ogp` 签名归档插件**：支持多连接器、隔离 `code` 运行时（独立 `runtime-http` 容器）与 L1/L2 纯只读 `browser` 运行时，支持能力级 RSS 订阅以及 HTTP/Code 受控非只读写操作。

完整协议字段见[插件契约 v1](../reference/plugin-contract.md)，版本兼容性见[插件宿主兼容性](../reference/plugin-compatibility.md)，进程隔离和签名信任见[架构与信任边界](../explanation/architecture.md)。

---

## 一、安装插件与配置目录

### 1.1 配置本地目录与发布者信任

管理员通过环境变量向 `apps/server` 指定插件目录与发布者公钥信任文件（修改环境变量或信任文件后需重启服务；目录内新增/变更文件可通过界面「刷新目录」热加载）：

```sh
export OWNGATE_PLUGIN_CATALOG_DIR="/path/to/plugin-catalog"
export OWNGATE_PLUGIN_TRUST_FILE="/path/to/plugin-trust.json"
```

- `OWNGATE_PLUGIN_CATALOG_DIR`：扫描目录内的 `.ogp`、`.yaml`、`.yml`、`.json` 普通文件。
- `OWNGATE_PLUGIN_TRUST_FILE`：发布者命名空间到 Ed25519 公钥 PEM 数组的 JSON 映射（注意填入 PEM 文本，而非路径）：

```json
{
  "owngate": [
    "-----BEGIN PUBLIC KEY-----\n替换为发布者的 Ed25519 公钥内容\n-----END PUBLIC KEY-----"
  ]
}
```

> 本地开发调试未签名 `.ogp` 归档时，可额外设置 `OWNGATE_ALLOW_UNSIGNED_PLUGIN_PACKAGES=true`（默认关闭）。此开关绝不放行无效或不受信任的签名，且对远程目录无效。

### 1.2 配置远程签名目录

将目录清单保存为 JSON 文件并把 `OWNGATE_PLUGIN_CATALOGS_FILE` 指向它（最多 10 个源）：

```json
[
  {
    "url": "https://plugins.example/index.json",
    "trustedKeys": [
      "-----BEGIN PUBLIC KEY-----\n替换为目录维护者的 Ed25519 公钥内容\n-----END PUBLIC KEY-----"
    ]
  }
]
```

- **双层独立验签**：目录公钥仅校验 `index.json` + `index.json.sig`；目录中的 `.ogp` 包仍必须通过 `OWNGATE_PLUGIN_TRUST_FILE` 中的发布者公钥验签。
- 服务启动时不自动拉取远程目录；在「插件市场」点击「刷新目录」（或调用 `POST /admin/plugin-catalog/refresh`）后显式下载校验。

### 1.3 通过界面安装、导入与创建连接

「全部」包含目录和已导入的插件。「未安装」提供安装入口，「已安装」提供能力配置、启停、升级和历史版本。目录按插件展示最新版。

1. 进入后台「插件市场」的「未安装」，选择目录中的插件，或点击「导入插件」选择：
   - **上传 `.ogp` 归档**；
   - **粘贴单文件声明式 YAML / JSON**；
   - **导入 OpenAPI 3.0 文档**（填写连接器 ID，自动编译为声明式只读 HTTP 插件计划）。
2. 预览安装计划：核对插件身份、发行摘要、`engines` 兼容性、运行时隔离状态及每项能力的方法、路径与风险标注。
   - **非只读能力**（来自 `.ogp` 归档的写入或外部发送操作）会标注高风险警告，默认不自动勾选，需按需显式勾选；未显式声明审批策略的写能力默认受 `approval: 'always'` 保护。
3. 至少选择一项能力并确认安装，完成管理员二次认证（Step-Up）。
4. 前往「连接 → 添加连接」，选择刚安装的平台，填写配置与凭据（浏览器平台通过远程登录完成授权），验证能力后再授予客户端最小权限。

---

## 二、开发声明式 HTTP 插件与 OpenAPI 3.0 导入

### 2.1 单文件声明式插件（`owngate.restricted/v1`）

适合纯只读 JSON API，无需打包或代码运行环境。以下示例保存为 `my-service.yaml`，放入目录或粘贴导入即可：

```yaml
apiVersion: owngate.plugin/v1
id: example/my-service
version: 1.0.0
name: 示例资产服务
summary: 读取账户余额与动态流
host:
  contract: owngate.plugin-host/v1
engines:
  owngate: '>=0.1.5 <0.2.0'
connector:
  id: service
  format: owngate.restricted/v1
  runtime: http
  definition:
    connector: service
    version: 1.0.0
    title: 示例资产服务
    access: official_api
    config:
      base_url:
        type: string
        format: uri
        required: true
        label: 服务地址
    auth:
      type: bearer
      fields:
        token:
          type: string
          label: API Token
          secret: true
          required: true
    http:
      base: '{{config.base_url}}'
      headers:
        Authorization: 'Bearer {{secret.token}}'
    components:
      schemas:
        Balance:
          type: number
    capabilities:
      - id: account.balance
        title: 账户余额
        kind: query
        effect: read
        request:
          method: GET
          path: /api/balance
        output:
          balance:
            from: $.balance
            schema: { $ref: '#/components/schemas/Balance' }
```

规则要点：
- 顶层 `version` 与 `definition.version`、`connector.id` 与 `definition.connector` 必须一致；安装后的连接器目录 ID 为 `example/my-service:service`。
- 多个能力共用结构可放入 `components.schemas` 并以 `$ref: '#/components/schemas/<Name>'` 引用；可用 `presentation`（`stats`/`table`/`list`/`feed`/`json`）声明前端静态展示布局。
- 凭据字段只声明元信息，永远不写入真实 Token 或默认值。

### 2.2 导入 OpenAPI 3.0 文档

在「插件市场 → 导入插件」切换为 **OpenAPI 3.0**（或调用 `POST /admin/plugin-plans`，传 `{ format: 'openapi', source, connector_id, enabled_capabilities }`）：

- 支持 OpenAPI `3.0.x`，取首个固定绝对 `servers[0].url`，统一采用单一 Bearer 或 Header API Key；
- 仅允许只读 `GET` 操作，响应 `200`/`201` JSON 自动映射到 `data.result`；
- 支持扩展注解 `x-owngate-config`、`x-owngate-verification`、`x-owngate-presentation`（路径相对 `$.result`）与 `x-sensitivity`、`x-unit`；
- 详细字段子集与上限（128 KiB / 50 操作）见[插件契约 v1 §4](../reference/plugin-contract.md#4-openapi-30x-导入契约)。

---

## 三、开发 `.ogp` 代码插件（隔离 `runtime-http` 容器）

当上游需要签名计算、分页合并、响应清洗或受控写入时，构建包含 `dist/adapter.mjs` 的 `.ogp` 归档，运行在独立无网的 `packages/runtime-http` 容器沙箱（`bubblewrap` + `prlimit`）中。

### 3.1 目录结构与 `plugin.yaml`

```text
my-code-plugin/
├── plugin.yaml
├── connectors/
│   └── service.yaml
└── dist/
    └── adapter.mjs   # 所有依赖须提前打包为单/多文件纯 ESM，无运行时 npm install
```

`plugin.yaml` 示例：

```yaml
apiVersion: owngate.plugin/v1
id: example/my-code
version: 1.0.0
name: 代码插件示例
publisher: example
engines:
  owngate: '>=0.1.5 <0.2.0'
  sdk: '^0.1.5'
connectors:
  - id: service
    manifest: connectors/service.yaml
    runtime:
      name: code
      entrypoint: dist/adapter.mjs
      requires: [http]
      config: [unit_scale]   # 仅暴露显式声明的非敏感配置键
```

### 3.2 使用 `@owngate/plugin-sdk` 编写适配器

```js
import { definePlugin, PluginError } from '@owngate/plugin-sdk';

export default definePlugin({
  'account.summary': async (input, context) => {
    const target = context.http.targets[0];
    const raw = await context.http.request({ method: target.method, url: target.url });
    if (!raw || typeof raw !== 'object') {
      throw new PluginError('PARSE_FAILED', 'Unexpected upstream response');
    }
    const scale = Number(context.config?.unit_scale ?? 1);
    return {
      data: { total: Number(raw.total ?? 0) / scale },
      data_time: new Date().toISOString(),
    };
  },
});
```

- 适配器不接收凭据、不直连外网，只能经 `context.http.request(...)` 调用清单声明的 `(method, url)` 白名单，由 `apps/server` 注入凭据并完成 DNS 固定防 SSRF 校验。
- 若在 `.ogp` 归档中声明受控非只读能力（如 `kind: action`、`effect: write`、`request.method: POST`），可传 `{ method: 'POST', url, body }`；该能力在安装计划中标注高风险并默认受 `approval: 'always'` 保护。
- 仓库内的参考示例见 [New API 插件说明](../../connectors/newapi/README.md)。

---

## 四、开发 L1 / L2 纯只读浏览器插件

浏览器插件运行在 `apps/browser` 的无网 `bwrap` 沙箱中，通过结构化只读 Broker 与受管 Chromium 交互，绝不接触 `Page`、`BrowserContext`、Cookie 或 CDP，也绝不在页面上下文执行任意 JS。浏览器插件仅允许声明只读查询能力（`kind: query`、`effect: read`）；需要写入的平台请使用官方 API（`http` / `code` 插件）并走审批提案闭环。

### 4.1 按能力声明 `runtime.browser` 授权

在 `plugin.yaml` 中为每项浏览器只读能力声明所需级别的最小授权（L1/L2 可按能力组合）：

```yaml
connectors:
  - id: my-site
    manifest: connectors/my-site.yaml
    runtime:
      name: browser
      entrypoint: dist/adapter.mjs
      browser:
        # L1：固定页面只读文本提取
        profile.summary:
          origins: ['https://example.com']
          target: 'https://example.com/me'
          selectors: ['h1.username']
        # L2：受限域名 JSON 响应截获（适合信息流/历史档案/收藏，可叠加 subscribable）
        feed.list:
          origins: ['https://example.com', 'https://api.example.com']
          target: 'https://example.com/feed'
          selectors: []
          navigations: ['https://example.com/feed']
          intercept:
            url_patterns: ['https://api.example.com/v1/feed*']
            max_responses: 5
            max_scrolls: 2
            scroll_wait_ms: 800
            # 可选：局部滚动容器白名单（如侧边栏历史列表），经 boundingBox + mouse.wheel 滚动，无页面 JS 求值
            scroll_selectors: ['nav[aria-label="History"]', 'nav']
```

### 4.2 编写浏览器适配器

```js
import { defineBrowserPlugin, PluginError } from '@owngate/plugin-sdk';

export default defineBrowserPlugin({
  'feed.list': async (_input, context) => {
    const res = await context.browser.request({
      operation: 'intercept_json',
      max_responses: 3,
      max_scrolls: 1,
      scroll_selector: 'nav',
    });
    const items = res.responses.flatMap((r) => Array.isArray(r.body?.items) ? r.body.items : []);
    return {
      data: {
        items: items.map((item) => ({
          id: String(item.id),
          title: String(item.title ?? ''),
          text: String(item.summary ?? ''),
          url: item.url ? String(item.url) : undefined,
          author: item.author ? { name: String(item.author) } : undefined,
          published_at: item.published_at ?? null,
        })),
      },
      data_time: new Date().toISOString(),
    };
  },
});
```

- L2 `intercept_json` 在独立临时页面中执行并在 `finally` 关闭，不干扰远程登录页面；自动执行与探活默认启用严格域名白名单（`egress_strict: true`），人工远程登录不启用域名严格模式以兼容 OAuth/SSO/验证码重定向，内网地址始终禁止。
- 登录失效、验证码与风控会自动抛出 `LOGIN_REQUIRED`、`CAPTCHA_PRESENT`、`RISK_CONTROL_DETECTED`。
- L2 只读历史档案与侧边栏局部滚动示例参考 [ChatGPT 插件说明](../../connectors/chatgpt/README.md)。

---

## 五、声明能力级 RSS / Atom 订阅（`subscribable`）

任何声明式 HTTP、Code 或 Browser 插件的只读查询能力（`kind: query`、`effect: read`），只要输出 `data.items[]` 符合 `feed-item/v1` 规范并在该能力上声明 `subscribable`，即可直接被用户纳入跨平台或同连接多能力聚合订阅：

```yaml
capabilities:
  - id: feed.list
    title: 关注动态
    kind: query
    effect: read
    subscribable:
      format: feed-item/v1
      min_interval_seconds: 300
    request: { method: ADAPTER, path: /feed }
    output:
      items:
        from: $.items
        schema:
          type: array
          items:
            type: object
            required: [id]
            properties:
              id: { type: string }
              title: { type: string }
              text: { type: string }
              url: { type: string }
              author: { type: object, properties: { name: { type: string } } }
              published_at: { type: ['string', 'null'] }
              media: { type: array }
              tags: { type: array, items: { type: string } }
              kind: { type: string }
```

- 同一平台可为多个能力分别声明 `subscribable`（例如关注动态、历史记录、稍后再看），宿主使用 `${connection_id}:${operation}` 命名空间隔离条目，互不覆盖。
- 严禁在 `platform` 字段写死固定枚举，必须保持开放字符串。订阅使用与授权见[能力调用与 RSS 订阅指南](domain-resources.md)。

---

## 六、打包、验签与构建签名目录

以下命令均在已构建的仓库根目录执行（`pnpm build`）。私钥必须存放在插件目录之外，且绝不挂载到运行中的 OwnGate 服务。

### 6.1 生成密钥、打包与独立验签

```sh
mkdir -p out/plugin-keys out/plugin-catalog
openssl genpkey -algorithm ED25519 -out out/plugin-keys/publisher-private.pem
openssl pkey -in out/plugin-keys/publisher-private.pem -pubout -out out/plugin-keys/publisher-public.pem

# 1. 打包并生成 release.json + release.sig（输出路径不能位于源目录内，且不能覆盖已有文件）
node scripts/package-plugin.mjs path/to/my-plugin out/plugin-catalog/my-plugin-1.0.0.ogp \
  --signing-key out/plugin-keys/publisher-private.pem

# 2. 生成发布者信任文件
node --input-type=module -e 'import {readFileSync,writeFileSync} from "node:fs"; writeFileSync("out/plugin-trust.json", JSON.stringify({ example: [readFileSync("out/plugin-keys/publisher-public.pem", "utf8")] }));'

# 3. 离线校验归档完整性、签名、连接器契约与 engines 语法
node scripts/validate-plugin.mjs out/plugin-catalog/my-plugin-1.0.0.ogp \
  --trust-file out/plugin-trust.json
```

未签名本地开发包可省略 `--signing-key`，校验时传 `--allow-unsigned`。

### 6.2 签名自定义远程目录

准备符合 `owngate.catalog/v1` 的 `index-source.json`（含未来 `expires_at`、HTTPS `.ogp` 链接与完整字节 SHA-256），用**独立的目录私钥**签名：

```sh
node scripts/sign-plugin-catalog.mjs index-source.json out/catalog/index.json \
  --signing-key out/plugin-keys/catalog-private.pem
```

将 `index.json` 与 64 字节 `index.json.sig` 原样部署到同一 HTTPS 路径下。

### 6.3 一键打包官方示例 6 平台目录

仓库提供一键构建脚本，将 `connectors/` 下的 6 个官方示例平台（`newapi`、`bilibili`、`zhihu`、`xiaohongshu`、`x`、`chatgpt`）全部打包为签名 `.ogp` 并产出 `index.json` + `index.json.sig`：

```sh
node scripts/build-official-catalog.mjs \
  --out-dir out/official-catalog \
  --publisher-key out/plugin-keys/publisher-private.pem \
  --catalog-key out/plugin-keys/catalog-private.pem
```

- 本地目录模式：省略 `--base-url`，直接将 `OWNGATE_PLUGIN_CATALOG_DIR` 指向 `out/official-catalog`；
- 远程目录模式：传入 `--base-url https://plugins.example/official`，上传生成的 `.ogp`、`index.json` 与 `index.json.sig`，并分别配置 `OWNGATE_PLUGIN_CATALOGS_FILE` 与 `OWNGATE_PLUGIN_TRUST_FILE`。

---

## 七、运行环境检查、生命周期与维护

### 7.1 检查隔离运行环境

在部署或开发变更后，可用独立容器隔离检查验证 `runtime-http` 与浏览器沙箱是否就绪（详见[测试指南](testing.md)）：

```sh
node scripts/http-runtime-smoke.mjs --build
node scripts/browser-smoke.mjs --build
node scripts/plugin-browser-lifecycle-smoke.mjs
```

### 7.2 升级、替换、回滚、停用与移除

- **升级与替换**可在「已安装」标签中操作，或通过 `POST /admin/plugin-plans`（`action: 'upgrade' | 'replace'`）提交新发行版并完成 Step-Up 确认。存在连接引用时，宿主等待在途调用结束，并校验契约、运行时声明与能力选择等价，保留原连接 ID、配置、凭据与客户端授权。
- **回滚**：打开「历史版本与回滚」（`GET /admin/plugins/:id/releases`），提交 `action: 'rollback'` 计划并确认；目标快照会按当前信任策略重新验签。
- **停用 / 启用 / 移除**：停用保留配置与选择；移除受连接、领域资源与未结操作引用保护（返回 `PLUGIN_REFERENCED`），不会静默删除连接或凭据。

### 7.3 迁移历史内置连接

早期从内置连接器创建的连接，可在安装等价插件并暂停原连接（确保无活跃资源或任务引用）后，在连接详情使用「连接器迁移」（`POST /admin/connection-migration-plans` → Step-Up `apply`）完成平滑切换；迁移后保留原连接 ID、配置、凭据与授权，重置能力验证证据。

### 7.4 允许访问自托管内网 HTTP / MCP 上游

HTTP、Code 插件与远程 Streamable HTTP / SSE MCP 默认禁止访问私网、回环及保留地址。需连接自托管内网服务时，在服务端环境变量设置精确 Origin 白名单并重启（禁止通配符、路径或用户信息）：

```dotenv
HTTP_PRIVATE_ORIGINS=http://internal.example:8080,https://service.internal
```

浏览器代理不继承 `HTTP_PRIVATE_ORIGINS`，始终仅允许解析到公网地址。

---

## 八、托管第三方 MCP Server（`runtime: 'mcp'`）与反向隧道主机（`runtime: 'agent-tunnel'`）

第三方 MCP Server 与远端主机均通过**普通连接（`Connection`）**接入统一连接目录与通用详情页，严格遵守 `AGENTS.md`，无专属菜单或平行入口：

### 8.1 第三方 MCP Server 托管与 Tool Pinning

- **模式 A（远程 Streamable HTTP / SSE MCP）**：在连接配置中填写 `mode: 'http'` 与 `url`，凭据保存在服务端 Vault 中自动注入出站请求头（禁止透传下游客户端 Token），经 `@owngate/network-policy` DNS 固定防 SSRF。
- **模式 B（隔离 Stdio MCP）**：在连接配置中填写 `mode: 'stdio'`、`command` 与 `args`。`apps/server` 绝不直接 `spawn` 第三方进程，全部经 HMAC-SHA256 签名 RPC 转发至独立 `packages/runtime-mcp` 沙箱工作器（生产通过 `MCP_RUNTIME_URL` + `MCP_RUNTIME_SECRET` 连接独立容器），工作器无法接触 SQLite、Vault 或主密钥。
- **Tool Pinning 与漂移自动冻结**：
  1. 在通用连接详情页点击「发现 / 校验上游工具」（`POST /admin/connections/:id/mcp/discover`）；
  2. 新发现工具**默认全部禁用**且不信任上游 `readOnlyHint`；管理员逐项审定启用状态、`kind`、`effect`、4 级 `risk_tier` 并可填写覆盖上游描述的 `sanitized_description`；
  3. 经 Step-Up 锁定生成密码学 `McpToolPinSnapshot`（`POST /admin/connections/:id/mcp/pin`）后才对客户端可见；
  4. 探活或调用前检测到上游工具 `definition_digest` 变化会立即冻结为 `disabled (TOOL_DRIFT_DETECTED)` 并写 `mcp.tool.drift_detected` 审计告警。

### 8.2 服务器反向隧道（`owngated` + `agent-tunnel`）

1. 在通用连接详情页（由 `authFlow.kind === 'device_pairing'` 自动渲染）点击「生成一次性配对码」（Step-Up，TTL ≤ 180s）；
2. 在目标主机运行极简静态 Go 守护进程 `owngated pair` 与 `owngated run`（详见 [`cmd/owngated/README.md`](../../cmd/owngated/README.md)），建立零入站端口的 Ed25519 鉴权反向 WebSocket 隧道；
3. 主机上线后 `ConnectionHealth.presence` 实时显示在线态与设备信息；在连接详情页点击「吊销设备」（Step-Up）可立即踢出活跃隧道并拒绝重连。
