# 自部署 Server

[English](README.md) · **中文**

单账号 Remote Server，支持 WebRTC（LAN / P2P / TURN）与端到端加密 Relay，环境变量配置账号密码，Web 提供首页、登录和设备状态页。Server 不包含在 Host 插件 bundle 中，需要单独部署。

当前版本定位为继续维护的最小自部署 Server。完整 Server Web 的产品形态仍在调整，暂不承诺在本仓库开源当前或未来的完整站点。

## 自部署页面

首页地址是 `/`，点击“开始使用”进入登录页；登录成功后进入 `/app/remote` 设备列表。Host 和客户端都填写同一个 Server 地址，并使用相同的账号密码登录。设备凭据由 Server 保存，Web 登录会话使用 HttpOnly Cookie。

登录页提供「记住当前设备（30 天）」勾选框（默认勾选）：勾选时 Server 签发 30 天有效的会话 Cookie，并只在 `state.json` 的 `webSessions` 中保存会话 token 的 SHA-256 摘要（不落盘明文），因此服务重启或 Docker 镜像热更新后浏览器仍保持登录；取消勾选时保持原来的 8 小时内存会话，重启后需重新登录（公共电脑建议取消勾选）。点击退出登录会同时删除内存与持久化的会话；修改 `DSH_SERVER_ACCOUNT` 或 `DSH_SERVER_PASSWORD` 后所有已记住的浏览器会话自动失效。旧版 `state.json` 缺少 `webSessions` 字段时可直接无损加载。

设备列表可改动设备名称，也可撤销不再使用的设备（`DELETE /api/v1/account/devices/:id`，需 Web 登录会话）。撤销后该设备立即从列表消失、原有 access/refresh 凭据全部失效，设备记录保留为已撤销状态（同一 `deviceId` 不能再用原密钥或新密钥重新登记）；设备侧收到 `DEVICE_REVOKED` 后会清除本地凭据，重新登录即轮换新身份重新登记。

## 刷新响应丢失恢复

刷新成功但响应丢失时，重试旧 refresh token 会返回同一组后继凭据，Server 重启后也可恢复。恢复持续到后继再次轮换、撤销或过期，不延长任何 token 的生命周期。若恢复的 access token 已过期，可用恢复的 refresh token 再次轮换。更早的旧 token 会被拒绝，但不撤销当前有效凭据。

