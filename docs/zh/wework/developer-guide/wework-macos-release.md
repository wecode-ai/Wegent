---
sidebar_position: 26
---

# Wework 桌面版发布

Wework 桌面应用使用 Electron。正式构建和发布由
`.github/workflows/wework-app.yml` 负责；该工作流同时生成 macOS、Windows 和
Linux 的 Electron 安装包。

macOS arm64 发布使用 Apple Silicon `macos-14` runner，x64 发布使用原生 Intel
`macos-15-intel` runner。安装依赖前，工作流校验宿主硬件、运行中的 Node.js
架构与目标架构一致，避免在 Rosetta 转译下运行发布工具。Intel 构建可能更慢；
不能仅为缩短编译时间恢复转译路径。资源准备日志记录各子进程的命令、PID 和
完成状态，失败时保留退出码或信号，以定位并行准备中的具体失败步骤。
Harness Runtime 的原生依赖按
运行中的 Node.js 架构准备，仅指定 Electron Builder 的目标架构不足以交叉构建
完整运行环境。架构不匹配时应修正 Node.js 架构并重新构建，不能复用错误架构的
产物或仅重跑发布步骤。

正式 macOS arm64 包验证失败时，工作流会清理体积较大的临时运行时目录，并上传
保留七天的桌面 E2E 诊断产物。必须先用这些日志定位根因，不能通过重跑或放宽
E2E 断言隐藏失败。

主页面加载期间，同一 Core DSH 来源的入口脚本、样式或主文档若被
`ERR_NETWORK_CHANGED` 中断，Electron 会重新加载该主页面一次，再确认加载
完成；连续中断则进入原有启动错误处理。`startup-network-change` 检查点通过
Chromium 协议错误接口中断一次真实脚本请求，验证恢复后工作台能够打开新任务输入界面。

## macOS 公证

公证钩子先验证现有 stapled ticket。需要上传时，每个归档只提交一次，取得 Apple
提交 ID 后通过 `notarytool wait` 查询同一提交；上传后的查询断网不能触发重复上传。
若提交命令的传输错误已包含官方提交 URL 或结构化提交 ID，继续观察该 ID；没有
有效 ID 的未知提交结果保持失败，不推断公证成功。

查询共用原有 30 分钟等待预算，每次传输恢复只使用剩余时间。
`WEWORK_NOTARY_UPLOAD_ATTEMPTS` 保留为幂等查询、staple 和 validate 的传输尝试上限
（默认 3，范围 1–5），不用于重复上传。只有 Apple 返回 `Accepted` 后才执行 staple
及最终验证；拒绝或预算耗尽仍阻止构建完成。日志只记录提交 ID，不记录认证参数。

## macOS 应用图标

macOS 包同时包含现有 `wework/resources/icons/icon.icns` 和
构建时生成的 `Assets.car`，通过 `CFBundleIconName=Wework` 注册资产目录
中的 App 图标。macOS 27 会给未注册的 ICNS 图标再加一层底板并缩小图案；注册资产
目录可避免重复处理。目录中的所有尺寸直接取自现有 ICNS，保留 macOS 15 的圆角、
留白和图案，不回退旧图标，也不使用 Icon Composer 重新生成旧系统的位图。

Electron Packager 本地包、Electron Builder 安装包和在线更新包必须都将资产目录
放在 `Contents/Resources/Assets.car`，并保留 `CFBundleIconFile` 指向的 ICNS。
macOS 打包需要完整 Xcode。Packager 在打包前、Builder 在 `beforePack` 阶段自动
从当前 ICNS 编译图标，安装包和在线更新包使用同一生成流程。编译失败会阻止打包。
产物写入已忽略的 `wework/electron/resources/macos/`，不提交生成的二进制文件。

```mermaid
flowchart LR
  ICNS[Existing ICNS artwork] --> Compiler[iconutil and actool]
  Compiler --> Catalog[Generated Assets.car]
  Catalog --> Packager[Local app bundle]
  Catalog --> Builder[Installer and online update]
```

修改 ICNS 后，可在安装完整 Xcode 的 Mac 上单独检查编译和产物：

