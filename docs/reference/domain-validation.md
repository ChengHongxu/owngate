# 领域框架验收与初始化

本次验证限定源码工作区。未部署、未发布，未对真实账户执行写入或清空已有数据。

## 自动测试证据

`apps/server/test/domains.test.ts` 使用真实本地 TCP HTTP server、SQLite worker、Vault 与生产应用服务。上游是可控协议夹具，生成文本是测试数据，**不是调用真实 AI 服务或真实内容平台**。

| 检查 | 验证方式 |
|---|---|
| 内容去重、编辑、删除、游标 | JSON Feed 多轮拉取 + 加密库读取 |
| 第二来源、分页 | WordPress REST 页码与分页 header |
| 资产独立模型 | 订单 JSON 输出，不进入内容仓库 |
| 两种流格式 | Chat Completions SSE 与 Ollama NDJSON |
| 幂等与结果未知 | 并发同键/异输入、断流后不重发、不允许继续生成 |
| 远端核对与停止 | Responses ID 落盘、GET retrieval、POST cancel |
| 租约恢复与并发 | 两 worker、不同资源并行、过期任务恢复、旧租约拒绝提交 |
| 原子提交 | 故障注入令最终事务回滚，内容/游标/事件保持原值 |
| 权限撤销 | 后台任务、Feed、历史/事件读取、附件读取与发送 |
| 可恢复事件 | 真实 HTTP SSE + Last-Event-ID + 撤权关闭 |
| HTTP/MCP 共享 | 同一资源通过管理初始化、HTTP 命令与 MCP 工具读取 |
| 密钥保护与重启 | 管理鉴权、step-up、credential 密文检查、数据库重开后继续查询 |
| 多来源聚合 | 多连接同 ID 隔离、单来源认证失败、暂停、移除来源、原 Feed URL 保留、逐来源权限预检 |
| Feed 独立撤销 | 两凭据独立失效，Feed 请求计数证明无上游采集 |
| 通用契约 | schema/扩展拒绝、可复用 runner 指向真实本地 endpoint |

连接入口回归增加了直接查询（无资产创建）、共享内部来源、暂停全部订阅停止采集，以及从连接打开会话。底层故障场景继续使用上述可控服务，不能解释为真实平台验证。

## ChatGPT 网页会话连接

`apps/server/test/chatgpt.test.ts` 验证真实目录加载、远程登录声明保留、客户端权限、SQLite 会话历史、请求键去重、远端会话标识续用、登录失效与结果未知不自动重发；此测试的浏览器 RPC 为夹具。

`OWNGATE_REAL_BROWSER_TEST=1 pnpm --filter @owngate/browser exec vitest run test/chatgpt-browser.test.ts` 使用真实 Chromium 与拦截的本地 HTML 页面，验证输入框发送、连续追问、不完整回答拒绝成功、缺少登录与非法远端标识拒绝。未使用真实 ChatGPT 账号；网站当前 DOM、账号风控与长回答行为仍需实测。[接入操作](../guides/chatgpt.md)。

## 管理界面验证

`node scripts/domain-ui-smoke.mjs` 使用 Chromium、独立 Fastify/SQLite 和本地 TCP 上游夹具：从统一连接目录创建连接，直接查询；在独立订阅页面选择已有连接创建订阅，添加第二个连接来源，等待后台同步，验证聚合 RSS；编辑移除来源后原 URL 继续有效，随后撤销 Feed；检查 390px 窄屏和移除后的导航。截图放在 `out/ui/domains/`，不保留明文 Feed 链接。

本文件只说明验证范围；实际测试数量和结果以命令输出及 `out/ui/domains/report.json` 为准，不沿用旧工作台的截图或结论。

## 尚需真实验证的信息

可以集中提供以下信息，凭据在管理界面/API 中录入，不在聊天中发送：

- 一个真实 JSON Feed URL 和一个 WordPress REST posts URL，注明可公开读取或认证方式。
- 一个 Chat Completions SSE endpoint、一个 Ollama NDJSON endpoint，及可用模型；Responses 如需核对/取消验收须支持 background、store 和对应路径。
- 如需浏览器资产实测：已登录的连接及允许查询的 capability，确认此次仅做读取。
- 浏览器聊天、专用协议、平台 webhook 的入口/认证及允许测试范围另行确认；ChatGPT 网页会话已提供参考适配器，但仍未完成真实账号验收；其他平台不推定可用。

## 初始化与数据重置

新增表在启动时初始化，不需要升级 SQL，也没有旧契约兼容层。现有有价值查询连接继续使用原查询执行路径；新领域数据使用 `og_*` 表。

开发时推荐新建独立数据库，不删除原测试实例：

```sh
pnpm install --frozen-lockfile
pnpm build
# 保留并设置现有持久主密钥。以下路径故意与原实例隔离。
DB_PATH="$PWD/owngate-domains.db" \
  OWNGATE_DOMAIN_CONNECTORS_DIR="$PWD/connectors/reference" \
  node apps/server/dist/main.js
```

设置 `MASTER_KEY_HEX_FILE` 指向自己的持久密钥，具体步骤见[贡献指南](../../CONTRIBUTING.md)。不要在两个实例同时绑定同一端口或共享可变浏览器 profile。独立数据库需重新创建管理员、客户端、连接和授权，见[使用指南](../guides/domain-resources.md)。

