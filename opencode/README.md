# opencode-dsh-remote

OpenCode Desktop（Contract `1.22`）原生 GUI 插件：连接自建 DSH Remote 服务端，一键开启防蹭扫码配对 OpenCode，并管理 DSH 设备与 OpenTunnel 隧道。

## 功能

- **标题栏入口 / 命令入口**：标题栏 `DSH` 按钮，以及命令面板的 `打开 DSH Remote 管理` / `/dsh-remote`，打开主管理弹窗。
- **设置页（DSH Remote 管理）**：配置自建服务器地址，使用账号密码登录并保持 30 天会话；显示账号与过期时间，支持退出登录。
- **一键防蹭扫码**：
  - 调服务端 `/api/v1/host/manage/opentunnel/registration` 开启 2 分钟、单次注册窗口；
  - 若本机尚无公网 HTTPS 隧道，自动通过 `opencode service` 开启远程访问并轮询 `GET /api/info` 的 `urls`；
  - 调本机 `/api/pair` 获取一次性配对码，渲染 `320×320` 白底黑码二维码、配对链接、倒计时与刷新/复制按钮；
  - 每 2 秒监控服务端状态：服务端自动关窗或发现 `activeBridges` 增加（手机已连接）时自动关闭防蹭窗口；关闭弹窗、取消或启动失败也会兜底关闭防蹭。
- **设备与隧道管理**：
  - OpenTunnel 隧道列表：在线状态、启用/禁用、改名、永久删除；
  - DSH 设备列表：在线状态、角色/平台、改名、删除；
  - 危险操作均使用确认弹窗，展示状态来自服务端真实接口。

## 本机加载方式

无需发布，直接把插件目录加载到 OpenCode Desktop。以下路径请替换为仓库在本机的实际路径（使用正斜杠或 JSON 转义反斜杠）：

```powershell
opencode-desktop --plugin-dir C:/path/to/ds-harness-remote/opencode
# 可选：保存后热重载
opencode-desktop --plugin-dir C:/path/to/ds-harness-remote/opencode --plugin-hot
```

也可以写入 OpenCode Desktop 的全局 `opencode.json` / `opencode.jsonc` 的 `plugins` 字段（路径必须是**目录**，相对路径按配置文件所在目录解析）：

```json
{
  "plugins": [
    "C:/path/to/ds-harness-remote/opencode"
  ]
}
```

或对象形式：

```json
{
  "plugins": [
    {
      "package": "C:/path/to/ds-harness-remote/opencode",
      "options": {}
    }
  ]
}
```

本插件的 `package.json` 提供 `exports["./gui-experimental"] = "./plugin.toml"`，因此指向包根目录既可加载；也可以直接指向本目录（本目录根下同样有 `plugin.toml`）。修改全局配置后需重启 OpenCode Desktop；GUI 插件只在全局 `opencode.json(c)` 中配置时对桌面窗口生效。

### 首次授权说明

本插件为第三方插件，首次加载时 OpenCode 会弹出启用确认，列出插件来源和申请的 capabilities：

- `network`：访问自建 DSH Remote 服务端（Http）；
- `secrets`：通过系统凭据管理器保存/读取 30 天登录 token；
- `server-write`：调用服务端管理与配对写接口；
- `process`：通过固定白名单的 `opencode service` 命令开关本机远程访问。

## 安全原则

- 密码输入框使用 `secure: true`，登录成功后立即清空；密码不会写入 Store、日志或错误提示。
- 30 天登录 token 仅保存在系统凭据管理器（`Secrets`，命名空间 `opencode.plugin.dsh-remote-manager`），fail-closed，不回退明文文件。
- 非敏感配置（服务器地址、账号、过期时间）保存在插件 `Store` 的 `config` 中。
- 所有错误提示只包含服务端错误码/脱敏文本，不包含密码、token、配对码、隧道密钥。
- `app.js` 只执行固定白名单 `opencode service` 参数：`get remote`、`set remote true`、`set remote false`、`start`，不拼接用户输入，也不回传命令原始输出。
- 防蹭窗口在关闭弹窗、取消、启动失败、插件卸载或超时等路径都会兜底调用 `{ open: false }`，避免窗口残留；关闭请求失败不会卡死弹窗。

## 开发与测试

```powershell
node --test tests/*.test.js
```

测试覆盖：

- `lib/api.js` 地址规范化、全部管理端点、401/错误脱敏与响应解析；
- `lib/pairing-flow.js` 防蹭状态机、自动开远程、自动关窗、取消/失败兜底、stale 重试、并发防重入、二维码倒计时刷新；
- `plugin.toml` / `package.json` 契约校验，以及用 mock `@opencode/plugin` / `@opencode/ui` 真实加载 `app.js`、`init.js` 并渲染未登录/登录/二维码/管理界面与事件回调。

插件本身零外部依赖，仅使用 Node 兼容的 CommonJS 模块与 `@opencode/plugin` / `@opencode/ui` 提供的能力。