```bash
node wework/electron/scripts/compile-macos-app-icon.mjs
pnpm --dir wework/electron test scripts/macos-app-icon.test.mjs
```

脚本从 ICNS 提取全部十个尺寸表示并编译标准 `.appiconset`，同时更新
同一生成目录下 `app-icon.json` 的源文件和产物 SHA-256。编译产物以原子替换方式
写入，避免并行安装包和在线更新构建读取不完整文件；回归测试实际编译目录并核对
十种尺寸和哈希。

## 版本与产物

发布版本同时写入 `wework/package.json` 和 `wework/electron/package.json`。正式
发布时，工作流会提交这两个版本文件，再从该提交构建所有平台，确保关于页、
Electron 应用包和发布标签使用同一版本。

Electron 发版构建命令：

```bash
pnpm --dir wework/electron build:release
```

产物位于 `wework/electron/release-installer/`，主要包括：

```text
WeWork_<version>_macos_<arch>.dmg
WeWork_<version>_macos_<arch>.zip
WeWork_<version>_windows_x64-setup.exe
WeWork_<version>_linux_x64.AppImage
```

## 自动升级

使用版本槽更新器的客户端将校验后的新版归档准备到独立目录，保留当前应用安装目录、
实际使用的组件缓存和运行时作为回滚基线。旧版不再复制应用包或重复执行准备命令；
这也支持由历史增量更新形成的“精简宿主与包外组件”安装形态。重启安装时先停止
所有写入，再将原插件配置目录保留到旧版槽位，随后切换到新版配置。新版的准备
与运行不会写入旧版的组件目录或插件配置。升级、主动回滚和失败恢复复用同一套
真实安装包 E2E，回归包额外检查原应用路径、组件目录和插件配置目录身份不变。
数据格式兼容的主动回滚直接切换到保留版本；不兼容时仍须确认后恢复更新前快照。

准备程序、停止写入后的校验和启动交接共用实际路径身份，允许 `/tmp` 与
`/private/tmp` 等指向同一位置的路径别名。版本、数据格式和可读格式仍须完全
匹配；相对路径、不存在的位置、其他宿主和逃出版本槽的链接不能取得激活所有权。

启动失败后的回滚记录绑定实际激活尝试和目标包哈希。检查更新仍返回可验证的升级
路径，但在原更新界面先询问是否再次更新；取消不会下载或清除失败记录，确认仅
授权当前显示的目标和失败记录。主动回滚显示不同提示；旧版只有版本号的隔离记录
显示为历史回滚，不推断启动失败。未启动过的激活取消不产生隔离记录，新版确认
健康后清除该版本的失败记录。用户确认不能绕过服务端撤销或缺失的已验证升级边。

清理旧版本前必须解析完整资源引用，包括跨槽位 profile、组件目录根路径、软链接
和 Windows junction。任何存活引用无法确定时，本轮清理不执行删除。已校验的
更新归档保存在独立缓存中，插件配置变化只需重新准备，复用前仍检查大小和 SHA-256。
下载、解压、校验、准备和安装失败通过结构化阶段传给界面。macOS 的旧安装位置
搜索排除只读卷上的应用，同时保留可写外置卷上的合法安装。

历史签名包的更新器可能先复制宿主并准备独立回滚配置。验证这些包时，仍检查真实
升级、回滚和数据续用，并核对副本的可执行文件与 `app.asar` 哈希、槽位物理归属和
独立配置目录；不能要求历史包实现新版的原目录保留协议。新协议继续检查原路径和
配置目录 inode 不变。

共享不可变运行时缓存必须将发布索引指向物理父目录下的内容，不能指向检查点或
版本槽的目录别名。回归验证在清理首个调用方后再次准备，确认复用同一份完整性已
校验的内容；每个目标仍校验自身交付归档，配置目录与可变清单保持隔离。

