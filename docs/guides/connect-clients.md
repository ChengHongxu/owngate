# 接入 Agent、命令行与应用

完成[首次使用](first-query.md)并在后台创建客户端、保存令牌及配置连接/能力/字段授权后，同一客户端令牌可用于 **MCP、CLI 和 HTTP API** 三个入口，权限范围与审计完全一致。

## 1. MCP 客户端

支持 Streamable HTTP 的客户端直接配置服务端的 `/mcp` 地址（例如 `https://owngate.example.com/mcp`），请求头携带 `Authorization: Bearer <token>`。后台「客户端与 MCP → 接入方法」提供可直接复制的配置模板。

接入后按以下正交工具顺序发现与调用（完整 16 个工具列表见[客户端接口参考](../reference/client-interfaces.md#三mcp16-个正交工具)）：

1. `list_connections`：发现当前令牌获准的连接。
2. `list_capabilities` / `describe_capability`：获取能力的输入输出 Schema、是否支持订阅（`subscribable`）与执行契约。
3. `invoke_capability`：执行单连接能力（同步读直返结果；传入 `async: true` 或调用持久能力时返回任务票据 `{ task_id, status, resource_id? }`）；跨连接批量查询使用 `query_many`。
4. `task_get` / `task_list` / `task_cancel` / `task_reconcile`：统一查看任务结果、事件流、取消或核对未知结果。
5. `subscription_list` / `subscription_read` / `subscription_create` / `subscription_manage` 与 `context_manage`：按授权管理订阅与有状态执行上下文。

仅支持 stdio 的本地客户端可使用 CLI 桥接。先按下一节在本机登录，再将 MCP 客户端配置为：

```json
{
  "mcpServers": {
    "owngate": {
      "command": "node",
      "args": ["/absolute/path/to/owngate/apps/cli/dist/bin.js", "mcp"]
    }
  }
}
```

桥接进程复用本机 CLI 登录配置，运行 MCP 客户端的系统用户须能读取该配置文件。切勿将令牌写入公开仓库或示例文件。

## 2. CLI

在仓库根目录构建后登录（交互提示隐藏输入；脚本环境可用 `--token-stdin` 避免令牌出现在命令行参数中）：

```sh
pnpm build
node apps/cli/dist/bin.js login --server https://owngate.example.com
node apps/cli/dist/bin.js status
node apps/cli/dist/bin.js conn ls
```

发现获准能力后，通过统一命令 `owngate run` 调用（支持连接名称、唯一 ID 前缀或完整 ID；能力标识以 `cap ls` / `cap show` 发现结果为准）：

```sh
node apps/cli/dist/bin.js cap ls <connection-id>
node apps/cli/dist/bin.js cap show <connection-id> <capability-id>
node apps/cli/dist/bin.js run <connection-id> <capability-id>
node apps/cli/dist/bin.js conn use <connection-id>
node apps/cli/dist/bin.js run <capability-id> --json
```

跨连接批量查询使用 `owngate query <capability-id> --all` 或 `--tag <tag>`；任务与订阅分别使用 `owngate task` 和 `owngate subscription`。完整选项与退出码见[客户端接口参考](../reference/client-interfaces.md)。

## 3. HTTP API

在私有 shell 环境中配置服务地址与客户端令牌，发现并调用已授权能力：

```sh
export OWNGATE_SERVER=https://owngate.example.com
read -r -s OWNGATE_TOKEN
export OWNGATE_TOKEN

curl --fail-with-body "$OWNGATE_SERVER/api/connections" \
  -H "Authorization: Bearer $OWNGATE_TOKEN"
```

获取获准连接 ID 后查询其能力目录：

```sh
export OWNGATE_CONNECTION_ID='替换为获准的连接ID'
curl --fail-with-body "$OWNGATE_SERVER/api/connections/$OWNGATE_CONNECTION_ID/capabilities" \
  -H "Authorization: Bearer $OWNGATE_TOKEN"
```

选取已授权的能力 ID 发起调用：

```sh
export OWNGATE_CAPABILITY_ID='替换为获准的能力ID'
curl --fail-with-body "$OWNGATE_SERVER/api/invoke" \
  -H "Authorization: Bearer $OWNGATE_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"connection_id\":\"$OWNGATE_CONNECTION_ID\",\"capability_id\":\"$OWNGATE_CAPABILITY_ID\",\"input\":{}}"
```

使用完毕后清理临时环境变量：`unset OWNGATE_TOKEN`，避免将含认证头的调试日志发到公开渠道。

## 4. 外部应用与轮询建议

- **宿主管理凭据**：外部自动化脚本或桌面应用应由可信宿主保管 OwnGate 令牌，通过服务端 HTTP API 或已认证的 MCP 会话获取数据。OwnGate 不托管外部 UI，也不签发供公开浏览器直接嵌入的令牌。
- **尊重缓存与风控**：轮询频率应遵守连接器缓存、冷却期与平台限流。`no_cache: true` 仅跳过 OwnGate 查询缓存，不绕过上游缓存或风控；高频轮询不适用于浏览器类平台，持续信息流采集请优先使用[能力级 RSS 订阅](domain-resources.md)。
