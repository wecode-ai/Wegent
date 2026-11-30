---
sidebar_position: 27
---

# Wework Windows 开发与构建

Wework Windows 桌面版使用 Electron，并与 macOS、Linux 共用同一套 renderer、
Electron 主进程和 Executor sidecar 协议。

## 环境准备

安装 Node.js、pnpm、Git、Visual Studio C++ 生成工具，以及构建 Executor 所需的
Rust MSVC 工具链。然后安装依赖：

```powershell
pnpm install --frozen-lockfile
pnpm --dir wework/electron install --frozen-lockfile
```

## 开发

```powershell
pnpm --filter wework dev:windows
```

该命令由 `wework/scripts/dev-windows-app.ps1` 驱动（对应 macOS 的
`dev-mac-app.sh`）：自动准备 Electron 资源（图标、内置插件）、Codex/DWS
二进制、Node 运行时与 Harness 运行时（含核心 DSH），编译 Executor，然后启动
`wework/electron` 主进程加载 Wework renderer。Electron 通过子进程 stdin/stdout
与 Executor sidecar 交换 JSONL，不依赖 Unix Domain Socket 或固定 TCP 端口。

开发模式下，脚本会先构建 renderer 产物（`wework/dsh/app-wework/web`）并启动
Vite watch 构建，再通过 `WEWORK_APP_WEB_ROOT`/`WEWORK_APP_HOT_RELOAD` 让
运行的桌面应用直接服务最新构建并在产物变化时自动刷新（与 `dev-mac-app.sh`
一致）。因此切换分支或修改 renderer 源码后，无需手动同步打包插件产物即可
生效。

脚本同样对齐 macOS 的开发实例模型：按 worktree 推导稳定身份和标题，为
Electron 提供隔离的应用标识与用户数据目录，并为源码 Core DSH 插件生成组件
资源。重命名可执行文件 bundle 是 macOS 特有实现；Windows 开发标题由
Electron 进程身份承载。