发布验证可在读取来源包的同时，用目标交付包自己的 Electron 和准备模块填充这份
程序缓存。两项准备均完成后才开始检查点，并等所有写入结束后再清理临时宿主和
私有清单；来源清单不会包含未来目标的角色。真实 UI 升级仍下载、解包并校验目标
交付字节，前置准备、清理和汇总都计入完整执行预算。
来源与目标的完整运行时描述相同时，来源仍先校验自己的归档，再复用目标已准备的
物理程序；来源清单只写入自身交付角色。清理目标私有清单不影响这些程序链接。
选中来源的检查点进程失败必须使该来源 job 失败，不能只记录失败后以零状态退出。

Electron 版本通过 `electron-updater` 检查 `wework-updater` Release 中的
`latest*.yml` 或 `beta*.yml`，下载完成后先关闭本地运行时，再安装并重启。
如果所选通道尚未发布 Electron 版本，对应 YAML 清单可以不存在；客户端将其视为
“暂无可用更新”，而不是网络错误。其他检查失败仍需原样报告。

macOS 与 Windows 的版本槽更新器按压缩块哈希复用已校验的本地归档，仅请求缺失的
连续字节范围。重建后按发布清单校验完整归档的大小和 SHA-256，解包后再校验宿主签名。
发布包将块索引作为独立附件交付，只在命中可复用缓存时获取索引。内置插件归档按文件
分隔压缩数据，宿主归档沿用这些边界，避免一个插件文件的改动影响相邻文件的复用。
首次没有可复用归档、旧归档没有分块索引，或下载服务器忽略范围请求时使用完整归档。
组件更新仍按内容哈希复用未变化的组件。历史 `electron-updater` 客户端继续使用
ZIP/NSIS，Linux 继续手工替换 AppImage。

## 初始包与组件更新

初始 Electron 安装包必须包含一套可离线启动的完整运行环境：

- Electron；其内置 Node 同时供 Electron 主进程、Core DSH、插件子进程和
  Codex skill 脚本使用；
- Core DSH；
- Wework 核心 DSH 插件；
- Wework 应用静态资源；
- 内置个人插件与 Skills；
- Executor；
- Codex；
- DWS。

`components.json` 记录应用版本、发布通道、每个组件的版本、资源路径和内容
SHA-256。Electron 应用本身仍通过 `electron-updater` 升级；其余七个组件使用
`components-<channel>-<platform>-<arch>.json` 随目标应用版本一起升级。

macOS 发布先按未签名内容、证书身份、架构、签名参数和构建工具版本定位不可变的
已签名组件。输入和签名策略不变时，安装包与在线组件复用完全相同的已签名字节；
任一输入变化时重新签名并校验。Electron Builder 跳过这些已处理的托管资源，避免
签名时间戳单独改变组件哈希。组件归档必须读取最终交付应用中的资源，并逐项核对
其内置清单的内容 SHA-256、应用版本和源码提交。不得读取可被 E2E 夹具构建覆盖的
`electron/resources` 暂存目录，也不得为提取组件重新签名交付应用。发布目录生成时
再次核对组件描述文件与目标源码提交，身份不一致立即阻止发布。

重新签名已有 Mach-O 文件时必须保留原签名中的 entitlement。Codex 及其
`codex-code-mode-host` 依赖 `allow-jit` 和 `allow-unsigned-executable-memory`
运行 V8；仅执行 `codesign --verify` 无法发现 entitlement 被移除。任何签名参数
变化都必须更新签名策略版本，使旧的已签名组件缓存失效。

Codex 组件的发布边界是完整的 `codex/` 运行时目录，不是单独的 `codex` 可执行
文件。组件必须包含 `WEGENT_CODEX_BINARY.json`、目标架构的 `codex` 与
`codex-code-mode-host`、`codex-path` 工具和 legal 资源。客户端从运行时描述中的
`binaryPath` 解析主程序，并在激活组件前校验同目录的 code-mode host；发布脚本不得
把 `components.json` 中的 Codex 路径指向主程序或只归档主程序。

组件压缩包以压缩包 SHA-256 命名并作为不可变资产保存。本项目源码构建的 Wework
核心插件及 UI、应用静态资源、内置插件和 Executor 压缩包存放在对应的版本
Release；外部 Core DSH、Codex 和 DWS 压缩包集中存放在 `wework-updater`，供
不同版本复用。版本 Release 不得附带 Core DSH、Codex 或 DWS 二进制。每次发布
对应的版本 Release 都携带完整安装包和当次组件清单，并且只向相应位置上传尚未
存在的哈希资产。

