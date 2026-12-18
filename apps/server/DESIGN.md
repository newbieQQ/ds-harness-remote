# Self-hosted Server UI

## 技术栈

- 仅适用于 `apps/server/web/src`，随 `apps/server` 作为 `devDependencies` 构建，由 Vite 6 打包进 `apps/server/dist/public`。
- **React 19.2.3** + **Meta Astryx**（`@astryxdesign/core@0.7.28`、`@astryxdesign/theme-neutral@0.7.28`，Neutral 主题）；`@stylexjs/stylex` 为 peer，图标统一 `lucide-react`（GitHub 入口为单个极简内联 SVG）。
- 已移除 `antd`、`@ant-design/icons`；删除上游 `upstream.css`，自定义样式全部集中在重写后的 `selfhost.css`。
- `main.tsx` 按 `@astryxdesign/core/reset.css` → `@astryxdesign/core/astryx.css` → `@astryxdesign/theme-neutral/theme.css` → `./selfhost.css` 引入；使用 `InternationalizationProvider(locale="zh-CN")`、根 `Theme(theme={neutralTheme}, mode={colorTheme})` 与 `ToastViewport(position="topEnd", inset={{ top: 72 }})`。
- 不导入 `theme-neutral/fonts.css`，保持系统字体回退；`server.ts` 的 CSP、MIME 映射和静态资源白名单保持不变。
- `vite.config.ts` 配置 `resolve.dedupe: ['react','react-dom']` 与精确 `resolve.alias`，确保浏览器打包唯一 React 19.2.3（不混入根 hoisted `react@18.3.1`）；`web/tsconfig.json` 的 React 类型 paths 指向根 `node_modules/@types/react(-dom)`。

## 配色（深/浅白蓝主题）

在 `selfhost.css` 中通过 `:root, [data-astryx-theme='neutral']` 覆盖 Neutral 的 `light-dark()` token，不改动 Astryx 图层顺序：

| 语义 | 浅色 | 暗色 |
| --- | --- | --- |
| 页面底色 `--color-background-body` | `#F2F6FD` | `#0C111B` |
| 卡片/顶栏表面 `--color-background-surface` / `-card` | `#FFFFFF` | `#141C2B` |
| 次级底色 `--color-background-muted` | `#EDF3FC` | `#1B2537` |
| 主文字 `--color-text-primary` | `#0F172A` | `#F2F6FC` |
| 次文字 `--color-text-secondary` | `#475569` | `#A7B4C9` |
| 主按钮/强调填充 `--color-accent` | `#4260F5` | `#4A67F2` |
| 链接/选中 Tab 文字 `--color-text-accent` | `#3B58F0` | `#7E98FF` |
| 聚焦环 `--focus-outline-color` | `#4D6BFE` | `#6B87FF` |
| 边框 `--color-border` / `-emphasized` / `-control` | `#DCE6F4` / `#C3D2EA` / `#768CAC` | `#2C3850` / `#3E4F6D` / `#6E82A6` |
| hover 混色 `--color-tint-hover` | `#10234A` | `#050810` |
| 按钮前景 `--color-on-accent` | `#FFFFFF` | `#FFFFFF` |

- 主按钮白字对比度约 `4.97:1`（浅）/`4.65:1`（暗）；强调文字对浅色底约 `5.05:1`、对暗色表面约 `6.36:1`，均满足 WCAG AA `>=4.5:1`。`#4D6BFE` / `#6B87FF` 与白字对比度不足 4.5，因此用于品牌变量、聚焦环与焦点阴影，按钮/文字使用同色系可访问蓝。
- 危险操作（删除、AlertDialog destructive 按钮、错误 Banner）保留 Neutral 语义红，不用蓝色替代。
- 主题状态由 `dsh.remote.theme`（localStorage）+ 系统 `prefers-color-scheme` + 跨标签 `storage` 同步维护；`theme.tsx` 初始化写 `data-theme` 防首帧闪烁，Astryx 根 `Theme` 负责后续同步。

## 字体与层级

- 字体族：主题系统字体栈（`--font-family-body/heading/code`），不加载外部字体。
- 正文字号档：`13px`（辅助/标签/页脚/校验提示）、`14px`（正文/输入/表格/按钮）、`17px`（面板/分组标题）；入口大标题为 `clamp(2.125rem, 3.8vw, 3.125rem)`。首屏不出现 `<13px` 文本；Astryx 字段状态文案与「必填」标记通过 CSS 提升至 13px。
- 文案不使用 em-dash；表情类装饰编号仅用于真实的「第一步/第二步」流程；无眉题、装饰徽章、假 LIVE、卡片套卡片。

