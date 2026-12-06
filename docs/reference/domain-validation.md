# 领域框架验证

本文说明领域框架（持久查询、能力级 RSS 订阅、有状态上下文与业务事件流）的自动化测试范围与真实环境验收边界。自动化均使用隔离的临时 SQLite 数据库、测试主密钥与本地可控协议夹具，**不等同于真实第三方平台账号的长期验收**。

## 1. 自动化测试覆盖

`apps/server/test/domains.test.ts` 与 `apps/server/test/zero-builtin-e2e.test.ts` 使用真实本地 TCP HTTP 服务、SQLite worker、Vault 与生产应用服务，覆盖以下契约与故障场景：

| 检查领域 | 验证方式 |
|---|---|
| 内容去重、编辑、删除与游标 | 多轮拉取 + Vault 加密库读取 |
| 分页与多来源独立数据模型 | 页码与分页 Header；结构化资产查询与内容订阅解耦 |
| 流式协议解析 | SSE 与 NDJSON 本地协议夹具 |
| 幂等与未知结果保护 | 并发同键复用/异输入冲突、断流后不自动重发、`unknown_outcome` 阻断续发 |
| 远端核对与取消 | 远端 ID 落盘、`reconcile` 检索、`cancel` 与人工 `resolve` |
| 租约恢复与并发隔离 | 多 worker 不同资源并行、过期租约恢复、旧租约拒绝提交 |
| 原子事务提交 | 故障注入触发回滚，内容、游标、快照与事件保持一致 |
| 能力级多源聚合与单连接多能力 | 同连接多 `subscribable` 能力通过 `${connection_id}:${operation}` 命名空间共存；跨平台聚合；单源失败不阻断其他源；移除来源保留原 Feed URL |
| 权限隔离与 Feed 独立撤销 | 订阅读取与连接权限解耦；撤销客户端立即失效其签发的 Feed 凭证且不影响管理员独立凭证；Feed 请求零上游采集 |
| 统一任务视图与零内置 E2E | `tasks` 与 `og_operations` 合并分页/查询/事件/取消；零内置启动 → 安装签名 `.ogp` → 多账号连接 → 能力调用与 RSS 输出 |
| 密钥保护与离线重置 | 管理员 Step-Up、Vault 密文检查、重启恢复与 `vault reset` 全量清理 |

## 2. 浏览器与管理界面验证

- **浏览器回归**：`OWNGATE_REAL_BROWSER_TEST=1` 下运行真实 Chromium 与本地拦截 HTML 页面测试（涵盖社交信息流、诊断、ChatGPT v2.0 只读历史归档与 L1/L2 Plugin Broker），不访问真实账号。ChatGPT 插件的具体限制与配置见 [ChatGPT 插件说明](../../connectors/chatgpt/README.md)。
- **界面 Smoke**：`node scripts/domain-ui-smoke.mjs` 使用 Chromium、独立 Fastify/SQLite 与本地 HTTP 夹具验证统一连接目录、能力调用、同连接多能力与跨平台聚合订阅、RSS 输出、Feed 撤销与 390px 窄屏布局。

## 3. 仍需在目标环境独立验证的范围

自动化夹具无法替代真实网络与真实平台风控环境，以下事项需在实际部署后按需验证（凭据始终通过管理界面或 Vault 录入，不在日志或对话中明文传输）：

- 真实上游内容源（JSON Feed、REST API 或已安装浏览器平台插件）的认证、分页、编码与字段解析；
- 真实浏览器账号的远程登录、手机扫码、验证码处理、会话失效与风控暂停后的人工恢复；
- 长期定时同步、HTTPS 证书信任与备份恢复演练。

## 4. 开发隔离数据库与重置

按[贡献指南](../../CONTRIBUTING.md#准备环境)创建独立的开发数据库和主密钥。测试命令见[测试指南](../guides/testing.md)，清理持久数据前可查阅[离线维护与恢复](../guides/maintenance.md)。