所有内置桌面组件与 Electron 共用应用发布版本。组件本身保留内容哈希和依赖产品
版本，用于完整性校验与跨版本复用；用户从插件市场安装的插件仍由插件系统独立管理。

Wework UI、核心插件、应用静态资源、内置个人插件和 Executor 共用同一个
`wework-<sourceSha12>` 运行时版本，其中 `sourceSha12` 是源码提交 SHA 的前 12
个十六进制字符；它们通过同一份组件清单原子切换。物理上仍使用独立的内容寻址
压缩包，因此只下载发生变化的文件；这个拆分只是传输优化，不代表 Executor 独立于
Wework 发布。Codex 和 DWS 保留各自的产品版本。

Wework 应用按变化频率进一步拆分：`weworkCorePlugins` 保存经常变化的应用代码和
UI，`weworkAppStatic` 保存稳定的 `web/vendor` 与 `web/wasm`。客户端在启动前将
同一版本的两个组件原子组合成完整插件目录。常规 Wework UI 修改只应改变
`weworkCorePlugins` 的内容，其压缩包必须小于 20 MiB；如果超过该上限，应重新检查组件
归属，不得把 Codex、Core DSH、DWS 等外部二进制塞入版本 Release。

发布工作流比较上次发布的源码提交。只要桌面代码或任一内置组件有变化，就提升
应用版本，创建唯一的 `wework-v<appVersion>` Release，并同时更新 Electron YAML
和组件清单。没有相关变化时跳过发布；已发布版本不能用于发布另一份代码。
组件变化也使用新的 stable 补丁版本或 beta 序号，不再生成同版本 Runtime Release。
稳定渠道的最新版本 Release 标记为 GitHub `latest`；完整安装包支持离线首次安装。

客户端统一通过用户选择的 stable/beta 渠道检查应用版本。在下载应用更新时，先
准备目标版本的组件，再下载宿主包，重启后一起激活；启动时不再独立检查或下载
同版本组件。组件清单与组件缓存只是传输和存储优化，不是第二条更新入口。

本项目源码构建的 Wework 核心插件及 UI、应用静态资源、内置插件和 Executor
组件包上传到对应的版本 Release。Core DSH、Codex、DWS 等外部或非本项目源码
构建的二进制依赖，以内容哈希命名并统一存放在 `wework-updater`，供不同版本复用。
滚动组件清单也发布到 `wework-updater`，但这里不再作为新人完整安装包的下载入口。
已有用户复用内容未变的组件，同时下载与新应用版本匹配的精简宿主更新包。

版本 Release 的组件附件上传前会校验已有同名附件的上传状态、大小和 SHA-256，
完全一致时直接复用，不覆盖不可变组件。如果 GitHub CLI 上传报错，脚本会重新
查询附件列表；只有远端附件已完整上传且与本地压缩包完全一致才继续发布。
缺失、不完整或摘要不符的附件仍会阻止发布，原始 CLI 错误会保留在日志中。

发布 Job 检出发布源码后，使用共享的 `setup-node-workspace` action 准备 Node.js、
pnpm 和工作区依赖，再运行发布脚本。Harness Runtime 归档收集使用 Wework 声明的
`tar` 包；构建 Job 中已安装的依赖不会自动传递到发布 Job。

Electron 宿主在线更新使用独立的 `WeWorkHostUpdate` 产物。滚动 Electron 清单只有
在当前已发布版本声明 `componentizedHostUpdate: 1` 后，才会指向不含上述七个托管
组件的精简宿主包；客户端会先暂存目标应用版本的完整组件集合，再安装宿主更新。
不具备该能力的旧客户端会先收到一次包含托管组件的迁移宿主包，避免升级后缺少
运行资源。组件清单和压缩包必须先于 Electron YAML 发布，防止客户端看到宿主更新
时对应组件尚不可下载。`WeWorkHostUpdate` ZIP 必须使用正常压缩，不能使用仅封装
原始字节的 `store` 模式；正式 Release E2E 会读取 ZIP 摘要并拒绝未压缩的宿主更新
产物。完整安装包始终包含所有组件，以支持离线首次安装。