## 布局

- **壳层**：`app-shell` 为 `min-height: 100vh/100dvh` 的纵向 flex；顶栏 60px 单行（左侧 `/brand-whale.webp` + 标题/副标题，右侧 GitHub 链接 + `ThemeToggle`）；主体 `flex: 1`；页脚固定右下角。
- **入口页（`/` 与未登录的 `/app/login`）**：桌面端 `1280×720`、`1440×900` 一屏无滚动。左侧主标题「一次连接，随时可用。」+ 简介 + 三条要点（1px 分隔线、无嵌套卡片）；右侧 `Card` 固定 `468×440px`，`TabList`+`Tab` 组成 2 个 Tab：
  1. `登录`（默认）：简短提示 + 账号/密码 `TextInput`（`isRequired`、`aria-required="true"`、长度校验、错误 `Banner`）、密码框下方默认勾选的 Astryx `CheckboxInput`「记住当前设备（30 天）」（取消勾选则保持 8 小时内存会话）、唯一蓝色主按钮 `isLoading`；不重复渲染大字「登录」标题；成功后清空密码并跳 `/app/remote`。勾选时登录请求附带 `rememberDevice: true`，服务端签发 30 天会话 Cookie 并仅在 `state.json` 保存会话 token 的 SHA-256 摘要，重启/热更新后保持登录；勾选框与主按钮均位于固定 `468×440px` 卡片内，字号 14px，切换 Tab 无尺寸变化、无内部滚动。
  2. `两步直连`：`第一步 · 安装插件`（保留 `dsh plugin --profile web add ds-harness-remote@0.6.3` 命令、复制按钮与成功/失败反馈）；`第二步 · 登录接入`（提示在桌面版启用 Remote、填入当前 `window.location.origin` 并登录，完成后切换到「登录」Tab；无重复“打开登录页面”按钮）。
  - 两个 Tab 的 `tabpanel` 由 React 条件渲染；面板内容用 `margin-block: auto` 在有剩余空间时垂直居中且不产生内部滚动；切换 Tab 外框尺寸完全不变。
  - `<=900px`：单栏堆叠，卡片宽 100%、`min-height: 480px`；入口页允许纵向滚动，页脚转为文档流底部右对齐避免遮挡按钮。
- **设备页（`/app/remote`）**：内容宽 `1160px`；顶部「我的设备」+ 账号/在线数量/更新时间摘要 + 刷新/退出登录；服务地址面板（`Code` + 复制反馈）；`devices-list-section` 含加载 `Spinner`/`Skeleton`、错误 `Banner`、空态 `EmptyState`、`Table`（紧凑密度、外层单层边框 + 圆角、内部横向滚动、在线优先排序、状态 `StatusDot` + 文字、名称/角色/系统/插件版本/Harness 版本/操作）。
  - 内联改名：`TextInput`（`isLabelHidden`、`hasAutoFocus`、80 字符截断、trim 非空校验、Enter 保存、Esc 取消、保存中禁用、字段级 13px 错误提示）。
  - 删除确认：受控 `AlertDialog`（初始焦点在「取消」、Esc/取消关闭并回焦触发按钮、`onAction` 异步删除期间 `isActionLoading`、失败信息写入弹窗描述、成功后关闭并刷新列表）；通过 `useToast` 提供成功反馈（Toast 起始于顶栏下方）。
- **页脚（`SiteFooter.tsx`）**：仅一行 `forked by 知乎@李国宝`（保留原链接与 `rel="noopener noreferrer"`）；桌面端与设备页移动端固定右下角右对齐，入口页窄屏改为文档流底部右对齐。

## 组件与可访问性

- Astryx：`Card`、`TabList`/`Tab`、`Heading`、`Text`、`TextInput`、`CheckboxInput`、`Button`、`IconButton`、`Banner`、`Table`（`proportional`/`pixel`）、`StatusDot`、`AlertDialog`、`EmptyState`、`Spinner`、`Skeleton`、`Code`、`Toast`/`ToastViewport`、`Theme`、`InternationalizationProvider`。
- 图标：`lucide-react`（Monitor/Laptop/ShieldCheck/Copy/Check/Pencil/Trash2/RefreshCw/LogOut/Sun/Moon），装饰图标 `aria-hidden`；GitHub 为单个内联 SVG + 可见文本/可访问名称。
- 可访问性与动效：`role="tablist"`/`role="tab"`/`aria-controls`/`role="tabpanel"`/`aria-labelledby`；标签与必填语义；错误 `role="alert"`（Banner 置于标题/描述）；复制反馈 `role="status" aria-live="polite"`；自定义链接蓝色 `:focus-visible` 环；过渡只列具体属性（160ms `--ease-standard`），无 `transition: all`，遵守 `prefers-reduced-motion`；基础层保留 `[hidden] { display: none !important; }`。

