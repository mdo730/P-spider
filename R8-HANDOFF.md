# P-Spider 2.0 导航测试版 r8

> **本工作树为覆盖升级验证版**。当前配置沿用经典版的安装标识 `p-spider`、`%APPDATA%\p-spider` 和单实例端口 6803。下文的隔离档案和 21738 仅适用于原始 r8 隔离版。不要用本工作树的客户端与经典版同时操作同一档案。未打包时，已安装的客户端不会包含本轮更改。

## 覆盖升级回归

- 前端启动依次恢复设置、登录状态和订阅，在下载引擎启动、事件绑定完成后再调度。既有订阅保留检查进度。旧下载历史直接沿用已有索引，缺少索引时从 `downloads.jsonl` 建库。
- `node hpoi-qa/build-queue.cjs` 后运行 `node hpoi-qa/check-queue.cjs --upgrade`。测试使用合成旧档案和站点响应，覆盖首次加载、Pawchive 筛选、铃铛、忽略与恢复提醒、并发检查、限流、X 乱序和缓存补查。测试入口只写入 `hpoi-qa/frontend-queue`。
- `node hpoi-qa/check-queue.cjs` 检查队列操作和未知大小进度。`node hpoi-qa/check-queue.cjs --aria` 用自带的 aria2 从本机回环地址下载 12 MiB 临时文件，检查三个进度点、暂停、恢复、重启后的分段请求、文件一致性和完成事件。上述测试可设 `$env:PSPIDER_TEST_BROWSER='msedge'` 使用 Edge。
- `cargo test --offline --locked --manifest-path src-tauri/Cargo.toml classic_history_is_available` 在临时目录验证旧格式下载历史首次建库和再次打开。无需读取真实档案。
- 正式发布前仍需用未导入过的旧版数据副本，在隔离 Windows 用户环境实际覆盖安装，确认首次启动的订阅、设置和下载历史。真实代理节点变化下的头像加载和首次侧栏空白仍需现场复核。

## 原始隔离版说明

从 `release/v1.9.3` 分出的开发分支为 `dev/2.0-r8`，内部版本号为 2.0.0。本轮只同步源码，不发 Release。仓库不包含用户档案或本次绿色包。请在本分支继续开发，保留稳定版分支。

## 已完成

- 导航、站点切换、帮助引导和迁移流程已整合。日常操作见[使用指南](docs/navigation-guide.md)。
- 设置页按 Ctrl + F 搜索 58 个入口，按 Enter 定位。索引在 `src/content/settings-search.ts`，不读取用户设置值。
- 底部下载队列按批次筛选，切换状态时保留选择。重试只处理所选范围内的失败项。暂停只影响已经入队且可暂停的任务，停止后续追加需取消创建。MEGA 不支持暂停。
- X 官方登录仅做了可行性评估，当前仍使用原有登录方式。

## Windows x64 本地构建

使用 Node.js 22.18+、pnpm 9、Rust MSVC、Visual Studio C++ 构建工具和 Windows SDK。运行桌面版需要 WebView2。首次构建需要联网下载依赖。在仓库根目录用 PowerShell 执行以下命令。

```powershell
pnpm install --frozen-lockfile
.\scripts\build-r8.ps1
```

脚本执行类型检查、设置搜索与帮助检查，构建前端，再用 Cargo 编译绿色版，输出到 `p-spider-packed` 下带时间戳的目录和 ZIP。不会启动客户端、创建安装包或发布。只验证前端可加 `-FrontendOnly`。修改应用内指南后运行 `node export-user-guide.cjs` 同步文档。

可选的界面回归需要本机 Chrome 和能被 Node 解析的 Playwright。前端构建通过后依次运行以下命令。模拟队列仅写入 `hpoi-qa/frontend-queue`，打包只使用 `dist`。

```powershell
node hpoi-qa/check-settings-ui.cjs
node hpoi-qa/build-queue.cjs
node hpoi-qa/check-queue.cjs
```

## 下次接手

先检查分支和工作区状态。前端与模拟队列已验证，尚未用交付的 r8 EXE 做真实桌面验收。启动客户端或操作真实档案前先征得同意。r6 至 r8 共用 `%APPDATA%\p-spider-navigation-test` 和端口 21738，测试前先退出其他测试版，避免覆盖已有数据。Git 同步不会带走订阅、登录状态或媒体文件。

优先在隔离环境验证 WebView2 和真实 aria2 的暂停、恢复、站点冷却、失败重试范围及重启恢复。随后验证长时间运行、低配表现、与经典版共存、迁移及回退。批量导入作者仍待确定。
