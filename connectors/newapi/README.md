# New API 官方插件说明

本插件（`owngate/newapi`）以 QuantumNous/new-api 官方项目的公开管理 API 为依据，核对提交为 [`45746eee4de25ab1eb75d4b7fbb8de2199483ea3`](https://github.com/QuantumNous/new-api/tree/45746eee4de25ab1eb75d4b7fbb8de2199483ea3)。本地 HTTP fixture 按这些返回结构构造，不表示已访问用户站点或验证所有 fork。

连接通过普通管理界面创建，按目标站点的管理访问令牌（PAT）实际权限访问相应只读接口；核心层与连接器不再设置 `role` 开关，也不会为令牌扩大权限。不读取渠道密钥，也不把 PAT 当作上游模型调用密钥。

| 能力 | 官方路由 | 说明 |
| --- | --- | --- |
| `account.balance` / `account.usage` | `GET /api/user/self` | 当前账号余额与已用额度 |
| `model.list` | `GET /api/user/models` | 当前账号可见模型列表 |
| `model.prices` | `GET /api/pricing` | 模型价格与倍率 |
| `usage.logs` / `usage.summary` | `GET /api/log/self` / `/api/log/self/stat` | 个人用量记录与时段汇总 |
| `system.status` | `GET /api/status/test` | 站点系统健康状态（需管理员令牌权限） |
| `channel.list` / `channel.balance` | `GET /api/channel/` / `/api/channel/:id` | 渠道列表与缓存余额（需管理员令牌权限） |
| `admin.logs` / `admin.usage` | `GET /api/log/` / `/api/log/stat` | 全站用量日志与汇总（需管理员令牌权限） |
| `admin.users` | `GET /api/user/` | 用户额度列表（需管理员令牌权限） |

接口来源：[API 路由](https://github.com/QuantumNous/new-api/blob/45746eee4de25ab1eb75d4b7fbb8de2199483ea3/router/api-router.go)、[渠道路由](https://github.com/QuantumNous/new-api/blob/45746eee4de25ab1eb75d4b7fbb8de2199483ea3/router/channel-router.go)、[用量控制器](https://github.com/QuantumNous/new-api/blob/45746eee4de25ab1eb75d4b7fbb8de2199483ea3/controller/log.go)、[价格结构](https://github.com/QuantumNous/new-api/blob/45746eee4de25ab1eb75d4b7fbb8de2199483ea3/model/pricing.go)。

分页使用 `p` / `page_size`，每页最多 100 条，时间过滤为 Unix 秒。默认参数在通过输入 schema 校验后提供给模板；输入中的模型名称会 URL 编码。数组输出只保留 schema 明确声明的字段，渠道 `key`、`settings`、`header_override`、用户密码和访问令牌等不进入统一结果，日志正文和 `other` 字段也不返回。

配额换算由插件自有 `dist/adapter.mjs` 实现，通用运行时不包含 New API 换算或自动发现逻辑。代码运行时仅通过 `runtime.config: [quota_per_unit]` 接收经宿主校验的非秘密比例。只有需要换算的能力在 `readonly_paths` 显式声明可选 `GET /api/status`；手动比例有效时不请求状态，发现失败或比例无效时保留原始单位和警告。

同目录的 `plugin.json` 声明连接器级 `code` 运行时，包内 `dist/adapter.mjs` 与 `dist/outputs.json` 实现全部 12 项只读能力及白名单输出投影；运行需要独立隔离 `runtime-http`（Linux `bwrap`）运行时就绪。该清单通过 `scripts/build-official-catalog.mjs` 打包签名为 `owngate/newapi` `.ogp` 插件发行，安装后的普通连接器 ID 为 `owngate/newapi:newapi`。打包、签名与安装流程见[插件开发与使用指南](../../docs/guides/plugins.md)。
