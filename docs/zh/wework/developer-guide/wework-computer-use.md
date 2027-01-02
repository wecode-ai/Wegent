---
sidebar_position: 39
---

# 电脑操控

Wework 的电脑操控能力让本地 Codex 会话在用户授权后操作桌面应用。它使用
`@trycua/cua-driver` 0.88.0 访问系统辅助功能和屏幕内容，但会话、权限状态、操作确认、
中止以及 MCP 暴露仍由 Wework 管理。

电脑操控只用于 Wework 内置浏览器之外的桌面应用。网页任务继续使用
`wework_browser`，不要使用电脑操控模拟浏览器点击。

## 模型调用流程

用 `list_windows` 确认应用的 PID 和窗口 ID。读取控件树后，使用当前控件令牌和
`run_steps` 批量执行已知操作，`observe: {}` 获取一次差量。新显示的控件需要重新读取。
`verify_state` 仅检查一个指定窗口是否存在。需要动态查找控件或分支时，使用
`run_script`，例如 `await cua.getApp({pid, windowId})`。这两个工具由宿主子进程提供。
每次脚本使用独立的 QuickJS WASM 上下文，只能顺序调用允许的桌面方法，输入仍经过后台策略。
`get_window_state` 可按需返回截图，模型应同时处理结构化数据与图像。

默认仅在后台操作。直接操作和脚本共用输入检查，批次在派发前检查子步骤。
显式使用 `delivery_mode: "background"`，禁止自动转前台、全桌面输入及 Windows 前台菜单。
用户可在动作间更改模式。应用自己的弹窗仍可能影响焦点。

画中画通过独立的沙箱窗口显示。仅对能确定 PID 和窗口 ID 的目标请求
`display_only` 画面，不读取辅助功能树，不更新模型操作截图。最多一个请求在途，
长边不超过 512 像素，完成后至少间隔 500 毫秒。拒绝合成画面、目标不匹配或无效帧。
窗口收起、停用或接管时清图。动作完成后停止轮询，仅允许当前目标已排队的首帧或在途帧完成。
等待下一步超过 5 秒时自动关闭。
接管会暂停整个本机桥接的工具调用。必须等待原生动作结束并由用户手动恢复，不重放动作。

跨调用任务可在 `run_script` 中设置 `state_mode: "reuse"`，通过脚本内的
`state` 对象复用应用标识和中间值，或用 `state_mode: "reset"` 从空对象开始。
状态为最多 4 KiB 的 JSON，只保留在当前会话的 MCP 连接内存中，脚本成功时更新，
关闭连接或更换驱动实例后清空。下次用保存的应用标识重新绑定，并重新读取界面
获取当前的辅助功能目标。

## 架构

调用链如下：

```text
Codex
  -> wework_computer MCP
  -> 打包内的 wegent-executor
  -> 带 Bearer Token 的 loopback HTTP bridge
  -> Electron ComputerUseService
  -> Electron 的 Node 子进程（Node IPC）
  -> @trycua/cua-driver
  -> 平台辅助功能与屏幕捕获接口
```

Electron 主进程拥有 CUA Driver 的生命周期。启用电脑操控且系统权限满足后，
`ComputerUseService` 在独立的 Electron Node 子进程中创建 Driver，主进程监听
随机的 `127.0.0.1` 端口，并把主进程 PID、地址、
随机 token 和启动时间原子写入当前 Executor Home 的
`runtime/computer-use-bridge.json`。关闭功能或退出应用时必须中止当前动作、关闭
bridge、停止 Driver 并删除该文件。

子进程显式通过 `CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })`
创建本地运行时，避免新版 SDK 自动连接或启动用户独立安装的 CuaDriver.app，
确保原生调用、权限归属和生命周期始终由 Wework 管理。

原生工具不得在 Electron 主进程内执行：macOS 对同进程的辅助功能调用可能直接
进入 AppKit，而 CUA 的后台线程不能操作 AppKit 窗口。独立子进程让窗口调用跨进程
交由宿主主线程处理，并隔离原生崩溃。子进程以 `ELECTRON_RUN_AS_NODE=1` 启动。
macOS 使用宿主的可执行文件，使 Cua 检查用户实际授权的应用包。其他平台使用内置 Helper。取消信号通过
Node IPC 传入对应的原生调用；宿主 IPC 断开时子进程立即退出。