如果主动重置测试实例，先停止服务并保存需要保留的文件，再将数据库与 WAL/SHM 作为一组移走，启动新路径；不要在线直接删表。Vault 密钥丢失的正式离线 `vault reset` 已扩展清除新领域内容、操作、事件、Feed 凭据；这是显式破坏性恢复命令，不是日常初始化方式。本次没有替用户执行 reset。

## 订阅授权边界回归

本地 HTTP 夹具验证：账户所有权、只读订阅无需连接权限、创建订阅不能覆盖来源、Feed 签发单独授权、客户端撤销不停止账户同步、客户端 Feed 凭证失效、移除权限后旧凭证不恢复、共享采集时暂停快照不变化、同步委托停止、关闭对外访问与删除。浏览器脚本还操作独立订阅页面、Feed 管理和客户端订阅权限。均不等于真实知乎/Bilibili 同步验证。


### 现有连接的信息流订阅（2026-11-09）

Bilibili、知乎 manifest 已声明 `social-feed-v1` 订阅映射。契约测试验证发现、
来源参数校验、正常查询接口保留及稳定 ID 映射；隔离 SQLite + 模拟浏览器 RPC
验证受管查询 → 持久采集 → Feed 凭证读取。浏览器实际操作了已有连接选择与推荐流选项。

另使用本地已有浏览器登录会话进行只读验证，测试数据库与正式试用数据隔离：
Bilibili 推荐流成功采集 5 条，操作成功，RSS HTTP 200 且包含条目。
Bilibili 关注流直接读取遇到 `RATE_LIMITED`，未完成真实 RSS 验证；知乎推荐流
通过完整正常执行链路返回 `LOGIN_REQUIRED`，尚需在受管浏览器重新登录。
不代表长期定时运行、知乎成功采集、关注流 RSS 或完整历史已经验证。
截图与脱敏报告位于 `out/ui/subscription-feeds/`，不含 Feed 密钥或 Cookie。

### 多来源聚合订阅（2026-11-10）

本地 HTTP/SQLite 集成测试覆盖多个连接的相同上游 ID、一个来源 401、逐来源权限预检、
暂停快照、移除来源保留 Feed URL、重复来源拒绝和失败编辑不改变原快照。
受管浏览器 RPC 夹具另验证同一连接的推荐流与关注流可以并存，相同内容只输出一次。
Chromium 验证添加两个来源、读取两条聚合 RSS、移除来源后原 URL 仍返回剩余内容；无浏览器脚本错误。

使用已有真实登录会话的隔离测试：Bilibili 推荐流成功采集 5 条；知乎推荐流返回
`RISK_CONTROL_DETECTED`，未取得内容。聚合 Feed HTTP 200，包含 Bilibili 的 5 条。
这验证了真实单来源失败不会阻止另一个来源输出，不代表两个平台均已成功或长期轮询已验证。
脱敏报告：`out/ui/subscription-feeds/multi-source-live-report.json`；未保存 Feed 密钥。

### 按连接分组的订阅编辑器（2026-11-10）

前端测试覆盖同连接多流/多能力分组、独立配置保留、多选组合去重与最后选项保护。
Chromium 本地 HTTP 夹具验证：关注流与推荐流同时选中时仅显示一个连接组；
连续添加多个连接会收起先前分组，添加入口位于列表末尾，创建/保存固定在弹窗底栏；
保存并重开后分组和选择保留，原 Feed URL 可继续读取。检查了 390px 深色布局。
截图位于 `out/ui/domains/08-grouped-source-options.png`、`09-grouped-add-source.png`。
此次是界面和存取流程回归，没有新增真实平台验证。

### 单步创建与内容流独立配置（2026-11-10）

Chromium 本地 HTTP/SQLite 夹具回归：直接打开完整创建表单，没有「下一步」；
同一连接选择关注流和推荐流后，分别设置 8 条与 25 条，创建并重开编辑时原值保留；
将关注流改成 12 条时推荐流保持 25 条，保存后读取服务端记录确认二者仍独立。
同时回归多连接添加、组折叠、Feed URL 保留、窄屏和错误帮助，无新增真实平台调用。


### 统一连接入口自检（2026-11-10）

删除按持久执行类型分流的连接详情页，统一配置、凭据、登录恢复、授权入口和能力卡片布局。
CLI 删除 `conversation` 命令，改为根据发现结果使用 `call <连接> <能力>`；首次调用由服务端建立上下文，后续使用 `--resource` 显式续用。
HTTP 与 MCP 的 `invoke` 复用该应用服务；底层会话生命周期、历史与转交仍是共享领域语义。

本地真实 HTTP / SQLite 夹具验证统一查询、SSE 与 NDJSON 调用、幂等请求复用、同键不同输入冲突、上下文续用、跨连接绑定与撤权。
CLI 子进程夹具验证自定义能力名 `custom.generate`、缺失请求键时不提交、调用路由、异步退出码和上下文参数。
Chromium 界面验收覆盖共享详情页、认证入口、单独能力弹窗、订阅及 390px 布局；截图位于 `out/ui/domains/`。
ChatGPT 浏览器测试使用实际 Chromium 和拦截的本地 HTML，未新增真实 ChatGPT 账号调用。