已有设备数据保持兼容。升级前已经消耗的 token 没有恢复元数据，无法恢复；已撤销或过期的凭据仍需重新登录。仅更新 Plugin 不会增加此 Server 行为。恢复元数据不保存明文 bearer token，详见 [刷新协议](../../docs/protocol.md#82-refresh)。

## Docker 部署

本仓库（`newbieQQ/ds-harness-remote`）的发布镜像地址：

```text
ghcr.io/newbieqq/ds-harness-remote-server:latest
```

```bash
cd apps/server
cp .env.example .env
# 编辑 .env，设置账号、密码和访问地址；需要时可设置 DSH_SERVER_IMAGE 覆盖默认镜像
docker compose pull server
docker compose up -d --no-build server
```

打开 <http://localhost:8080>。设备凭据与 `webSessions` 摘要保存在 `server-data` 卷的 `/data/state.json`；停止使用 `docker compose down`（不要加 `-v`，否则会删除数据卷）。

`main` 分支的 `apps/server/**`、`packages/protocol/**` 或 `pnpm-lock.yaml` 变更会自动触发 GitHub Actions `.github/workflows/server-docker.yml` 构建 `linux/amd64` + `linux/arm64` 多架构镜像并推送到 `ghcr.io/<仓库 owner 小写>/ds-harness-remote-server:latest`（同时打 `sha-<短提交>` 标签）；也可在 GitHub Actions 页面手动 `workflow_dispatch` 触发。首次使用 GHCR 镜像时，如仓库 owner 未公开该 Package，请在 GitHub Package 设置中将容器可见性改为 Public，或执行 `docker login ghcr.io`。

### 半自动一键手动更新（推荐可控时机）

在 `apps/server` 目录执行，保留 `.env` 和现有数据卷：

```bash
docker compose pull server
docker compose up -d --no-build server
```

### 定时全自动热更新（Watchtower）

`compose.yaml` 内置可选 `watchtower` 服务（`profiles: ["auto-update"]`）。启用后由 Watchtower 按计划检查 GHCR 上的 `latest` 镜像，有新镜像时自动拉取并仅重建带 `com.centurylinklabs.watchtower.enable=true` 标签的 `server` 容器（不会碰同一 Docker 主机上的其他容器），同时自动清理旧镜像（`--cleanup`）；没有新镜像时不会重启容器：

```bash
# 在 apps/server 目录（与 .env 同目录）
docker compose --profile auto-update up -d
```

默认每天北京时间凌晨 04:00（`TZ=Asia/Shanghai`，6 段 cron `WATCHTOWER_SCHEDULE=0 0 4 * * *`，含秒）检查一次，可在 `.env` 中调整 `WATCHTOWER_SCHEDULE` 与 `TZ`。Watchtower 禁止同时设置 `WATCHTOWER_SCHEDULE` 与 `WATCHTOWER_POLL_INTERVAL`；如需改为每 N 秒轮询，请从 `compose.yaml` 移除 `WATCHTOWER_SCHEDULE` 并改用 `WATCHTOWER_POLL_INTERVAL`（秒）。修改 `watchtower` 服务配置后需执行 `docker compose --profile auto-update up -d watchtower` 重建该容器才会生效。Watchtower 只拉取已发布镜像，不读取本地源码；如需从当前源码自行构建，执行 `docker compose up -d --build server`，此时不要依赖 Watchtower 覆盖本地构建镜像。

> 关于 Docker API 兼容：Compose 默认使用社区维护的 `nickfedor/watchtower:latest`，适配较新的 Docker Engine API。若改用 `containrrr/watchtower:latest` 且宿主机为 Docker 29+，请取消 `compose.yaml` 中 `DOCKER_API_VERSION: "1.44"` 注释（或改用兼容镜像），避免客户端 API 版本过旧无法连接 Docker 守护进程。

若镜像启动时无法解析 `@ds-harness-remote/protocol`（旧镜像为 `@dsh-remote/protocol`），更新源码后执行 `docker compose build --no-cache server && docker compose up -d server`。镜像显式包含 protocol 编译产物，并在构建阶段校验 Server 的模块加载；重建会保留数据卷。

`latest` 跟随本仓库 `main` 分支的镜像构建；Tag 工作流的发布镜像仅在上游仓库 `liguobao/ds-harness-remote` 构建。GitHub Actions 工作流发布 `linux/amd64` 和 `linux/arm64` 多架构生产镜像，拉取时 Docker 自动选择匹配的架构。生产环境应使用 HTTPS 反向代理，不要直接把 Node 监听端口暴露到公网。

### 从旧版 Docker 容器无损迁移

如果你正在运行升级前（fork 前）的旧容器，请保留原账号、密码和 `/data/state.json`，按以下步骤切换：

```bash
# 1) 查看旧容器名、所用镜像与数据卷/挂载
docker ps --format '{{.Names}}\t{{.Image}}'
docker inspect <旧容器名> --format '{{range .Mounts}}{{println .Type .Name .Source "->" .Destination}}{{end}}'

# 2) 备份旧数据（确保 state.json 已落盘）
mkdir -p ./migration-backup
docker cp <旧容器名>:/data/state.json ./migration-backup/state.json.bak

# 3) 停止旧容器（不要删除数据卷）
docker stop <旧容器名>

# 4) 在旧的 .env 基础上更新 compose 配置：保留相同的 DSH_SERVER_ACCOUNT、
#    DSH_SERVER_PASSWORD、DSH_SERVER_PUBLIC_URL（改账号或密码会清空旧设备/会话凭据）

# 5) 复用旧命名卷，避免丢失设备；在新 compose 目录写 compose.override.yaml：
cat > compose.override.yaml <<'YAML'
volumes:
  server-data:
    external: true
    name: <第 1 步查到的旧卷名>
YAML

# 6) 拉取新镜像并启动
docker compose pull server
docker compose up -d --no-build server
```

说明：
- 旧版 `state.json` 没有 `webSessions` 字段，新镜像启动时会自动补默认空表，原有 `devices`、`tokens` 与刷新恢复记录保持不变；旧账号密码不变时无需重新配对设备。
- 若旧容器使用的是宿主目录 bind mount（第 1 步输出中 `Source -> /data`），把 `compose.override.yaml` 中 `volumes.server-data` 改为直接映射该宿主目录到 `/data` 即可。
- 启动后访问 `http://<地址>:<端口>/healthz` 应返回 `{"status":"ok"}`；用原账号密码在网页登录并确认 `/app/remote` 设备列表完整。随后再按需启用 `docker compose --profile auto-update up -d` 自动更新。
- 确认迁移成功后保留 `state.json.bak` 备份一段时间；不要对旧卷执行 `docker volume rm`。

### 页面白屏或静态资源返回 403

`DSH_SERVER_PUBLIC_URL` 必须与浏览器实际访问的 origin 一致，包括 `http` / `https`、域名和非默认端口；不要填写容器内部地址或页面路径。例如通过 `https://remote.example.com` 访问时，在 `.env` 设置：

```dotenv
DSH_SERVER_PUBLIC_URL=https://remote.example.com
```

修改后执行 `docker compose up -d --force-recreate server`；仅 `docker compose restart` 不会更新环境变量。使用预构建镜像时可加 `--no-build`。保留现有数据卷，不要执行 `down -v`。

如果 JS/CSS 返回 403，且响应 JSON 中为 `AUTH_INVALID`，优先核对上述配置与请求的 `Origin`。Server 在静态资源处理前执行 origin 校验；因此首页可能打开，JS/CSS 却被拒绝，浏览器随后报告 MIME 为 `application/json` 并白屏。不要通过修改 MIME 或删除 origin 校验来绕过。若响应来自反向代理，则检查代理访问规则；代理应保留浏览器原始 `Origin`。

源码 Docker 构建报 protocol 入口无法解析时，也检查文件权限（`ls -ld packages/protocol packages/protocol/package.json`）。镜像会规范化发布文件的读取/目录遍历权限，并在最终 `node` 用户下校验模块加载。

## 本地启动

需要 Node.js 22、pnpm 9.15.4。在仓库根目录执行：

```bash
pnpm install
pnpm --filter @ds-harness-remote/protocol build
pnpm --filter @ds-harness-remote/server build
cp apps/server/.env.example apps/server/.env
```

编辑 `apps/server/.env`，设置账号和至少 12 字符的密码，然后启动：

```bash
cd apps/server
node --env-file=.env dist/main.js
```

打开 <http://localhost:8080>。Host 和客户端填写同一 Server 地址，使用同一账号密码登录。建议账号使用邮箱格式，以兼容现有客户端。

| 环境变量 | 用途 / 默认值 |
| --- | --- |
| `DSH_SERVER_ACCOUNT` | 必填，登录账号 |
| `DSH_SERVER_PASSWORD` | 必填，至少 12 字符 |
| `DSH_SERVER_PUBLIC_URL` | 浏览器访问地址，默认 `http://localhost:8080` |
| `DSH_SERVER_HOST` | 监听/端口映射地址，默认 `127.0.0.1`；局域网设为 `0.0.0.0` |
| `DSH_SERVER_PORT` | 默认 `8080` |
| `DSH_SERVER_DATA_FILE` | 默认 `data/state.json`，相对启动目录 |
| `DSH_SERVER_TRUSTED_PROXY_IPS` | 受信任反向代理 peer IP 列表，逗号分隔；留空（默认）时忽略转发 IP |
| `DSH_SERVER_P2P_ENABLED` | 独立信令服务，默认 `0`。仅设为 `1` 时开放 `/ws/v1/p2p` |
| `DSH_SERVER_STUN_URLS` | 下发给 Host/Client 的 STUN URL，逗号分隔；留空（默认）时只使用 host candidate |
| `DSH_SERVER_WEBRTC_FALLBACK_TIMEOUT_MS` | 在 `hello.ack` 下发的 WebRTC 回退超时提示，单位毫秒（整数 1–2147483647）。留空时，仅支持直连 WebRTC 的握手下发 3000，其余下发 12000。实际等待时间由客户端按自身规则决定。 |
| `DSH_SERVER_TURN_URLS` | TURN URL，逗号分隔；必须同时配置 `DSH_SERVER_TURN_SECRET` 或 `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD` |
| `DSH_SERVER_TURN_SECRET` | coturn REST API 共享密钥；不会下发给客户端 |
| `DSH_SERVER_TURN_USERNAME` | 无法使用共享密钥的部署的静态 TURN 用户名；与 `DSH_SERVER_TURN_SECRET` 互斥 |
| `DSH_SERVER_TURN_PASSWORD` | 静态 TURN 密码；必须与 `DSH_SERVER_TURN_USERNAME` 同时配置 |
| `DSH_SERVER_TURN_TTL_SECONDS` | TURN credential 有效期秒数，60–3600，默认 `300`（仅对短期凭据生效） |
| `DSH_SERVER_ATTENTION_WEBHOOK_URL` | 可选，零明文盲唤醒 Webhook 地址；留空（默认）关闭。仅允许 `https:` 或本机回环 `http://127.0.0.1` / `http://localhost` / `http://[::1]`，禁止内嵌用户名/密码且不跟随 HTTP 重定向 |

公网使用 HTTPS 反向代理，并将 `DSH_SERVER_PUBLIC_URL` 设为实际域名；代理需支持 `/ws/v1/connect` 的 WebSocket Upgrade，空闲超时大于 75 秒。

## 可选的独立 P2P 信令

默认关闭。只在需要为两个外部客户端提供打洞服务时，在 `.env` 中设置 `DSH_SERVER_P2P_ENABLED=1`，并让反向代理转发 `/ws/v1/p2p` 的 WebSocket Upgrade。此开关不影响原有 `/ws/v1/connect` 和 DSH 的 WebRTC、TURN、Relay。独立接口只使用 `DSH_SERVER_STUN_URLS`，留空时仅使用本机候选。浏览器的 Origin 必须匹配 `DSH_SERVER_PUBLIC_URL`。

此接口无需 DSH 登录。双方在 5 秒内发送 `{"type":"join","roomId":"…","deviceId":"…"}`。房间标识是双方约定的 32 字节随机值的无填充 base64url 编码，也可由共享密钥在本地派生。可选的 `deviceId` 为安装时随机生成的 UUID，省略时每次分配新标识。第一端收到 `waiting`，匹配后双方收到 `matched`、角色、会话 ID 和 STUN 配置。双方交换 `offer`、`answer` 和 `ice`，各发 `ready` 后关闭信令。房间最多保留 60 秒。房间匹配不验证身份，客户端应在传输业务数据前自行完成双向认证，切勿发送共享密钥。

沿用现有数据卷。每次加入向 `<DSH_SERVER_DATA_FILE>.p2p-devices.jsonl` 追加一条设备摘要和时间记录，每次信令结束向 `<DSH_SERVER_DATA_FILE>.p2p-connections.jsonl` 追加一条连接摘要。两份文件按会话 ID 关联，长期保留，不写入原始设备 ID、房间标识、IP、SDP 或 ICE。请按磁盘容量安排轮转。异常停机可能缺少结束记录。

## WebRTC 与 TURN

Server 协调与托管 Server 相同的四条路径：`LAN -> P2P -> TURN -> Relay`。

- 在已授权连接的两台设备之间转发 WebRTC `signal.offer` / `signal.answer` / `signal.ice`，并转发发起方的 `transport.selected`（包含对旧 Host 的 `lan -> p2p` 兼容降级）。
- 仅向正在建立的连接的两台设备签发短期 STUN/TURN 配置：`GET /api/v1/turn/credentials`。TURN credential 采用 coturn REST API：`username=<过期秒级时间戳>:<deviceId>`，`credential=base64(HMAC-SHA1(secret, username))`。
- Server 不读取也不解密业务流量：WebRTC 直接承载 Noise 密文，TURN 只转发 WebRTC 数据包，Relay 通过 WebSocket 转发密文。
- WebRTC/TURN 不可用时客户端会自动回退到加密 Relay；`DSH_SERVER_STUN_URLS` / `DSH_SERVER_TURN_URLS` 留空即保持原来的 Relay-only 行为。

需要单独部署 coturn，配置 `use-auth-secret` 且 `static-auth-secret` 与 `DSH_SERVER_TURN_SECRET` 一致，开放 TURN 端口（通常为 3478/UDP、TCP 以及 relay 端口段），并让 STUN/TURN URL 指向 Host 与 Client 都能访问的地址。HTTPS 反向代理只需承载控制 WebSocket 与 REST API，WebRTC/TURN 流量不经过它。

无法使用共享密钥的 TURN 部署可改设 `DSH_SERVER_TURN_USERNAME` + `DSH_SERVER_TURN_PASSWORD`（与 `DSH_SERVER_TURN_SECRET` 互斥，二者不可同时配置）；Server 会把静态凭据下发给连接参与方。优先使用 REST API 短期凭据——静态凭据在轮换前被所有连接共用。

### 反向代理下的限流

默认按 socket peer IP 限流并忽略 `X-Forwarded-For`。使用反向代理时所有连接都来自代理，全部客户端会共用 240/min 的 API 限额和 20/min 的登录限额。将 `DSH_SERVER_TRUSTED_PROXY_IPS` 设为受信任代理 peer IP 的逗号分隔列表，即可按真实客户端 IP 分别限流：

```dotenv
DSH_SERVER_TRUSTED_PROXY_IPS=172.18.0.2,2001:db8::2
```

只接受纯 IPv4 / IPv6 字面量；端口（`10.0.0.1:8080`）、CIDR 网段（`10.0.0.0/8`）和域名会在启动时报错，也不会默认信任任何私网网段。IPv4-mapped IPv6（`::ffff:127.0.0.1`）会规范化为 `127.0.0.1`，两种写法匹配同一条配置。

来自受信任 peer 的请求必须带且仅带一个 `X-Forwarded-For` 头，且值为单个 IP 字面量。缺失、重复、逗号分隔多 IP、`IP:port` 或域名都会返回 HTTP 400 `INVALID_MESSAGE`。其他 peer 的请求一律按 socket IP 处理，客户端无法自行伪造该头来冒充别的地址。

受信任代理必须**覆盖** `X-Forwarded-For` 为真实客户端 IP（不要追加或透传客户端自带的值），并且 Server 端口不能直接暴露到公网，否则信任边界会被绕过。在 Docker 中应填写代理**在 Server 容器内看到的地址**（可用 `docker network inspect <网络名>` 查看），不是 `127.0.0.1`：容器内该地址是 Server 自身。WebSocket 连接和共享同一公网 NAT IP 的客户端仍按同一 IP 共享限额。

修改后执行 `docker compose up -d --force-recreate server`；`docker compose restart` 不会重新加载环境变量。

## 功能

- 支持设备注册、凭据刷新、设备发现、Control、WebRTC LAN/P2P/TURN 协调与端到端加密 Relay。
- 单进程运行；持久化保存 `data` 目录。重启后设备凭据保留；勾选「记住当前设备（30 天）」时 Web 登录会话也跨重启保留，未勾选则为 8 小时内存会话；修改密码后设备与已记住的 Web 会话需重新授权/登录。

验证：`pnpm --filter @ds-harness-remote/server test`。真实跨机与长期连接仍待回归。UI 复用来源见 [web/UPSTREAM.md](web/UPSTREAM.md)。

## 常见问题

### 会开源当前的完整 Server Web 吗？

暂不考虑。Server Web 的产品形态我还在调整，后续会按实际思路继续演进；当前仓库只承诺维护上面介绍的最小自部署版本。

### 为什么没有多账号、完整 membership 和 Remote Web？

这些能力本身实现门槛不高，但不同用户会有不同的场景和取舍，建议按自己的需求修改。Remote Web 稳定后，未来也可能加入当前 Server；目前没有固定时间表。

## 发布 Tag 检查

发布 Tag 必须与根 `package.json` 和 `packages/plugin/package.json` 的版本一致，例如 `v0.4.15`。Tag 工作流会执行 workspace check、测试、构建、插件 npm 打包、Browser 扩展打包和 SHA256 校验；Server Docker 镜像也从同一个 Tag 构建。

本地可先运行：

```bash
pnpm --filter './packages/**' -r build
pnpm -r check
pnpm -r test
NODE_ENV=production pnpm --workspace-concurrency=1 -r build
node scripts/verify-dsh-plugin.mjs
pnpm --dir packages/plugin pack --pack-destination /tmp/dsh-release-assets
```

## 可选 OpenCode 反向穿透隧道（默认关闭）

用于官方 OpenCode 手机端通过自部署 Server 反向访问电脑上的 OpenCode v2 服务（HTTP REST + SSE `/api/event` + PTY/machine-link 等 WebSocket）。不配置以下环境变量时隧道完全禁用，不影响原有 `/api/v1/*`、`/ws/v1/connect`、`/ws/v1/p2p` 与管理页。服务类型以 `service` 通用字段抽象，首批支持 `opencode`，为后续 `hermes` 预留扩展位。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_SERVER_TUNNEL_SECRET` | 空（关闭） | 电脑端连接 Server `/ws/v1/tunnel` 的共享密钥；启用隧道时必须 ≥16 字符，启动校验与日志均不回显；使用常量时间比较。 |
| `DSH_SERVER_OPENCODE_HOST` | 空 | 公网子域名分流主机名，仅纯主机名（无协议/端口/路径）；主 HTTP 入口收到该 `Host`（去端口后大小写不敏感）时转发到 `opencode` 隧道。不得与 `DSH_SERVER_PUBLIC_URL` 的 hostname 相同（大小写不敏感），否则启动报错。 |
| `DSH_SERVER_OPENCODE_PORT` | 空 | 独立监听端口（1–65535，例如 `4097`）；启动独立 `http.Server` 转发全部 HTTP/SSE/WS 到 `opencode` 隧道，并禁用短 `requestTimeout` 以支持 SSE 长连接与大上传。 |
| `DSH_SERVER_OPENCODE_BIND_HOST` | 复用 `DSH_SERVER_HOST` | 独立端口监听地址（默认 `127.0.0.1`）。 |
| `DSH_SERVER_OPENCODE_PUBLIC_URL` | 自动推导 | 管理后台展示给手机端复制的地址；未设置时若配置 host 则按 `DSH_SERVER_PUBLIC_URL` 协议生成 `<scheme>://<host>`，否则按端口生成 `http://localhost:<port>`；必须是 HTTP(S) origin。 |
| `DSH_SERVER_OPENCODE_PROXY_KEY` | 空 | 可选双保险访问密钥；配置后除标准 CORS 预检外，HTTP 与 WS 入口都必须带匹配的 `X-DSH-Proxy-Key`（缺失 401/错误 403/WS 拒绝升级），转发给本机 OpenCode 前自动剥离；标准预检规则见下文。 |

启动校验：配置 host 或 port 等隧道项时必须同时提供合法的 `DSH_SERVER_TUNNEL_SECRET`（≥16 字符），且 `DSH_SERVER_OPENCODE_HOST` 不得与 `DSH_SERVER_PUBLIC_URL` 的 hostname 重合，否则启动报错（不回显密钥）。`.env.example` 与 `compose.yaml` 中这些变量默认注释关闭；Compose 启用独立端口时需同时映射端口。

### 电脑端启动示例

先在电脑上运行 OpenCode 服务（默认 `opencode serve` 监听 `127.0.0.1:4096`，Basic Auth 用户名 `opencode`，密码为该服务配置；也可用后台服务实际端口），然后启动隧道客户端：

```bash
# Server 端（示例）
export DSH_SERVER_TUNNEL_SECRET='replace-with-a-long-random-secret'
export DSH_SERVER_OPENCODE_PORT=4097
node apps/server/dist/main.js

# 电脑端（仅允许 loopback 目标；在电脑本机执行）
export DSH_TUNNEL_SERVER='https://remote.example.com'
export DSH_TUNNEL_SECRET="$DSH_SERVER_TUNNEL_SECRET"
node apps/server/dist/tunnel-cli.js \
  --service opencode \
  --target http://127.0.0.1:4096 \
  --name "Work-PC"
```

也可用 `pnpm --filter @ds-harness-remote/server tunnel -- --server ... --secret ... --target http://127.0.0.1:4096 --name Work-PC`。CLI 参数与环境变量：`--server`/`DSH_TUNNEL_SERVER`（必填，支持 `http(s)://`、`ws(s)://`，自动归一化为 `/ws/v1/tunnel`）；`--secret`/`DSH_TUNNEL_SECRET`（必填）；`--service`/`DSH_TUNNEL_SERVICE`（默认 `opencode`）；`--target`/`DSH_TUNNEL_TARGET`（默认 `http://127.0.0.1:4096`）；`--name`/`DSH_TUNNEL_NAME`（默认主机名）。CLI 仅允许 `http://` 根地址且主机为 `127.0.0.1`、`localhost` 或 `[::1]`，拒绝凭据、非根路径、query/hash 与任何非 loopback 目标（防 SSRF）；`localhost` 拨号固定使用 `127.0.0.1`，HTTP/WS 均不跟随重定向。`--name` 会去除控制字符并限制 64 字符。断线后按 1s → 2s → 4s → 上限 30s 指数退避自动重连；鉴权失败（4001/4004）或被新 Agent 顶替（4003）时停止并输出脱敏错误；`SIGINT`/`SIGTERM` 优雅停止。

### 使用与安全说明

- 管理后台 `/app/remote` 的「远程隧道（OpenCode）」分区始终显示，状态行区分「未配置」「等待电脑连接」「电脑已连接」（附电脑名）「状态获取失败」，并说明这是私人自部署 Server 应用层转发、不同于 DSH 端到端盲转发。隧道启用后提供三步真实接入引导：确认电脑上 OpenCode 地址（`opencode service status`；前台 `opencode serve` 默认 4096，托管服务 Windows 默认 28894、macOS/Linux 默认 49374）；一键复制自动填入当前管理服务地址的电脑端挂接命令（密钥使用 `$env:DSH_TUNNEL_SECRET="<你的隧道密钥>"` 占位，绝不包含真实密钥）；在 OpenCode 手机端「新建服务器」填写可复制的服务器 URL、用户名 `opencode` 与 OpenCode 服务密码。若 URL 为 `localhost`/回环地址会提示跨网手机需配置 `DSH_SERVER_OPENCODE_PUBLIC_URL`；若开启代理密钥，提示在「+ 添加请求头」填 `X-DSH-Proxy-Key`（值仅保存在服务端配置，不同于电脑端隧道密钥，且部分浏览器原生请求可能不支持自定义头）。未启用时显示可展开的配置提示。
- OpenCode v2 不支持子路径挂载：应使用独立子域名（`DSH_SERVER_OPENCODE_HOST`）或独立端口（`DSH_SERVER_OPENCODE_PORT`）；官方手机端要求 HTTPS 时，请在 Server 前置 HTTPS 反向代理，转发 `/ws/v1/tunnel` 的 WebSocket Upgrade 与 OpenCode 入口（子域名或端口），并保证 `DSH_SERVER_OPENCODE_PUBLIC_URL` 与手机端地址一致。
- 隧道保留原始 `Host`、`Origin`、`Authorization`、`Cookie`、`Sec-WebSocket-Protocol`、`Sec-Fetch-*` 与 `x-opencode-*` 头（仅剥离 hop-by-hop 与内部 `X-DSH-Proxy-Key`），并原样透传上游 `401 + WWW-Authenticate`、`3xx + Location`（不跟随重定向）、原始 query 字符串（如 `auth_token` 不重编码）、`Accept-Encoding` 与 `Content-Encoding`（如 SSE `gzip`）。Cookie 双向隔离：入站 HTTP/WS 精确剥离 `dsh_session` 并保留 OpenCode 自有 Cookie，响应 `Set-Cookie` 中任何设置 `dsh_session` 的条目会被过滤；管理会话 Cookie 不会串入 OpenCode。支持文本/二进制 WS 帧、子协议、close code、流式大请求（默认上限 50 MiB；分块上传无 `Content-Length` 同样累计计数，超限立即 413 并通知电脑端取消上游请求）与 SSE 实时无缓冲（不破坏 `Cache-Control: no-cache, no-transform` / `X-Accel-Buffering: no`）；客户端断开向上游传播 abort。隧道 WS 与响应写入具备背压保护（8 MiB 缓冲阈值，慢消费者按流中止），防止内存无限增长。隧道离线时 HTTP/WS 返回 503 `HOST_OFFLINE`。同一 `service` 仅保留一条活跃连接，新连接鉴权通过后以 4003 顶替旧连接。
- **代理密钥与预检**：配置 `DSH_SERVER_OPENCODE_PROXY_KEY` 后，仅当入站请求同时满足 `OPTIONS` + 存在 `Origin` + 存在非空 `Access-Control-Request-Method` 时视为标准 CORS 预检，免除 `X-DSH-Proxy-Key` 值校验并交给上游 OpenCode 判断 Origin/方法/头许可（绝不无条件返回 204）；转发预检前从 `Access-Control-Request-Headers` 剥离 `x-dsh-proxy-key`，上游 2xx 预检响应包含 `Access-Control-Allow-Origin` 且原请求声明过该头时，才在 `Access-Control-Allow-Headers` 中安全补回 `X-DSH-Proxy-Key`。所有非预检 HTTP（含普通 OPTIONS）与 WS 升级仍严格校验并在转发前剥离该头。
- **隧道连接保护**：`/ws/v1/tunnel` 复用可信代理客户端 IP 解析，增加每 IP 30 次/分钟升级限流、全局 16 条未认证连接上限、认证前首帧 4 KiB 上限；鉴权失败统一以 4001 关闭且绝不顶替当前在线 Agent。电脑端 `service` 名固定白名单；Agent 名清洗控制字符并限 64 字符。日志脱敏覆盖 `auth_token`、`ticket`、`x-opencode-*` 票据头与 `/auth/connect/<code>` 片段。
- **状态接口**：`GET /api/v1/account/tunnels` 始终存在且仅账号会话可访问；未配置隧道时也返回单条 `enabled: false` 的默认项（`service`、`enabled`、`online`、`agentName`、`connectedAt`、`publicUrl`、`proxyHeaderRequired`、`proxyHeaderName`），绝不返回 secret/proxyKey 明文。
- **安全边界**：显式启用后，自部署 Server 会在应用层经手 OpenCode HTTP/SSE/WebSocket 明文流量（包括 OpenCode 的 Basic Auth/配对 session token/业务数据），这是用户明确接受的独立部署扩展；未启用时默认关闭且不影响原有零明文盲转发。Server 日志不记录 `DSH_SERVER_TUNNEL_SECRET`、`DSH_SERVER_OPENCODE_PROXY_KEY`、`Authorization`、`Cookie` 或请求/响应体；CLI 仅转发到固定 loopback 目标，不提供任意 host/port、通用 CONNECT 或远程桌面/任意文件转发；启用后 OpenCode 的权限等价于其自身服务账号，请确保本机 OpenCode 仅监听回环地址并妥善保管服务密码。
- **验证范围**：`tests/tunnel.test.ts` 集成测试覆盖 HTTP GET/POST、Basic Auth、Host/Origin 透传、大上传与分块超限 413/上游取消、SSE 实时与中断、WS 帧/子协议/close code、配对与 HTML 重定向不跟随、`401 WWW-Authenticate`、原始 query、gzip SSE、`Sec-Fetch-*`、CORS 预检、Cookie 双向隔离、域名冲突校验、`/ws/v1/tunnel` 限流/未认证上限/首帧上限、背压、离线/顶替/重连、loopback 目标校验、状态鉴权脱敏、日志脱敏与优雅关闭；测试基于本地模拟 OpenCode，官方手机端真机、真实公网证书/TLS 反向代理、NAT 与长期运行仍需部署环境验收。本轮不包含 Hermes 服务适配，后续可在相同 `service` 扩展点上增加。