桥接使用 Node 的 `child_process.fork` 和带错误回调的 `send`。Electron 43.0.0 的
`utilityProcess.postMessage` 在子进程退出时存在主进程原生崩溃问题，不能用它承载
这条崩溃隔离链路，见 [Electron #53293](https://releases.electronjs.org/pr/53293)。

Driver 异常退出后，主进程清理 bridge、显示错误，并保留启用偏好；状态查询不会
自动重启 Driver 或重放结果未知的动作。用户关闭再开启电脑操控后创建新进程。

Executor 启动 Codex 会话时读取这份 runtime record。文件不存在、内容无效或功能
尚未就绪时，不注入 `wework_computer`。文件有效时，Executor 提供按任务隔离会话状态的
进程内 HTTP MCP 服务，并只通过带 token 的本机
HTTP 请求调用 Electron。写操作使用 `default_tools_approval_mode = "writes"`，
读取屏幕或工具目录不触发写入确认。读取应用内容仍受应用授权约束。

每次只能执行一个桌面动作。用户点击停止或按 Esc 时，Electron 通过
`AbortSignal` 请求取消当前 Driver 调用；不得仅隐藏状态浮层而让底层动作继续。

MCP 在等待工具结果时仍读取输入，处理 `notifications/cancelled` 和 ping。取消或
stdio EOF 会丢弃对应 HTTP 请求；Electron 在响应连接异常关闭时请求取消 SDK 调用。
工具执行和目录查询都使用 90 秒宿主截止时间，低于 HTTP 客户端的 120 秒截止时间。
已派发的工具调用取消时返回原始原因及 `action outcome is unknown`，不得视为动作
未执行；派发前取消及目录查询保留原始取消原因。迟到的结果不得覆盖取消错误。

子进程从 SDK 自身目录的 `readOnlyHint` 获取只读标记，不维护手写工具分类。
只读调用与目录查询直接取消 SDK Future。写操作不提前丢弃 Future，避免
取消 Future 后后台原生输入继续运行并跳过鼠标释放等收尾；动作占用因此保持到原生调用真实
完成或驱动进程退出。关闭驱动也要等到进程实际退出，才能创建下一代驱动。
目录查询与工具调用共用取消协议；子进程在取消后 5 秒内仍未应答时，宿主强制结束
该进程并报告动作结果未知。此时沿用异常退出的恢复流程，由用户关闭再开启电脑操控，
不得自动重放动作。重新启用只重建运行时；强制结束进程不证明系统中的鼠标按键或
修饰键状态已释放。

主进程日志中的 `[computer-use]` 记录操作编号、宿主及原生子进程 PID、工具名、开始、
完成、取消、失败阶段与耗时，不记录参数、截图、会话内容或 token。排查卡住时先
核对阶段，再对该操作的 `nativePid` 采样；聚合调用的显示名称不能证明实际阻塞在
`start_session`。
取消 Rust Future 不能强制停止已开始的 `spawn_blocking` 原生工作。因此 SDK 取消成功本身不是原生线程退出的证据。

复查进程卡顿时，在隔离测试实例的启动环境设置 `WEWORK_PROCESS_TRACE=1`。Electron
记录 Executor schema 查询的请求、进程启动、首个 stdout/stderr 数据、退出和管道关闭，
以探针编号关联同一次查询。Codex 的进程启动及输出收集 trace 写入 Executor 日志，
可以用调用和进程编号与 transcript 对时。探针仅记录时间和进程元数据。

桌面工具同时返回相同的文本 JSON 和结构化内容时，Executor 只保留结构化副本。

## 权限与设置

### Mac 与 Windows 的应用授权

首次访问应用时，主进程在 WeWork 主窗口顶部居中显示授权卡片。用户可选「取消」「本次允许」「允许发起请求的对话」或「始终允许」。「本次允许」只覆盖当前工具调用对该应用的访问。列出应用或窗口无需逐个授权。脚本每步和批次中的各个目标都要检查，获取预览前也要完成授权。脚本中途被拒时，先前步骤可能已经生效。

驱动子进程解析 PID 和窗口 ID。主进程从系统查询可执行文件与进程启动标识，并在用户确认后重新核对。无法确定目标窗口时拒绝操作。持续录制可能在本次调用结束后继续采集其他应用，因此不提供录制工具。

`launch_app` 必须核实目标可执行文件与已授权的安装副本一致，才能复用授权。macOS 支持按名称、Bundle ID 或完整应用包路径启动，也可传普通 HTTP(S) 网址。Windows 仅支持按完整 `.exe` 路径直接启动。派发前重新检查身份，验证失败则停止启动。不能绑定到单个应用的启动、额外启动参数、其他协议或文件、整个桌面和剪贴板访问只能单次授权。

「允许发起请求的对话」仅在该对话的电脑操控连接中有效。执行器为每个 MCP 会话生成独立标识，脚本和直接调用共享同一标识。重连、关闭电脑操控或撤销应用授权后需要重新确认。对话授权不写入长期授权列表。

在 Mac 上，同一窗口连续点击可识别的普通按钮时，驱动会核对按钮身份并在每步更新控件信息。坐标需要能从最近的完整窗口截图唯一定位到按钮。目标发生变化时停止执行，已完成的步骤不会回滚。

普通点击和输入沿用 Codex 任务的 AI 审核或人工确认设置。即使应用已获授权，识别到发送、删除或付款动作，或无法判断操作后果时，仍需用户单次确认。仅凭界面信息无法识别所有业务后果。

「始终允许」按当前 Executor Home 保存应用名称、可执行文件路径及由路径和文件元数据生成的标识。授权提示和列表显示位置与标识前八位，便于区分同名应用。后续本地任务可复用该授权。移动或更新应用导致标识变化时需重新授权。关闭电脑操控会停止桥接，长期授权保留。在「设置 → 集成 → 电脑操控 → 已允许的应用」点「撤销」会停止当前操作，下次访问重新询问。已执行的操作不会回滚。

### macOS

电脑操控需要 macOS 13 或更高版本。通过 Electron 的 `process.getSystemVersion()` 读取系统产品版本。更低版本或无法识别的版本只停用电脑操控。引导分别使用「辅助功能」（13 至 26）、「设备控制和数据访问」（27.0 至 27.2）和「系统与App保护覆盖」（27.3 及以上）。后者支持选取可控制的 App。当前 WeWork 还需获得屏幕录制权限。

缺少权限时，在「电脑操控」顶部点「设置权限」。弹窗显示本次需要授权的应用名和两项权限的实际状态。点一项的「允许」只打开对应的系统设置和贴边引导。应用已列出时，直接打开开关或调整可控制的 App。未列出时，点「＋」并按系统提示验证身份。出现文件选择器后，把第 3 步的应用拖进文件列表，再点「添加」。点步骤可切换高亮，点左上角返回 WeWork。拖动或切换步骤均不会改变授权状态。

「申请系统权限」由前台主窗口发起。主进程调用 Cua 的 `requestMacOSPermissions()`，
状态刷新只查询授权，无法判断系统设置中是否有同名条目。
仍缺权限时，主进程打开首个待授权页面，显示不激活的贴边引导。系统设置在前台时，引导按窗口边界定位，无需读取屏幕内容。检测到授权后继续下一项，全部通过后关闭。单独打开权限页只引导该项，已有权限时可点「完成」收起。

「在 Finder 中显示」、拖动应用行和「复制路径」都只使用主进程从当前可执行文件解析出的应用包路径。仅当用户点「复制路径」时，才用该路径覆盖剪贴板内容。发起拖拽无法证明系统列表接受了应用。需新增时引导用户点「＋」，在 macOS 27.3 及以上的「系统与App保护覆盖」中优先从「最近请求」选择，未列出时点「选取App…」。用户在 macOS 中确认授权。

正式包请求权限的主体是签名后的 `WeWork.app`。源码开发模式下主体可能显示为
`Electron`。「打开系统设置」直接打开对应权限页。设置页会自动重新检查权限，若系统
提示重启，请重启对应应用。

macOS 还可能单独询问直接捕获许可。后台操作禁止触发该提示。用户在设置中点击
「验证画中画」后，临时子进程只验证一次当前有焦点的 WeWork 主窗口并退出。
它不接受 MCP 调用。常规驱动再对同一窗口进行无弹窗检查，只有两次都成功才显示
后台画面已获取。仅首次成功时单独提示后台取图不可用。测试画面不写入磁盘或发送给模型。

### Windows

Windows 和 Linux 不显示 macOS 系统授权引导。Windows 启用画中画后，在空闲时点「Windows 能力检测 → 开始检测」。检查当前驱动的 `click`、`type_text`、`press_key` 是否均在 `delivery_mode` 枚举中声明 `background`，并只捕获当前有焦点的 WeWork 主窗口。检测不发送输入，画面不保存或发送给模型。驱动声明无法证明特定窗口能接收后台输入，管理员或受保护窗口可能拒绝操作。

关闭「仅在后台操作」时需明确确认「允许前台操作」。选择「取消」保留后台模式。前台操作可能切换窗口、移动鼠标或使用键盘。重新启用电脑操控或重启 WeWork 后恢复后台模式。

### 启用与恢复

总开关保存在 Wework 桌面偏好中。Electron 配置 Desktop Runtime 时创建
`ComputerUseService` 实例。当前首屏的数据与可操作条件就绪后，Renderer 通过
`renderer.startupReady` 发起窗口交接。启动页完成 100% 呈现与淡出关闭、主窗口获得
焦点后，Electron 调度一次后台偏好恢复，由它读取启用偏好并初始化 Driver。CUA
原生模块加载和 macOS 权限检查在这条后台流程中执行。

后台恢复开始前会重新读取最新偏好；功能已关闭或应用正在退出时不启动 Driver。权限
尚未满足时保持启用意图但不创建 bridge，设置页持续显示缺少的权限。权限满足后状态
查询会再次尝试启动。

## 发布集成

CUA 不是独立 sidecar，也不从用户环境或网络动态安装。Electron 包固定依赖
`@trycua/cua-driver`，pnpm 根据构建平台选择对应的原生包，例如
`@trycua/cua-driver-darwin-arm64`。六个平台原生包必须同时声明为 Electron 包的
直接 `optionalDependencies`，并与 Driver 保持相同版本；不能只依赖 Driver 的间接
可选依赖，否则 electron-builder 的依赖收集可能遗漏原生库。本地打包生成的暂存
`package.json` 也必须保留这些声明。

JavaScript 文件进入 `app.asar`，原生 `.node`、`.dylib`、`.so` 和 `.dll` 文件通过
Electron 打包配置解包到 `app.asar.unpacked`。原生动态加载不能直接读取 ASAR
虚拟路径，因此 `wework/electron/patches/` 中的 pnpm 依赖补丁会把 CUA 计算出的
`app.asar` 路径改写为对应的 `app.asar.unpacked` 路径。升级 CUA 版本时必须同步
更新补丁声明、锁文件和打包验证。

CUA 属于 Electron 宿主的原生依赖，不能通过独立组件清单热更新。CUA 版本、原生
库或桥接协议变化必须发布完整 Electron 安装包，并经过各平台签名流程。安装包还会
把 CUA 的 MIT License 放入 `Resources/licenses`。

macOS ARM64 产物应至少包含：

```text
WeWork.app/Contents/Resources/
├── app.asar
├── app.asar.unpacked/node_modules/@trycua/cua-driver-darwin-arm64/
│   ├── cua_driver_node_runtime.node
│   └── libcua_driver_sdk.dylib
└── licenses/cua-driver-LICENSE.md
```

## 安全边界

- bridge 只监听 loopback 地址，并要求随机 Bearer Token。
- runtime record 和父目录只允许当前用户访问；token 不得写入日志或遥测。
- Wework 持有启用状态、写操作确认和中止语义，不能把 Driver 的默认模式当作产品
  授权模型。
- 截图、辅助功能树和输入内容默认不落盘；测试证据不得包含凭据或用户隐私。
- 不支持用 npm、Shell 或外部 daemon 绕过 Wework 的权限和确认链路。

## 验证

针对性验证至少包括：

```bash
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test \
  src/host/computer-use-app-access.test.ts \
  src/host/computer-use-targets.test.ts \
  src/host/computer-use-guide.test.ts \
  src/host/computer-use-windows.test.ts \
  src/host/computer-use-startup.test.ts \
  src/host/computer-use-service.test.ts
pnpm --filter wework test \
  dsh/ui-core-settings/src/ComputerUseSettingsPage.test.tsx \
  dsh/ui-core-settings/src/ComputerUseWindows.test.tsx \
  src/features/computer-use/ComputerUseActivityIndicator.test.tsx \
  scripts/desktop-resource-migration.test.mjs
cargo test --manifest-path executor/Cargo.toml computer_use --lib
bash .github/scripts/test-classify-ci-changes.sh
```

发布资源或原生加载路径变化还必须构建真实安装包，并通过桌面 E2E 的
`computer-use` checkpoint。验证应确认原生库位于 `app.asar.unpacked`、许可证已
包含、设置可以持久化，以及权限满足时 Driver 能发布工具目录。系统权限缺失是可见
的产品状态，不能让 E2E 静默跳过。
