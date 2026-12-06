# ChatGPT 连接器插件（`owngate/chatgpt` v2.0）

本插件通过 OwnGate 受管浏览器的 **L2 只读 JSON 截获**，将个人 ChatGPT 网页端沉淀的历史对话作为只读数字资产导出、检索与增量订阅，**不执行网页发消息或 DOM 写入交互**，也不使用 OpenAI API Key。

在零内置架构下，`owngate/chatgpt` 作为标准浏览器 `.ogp` 插件分发，通过普通连接与统一能力接口使用，不设平台专属页面或命令。

## 提供的只读能力

| 能力 ID | 说明 | 特点 |
|---|---|---|
| `account.profile` | 读取当前已登录账号资料（`uid` / `name` / `email`） | 用作 `whoami` 登录态探活；字段标注 `sensitivity: pii` |
| `conversations.list` | 读取个人历史对话列表 | 声明 `subscribable: feed-item/v1`，支持能力级 RSS/Atom 增量订阅；支持侧边栏受控滚动（`scroll_selector`） |
| `conversation.detail` | 按 `conversation_id` 导出单条历史对话正文 | 遇到分页时通过站点的消息链接读取完整消息树，沿 `current_node` 回溯当前分支，按顺序输出正文；内容标注 `x-untrusted: true` |

## 安装与使用

1. 在「插件市场」安装 `owngate/chatgpt`（全部为只读查询能力，无高风险写入）。
2. 在「连接」中添加平台 **ChatGPT** 并完成一次远程登录（人工远程登录默认不锁死第三方 SSO 域名；后续自动执行与探活默认启用 `egress_strict` 域名白名单）。
3. 在「客户端与 MCP」中为需要读取历史对话档案的 Agent 授予 `conversations.list`、`conversation.detail` 等最小权限能力。

### CLI 示例

```sh
owngate cap ls '我的 ChatGPT'
owngate query '我的 ChatGPT' conversations.list --input '{"limit":28}'
owngate query '我的 ChatGPT' conversation.detail --input '{"conversation_id":"<对话ID>"}'
```

## 验证与支持边界

- 本地自动化测试覆盖真实 Chromium 与本地拦截 `backend-api/me`、`backend-api/conversations`、`backend-api/conversation/*` 夹具，以及 L2 Broker 白名单与风控错误映射。
- 真实账号环境下的网页接口路径、Cookie 名称与地区风控策略可能随上游调整而变化；遇到 `LOGIN_REQUIRED` 或 `CAPTCHA_PRESENT` 请通过管理后台远程登录恢复。
