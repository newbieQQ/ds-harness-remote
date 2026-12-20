# DeepSeek Harness Remote（自托管增强版）

[MIT License](LICENSE) · 自部署 Docker 镜像 `ghcr.io/newbieqq/ds-harness-remote-server:latest` · [专题文档导航](#专题文档导航)

> 本项目基于上游 [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote)（MIT 协议）二次开发与长期维护，遵守开源致谢礼仪。

**DeepSeek Harness Remote（自托管增强版）** 是 `liguobao/ds-harness-remote` 的个人维护分支，聚焦**被控端省流提速**与**开箱即用的私人自部署中转服务端**，同时保留原版的 Noise 端到端加密与零明文盲转发边界。Harness 始终运行在你的工作电脑上，其他设备只是通往同一工作区、工具与会话的另一个窗口。

## 相对上游的核心增强

### 被控端插件：Go / Pro 两档省流（`packages/plugin`）

- **三档热切换**：`关闭 / Go（默认）/ Pro`。桌面端 Remote 弹窗与插件设置页均可切换，随点即生效，无需重启。
- **Go 档**（默认开启）：
  - 只裁剪发往远端的出站投影，不改动本地完整记录；
  - 首屏保留最近 30 条历史，自动补齐轮次与成对工具调用，硬上限 60 条，连续翻页不断档；
  - 压缩大块工具输出，并控制插件投影预算，防止大帧导致连接断开；
  - 明确保留图片/文件附件、交互卡片与 `intelligent-ui.*`。
- **Pro 档**：
  - 在 Go 档基础上，进一步过滤历史记录与快照中的 AI 思考过程（包括 CodeX 单条历史详情）；
  - 正在生成的实时流原样透传，不影响当前回复体验；
  - 覆盖 DeepSeek Harness、CodeX 与 ACP（OpenCode / Hermes 等）。

### 自部署服务端：开箱即用的私人中转（`apps/server`）

- **React 19 + Meta Astryx 网页管理后台**：双栏登录/两步直连、设备管理（改名、撤销、在线状态）、明暗双主题。
- **「记住当前设备（30 天）」持久化登录**：会话仅以 SHA-256 摘要落盘，不保存明文 token；服务重启或镜像更新后仍保持登录，取消勾选则使用短时内存会话。
- **多架构 GHCR 镜像自动构建**：GitHub Actions 自动构建 `linux/amd64` + `linux/arm64` 镜像并推送至 `ghcr.io/newbieqq/ds-harness-remote-server:latest`；支持 Docker Compose 半自动更新，以及可选的 Watchtower 自动热更新。
- **可选 OpenCode 官方手机端反向穿透隧道**（默认关闭）：支持子域名或独立端口双模式、SSE / WebSocket 透传，并在管理页提供接入引导。
- **可选 OpenTunnel 网关接入**（默认关闭）：公网 admin 隔离、临时注册窗口、禁用即踢下线、腾讯云 DNSPod DNS-01 钩子。

## 保留的原版基础能力

- **Host 零公网监听**：被控端主动连接 Server，无需公网 IP 或端口转发。
- **Noise 端到端加密**：业务流量在客户端加密、仅目标 Host 可解密，并校验设备身份。
- **Server 零明文盲转发**：服务端只中继密文，无法读取会话消息、Prompt、工具输出、工作区路径与文件内容。
- **自适应连接**：按 `LAN → P2P → TURN → Relay` 协商路径，WebRTC 不可用时自动回退到加密 Relay。
- **多后端工作区**：支持 DeepSeek Harness、CodeX 与 ACP（OpenCode、Cursor、Claude Code、Hermes 等）。
- **远程工作区能力**：文件浏览与只读预览、远程终端、跨设备模型共享与 Remote Tools。

## 快速开始

### 1. 自部署中转服务端（Docker Compose）

```bash
cd apps/server
cp .env.example .env
# 编辑 .env：至少设置 DSH_SERVER_ACCOUNT、DSH_SERVER_PASSWORD（不少于 12 字符）
# 以及 DSH_SERVER_PUBLIC_URL（必须与浏览器实际访问的 origin 一致）
docker compose pull server
docker compose up -d --no-build server
```

启动后打开 `http://localhost:8080`，使用 `.env` 中的账号密码登录。设备凭据与登录会话摘要保存在 `server-data` 卷的 `/data/state.json`；停止时执行 `docker compose down`（不要加 `-v`）。

- **半自动更新**（保留 `.env` 与数据卷，由你决定更新时机）：

  ```bash
  docker compose pull server
  docker compose up -d --no-build server
  ```

- **Watchtower 自动热更新**（可选）：在 `apps/server` 目录执行 `docker compose --profile auto-update up -d`，Watchtower 默认每天早上 04:00（北京时间 `Asia/Shanghai`）检查一次 GHCR 上的 `latest` 镜像，仅在有更新时重建带标签的 `server` 容器；修改 `watchtower` 配置后执行 `docker compose --profile auto-update up -d watchtower` 使其生效。

生产环境请置于 HTTPS 反向代理之后。完整环境变量、WebRTC/TURN、旧容器无损迁移、OpenCode 反向隧道、OpenTunnel 网关与管理后台说明见 [apps/server/README.zh.md](apps/server/README.zh.md)。

### 2. 电脑被控端插件（DeepSeek Harness Desktop）

1. 克隆本仓库并构建（Node.js 与 pnpm 版本以仓库声明和 lockfile 为准）：

   ```bash
   pnpm install --frozen-lockfile
   pnpm --filter './packages/**' -r build
   ```

2. 在 DeepSeek Harness Desktop 的 **扩展 / 插件管理** 中，通过 Git 源安装本仓库，或从本地目录/link 安装构建后的仓库根目录；也可使用官方 `dsh` 启动器，例如 `dsh plugin --profile desktop add -w <本仓库 Git 地址或本地路径>`。安装或更新后按提示重启。
3. 在 Remote 设置中把服务端地址（`serverUrl`）填为你的自建服务端地址（例如 `https://remote.example.com`；HTTP 仅允许 localhost、私有网络地址或显式 allowlist）。使用与服务端 `.env` 一致的账号密码登录。也可用 CLI：`DSH_REMOTE_SERVER=https://remote.example.com ds-harness-remote login`。
4. 在插件设置页或桌面端 Remote 弹窗的「省流模式」中选择 **Go 省流** 或 **Pro 深度省流**（默认 Go），随点生效，无需重启。

## 仓库结构速览

| 目录 | 说明 |
| --- | --- |
| `apps/server` | 单账号自部署中转服务端，含 React 管理后台、Dockerfile 与 Compose 配置 |
| `packages/plugin` | DeepSeek Harness Host 插件、Remote 客户端、本地工作区入口、Remote Tools 与 Go / Pro 省流实现 |
| `packages/tui`、`packages/tui-plugin` | dsh-TUI 独立 Host 组合包及其开发与契约校验包 |
| `packages/{protocol,crypto,p2p,webrtc,client-core}` | 共享线协议 schema、Noise 加密、P2P / WebRTC 传输与客户端核心 |
| `packages/app-core`、`apps/{android,ios,harmony}` | 移动端共用核心，以及 Android / iOS / HarmonyOS 客户端 |
| `apps/browser` | 浏览器启动扩展 |

## 专题文档导航

- [文档索引](docs/README.md)
- [自部署服务端指南](apps/server/README.zh.md)
- [线协议（Remote Protocol）](docs/protocol.md)
- [网络与传输](docs/network.md)
- [端到端加密](docs/end-to-end-encryption.md)
- [ACP 远程工作区](docs/acp-remote.md)
- [CodeX 远程](docs/codex-remote.md)
- [跨设备模型共享](docs/model-sharing.md)
- [Remote Tools](docs/remote-tools.md)
- [贡献指南](docs/CONTRIBUTING.zh.md)

## 致谢与开源协议

- 感谢上游项目 [liguobao/ds-harness-remote](https://github.com/liguobao/ds-harness-remote) 及其社区贡献者，本项目的协议实现、安全边界与大部分基础能力均来自上游。
- 感谢生态客户端的协议实践与反馈，例如 [DSH Go](https://github.com/ccch1mneyyy/dsh-go)。

本项目是独立的社区项目，不是 DeepSeek 官方产品；DeepSeek 及相关名称和商标归其各自权利人所有。

本项目采用 [MIT License](LICENSE)。
