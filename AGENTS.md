# P-Spider 项目维护说明

> 在 `dev/2.0-r8` 上先读 [R8-HANDOFF.md](R8-HANDOFF.md)。本分支用隔离的测试档案，默认只做静态检查和无界面测试。需要本地绿色包时用 `scripts/build-r8.ps1`。以下稳定版的安装、版本号和发布步骤不适用于本轮。

> 本项目 fork 自 `MiningCattiva/x-spider`（GPL-3.0），改名 P-Spider，并新增了订阅、统计、时间流等自定义功能。

## 常用命令

```bash
pnpm install           # 安装前端依赖
pnpm dev               # 启动 vite（浏览器预览，依赖 Tauri 的功能不可用）
pnpm typeCheck         # TypeScript 类型检查（改动后必跑）
pnpm build             # 前端构建（tsc + vite build）
pnpm tauri dev         # 桌面开发模式（需要 Rust + MSVC）
pnpm tauri build       # 打包（生成 exe + NSIS 安装包）
pnpm lint              # prettier + eslint
```

## 改动后必做的验证

1. `pnpm typeCheck` — 无类型错误
2. `npx eslint ./src` — 无 lint 错误
3. `pnpm build` — 前端构建通过
4. 需要打包时 `pnpm tauri build`，产物在 `src-tauri/target/release/`

## ⚠️ 打包节奏（重要约定）

- **除非用户明确要求打包，否则不主动打包**。只改代码 + 跑 typeCheck/eslint 验证即可。
- 用户会一次性提完所有要改的功能，攒够再打包。**不要每改一处就打一次包**。
- 用户没提"打包"时，所有改动停留在代码层面，等用户说打包才执行 `pnpm tauri build`。
- **打包后同步绿色版**：把产物复制到项目根目录下的 `p-spider-packed/`——
  `src-tauri/target/release/P-Spider.exe`（绿色版主程序，必须与同目录 `aria2c.exe` 同放）
  和 `src-tauri/target/release/bundle/nsis/P-Spider_<版本>_x64-setup.exe`（安装包）。

## 打包与环境注意

- **Rust 工具链**：`cargo`/`rustc` 1.98+，MSVC 构建工具
- **cargo 代理**：`~/.cargo/config.toml` 配置了 `http.proxy = 127.0.0.1:7897`，直连 crates.io 很慢
- **reqwest 依赖**：原版依赖作者 fork 的 GitHub reqwest（仓库已删除），已改用 crates.io 官方版 + `winreg` 读系统代理
- **侧车 aria2c**：`Command.sidecar('binaries/aria2c')` 运行时在 **exe 同目录**找 `aria2c.exe`（绿色版 exe + aria2c.exe 必须同目录）
- **打包图标**：用 `pnpm tauri icon <源图>` 重新生成全套，改图标后必须重新打包才生效

## 关键约定

- **禁止在 `src/platforms/*` 里 import `utils/library` 桶**（或 `utils/library/trace`）：会形成 `stores/download-history → stores/download → platforms → utils/library → trace → download-history` 环形依赖，启动时 `download-history` 里 `onTaskCompleted.listen` 撞 TDZ → **整个界面白屏**。需要 `mapLimit` 之类工具就在文件内本地实现。

- **浏览器预览判断**：`useBootstrap.ts` 用 `'__TAURI__' in window || '__TAURI_INTERNALS__' in window` 判断是否 Tauri 环境。Tauri v1 注入 `window.__TAURI__`，v2 注入 `__TAURI_INTERNALS__`。不要只用其中一个，否则桌面版会被误判为浏览器而跳过 aria2 启动（曾因此踩坑）
- **aria2 端口**：P-Spider 用 **6802**（原版 x-spider 用 6801），避免与 x-spider 同时运行冲突
- **数据存储**：`%APPDATA%\p-spider\` 下，`settings.json`（含 pixiv refresh_token/用户缓存）、`app-state.json`（含 cookie）、`subscriptions.json`（订阅+统计）、`downloads.jsonl`（下载历史，本地库溯源用）、`timeline-feed.jsonl`（时间流 v2 的订阅 feed 缓存）、`launcher.json`（启动器条目/标签树/开关）、`launcher-icons/`（启动器图标缓存）、`pet.json`（宠物彩蛋「香蕉君」存档）
- **GPL-3.0**：保留原 LICENSE，分发需附源码

- **宠物彩蛋解耦**：`src/pet/` 是自包含模块，core（`engine.ts`）为纯函数、零外部依赖；与业务唯一耦合点是 `pet/activity-bridge.ts`（main.tsx 副作用 import）。改宠物功能不要反向侵入业务 store；新增物品只加 `pet/items.ts` 数据。
- **发布不要提彩蛋**：宠物「香蕉君」是隐藏彩蛋，写 GitHub Release / 更新日志时**不要提及**。测试用全皮肤存档见根目录 `pet-all-skins.json`（覆盖到 `%APPDATA%\p-spider\pet.json` 即可）。

## 临时/实验代码清理

- 曾加过浏览器预览假数据注入（已移除）
- 动态页（HomeTimeline 刷推）曾调研后放弃——HomeTimeline 的 GraphQL hash 硬编码在 X 混淆 JS 里且频繁变化，第三方库维护的 hash 也易失效，不稳定，故不做
