# 查询连接能力与提供 RSS 订阅

连接负责接入外部平台；订阅负责向 RSS 阅读器输出内容。查询与对话通过连接能力调用，订阅在独立的「订阅」页面管理。

## 添加连接与授权调用

1. 在「连接 → 添加连接」选择连接器，填写名称和端点、模型等配置。
2. 在连接详情录入所需凭据。凭据使用共享 Vault 保存，不放进能力输入或订阅规则。
3. 在「客户端 → 连接权限」授权具体操作。`gateway.subscribe` 允许客户端基于连接创建订阅，还必须拥有所选同步操作的权限。`gateway.events/history/attachments/manage` 分别控制业务事件、会话历史、附件、任务恢复。
4. 在连接详情选择已授权客户端试用查询；真实调用使用 MCP/API/CLI。

HTTP 运行时默认只允许连接的 `endpoint`；其他路径通过 `allowed_endpoints` 显式配置。默认禁止内网和重定向，自己控制的内网服务需启用 `allow_private`。更改目标端点会清除凭据，需重新录入。

## 直接查询

```sh
owngate query AFF account.balance
owngate query '我的订单接口' query --input '{"page":1}'
```

HTTP 带客户端 Bearer 令牌，向 `POST /api/domains` 提交：

```json
{"action":"invoke","connection_id":"连接ID","connector_id":"http-json-asset","operation":"query","input":{"page":1}}
```

返回 `{id,state,resource_id}`；用 `{"action":"status","operation_id":"操作ID"}` 读取结果。内部 resource_id 只用于执行和事件，不需要用户先创建资产。`POST /api/invoke` 返回 HTTP 202 与同一票据；MCP `query` 返回票据后通过 `domain_read status` 读取。

## 创建阅读器订阅

1. 打开「订阅 → 创建订阅」。
2. 在同一个创建弹窗中填写名称、同步间隔并选择已有连接，无需先选择来源再进入下一步。每个连接在编辑器中显示为一个来源组，可直接同时勾选关注流、推荐流等选项；有多个同步能力时，也在组内多选。每条选中的内容流在自己的行内配置条目数等参数；例如关注流 8 条、推荐流 25 条，互不影响。点击最后一组下方的「＋ 添加来源」继续添加其他连接，上一组自动收起为摘要，新组展开并聚焦。创建和保存按钮固定在弹窗底栏。同一订阅最多 50 个同步组合，共用筛选条件和同步间隔。
3. 打开该订阅的「Feed 链接」，填写阅读器名称并生成链接。
4. 将 RSS 或 Atom URL 复制到阅读器。完整 URL 仅生成时显示，按密钥保管。

这个流程使用用户的管理会话，不需要创建或选择客户端。只有声明同步能力的连接可选；添加普通知乎或 Bilibili 连接不会自动获得未实现的同步适配器。

一个订阅可包含多个连接的多个同步能力，只需生成一个 RSS/Atom URL。编辑订阅可以添加、移除或调整来源，原链接保持有效。各来源独立采集，部分失败时其余来源继续更新；展开来源状态可查看出错的来源。内容按连接及上游内容 ID 去重，同一连接的不同流中的相同内容只输出一次。移除来源也会移除该来源独有的 Feed 条目。

多个订阅可以复用同一连接、操作和来源配置的内部同步源。框架按有效订阅的最短间隔采集；暂停或修改间隔后重新计算。每个订阅保存自己的输出快照，暂停后不会跟随其他订阅继续变化。Feed 只读存储，不触发上游请求。

- **暂停**：停止该订阅更新，已保存的 Feed 内容仍可读取。
- **停止持续同步授权**：阻止继续采集；只有用户可重新授权，客户端不能自行恢复委托。
- **关闭对外访问**：该订阅的所有 Feed URL 暂停访问，不影响客户端已有的内容读取授权。
- **撤销链接**：永久撤销单个凭证；可生成新链接，不恢复旧链接。
- **删除订阅**：停止同步委托、关闭全部链接并移除订阅授权。来源连接保留。

单个来源登录失效会停止该来源采集，已同步内容保留。恢复登录后可恢复订阅同步。遇到平台安全验证时，点击错误状态旁的问号，再选择「打开来源连接」，在远程浏览器完成验证码或安全验证，然后返回点击「重试同步」，该按钮重新启用后台采集，不跳转页面。错误状态和错误代码直接显示，原因及处理方法收在问号中。

## 授权 Agent 访问订阅

