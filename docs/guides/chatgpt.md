# 通过 ChatGPT 连接发送消息

此连接使用受管浏览器中的 ChatGPT 网站登录态，不使用 OpenAI API Key。
先启动 OwnGate 主服务及浏览器运行时，并准备可登录 ChatGPT 的账号。

## 添加连接并授权

1. 在「连接」中添加 **ChatGPT**，填写连接名称，例如「我的 ChatGPT」。
2. 打开该连接的远程登录，在网页中完成登录及必要的人工验证。
3. 在「客户端与权限」中，为调用客户端授予该连接的 **发送消息**、**读取会话历史**和**读取业务事件**。需要取消本地任务或人工处理未知结果时，再授予**管理后台任务与恢复**。

不要导出网站 Cookie 或把浏览器中的令牌填入客户端配置。客户端继续使用自己的 OwnGate Key。

## 从 CLI 连续对话

CLI 须先配置上述客户端的 OwnGate Key。所有连接均使用能力发现和统一调用命令：

```sh
owngate cap ls '我的 ChatGPT'
owngate cap show '我的 ChatGPT' send
owngate call '我的 ChatGPT' send --key chat-001 --input '{"text":"你好，请简短介绍你能帮助我做什么"}'
```

返回持久操作 `id` 和执行上下文 `resource_id`。使用 `operation get` 查看状态，使用 `resource read` 读取历史。在同一上下文继续调用时，指定返回的上下文 ID 和新的请求键：

```sh
owngate operation get <操作ID>
owngate resource read <上下文ID>
owngate call '我的 ChatGPT' send --resource <上下文ID> --key chat-002 --input '{"text":"请举一个例子"}'
```

重复提交同一消息时保留原 `--key` 和上下文选择，不要为重试生成新键。首次调用相同能力、连接及请求键会复用同一上下文和操作；后续指定上下文的请求也须保留原上下文 ID。

## 从 MCP 或 HTTP 调用

MCP 使用 `domain_command invoke`；HTTP 客户端向 `POST /api/domains` 发送相同命令，携带 OwnGate 客户端 Bearer Key。无需预先创建资源或重复填写连接配置。

```json
{"action":"invoke","connection_id":"连接ID","connector_id":"chatgpt","operation":"send","input":{"text":"你好"},"request_key":"chat-001"}
```

后续调用指定返回的 `resource_id`：

```json
{"action":"invoke","connection_id":"连接ID","connector_id":"chatgpt","operation":"send","resource_id":"上下文ID","input":{"text":"请继续"},"request_key":"chat-002"}
```

MCP 使用 `domain_read` 查询 `status`、`read` 或 `events`；HTTP 向同一 API 提交对应命令：

```json
{"action":"status","operation_id":"操作ID"}
```

```json
{"action":"read","resource_id":"上下文ID"}
```

## 处理未完成的任务

- `needs_auth` / `LOGIN_REQUIRED`：打开该连接重新登录，先检查远端会话，再按[操作恢复指南](domain-resources.md)处理原任务。
- `needs_human` / `CAPTCHA_PRESENT`：打开远程浏览器完成页面验证，不会自动绕过验证码。
- `unknown` / `OUTCOME_UNKNOWN`：消息可能已经发送。在 ChatGPT 网站检查对应会话，再人工确认原任务结果；不要换请求键重发。当前连接没有自动远端核对能力。
- `PARSE_FAILED`：确认网页是否正常、是否出现新的弹窗或页面结构变化；保留原任务供人工检查。

## 当前支持范围

支持纯文本、连续追问、OwnGate 本地持久历史和远端会话映射。新建 OwnGate 会话时会新建远端会话，不会自动接管账号以前的聊天。回答在网页出现完成标记后一次性返回；事件流可恢复读取任务事件，但当前不提供逐字增量。取消仅停止本地等待，不保证远端停止生成。附件、模型切换、远端历史导入和跨平台上下文导入尚不支持。同一 ChatGPT 连接串行执行，避免网页会话相互干扰。

本地测试覆盖真实 Chromium 与拦截的 HTML 页面，以及 SQLite/授权/持久任务链路；没有使用真实 ChatGPT 账号完成验证。网站选择器、登录 Cookie 名、地区与账号可用性、风控和长回答完成行为仍需实际登录验证。网站变化可能使连接不可用，不承诺任意账号都能使用。