客户端只接受与目标 Electron 应用版本、所选通道、平台和架构完全匹配的组件清单。
清单中的 `downloadUrl` 可以指向版本 Release、共享依赖 Release 或独立对象存储，
不要求与滚动清单同源或位于同一路径。下载内容的可信边界由完整性校验确定：客户端
先校验压缩包大小与 SHA-256，再解压并校验组件内容 SHA-256。组件先写入用户数据
目录的内容寻址存储并标记为 `pending`，下次启动时通过一个原子状态文件整体切换。
工作台和 Core DSH 完成启动后才确认新组件；如果启动失败或进程在确认前退出，下次
启动自动回滚到上一组组件。打包内资源始终保留为最终兜底。

当前更新器每次启动新的下载或重试失败下载时，先刷新所选渠道的已验证升级目录，
重新计算下一跳和完整升级路径，再在独立 slot 准备目标版本。刷新失败时保留错误，
不下载旧目标；渠道已无新版本时清除过期待更新状态，缺少已验证路径仍报告错误。
下载进度返回实际目标版本、升级路径及发布说明，界面据此确认
重启，安装请求也校验该版本，并锁定目标直到安装结束。包身份和源配置仍匹配的
已准备更新继续复用，不重复下载。
尚未下载的更新仍按原有检查周期刷新，避免旧通知长期阻止自动检查。

应用更新由主进程中的单个任务管理。同一版本和通道的自动下载、手动下载与重复检查
共享任务，检查操作不得清空正在进行的下载。缺失组件最多使用三个并发下载；全部
完成大小、压缩包哈希和解包内容校验后才写入 `pending`。更新进度依次覆盖组件、
宿主下载和安装就绪阶段；Squirrel.Mac 对已下载 ZIP 的本地安装交接不计入网络
下载量。

单个组件下载遇到明确的瞬时传输失败时，客户端最多尝试三次，并在失败后分别等待
一秒、两秒再重试。可重试范围仅包括连接中断、DNS/连接/请求超时、HTTP 408、429
和 5xx。HTTP 4xx（408、429 除外）、压缩包大小或 SHA-256 不匹配、解包内容
SHA-256 不匹配不得重试，必须保留为真实更新失败。失败尝试已传输的组件字节会在
重试前从当前进度扣除。`app-update.log` 的失败事件记录脱敏后的错误类型、错误码、
消息及首层 cause，URL 不写入日志。

Wework 不再打包或下载第二份 Node。启动时会在用户数据目录生成轻量 `node`
入口，将 `PATH`、`WEWORK_NODE_PATH`、`NODE` 和 `npm_node_execpath` 统一指向
Electron，并设置 `ELECTRON_RUN_AS_NODE=1`。因此 Core DSH 以及 Codex skill 中
显式执行的 `node script.ts` 或 `#!/usr/bin/env node` 都使用与当前 Electron
版本绑定的 Node。

该入口还会预加载标准流保护脚本。stdio MCP 或其他 Node 子进程的消费端关闭后，
向已断开的 `stderr` 写诊断信息不得触发 Electron 的主进程异常弹窗；协议
`stdout` 断开则表示调用方已经离开，子进程应正常退出。保护只处理 `EPIPE`，
其他标准流错误仍保持失败并暴露根因。自定义 Node 可执行文件使用原生 Node
错误处理，不加载这段 Electron 专用逻辑。

Electron 主进程也可能由终端、开发脚本或自动化 runner 通过管道启动，并在这些
父进程结束后继续驻留。主进程必须在加载其他 Electron 模块前为自身的 `stdout`
和 `stderr` 安装同样严格的 `EPIPE` 保护，避免后续 Node warning 或诊断日志因
接收端已经关闭而触发未捕获异常弹窗。这里不能退出主进程，也不能吞掉 `EPIPE`
以外的错误；桌面窗口和本地运行时的生命周期不属于日志消费者。

## Bundled sidecars 与资源