## 边界与已知限制

- `@astryxdesign/core` 与 `@astryxdesign/theme-neutral` 必须保持精确同版本（当前 `0.7.28`），升级需成对更新。
- 若未来启用 `theme-neutral/fonts.css`（Figtree woff2），必须同步为 `server.ts` CSP 增加 `font-src 'self'` 并补充 `.woff2` MIME；当前有意不导入。
- Astryx 预构建 CSS 依赖 `light-dark()`、`@layer`、`@property`、`color-mix()`、`@scope` 与原生 dialog/popover，目标为现代 evergreen 浏览器。
- 安装命令中的固定版本 `ds-harness-remote@0.6.3` 为既有内容，未随根包 `0.6.12` 改动。
- `api.ts` 的接口路径、请求封装与错误码中文映射保持不变；`server.ts` 的静态路由白名单、CSP、MIME 与鉴权逻辑除登录会话持久化（可选 `rememberDevice`）外未改动。新增 `web/public/` 根文件时必须同步 `server.ts` 白名单与 MIME。

## 远程隧道分区（`/app/remote`）

- 设备页在服务地址面板与设备列表之间始终渲染 `.tunnel-panel`「远程隧道（OpenCode）」分区：读取 `GET /api/v1/account/tunnels`（与设备列表并行加载，`Promise.allSettled` 独立容错，隧道接口失败不拖垮设备列表，随页面刷新按钮同步刷新）。状态行用 `StatusDot` + 文本明确区分「未配置」（neutral）、「等待电脑连接」（warning）、「电脑已连接」（success，附「电脑：<name>」可换行）与「状态获取失败」（error，提示点击刷新重试），并用 13px 次级说明这是私人自部署 Server 应用层转发、不同于 DSH 的端到端盲转发。
- 隧道启用时展示紧凑的三步真实接入引导（`<ol>` + 1px 分隔线 + 留白，无嵌套卡片、无装饰徽章）：
  1. 启动电脑上的 OpenCode：提示用 `opencode service status` 确认地址（前台 `opencode serve` 默认 4096；托管服务 Windows 默认 28894、macOS/Linux 默认 49374）。
  2. 把电脑挂接到本服务：展示一键可复制的电脑端挂接命令（自动填入当前管理服务地址，密钥使用 `$env:DSH_TUNNEL_SECRET="<你的隧道密钥>"` 占位，绝不含真实密钥；`install-command` 复用 `white-space: pre-wrap` + `overflow-wrap: anywhere`，长命令自动换行不溢出），复制反馈仍用 `role="status" aria-live="polite"`。
  3. 在 OpenCode 手机端「新建服务器」填写：展示可复制的服务器 URL（`Code` + `IconButton` + 复制反馈）；若 URL 为 `localhost`/回环地址，温和提示跨网手机需配置公网域名或局域网地址 `DSH_SERVER_OPENCODE_PUBLIC_URL`；用户名 `opencode`、密码填 OpenCode 服务密码；开启代理密钥时提示在「+ 添加请求头」填 `X-DSH-Proxy-Key`（说明与电脑端隧道密钥不同，且部分浏览器原生请求可能不支持自定义头）。
- 隧道未启用时展示原生 `<details>` 可展开配置提示：需设置 `DSH_SERVER_TUNNEL_SECRET`（至少 16 字符）与 `DSH_SERVER_OPENCODE_HOST` 或 `DSH_SERVER_OPENCODE_PORT` 后重启服务。
- 样式复用 Astryx Neutral + 白蓝 token（`surface` 背景、`border` 单层边框、`background-muted` 代码底、13px `--app-text-sm` 辅助文本），不硬编码颜色或小于 13px 文本；桌面 `1280×720` 与手机 `390×844` 均无水平溢出，命令/URL/长文本允许 `overflow-wrap: anywhere` 换行，≤640px 收紧面板内边距；固定页脚不遮挡按钮或内容；在线/离线状态切换保持同一布局与设备列表数据不变，Console 无报错。
- 图标仍统一 `lucide-react`（`Copy`/`Check`），无新增依赖、无新静态资源；`api.ts` 新增 `Tunnel` / `TunnelList` 类型与同源 `/account/tunnels` 调用。