在「客户端 → 订阅权限」按订阅配置：

| 权限 | 行为 |
|---|---|
| 读取内容 | 读取订阅信息、已同步内容、更新状态和业务事件 |
| 管理订阅 | 编辑、暂停、恢复、删除；修改筛选或间隔还需来源连接创建订阅及同步操作权限 |
| 管理 Feed 链接 | 签发和撤销链接；不自动获得读取内容的权限 |

订阅读取不需要来源连接权限，也不会返回完整 Feed URL。拥有连接能力不自动获得已有订阅。客户端代建订阅默认获得该订阅 read/manage，不自动获得 Feed 签发权限。订阅归用户账户，created_by 用于审计和撤销时列出持续订阅。

CLI 创建与读取：

```sh
owngate subscription add '我的内容来源' --label '关注内容' --every 300 --contains '关键词'
owngate subscription ls
owngate subscription read <订阅ID>
owngate subscription pause <订阅ID>
owngate subscription resume <订阅ID>
owngate subscription feed <订阅ID>
```

`feed` 需单独授权，输出包含秘密。客户端添加或替换来源必须拥有每个来源连接的 `gateway.subscribe` 及对应同步操作权限，并拥有目标订阅的管理权限。普通连接器不允许客户端覆盖管理员配置；受管信息流仅允许声明并校验过的来源选项，不能改变认证或扩大出网范围。

订阅的 read/feed 权限覆盖整个聚合结果。添加来源后，已授权的读取客户端和现有 Feed 链接都会看到新增内容；需要不同可见范围时，请创建独立订阅。

CLI 聚合多个已有连接（名称或 ID）：

```sh
owngate subscription combine --label '每日阅读' --every 300 --sources '[{"connection":"知乎","operation":"feed.list","config":{"source":"recommended"}},{"connection":"Bilibili","operation":"feed.list","config":{"source":"recommended"}}]'
```

HTTP/MCP 复用 `subscribe/read/enable/update_subscription/delete_subscription/feed_token/revoke_feed`。例如：

```json
{"action":"subscribe","sources":[{"connection_id":"知乎连接ID","connector_id":"zhihu","operation":"feed.list","config":{"source":"recommended"}},{"connection_id":"Bilibili连接ID","connector_id":"bilibili","operation":"feed.list","config":{"source":"recommended"}}],"label":"每日阅读","interval_ms":300000}
```

修改命令为 `{"action":"update_subscription","resource_id":"订阅ID","patch":{"label":"新名称","interval_ms":600000}}`。替换来源可提交 `patch.sources`（结构同创建时的 `sources`），传入完整保留列表；不能同时提交 `sources` 和单来源字段。生成链接可指定 `label`；Feed 位于 `/feeds/<token>/rss` 或 `/feeds/<token>/atom`。

## 撤销客户端

在撤销对话框查看该客户端创建的持续订阅，可选择「同时停止此客户端创建的订阅同步」。不勾选时，用户账户的持续同步委托继续有效。

撤销客户端会立即阻止其 API/MCP 访问，并永久撤销由它签发的全部 Feed 凭证。单独移除某订阅的 Feed 管理权限，也永久撤销它为该订阅签发的链接，重新授权不会恢复旧链接。用户在管理界面签发的阅读器链接独立存在。

## 调用会话

```sh
owngate cap ls '我的模型服务'
owngate call '我的模型服务' send --key request-001 --input '{"text":"你好"}'
owngate operation get <操作ID>
owngate resource read <返回的resource_id>
```

能力名以 cap ls / show 的发现结果为准，示例连接声明 send。后续调用使用 `call <连接> <能力> --resource <resource_id>`；不需要独立的连接类别命令。会话保持创建客户端隔离；发送需稳定 request_key。远端结果 unknown 时不得换键重发，先 reconcile 或人工核对。附件、历史和事件分别授权。上下文转交必须显式 transfer。

HTTP `GET /api/resources/:id/events` 使用 Bearer 认证，支持 Last-Event-ID；MCP 用 `domain_read events` 游标续读。订阅内容事件位于订阅 ID，不暴露共享源的内容。

## 当前边界

旧查询任务与持久操作仍使用不同存储；管理后台任务列表只汇总旧查询任务。旧聚合查询与 CLI --all/--tag 尚未合并新执行器。订阅最多显示 500 项、Feed 最多 200 项，无自动归档；客户端不能任意创建新来源参数组合。真实平台验证范围见[验收记录](../reference/domain-validation.md)。