以下命令均在仓库根目录执行。仅在升级 Codex 时，先运行 `node wework/scripts/update-codex-lock.mjs` 按 npm 的 `latest` 标签更新锁文件，再运行 `pnpm --filter wework prepare:codex --all` 校验所有支持平台的归档。

每次打包前，准备本机的 Codex 和 DWS。

```bash
pnpm --filter wework prepare:codex --materialize
pnpm --filter wework prepare:dws
```

Codex 下载包按 `wework/codex-binaries.lock.json` 固定并校验 SHA-512。准备后的桌面
资源统一位于 `wework/resources/`，Electron 打包脚本
`wework/electron/scripts/prepare-package-assets.mjs` 会把 sidecar、插件、图标和运行时
描述复制到应用资源目录。不要重新建立第二份桌面资源目录或资源清单。

从锁文件中选择本机的 `<target>` 及其 `<binaryPath>`。
运行 `wework/resources/binaries/codex/<target>/<binaryPath> debug models --bundled`，确认内置模型目录包含 `gpt-6.3-astra`。Codex `0.152` 开始默认关闭
`tools.update_plan.enabled`，但 Wework 会消费对应的计划事件并渲染计划块，因此
Executor 启动 Codex 时必须显式启用该工具。桌面 E2E 默认验证锁文件中的二进制；
只有专用的 `WEWORK_E2E_CODEX_BIN` 可以覆盖它，不能继承通用 `CODEX_BIN`，否则
本机已安装应用中的旧版本可能绕过待验证的仓库版本。

桌面发行物还必须携带项目及 bundled sidecar 的许可证和归属信息：

- 应用资源根目录的 `LICENSE` 是 Wegent 的 Apache-2.0 许可证；
- `licenses/` 保存 CUA Driver 等 Electron 依赖的第三方许可证；
- `codex/legal/` 保存 Codex 的 Apache-2.0 许可证、`NOTICE` 和 Ratatui MIT
  许可证。

`prepare-codex-binary.mjs` 生成 Codex legal 目录，
`prepare-package-assets.mjs` 必须将其与目标架构二进制一起复制到桌面资源。修改
打包链路时，应解包或检查真实应用产物，确认这些文件存在且与仓库中的源文件一致；
仅检查中间资源目录不能证明最终发行物合规。

## 开发模式热更新

macOS 开发监听每秒检查一次源文件和目录的元数据，避免 FSEvents 或原生目录通知
未送达时，原子保存、连续编辑和新增目录不再触发构建。只有输入版本发生变化才构建；
输出目录、`node_modules`、`.git` 和 `dist` 仍排除在监听之外。轮询不读取文件内容。
Chokidar 3 必须同时设置 `useFsEvents: false` 和 `usePolling: true`；仅设置
`CHOKIDAR_USEPOLLING=true` 不会关闭已经选中的 FSEvents 后端。其他平台保留原生监听。

文件监听必须等待 Chokidar 的 `ready`，再采集输入快照并启动首次构建。仅创建
原生 watcher 不代表订阅已经就绪，启动后的首次编辑可能丢失通知。关闭时须等待
所有监听器释放；失败日志同时保留编辑、通知和构建的时间线。
Chokidar 的 Node 后端会节流规范化的 `change` 事件，因此还须保留底层文件通知，
由输入快照统一去重，避免快速修正编译错误时丢失恢复修改。

`pnpm --dir wework run dev:mac` 会通过
`wework/scripts/dev-wework-app-watch.mjs` 持续构建原始 Wework 应用。监听器启动时
清理一次 `dsh/app-wework/web`，后续增量构建不得再次清空该目录；正在运行的
renderer 可能仍在请求上一代哈希资源，提前删除会在新产物写入期间造成白屏。

监听器每次只启动一个短期子进程运行 Vite。打包结束后，系统随子进程退出回收插件和
打包器占用的内存。只有子进程成功退出且文件查看器元数据规范化完成后，监听器才能
写入 `.wework-build-id`。Core DSH 使用这个标记作为已发布构建 ID，页面只在标记
变化后刷新，不能把 `index.html` 的中间写入状态当成可加载版本。