不可变的 Runtime 归档和 Executor 构建缓存默认放在
`%LOCALAPPDATA%\wegent\`（可用 `WEWORK_DEV_CACHE_ROOT`、
`WEGENT_CARGO_TARGET_ROOT` 覆盖）。当系统盘空间不足且尚无可用缓存时，Cargo
target 会按 `D:` 到 `H:` 的顺序回退。可变且按 worktree 隔离的 materialized
runtime 仍保留在当前检出的 `wework/node_modules/.cache`，避免不同 worktree
共享活跃文件。首次准备较慢，之后为增量。可用
`-- --executor-isolation` 使用临时 Executor Home，或用 `WEWORK_DRY_RUN=1`
只打印启动配置。若下载卡住，先设置 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量。

## 构建

```powershell
pnpm --dir wework/electron build:release
```

NSIS 安装器写入
`wework/electron/release-installer/WeWork_<version>_windows_x64-setup.exe`。图标、
插件、运行时描述和 sidecar 统一来自 `wework/resources/`，由
`wework/electron/scripts/prepare-package-assets.mjs` 复制到应用资源目录。

安装器使用 Electron Builder 的标准 NSIS 安装流程，不再处理旧 updater 的 `/P`
参数或旧安装注册表迁移。

### 自包含的原生二进制

Windows 启动器和 Executor 使用静态 C 运行库
（`-C target-feature=+crt-static`）。因此干净 Windows 环境不需要安装
Visual C++ 运行库、Node.js，也不需要随应用放置 `vcruntime140.dll` 或
`msvcp140.dll`。构建过程不从构建机复制运行库 DLL，不产生这些文件的再分发
许可和安全维护义务。

打包会读取资源目录中每个 `.exe` 的普通和延迟导入表；只要发现导入
`vcruntime*`、`msvcp*` 或 `concrt*` 就判定失败。该检查同样覆盖外部传入的
`WEWORK_EXECUTOR_PATH`，防止后续原生组件重新引入对机器级运行库的依赖。

静态链接运行库的安全修复通过更新 MSVC 工具链后重新构建这些组件获得，不需要
单独安装、维护或卸载可再发行包。

构建通过 `CARGO_ENCODED_RUSTFLAGS` 传递静态链接参数，既保留已有参数，也避免
`RUSTFLAGS` 覆盖目标配置。

干净 Windows 沙箱验收仍应覆盖：不安装全局 VC++ 运行库，首次安装并启动应用，
完成一次云端模型文字聊天，再验证组件升级和回滚。已安装运行库的托管构建机
不能替代该验收，但打包检查可以证明交付的 EXE 不再请求该运行库。

## 验证

```powershell
pnpm --filter wework typecheck
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test
node --test wework/scripts/windows-native-runtime.test.mjs
node --test wework/scripts/windows-installer-lifecycle.test.mjs
pnpm --dir wework/electron build:release
```

桌面 E2E 使用的原生测试应用可通过统一入口构建：

```powershell
$env:CI = "true"
pnpm --filter wework ai:verify:electron:build
```

该命令会准备 Electron、Codex、DWS 和 Executor sidecar，并在当前操作系统生成原生
应用；Windows 产物按架构写入 `wework/electron/release/WeWork-win32-<arch>/WeWork.exe`，
不能用其他架构、Linux 或 macOS 产物替代。

`.github/workflows/wework-e2e.yml` 在 `windows-latest` 构建 x64 应用，在
`windows-11-arm` 构建 arm64 应用，并让 Windows Desktop Core E2E 复用 Linux 的同一份
Core 分片矩阵。完整回归会运行全部 10 个 Core 分片；路径分类只选中部分 checkpoint 时，
Linux、Windows x64 和 Windows arm64 仍运行完全相同的已选分片。Windows 路径、盘符、
UNC 路径、命名管道和 `.exe` sidecar 行为必须由对应架构的 Windows job 验证，其他平台或
架构的通过结果不能替代它。

Windows CI 缓存 pnpm store，每次安装时重建依赖链接，不恢复 `node_modules`
目录链接。E2E 使用随构建产物打包的 Socket.IO 客户端。远程设备 HOME 查询会将
Git Bash 的路径转换为 Windows 原生路径；文件预览断言使用界面规范化的路径。
技能目录在 Windows 使用绝对目标的 junction，Unix 使用相对符号链接。
生成图片的工作区引用移除 Rust canonicalize 产生的 Windows 扩展路径前缀，
避免 renderer 将其误解析为 POSIX 路径。
Windows 工作区克隆会启用并保存 `core.longpaths=true`，确保 Git 模板文件及后续
操作支持长路径。Core DSH 和智能工作台插件安装使用各自 DSH Home 内的
`pnpm-store`，避免跨盘默认 store 指向管理员创建的只读 SQLite 缓存。

普通用户 CI 进程的 stdout/stderr 会实时转发，并独立保存到
`.ci-artifacts/windows-standard-user/`，避免其他运行时文件被锁定时丢失进程日志。
新桌面窗口的就绪握手通常使用 180 秒启动预算；Windows arm64 的打包冷启动 E2E 使用
600 秒的有界 deadline。缺少就绪事件会明确失败并保存诊断，而不是一直等到整个 CI job
被终止；这些 E2E 上限不代表产品启动性能目标。
抽屉 E2E 分别通过 Electron 的媒体偏好控制验证正常动画与减少动态效果，结束后恢复
系统偏好。固定环境面板场景会显式建立足够宽的窗口，避免误测窄窗口的浮动面板。

Windows x64 的正式安装器、代码签名和 Electron YAML 更新清单由
`.github/workflows/wework-app.yml` 在 `windows-latest` 上生成。Windows arm64 在
`windows-11-arm` 上生成独立安装器与组件更新目录；首个 arm64 发布没有旧客户端，因此不生成
Electron updater YAML 通道。

Windows arm64 发布门禁还会用 `/S` 将实际交付的 NSIS 包安装到 `RUNNER_TEMP`
下的隔离目录。它同时读取原生与 32 位注册表视图中的安装记录，校验产品名、版本、
安装目录和卸载器归属，再确认主程序、Executor、DWS、Codex 与 Codex code-mode
host 都是 ARM64 PE。随后通过真实的 `release-package-startup` 桌面场景启动已安装
应用，覆盖 Controller 握手以及包内原生 DSH 和 sidecar 资源。脚本无论启动结果
如何都会调用注册的卸载器，并要求安装记录与安装目录同时消失；结构化生命周期证据
和日志在失败时也会上传。

该门禁验证当前 Windows arm64 包的首次安装、启动和卸载。x64 到 arm64 的迁移、
NSIS 原地升级和回滚仍由各自的升级证据要求覆盖。

## 常见问题

- **Electron 找不到 Executor**：确认打包前成功执行 sidecar 准备步骤，并检查产物
  的 `resources/bin/`。
- **renderer 无法连接主进程**：检查 preload 是否已构建，并确认
  `wework/electron/dist/` 与 renderer 产物来自同一次构建。
- **路径或命令在 Windows 上失败**：使用 Node 路径 API 和参数数组，不要拼接
  POSIX shell 命令或硬编码 `/`。
