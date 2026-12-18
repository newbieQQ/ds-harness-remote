# UI 来源与改造说明

历史来源：早期版本复用自 `deepseek-harness-server/web/src` 的 React + Ant Design 界面快照（`upstream.css`、AntD `ConfigProvider`、`ConfigProvider` 主题算法等）。

**当前版本已完成整体迁移**：不再复用 Ant Design / `@ant-design/icons` 与该上游样式快照，`web/src/upstream.css` 已删除，全部页面改由 React 19 + Meta Astryx（Neutral 主题）+ 重写后的 `selfhost.css` 实现。

## 当前文件职责

| 文件 | 说明 |
| --- | --- |
| `src/main.tsx` | 入口与主题/路由：按 `@astryxdesign/core/reset.css` → `@astryxdesign/core/astryx.css` → `@astryxdesign/theme-neutral/theme.css` → `./selfhost.css` 引入样式；`InternationalizationProvider(zh-CN)`、`Theme(neutralTheme, mode=colorTheme)`、`ToastViewport(position="topEnd", inset={{ top: 72 }})`；保留无路由库 SPA 路径守卫、`/auth/me` 会话恢复、登录/退出/401 跳转；加载态使用 Astryx `Spinner`。 |
| `src/theme.tsx` | `dsh.remote.theme` localStorage + 系统 `prefers-color-scheme` + 跨标签页同步；初始化写 `data-theme` 防首帧闪烁。 |
| `src/ThemeToggle.tsx` | `IconButton` + `lucide-react` Sun/Moon，保留中文 `aria-label`/tooltip 与明暗切换。 |
| `src/TopBar.tsx` | 共用单行顶栏：`/brand-whale.webp`、标题/副标题、GitHub 链接（单个极简内联 SVG + `noopener noreferrer`）、`ThemeToggle`。 |
| `src/HomePage.tsx` | 入口页：左侧介绍 + 固定 `468×440px` 2-Tab 卡片（「登录」/「两步直连」）；底部「两步直连」含安装命令复制（`dsh plugin --profile web add ds-harness-remote@0.6.3`）与登录接入指引；窄屏单栏、卡片 `min-height: 480px`。 |
| `src/LoginPanel.tsx` | 登录 Tab 表单：Astryx `TextInput`（`isRequired`、长度校验、必填/错误文案 13px）、`Banner`（服务端/初始错误）、唯一蓝色主 `Button`（`isLoading`）；成功清空密码并跳转 `/app/remote`。 |
| `src/DevicesPage.tsx` | 设备管理页：账号/在线摘要、服务地址复制反馈、刷新/退出登录、加载/错误/空态、Astryx `Table` 在线优先排序、`StatusDot` + 文本状态、内联改名（Enter/Esc/trim/错误）、受控 `AlertDialog` 删除确认（loading/失败描述/取消回焦）、`Toast` 反馈。 |
| `src/SiteFooter.tsx` | 极简页脚：仅 `forked by 知乎@李国宝` 署名链接（保留原知乎链接与 `rel="noopener noreferrer"`）。 |
| `src/clipboard.ts` | `navigator.clipboard.writeText` + 选区回退，避免未处理的 Promise rejection。 |
| `src/api.ts` | 同源 `/api/v1` 请求封装与中文错误映射，契约未改。 |
| `src/selfhost.css` | 唯一自定义样式表：Astryx Neutral token 白蓝 `light-dark()` 覆盖、入口/设备布局、响应式、字段 13px 下限、`[hidden]` 强制规则、`prefers-reduced-motion`、固定尺寸卡片与页脚行为。 |
| `public/brand-whale.webp`、`public/icon.png`、`public/landing-atmosphere.webp` | 保留的静态资源（`server.ts` 白名单仍显式服务），不得删除。 |

## 依赖与构建

- `apps/server/package.json#devDependencies`：`react`/`react-dom` `19.2.3`、`@types/react`/`@types/react-dom` `~19.2.2`、`@astryxdesign/core`/`@astryxdesign/theme-neutral` `0.7.28`（精确成对）、`@stylexjs/stylex` `^0.19.0`、`lucide-react` `^1.66.0`；已移除 `antd`、`@ant-design/icons`。
- `web/vite.config.ts`：`@vitejs/plugin-react`，`root=web/`，输出 `../dist/public`（`emptyOutDir: true`）；`resolve.dedupe: ['react','react-dom']` + 精确 `resolve.alias` 固定唯一 React 19.2.3（`apps/server/node_modules/react` 与根 `node_modules/react-dom`），避免 hoisted 根 React 18 或双实例。
- `web/tsconfig.json`：React 类型 paths 指向根 `node_modules/@types/react(-dom)`。
- 未导入 `@astryxdesign/theme-neutral/fonts.css`；未运行 `@astryxdesign/cli init`；未改动 `apps/server/src/server.ts` 的 CSP、MIME 与静态白名单。
- 修改前端后需重新执行 `pnpm --filter @ds-harness-remote/server build` 并**重启本地预览服务**（`readAssets` 在启动时读入 `dist/public`）。

## 行为约定（保持兼容）

- 路由：`/` 与匿名 `/app/login` 展示入口页；已登录访问 `/`、`/app/login` 或未匹配路径重定向到 `/app/remote`；匿名访问 `/app/remote` 或未匹配路径回到 `/app/login`；退出登录/401 回 `/app/login`。
- 接口：`/auth/me`、`/auth/login`、`/auth/logout`、`/account/devices`、`/devices/:id/name`、`DELETE /account/devices/:id` 调用方式与 `api.ts` 映射不变。
- 主题：`localStorage` 键 `dsh.remote.theme`（`light`/`dark`）与系统偏好、跨标签同步保持兼容。
- 安装命令仍显示 `ds-harness-remote@0.6.3`（与根包 `0.6.12` 的差异为既有内容决定，未擅自改版本）。
- 若需要在 `web/public/` 根目录新增静态资源（非 `/assets/`），必须同步更新 `apps/server/src/server.ts` 的静态白名单与 MIME 映射。
