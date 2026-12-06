# 产品范围与实现边界

OwnGate 面向个人用户自托管管理自己有权访问的各类数字资产。由一位管理员维护平台插件、连接凭据与授权策略，向多个最小权限的 AI Agent、命令行和自动化客户端开放受控访问。项目仍处于持续开发阶段，面向单人自用与可信内网，尚不提供多租户隔离或公网托管服务承诺。

## 已落地的核心能力

- **零内置插件平台**：宿主本体不内置任何具体平台。管理员可通过「插件市场」从本地目录、远程 Ed25519 签名目录、手动上传 `.ogp` 归档，或粘贴单文件声明式 YAML / OpenAPI 3.0 文档按需安装平台插件；支持预览计划、Step-Up 确认、升级/替换/回滚、停用/移除与历史连接迁移。
- **统一连接与多账号管理**：同一平台插件可添加多条独立连接（如主号、副号或不同实例），集中保管加密凭据或受管浏览器登录态；按连接、能力与字段敏感度精细授权给不同客户端。
- **统一网关接口**：16 个语义正交的 MCP 工具（Streamable HTTP + CLI stdio 桥接）、统一 CLI（`owngate run` / `query` / `task` / `subscription` / `action`）与 REST API 共享权限校验、缓存、字段脱敏与统一任务视图（普通任务与持久操作合并展示与查询）。
- **4 级 Policy Engine、Output DLP Guard、批量提案与 MCP 长等待**：内置确定性四级风险分层策略求值器（Tier 0 受限只读 `allow`、Tier 1 配额内可逆写 `allow_with_budget` 超额自动升级、Tier 2 需审批 `require_approval`、Tier 3 硬拒绝 `deny` 不创建提案防审批疲劳）、参数谓词与路径穿越校验；统一 Output DLP Guard 递归扫描云厂商 AK/SK、AI/GitHub/Cloudflare Token、JWT、PEM 私钥、数据库连接串与敏感 PII 并按客户端 `visibility` 自动打码（保留 `owngate/untrusted: true` 与 `dlp.redacted` 审计）；支持 `BatchProposal` 整批前置剪枝与一次 Step-Up 按序执行，以及 MCP `invoke_capability` 审批长等待（Hold-and-Wait，默认 60s 上限 90s，支持批准直返、拒绝即返与超时降级）。
- **第三方 MCP 托管治理（`runtime: 'mcp'`）**：通过普通连接接入远程 Streamable HTTP / SSE MCP（经 `@owngate/network-policy` DNS 固定防 SSRF 与服务端 Vault 凭据注入，禁止透传客户端 Token）与隔离 `packages/runtime-mcp` 工作器沙箱 Stdio MCP（零 `apps/server` 直接 `spawn`，不接触 SQLite / Vault / 主密钥）；不信任上游 `readOnlyHint`，默认禁用未锁定工具，须经管理员 Step-Up 审定定级并生成密码学 `McpToolPinSnapshot`，探活或调用前检测到 `definition_digest` 漂移立即自动冻结为 `disabled (TOOL_DRIFT_DETECTED)`。
- **服务器反向隧道代理（`runtime: 'agent-tunnel'` + `owngated`）**：极简纯 Go 零依赖静态二进制 `cmd/owngated`，通过 Step-Up 短效一次性配对码（≤ 180s）与 Ed25519 设备密钥建立反向 WebSocket 隧道（20s 心跳 / 60s TTL、单调 `session_id` 围栏、实时 `ConnectionPresence` 投影、吊销设备即刻断链）；物理消灭裸 Shell，仅暴露 `system.metrics`、`docker.ps`（严格剥离容器 `Env`）、`docker.logs`、`journal.query` 与 `docker.restart` 5 个结构化原子能力并叠加本地配置双保险白名单。
- **能力级 RSS / Atom 订阅**：任意平台声明了 `subscribable`（`feed-item/v1`）的只读能力均可自由订阅，支持跨平台汇聚及同一连接多个能力并存，提供独立可撤销的 RSS 2.0 / Atom 1.0 Feed 凭证与安全最小同步间隔。
- **受控非只读 `.ogp` 能力与隔离执行**：`code` 插件运行在独立无网 `runtime-http` 容器（`bwrap` + `prlimit`）；浏览器插件通过 L1（只读文本）/ L2（受限 JSON 截获，支持局部容器白名单滚动 `scroll_selector`，零页面 JS 求值）纯只读隔离 Broker 运行，自动执行与探活默认开启严格出网域名白名单。新实例默认 `actions_paused = 'true'`，全局急停开关对 Tier 1 配额写、Tier 2 审批写与 `BatchProposal` 全部生效；单文件 YAML、OpenAPI 3.0 与浏览器插件严格限定只读。
- **离线运维**提供管理员密码重置、`vault rekey` 主密钥轮换和 `vault reset` 重置工具。

## 实测边界与诚实声明

自动化测试使用本地 HTTP 夹具、真实 Chromium 和一次性 Docker 容器验证协议、界面与运行时隔离。

- 官方示例插件目录（`connectors/` 下的 6 个平台）随仓库提供参考源码与一键签名打包脚本，真实平台网页结构、Cookie 名称、接口字段与风控策略可能随时变动；内容解析遇到未知字段或部分条目失败时返回 `partial` 而非掩盖错误。
- 以下场景须在目标部署环境中独立实测验证：
  - 真实平台账号登录、手机扫码、会话失效与触发风控后的人工恢复；
  - 实体 Passkey / Windows Hello 与目标 HTTPS 证书信任链；
  - 长期定时同步稳定性、备份恢复及主密钥轮换演练。

测试方法与自动化覆盖范围见[测试指南](../guides/testing.md)，领域框架本地夹具验证见[领域验收边界](../reference/domain-validation.md)。

## 使用边界

- **不托管外部 UI**：OwnGate 只提供受控数据能力、RSS 输出与管理后台，不提供面向最终用户的聊天客户端，也不托管 Agent 生成的外部页面或桌面挂件。
- **上游缓存与限流约束**：`no_cache` 仅跳过 OwnGate 查询缓存，不绕过上游平台缓存、冷却期或日预算限制；浏览器平台触发风控会自动暂停连接，需管理员人工核查后再恢复。

更多架构细节见[架构与信任边界](architecture.md)，返回[文档导航](../README.md)。
