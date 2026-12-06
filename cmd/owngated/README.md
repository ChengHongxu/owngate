# `owngated` — OwnGate 极简服务器反向隧道守护进程

`owngated` 是面向个人服务器、家庭 NAS 与内网主机的**纯 Go 标准库零依赖静态二进制守护进程**。目标主机无需暴露公网入站端口（无需开放 SSH 22 端口），通过向 OwnGate 控制面发起 Ed25519 鉴权的反向 WebSocket 隧道，安全暴露严格边界化的 5 个结构化原子能力。

## 安全红线与本地双保险

1. **物理消灭裸 Shell**：`owngated` 代码中不存在任何 `sh -c`、任意命令执行或交互式 TTY 接口；仅分发下方列出的 5 个结构化原子能力。
2. **`docker.ps` 严格剥离环境变量**：调用 Docker Engine API 后仅投影安全结构字段（`id`、`name`、`image`、`state`、`status`、`created`、`ports`），**绝不解析或回传任何容器 `Env` / `Config.Env` 环境变量**，防止 `.env` 密钥泄露。
3. **本地双保险白名单**：目标主机本地 `config.yaml` 独立维护 `enabled_capabilities`、`allowed_containers`、`allowed_units`、`max_log_lines`（上限 2000）与 `max_log_since_seconds`（上限 86400）。即便 OwnGate 服务端被攻破，攻击者也无法越权操作未在目标主机本地放行的能力、容器或 systemd unit。
4. **严格私钥权限**：`owngated pair` 生成的配置文件含设备 Ed25519 私钥，强制以 `0600` 权限原子写入；`owngated run` 启动时拒绝权限宽于 `0600` 的配置文件。
5. **吊销即断链**：管理员在 OwnGate 后台通过 Step-Up 吊销设备凭据后，服务端立即以 WebSocket `4003` 关闭隧道，`owngated` 收到 `4003` 后立刻终止进程、不再重连。

## 构建静态二进制

无需外网下载任何 Go 第三方依赖（Go 1.24+）：

```sh
cd cmd/owngated
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o owngated .
go test -race ./...
```

## 内置结构化原子能力（5 项）

| 能力 ID | 风险分级 | 说明 | 防护机制 |
|---|---|---|---|
| `system.metrics` | Tier 0（只读） | 读取主机 CPU 核数、负载、内存、根分区磁盘、Uptime 与主机信息 | 只读 `/proc` 与 `statfs` |
| `docker.ps` | Tier 0（只读） | 列出 Docker 容器状态、镜像与端口 | 严格剥离全部容器 `Env` 环境变量 |
| `docker.logs` | Tier 0（只读） | 读取指定容器的有界日志（自动解复用 Docker 8 字节流头） | 服务端策略 + 本地 `allowed_containers` 双白名单 + 行数/时间窗上限 + 服务端 Output DLP Guard 自动脱敏 |
| `journal.query` | Tier 0（只读） | 读取指定 `systemd` unit 日志（直接 argv 调用 `journalctl`，无 Shell） | 服务端策略 + 本地 `allowed_units` 双白名单 + 严格 unit 名校验（拒绝 `-` 开头参数注入）+ 服务端 DLP 脱敏 |
| `docker.restart` | Tier 2（审批写） | 重启白名单容器（默认 `pair` 不自动启用，须显式开启） | 服务端 `approval: always` + MCP Hold-and-Wait / Web Step-Up 审批 + 本地 `enabled_capabilities` & `allowed_containers` 双白名单 |

## 快速上手

### 1. 在 OwnGate 控制面签发一次性配对码

1. 在 OwnGate 后台为声明了 `transport: 'agent-tunnel'` / `authFlow: { kind: 'device_pairing' }` 的连接器新建普通连接；
2. 进入该连接详情页，点击「生成一次性配对码」（Step-Up 二次验证，有效期 ≤ 180 秒，单次使用）。

### 2. 在目标主机完成设备配对（`owngated pair`）

```sh
sudo mkdir -p /etc/owngated
sudo chmod 700 /etc/owngated

sudo owngated pair \
  --server https://owngate.example.com \
  --code "<一次性配对码>" \
  --config /etc/owngated/config.yaml \
  --docker unix:///var/run/docker.sock \
  --allow-container nginx \
  --allow-container app-api \
  --allow-unit docker.service
```

> 默认仅启用只读能力 `system.metrics`、`docker.ps`、`docker.logs`、`journal.query`。如需允许审批重启容器，可在配对时传 `--enable-capability system.metrics,docker.ps,docker.logs,journal.query,docker.restart` 或在 `/etc/owngated/config.yaml` 中手动添加 `docker.restart`。

### 3. 启动反向隧道守护进程（`owngated run`）

```sh
owngated run --config /etc/owngated/config.yaml
```

生产环境推荐使用仓库提供的最小权限部署模板：

- `systemd` 单元模板：[`deploy/owngated.service`](../../deploy/owngated.service)（含 `NoNewPrivileges=yes`、`ProtectSystem=strict`、`CapabilityBoundingSet=` 等加固项）；
- 容器镜像模板：[`deploy/owngated.Dockerfile`](../../deploy/owngated.Dockerfile)（多阶段静态构建 + `distroless/static:nonroot`）。

## 配置文件字段（`config.yaml`）

```yaml
server_url: "https://owngate.example.com"
connection_id: "<绑定的连接 ID>"
device_id: "<服务端颁发的设备 ID>"
private_key_b64: "<本地 Ed25519 私钥种子 base64，严禁泄露>"
cert_fingerprint: "<设备绑定凭据摘要>"
server_fingerprint: "<服务端身份公钥指纹>"
docker_endpoint: "unix:///var/run/docker.sock"
max_log_lines: 500
max_log_since_seconds: 3600
heartbeat_interval_seconds: 20
enabled_capabilities:
  - "system.metrics"
  - "docker.ps"
  - "docker.logs"
  - "journal.query"
allowed_containers:
  - "nginx"
  - "app-api"
allowed_units:
  - "docker.service"
```
