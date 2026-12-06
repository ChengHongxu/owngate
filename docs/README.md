# OwnGate 文档导航

OwnGate 文档遵循 **Diataxis 四象限结构**组织：首次使用从「快速上手」起步，日常运维查看「使用指南」，开发或发布任意平台插件统一从「插件开发指南」进入，查阅字段规格与架构决策见「参考与架构」。

---

## 1. 快速上手（Tutorials）

按顺序完成部署、安装首个插件、创建连接并接入客户端：

| 文档 | 目标 |
|---|---|
| [发布包部署](../deploy/release-README.md) · [源码部署](../deploy/README.md) | 通过版本镜像或源码部署 `server`、`http-runtime`、`browser`、`egress` 四个服务并配置 HTTPS 与密钥 |
| [首次使用](guides/first-query.md) | 创建管理员与 MFA → 从插件市场安装首个平台插件 → 添加连接并验证能力 → 授权客户端 |
| [客户端接入](guides/connect-clients.md) | 将最小权限客户端令牌用于 MCP（Streamable HTTP / stdio）、CLI 与 HTTP API |

---

## 2. 使用指南（How-to Guides）

面向具体日常操作与运维场景的任务手册：

| 文档 | 解决的问题 |
|---|---|
| [能力调用、会话上下文与 RSS 订阅](guides/domain-resources.md) | 使用 `owngate run` / `task` / `subscription` 调用持久能力、管理上下文、跨平台/同连接多能力聚合 RSS 订阅 |
| [离线维护与恢复](guides/maintenance.md) | 备份策略、管理员密码/Passkey 恢复、主密钥轮换（`vault rekey`）与破坏性重置（`vault reset`） |
| [验证代码、浏览器与部署](guides/testing.md) | 运行单元/集成测试、真实 Chromium 回归、UI Smoke 与 Docker 容器隔离检查 |
| [版本发布](guides/releases.md) | 维护者打 tag、构建推送 GHCR 镜像与检验部署包发布结果 |
| [owngated 部署](../cmd/owngated/README.md) | 构建、配对并运行服务器反向隧道守护进程 |

---

## 3. 插件开发指南（唯一权威入口）

OwnGate 本体零内置平台，所有平台连接器均通过统一插件体系接入：

| 文档 | 说明 |
|---|---|
| **[插件安装、开发与发布手册](guides/plugins.md)** | **唯一插件主入口**：涵盖本地/远程目录配置、OpenAPI 3.0 导入、声明式 HTTP、隔离 Code 插件、L1/L2 纯只读浏览器插件、能力级 `subscribable` 订阅声明、打包验签与官方示例目录构建 |
| [插件契约 v1](reference/plugin-contract.md) | `owngate.plugin/v1` 清单、`.ogp` 归档与双层 Ed25519 签名、`@owngate/plugin-sdk`（HTTP/Code/Browser L1-L2）、OpenAPI 子集、管理 API 与目录索引规范 |
| [插件宿主兼容性](reference/plugin-compatibility.md) | `host.contract`、`engines.owngate`、`engines.sdk` 与 `runtime.requires` 兼容性规则 |
| [宿主内核领域契约说明](guides/develop-domain-connectors.md) | 仅面向宿主内核与领域运行时贡献者（`@owngate/connector-runtime/domains`）；第三方平台插件请直接使用上方插件手册 |

---

## 4. 参考与架构（Reference & Explanation）

协议规格、实现边界与架构决策记录（ADR）：

### 接口与规格参考
- [客户端接口参考](reference/client-interfaces.md)：统一 CLI 命令树（`run`/`query`/`task`/`subscription`）、REST API 端点、16 个正交 MCP 工具与结果/退出码语义。
- [领域框架验证](reference/domain-validation.md)：本地测试范围与目标环境检查。
- [部署配置示例](../deploy/.env.example)：服务端与运行时环境变量说明。

### 架构与设计决策
- [架构与信任边界](explanation/architecture.md)：四大容器职责边界、统一调用链路、Vault 加密与防 SSRF 隔离。
- [产品范围与实现边界](explanation/product-scope.md)：已落地能力、实测验证边界与外部宿主责任划分。
- [领域框架原理解析](explanation/domain-framework.md)：持久操作、资源租约、原子事务、业务事件流与订阅委托模型。

### 贡献与品牌
- [贡献指南](../CONTRIBUTING.md)：本地开发环境准备、代码目录定位与提交规范。
- [品牌资源](brand/owngate/README.md)：OwnGate 标志几何来源与资产重新生成说明。

---

> 文档随代码同步维护：教程、操作指南、协议参考与架构解释职责分离；过程开发日志与本机私有验收记录不纳入产品文档。