自动刷新只在带有 Wework Electron preload 能力的桌面 renderer 中启用。直接在
系统默认浏览器访问 Core DSH 地址时不得启动热更新轮询。桌面 renderer 发现新的
已发布构建后，必须先记录该构建 ID，再尝试刷新；如果新页面加载失败并且旧页面仍然
存活，同一个构建不得重复触发刷新。后续构建发布新的 ID 后仍应正常刷新。

开发热更新模式下，`/wework/app/` 下的静态资源必须返回
`Cache-Control: no-store`。除哈希资源外，该目录还包含固定文件名的
`plugins/*.js`；如果这些文件使用生产环境的长期 immutable 缓存，刷新后会把旧插件
bundle 与新主 bundle 混合，导致 React Context 等模块出现两份实例。正式构建仍
使用 `public, max-age=31536000, immutable`。

## 本地验证

发布相关改动至少运行：

```bash
pnpm --filter wework typecheck
pnpm --dir wework/electron typecheck
pnpm --dir wework/electron test
pnpm --dir wework/electron build:release
```

涉及窗口、托盘、IPC、内置浏览器、sidecar 或打包资源时，还必须使用隔离的真实
Electron 会话验证：

```bash
pnpm --filter wework ai:verify start --packaged true
```

多个 worktree 并行验证时，为每个实例使用独立 `WEWORK_PORT`。隔离会话会使用独立
的 Executor Home、应用数据目录和单实例锁。

## GitHub Actions

`.github/workflows/wework-app.yml` 支持稳定版与测试版渠道、可选版本覆盖、三平台
并行构建、Actions artifact、正式 GitHub Release，以及 Electron 和组件滚动升级
清单。发布类型由工作流根据上次发布后的源码变化自动判断，不提供人工选择；
稳定版同时推进 stable 和 beta 渠道，测试版只推进 beta 渠道。工作流安装
`wework/electron` 自己的依赖，准备 bundled sidecars，再调用统一的 Electron
构建命令。桌面资源变化应修改 `wework/resources/` 或 Electron 打包脚本，不要在
workflow 中复制另一份资源列表。

滚动通道只有在 Electron YAML 和四个构建目标的组件清单全部存在时，才可因版本
未变而跳过上传。相同版本但资产不完整时必须补齐；如果远端是不完整的更高版本，
工作流必须失败，避免用旧版本覆盖。组件压缩包不可覆盖，只能在对应内容哈希尚不
存在时上传。

## 组件更新准备的 I/O 并发

正式包验证中的 `component-update` 需要在现有预算内暂存完整组件集。
组件哈希由发布脚本和 Electron 运行时共享同一个实现：每棵目录树最多并行
读取八个文件，再按排序后的路径顺序写入哈希。目录记录、文件摘要和路径分隔符
保持一致，不改变已有组件摘要；符号链接等不支持的条目仍拒绝校验。
独立组件的校验和缓存准备并行执行，全部成功后才下载缺失组件并写入 pending 状态。
不得通过扩大 E2E 超时或省略摘要校验掩盖串行 I/O 的耗时。

## 正式安装包验证的 Runner 容量

正式安装包的三个检查点由共享 runner 依次执行，并发上限为一。
`release-package-startup`、`component-update` 和 `app-update-full` 全部保留。
每个隔离应用都要解包自己的 Core Runtime；三个应用并发冷启动时，发布日志记录
单次解包约 121 秒，两个应用在连接控制器或等待首个 UI 操作时耗尽现有预算。
这属于正式包验证的资源争用，不能通过重跑或增大测试超时处理。
常规桌面 CI 的分片与并发不变，正式包的场景代码、断言和超时也不变。

## Apple 票据服务的传输错误

公证上传、票据附加和票据校验复用同一套有限的传输重试，默认最多三次，
间隔依次为五秒和十秒。只处理已识别的连接断开、超时等网络错误；公证拒绝、
无效票据和其他验证失败立即停止。`stapler validate` 的 CloudKit 查询同样会
出现 `NSURLErrorDomain -1005`，不能把这种查询失败当成缺少票据再重复提交公证。
传输重试耗尽后仍让发布失败，不跳过最终票据验证。
