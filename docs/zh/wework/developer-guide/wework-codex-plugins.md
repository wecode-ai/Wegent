---
sidebar_position: 33
---

# Codex 插件运行时

Wework 的插件能力兼容 Codex plugin、skill 和 app 机制。插件页负责发现、安装、创建和管理插件；对话运行时负责把用户选中的 skill/app 以结构化 mention 传给 Codex app-server，而不是把展示用文本当成普通 prompt。

## 页面入口

桌面左侧菜单中，插件入口固定在第三位：新对话、搜索、插件、云端工作。进入插件页后：

- 顶部展示插件市场、已安装插件和搜索入口。
- 右上角刷新按钮重新读取当前市场。
- 右上角创建菜单提供创建插件和添加 MCP 服务器等入口。
- 管理入口用于管理已安装插件、技能、应用和本机自定义 MCP 服务器。

插件市场不是本地模式和云端模式的二选一能力。Wework 默认展示 Codex app-server 返回的 OpenAI 官方市场，并允许用户添加多个命名市场；自定义市场可以来自 GitHub 仓库、远程地址或本地 `marketplace.json`/目录。没有可用市场时展示欢迎页，引导用户添加自定义市场或进入管理页。

Codex 插件运行配置位于“设置 → 集成 → 插件”，当前提供远端 Apps / Connectors 开关。设置区不再提供独立的工作树管理页，也不再提供将 Claude 和 Codex 技能目录迁移为共享软链接的操作面板；工作树生命周期由会话流程管理，技能与插件内容由插件页和 Codex app-server 管理。

### 自定义 MCP 服务器

创建菜单和管理页的 MCP 标签共用[自定义 MCP 编辑器](../plugins-and-skills.md#custom-mcp)。服务器保存在本机 Codex 的用户配置中，独立于插件安装和云端同步。Executor 从 `config/read` 的用户配置层提取列表摘要或指定服务器的详情，排除由宿主管理的服务器。新增时按名称检查占用情况。

写入时，Executor 根据服务器名称构造单个 TOML 键路径，通过 `config/batchWrite` 携带 `expectedVersion` 和 `reloadUserConfig: true` 提交修改。遇到版本冲突时需要重新加载配置，以免覆盖其他编辑。

### Codex 插件与 Wework 插件的边界

桌面管理页把插件分为 **Codex 插件** 和 **Wework 插件**。前者继续使用 Codex app-server、Wegent 云端市场和 Executor 同步链路；后者是 `wework-core` DSH profile 的 bundle 依赖，由 Electron 主进程直接管理。Wework 插件管理能力只在受管桌面运行时可用，不通过 DSH Web Server 暴露安装或卸载 HTTP 接口。

Renderer 通过白名单 Electron capability 调用列举、安装、更新、启停和卸载操作。主进程将这些操作串行化，并在每次修改前快照 profile 的 `package.json`、锁文件、workspace 配置和 Wework 插件状态文件。修改后执行 `dsh --profile wework-core --dump-config` 预检；预检或包管理命令失败时恢复快照并按锁文件重新安装依赖。

用户插件必须声明 `dsh.bundle.patch`。内置 DSH 包在管理页中只读展示；用户插件的顺序和停用状态记录在 profile 内的 Wework 状态文件中，再据此重建 `dsh.profile.bundles`。配置修改不会隐式重启桌面运行时，页面统一提示用户在完成一组操作后调用 `runtime.restartCoreDsh`。

## 市场和安装

Codex 添加或移除插件市场时会清空并重写 `config.toml`。同一 Codex 实例在启动任务、续接会话或创建分叉时，会等这次写入结束再读取模型配置，避免把临时空文件当成默认配置。等待中的任务仍可取消。

本地市场和 OpenAI 官方市场由 Wework 前端通过本机 executor 的 Codex app-server 读取。本地目录及安装、卸载后的目录校验固定使用 `marketplaceKinds: ['local']`。只有打开 OpenAI 官方页或在该页手动刷新时，才通过独立入口读取默认远程目录；Codex 当前不提供官方目录分页或独立的 remote 市场筛选值。桌面端将官方目录摘要写入用户数据目录下的 `plugin-cache/openai-official-catalog.json`，按设备、Codex 用户及工作区、Wegent 账号隔离。进入官方页先展示匹配的缓存，成功写入后 30 分钟内复用该目录。再次打开时如果已满 30 分钟，则在后台刷新。手动刷新可立即重新请求，并与同一范围内的进行中请求合并。目录请求或本地写入失败时，保留上一次成功保存的列表和时间。安装状态取自当前设备的插件清单。账号或运行实例变化后，旧请求的结果不会发布到当前视图。Executor 在 IPC 返回前精简列表，详情由 `plugin/read` 按需获取，并仅记录各字段字节数以定位大响应。这可减少内部传输，不能替代上游对首次下载量的优化。远程 GitHub 自定义市场会被 clone 到本地缓存目录，后续列表读取使用缓存中的 marketplace 数据和插件目录。除 Wework 个人市场的本地缓存安装与卸载外，本地市场操作由 Codex app-server 管理。

连接 Wegent 云端后，插件页还会展示 Backend 提供的 Wegent 云端市场。云端市场详情和安装状态来自 Backend；普通安装完成后，Backend 将用户的全局 `InstalledPlugin` 期望状态同步到在线本地设备和云设备。设备 Executor 从 Wework Backend / 对象存储取得包后，直接在隔离的 Claude 和 Codex home 中写入运行时缓存、marketplace 元数据和启用配置；云端插件的安装、更新和删除不调用 Codex app-server 的 `plugin/install`、`plugin/uninstall`，也不刷新 GitHub / OpenAI 市场。纯技能插件提交后通过本机配置重载 RPC 激活，见下文。这样企业内部、Wework 公开和已发布个人插件在包已可达后不依赖 GitHub、OpenAI 或 Codex 联网接口。OpenAI 官方市场仍由 Codex 管理，不出现在自定义市场的编辑、排序和删除列表中。

云端同步中的包替换、两个运行时缓存、注册表和配置文件按一个本地事务提交。任何解压、解析或写入失败都会恢复同步前状态，避免出现新包已落盘但旧运行时仍生效，或删除一半后无法恢复的状态。Connector 的 `localAuth` 仍在包同步完成后由 Wework 独立执行，不因本地物化方式变化而跳过。

### 纯技能插件热更新

受管纯技能插件的安装、卸载在本地事务提交后复用 `config/batchWrite`，发送空 `edits` 和 `reloadUserConfig: true`，只重载对应 Home 中已经运行的 Codex app-server。成功后不增加进程失效版本，保留 PID 和已有聊天；新的技能目录在已有聊天下一轮生效，卸载的技能不再出现在该轮提供给模型的可用目录中。未启动的进程直接在首次启动时读取已提交状态。

判定同时检查变更前后的包、原生启用配置、技能选择器和注册表，只接受已确认的纯技能成员新增或移除。包内容或版本更新、整个插件启停、MCP、Hooks、Apps、未知清单能力、无关配置变化或无法检查的状态继续使用原有进程失效机制。重载 RPC 失败或被取消时，同样使旧进程失效，避免将未完成重载当作成功。此优化避免安装、卸载引起的重启及重复初始化，不消除安装包本身的下载量。

桌面 CI 的 `plugin-toggle-persistence` 场景在同一真实聊天中验证安装前、安装后、卸载后的三轮模型请求：任务和 Codex thread 不变、进程启动记录不增加，且最新技能目录依次不含、包含、不含目标技能；目录查询使用 `forceReload: false`，避免测试读取掩盖缓存未更新的问题。

### 桌面内置插件升级与恢复

macOS 和 Windows 在启动就绪后，按内置市场的默认安装策略异步检查插件，包括 `wework-space`、`smart-app-builder`、`wework-plugin-developer` 和 `wework-image-generation-builtin`，不会等待插件升级才进入工作台。检查同时比较版本和完整文件内容，因此相同版本号下的脚本修正也能同步到安装缓存。已是最新且配置存在的插件在其他任务运行时仍可使用；需要修改缓存或配置时才等待所有活动任务和 Codex 请求结束。

升级先复制并校验暂存目录，旧缓存保留到配置提交成功；失败时恢复旧缓存，并保留已有插件的禁用状态。插件详情展示更新状态和失败重试入口。手动卸载会停止当前窗口的后台同步并等待已发出的同步请求结束；主动重新安装后恢复同步。

同一窗口的插件升级监听和其他 Executor 事件订阅共享一条事件连接，避免长期连接占满 HTTP 请求槽位而阻塞独立窗口加载或主窗口恢复。退订最后一个监听器时关闭连接；恢复连接沿用事件游标并过滤重复事件。

Wework 个人市场的本地卸载仅依赖插件身份，不要求原市场清单路径仍然存在。操作只移除对应插件配置和缓存，不清理聊天记录、认证数据或其他插件。工作台发布和导出仍要求正式验证通过；关联的本地项目可从菜单选择“验证工作台”，文件修改后需要重新验证。

### 清单一致性与重试

市场、管理页和聊天选择器共享同一份插件清单。内存保留详情，持久化快照只保留展示和恢复所需字段（包括默认提示词），不存长描述和截图。卸载按市场和插件身份匹配，不能仅凭同名删除其他市场的插件。

Codex 安装成功但 `plugin/installed` 尚未确认时，安装回执保留原始 `acceptedAt`，最多桥接 5 分钟；过期或缺少时间戳的旧回执不再覆盖权威清单。云端卸载失败使用已有设备安装记录中的尝试次数和同步时间，从 60 秒开始指数退避，最长间隔 1 小时；初次卸载立即执行，后续心跳可恢复清理。清理的数据库查询和写入在线程中执行，不阻塞异步心跳。

### 安装期本地授权

插件可以在 `connectors[].localAuth` 中声明设备侧授权。`local_qr` 用于二维码登录；`browser_oauth` 用于需要本机 CLI 打开浏览器的 OAuth。两种模式都必须提供相对插件根目录的 `health` 和 `start` 命令，二维码模式还必须提供非阻塞的 `poll` 命令。`authPolicy: on_install` 会在插件包完成本机同步后检查登录状态，未登录时由 Wework 显示授权界面；取消或失败会终止本次安装。首次使用和运行中授权检查继续作为凭据失效后的恢复入口。

选择插件和发送消息时不做授权预检，也不读取完整的 `plugin/installed`、`plugin/list` 或插件详情。托管命令有两种方式可以请求聊天授权。

- 托管命令执行、OAuth 刷新开始或结束时，服务端可通过 `code: "connector_auth_required"` 要求检查登录状态。原有的 HTTP `detail`、设备通道 `error` 和刷新事务结果保持不变。存量插件无需升级。
- 服务端已放行，但提供方确认当前凭据需要重新登录时，插件可在 Python SDK 的 `execute` 中调用 `require_login()`，或在 Go SDK 的 `Provider.Run` 中返回 `ErrLoginRequired`。SDK 用同一个固定标记结束命令。提供方自己的错误码留在插件内，新增原因无需修改服务端或客户端。

Executor 通过当前聊天进程的 Broker 凭据定位会话，从安装和命令记录取得目标，在本轮的 `response.completed` 或 `response.failed` 中附加 `data.connectorAuth`，包含 `code`、`marketplaceId`、`pluginKey` 和 `connectorSlug`。如果命令指定了账号，或 SDK 报告凭据失效，Executor 会生成不透明的 `sdkRejection` 引用。它只在本机生效，校验当前用户、安装和连接器。指定账号的命令按该账号检查，不改写默认绑定。SDK 拒绝的凭据还会校验连接和凭据版本。插件不能指定其他授权目标。

同一轮只保留最近 8 条尚未恢复的命令。相同命令重试成功后移除对应记录。相同授权目标合并，其他目标放入可选的 `alternatives` 列表。客户端逐个检查最新状态，跳过已断开或已恢复的目标，只为首个可登录的目标弹出一张卡片。后台调用和取消的轮次不会触发通知。

如果连接器正在同步本机登录，先检查其他目标。没有可立即登录的目标时，Executor 等待同步结束后再次检查。同步等待合计最多 45 秒，超时不重复弹出登录。允许重新授权时，状态为 `need_login`、`managedState: "needs_auth"`、`probeOutcome: "reauth_required"` 和 `actionScope: "managed"`。即使平台显示已连接，Executor 也可以在确认仍是 SDK 刚拒绝的同一份凭据时为本次聊天请求登录。换账号或换凭据后旧标记失效。客户端不匹配 `reasonCode`。主动断开、关闭同步、等待恢复、账号不明确、网络故障、业务权限不足和远程 MCP 原生授权均不触发本地登录。绕过 Broker 的脚本仍需保留 `connector_auth_required`、准确的 `pluginKey` 和 `connectorSlug`。

运行中恢复直接将插件和连接器身份传给 Executor，由设备侧解析本地 manifest，并绕过历史成功缓存检查登录状态；缺少完整身份时不猜测插件，也不枚举所有安装项。单次本地健康命令保留 45 秒超时上限，登录交互保留独立超时；健康检查不再阻塞消息发送。登录成功后发送一条从授权阻塞处继续的指令，不重发原始用户请求或重试整个失败轮次。

运行中授权恢复只检查当前会话末尾已完成或失败的 assistant/system 消息，不在任务切换时重新扫描全部历史。检测文本必须有固定大小上限，只读取消息错误、正文以及工具块中的文本或已知结构化错误字段；不得序列化 `renderPayload` 或其它无界展示载荷。取消授权、发送新消息或开始新会话时，消费旧的恢复请求；临时切走面板时取消进行中的恢复，回到原会话后可重新授权。延迟返回和重复成功回调不能继续旧任务，自动续传不能读取或清空正在编辑的草稿、附件及代码评论。

`browser_oauth` 使用异步授权会话，状态依次为 `preparing`、`waiting_browser`、`verifying` 和 `ok/error`。关闭界面会调用 Executor 的 `cancel` RPC 并终止登录子进程。CLI 输出必须是单个状态 JSON，不得包含 token、cookie 或其他凭据。

本地授权工具支持两种来源：

- `bundled` 使用客户端随包提供的 sidecar。DingTalk 插件使用 Wework 内置 DWS，不重复下载插件仓库中的旧版本。
- `managed` 由 Executor 按操作系统和 CPU 架构选择固定版本制品，校验声明的 SHA-256 后原子安装到 Executor home。当前只允许官方 GitLab CLI 发布地址，并由三个内部 GitLab 插件共享同一份 `glab`。

插件安装是用户级状态，CLI 凭据是设备级状态。因此安装期只保证当前设备完成授权；其他设备需要独立检查和授权。`logoutOnUninstall` 默认为二维码连接器启用、浏览器 OAuth 关闭，避免卸载一个插件时清除由其他插件或 profile 共享的凭据。

`wegent-sites` 和 `weibo-miniapp-h5-develop-agent` 由独立插件仓库维护。构建 Backend 镜像前，`pnpm prepare:builtin-plugins` 会按插件配置将外部插件复制到忽略提交的 `backend-rs/init_data/plugins/<plugin-name>` 目录；标准 `build_image.sh` 和 `build_image_mac.sh` 会自动执行该步骤。正式镜像工作流分别从配置的归档地址下载插件，校验固定 SHA-256 后执行同一 staging。下载、校验或 staging 失败会终止镜像构建。Backend 随后以系统所有者 `user_id=0` 将已 staging 的插件幂等发布为组织范围、推荐的 Wegent 云端市场条目。

内置应用插件的身份以 Backend 内置插件注册表为准。当前注册表只包含 `wegent-sites` 和 `weibo-miniapp-h5-develop-agent`，二者都使用 `visibility=workspace`，因此规范市场名是 `wegent`。`public` 在数据模型中仍然合法，但只保留给系统/官方公开目录；普通用户的企业投稿不能选择它。只有在内置插件安装路径中，系统所有者 `user_id=0` 下的这两个内置插件市场行仍保存为 `visibility=public` 时，才会被视为历史遗留行并在安装前规范化为 `workspace`。这样可以避免同一个内置插件在旧数据中以 `plugin://...@wework`、在当前应用创建流程中以 `plugin://...@wegent` 出现两套身份。

应用页通过 `GET /api/sites` 读取列表。站点和小程序共用该接口，并分别传入 `app_type=web` 和 `app_type=miniapp`；省略参数时默认返回站点，兼容已有调用。Platform 会按可信用户身份返回用户拥有或参与协作的项目，响应中的 `owner_username` 和 `access_role` 分别标识所有者及当前用户的 `owner` / `collaborator` 角色，`app_type` 是区分两类应用字段的判别值。页面还会调用 `GET /api/sites/app-types` 获取当前 Backend 启用的类型、展示顺序和 `create`、`publish`、`edit`、`delete`、`open_experience`、`configure_environment`、`manage_access` 等能力；Wework 只显示本地已有 Definition 且服务端已启用的类型，并按能力隐藏不支持的操作。站点列表中的 URL 始终通过系统外部浏览器打开，不受 Wework 内置浏览器偏好影响。

连接 Wegent 云端时，Wework 会调用 `POST /api/users/me/wegent-runtime-token` 获取本地应用 Skill 访问 Backend runtime API 的 token，并把它作为 `WEGENT_RUNTIME_AUTH_TOKEN` 写入本机 Codex shell 环境配置；该 token 会按响应中的 `expires_in` 提前刷新。`AUTH_TOKEN` 仍表示单次任务的原有 bearer token，`WEGENT_AUTH_TOKEN` 仍保留给 executor 设备连接使用，三者不能混用。

站点管理接口由 Backend 继续作为认证代理，不允许 Wework 直连 Platform。协作者管理使用 `GET/POST /api/sites/{siteid}/collaborators` 和 `DELETE /api/sites/{siteid}/collaborators/{subject}`；只有 owner 在界面中看到管理入口，新增请求必须携带 `Idempotency-Key`。内网站点的访问策略使用 `GET/PUT /api/sites/{siteid}/access`，owner 和 collaborator 都可以读取和修改；支持免登录、登录用户、仅项目成员、项目成员及指定成员，写请求必须携带 `Idempotency-Key`。环境配置使用 `GET/PATCH /api/sites/{siteid}/environment-variables`，同时保留单变量的 `PUT/DELETE /api/sites/{siteid}/environment-variables/{key}`；写操作携带幂等键和可选的 `expected_revision_id`，冲突时要求客户端重新加载。Backend 向 Platform 转发认证用户的 `X-Wegent-Username`，并对环境配置响应设置 `Cache-Control: no-store`。环境配置的入站和出站 HTTP body 都不得进入请求日志或遥测，Secret 响应只包含“已配置”元数据，不能返回值。

新增应用类型时，在 Backend 增加响应模型和 `ApplicationTypeHandler`，注册到 `APPLICATION_TYPE_HANDLERS`；在 Wework 的 `applicationTypeDefinitions.tsx` 增加对应 Definition，只声明图标、文案、列和行渲染。创建插件身份由 `GET /api/sites/app-types` 的 `create.plugin_name` 和 `create.marketplace_name` 下发，Wework 会缓存最近一次成功的 app-types descriptor，并在云端短暂不可用时复用缓存。读取缓存时必须先验证 `items` 中每个 descriptor 都是对象，且可选的 `create.plugin_name`、`create.marketplace_name` 在存在时是字符串；缓存不满足契约时返回空缓存并回到服务端发现或默认 Definition。若使用新的内置插件，同时在 Backend 内置插件注册表和 `builtin-plugin-staging.mjs` 增加插件定义。列表工作区和创建流程不应再增加按类型分支。服务端可独立调整类型顺序、开关、能力和创建插件，但未知类型会被旧版客户端安全忽略。

创建站点、创建小程序和继续开发共用 `preparePluginTrial`。桌面入口先通过本地插件 API 读取当前完整清单；只有返回的 `deviceId` 与目标设备一致，且插件名称、市场名匹配并已安装、启用时，才直接复用插件进入新任务，不请求 Backend 插件清单或安装接口。本地读取包含 Executor 的 `executor.plugins.store.list`；该清单保留插件的 `defaultPrompt`，使本地复用仍能带入默认提示词。本地确认缺失或禁用时进入安装流程，不允许云端旧记录覆盖本地结果。没有本地读取入口或清单设备与目标不一致时，才调用 `GET /api/plugins/installed?device_id=<target>`，并要求目标设备的 `status.devices` 确认已安装且插件已启用。清单读取失败会显示“无法确认目标设备的插件安装状态，请重试”，不会当作未安装而继续安装。继续开发还会保留 `wegent-sites-project://<project-id>` 项目引用。需要安装时，创建站点调用 `POST /api/plugins/builtin/wegent-sites/ensure-installed`，创建小程序调用 `POST /api/plugins/builtin/weibo-miniapp-h5-develop-agent/ensure-installed`，请求体都必须携带目标 `device_id`。该接口只允许安装系统所有者发布的内置插件；内置应用插件使用 `visibility=workspace`，因此 Backend 下发的 `create.marketplace_name` 和安装记录中的 `source.marketplace` 都是 `wegent`。不同 visibility 对应不同插件市场名：`personal` 使用 `wework-personal`，`workspace` 使用 `wegent`，`public` 使用 `wework`，前端不应写死某一个市场名，而应复用共享的 marketplace 身份工具。重复调用会复用并重新启用对应插件的已有安装记录；后端可能先执行全量 `replace` 同步，并在目标设备缺少该插件时再执行单插件 `merge`。前端只以目标设备回执为准，要求本次应用插件的安装 ID 或插件名返回 `synced`；如果旧响应没有 `sync.results`，则按没有目标设备专属结果处理，并继续使用顶层 `sync.plugins` 回退校验。其他设备或历史能力的同步错误不会阻塞应用创建对话。目标设备不存在、离线或本次请求的插件未能同步到目标设备时，前端不会创建对话。确认成功后，前端分别使用稳定的 `plugin://wegent-sites@wegent` 和 `plugin://weibo-miniapp-h5-develop-agent@wegent` 引用打开新任务；小程序入口还会带入插件提供的默认创建提示。插件安装和同步期间，应用页会显示“正在安装应用插件，完成后将进入会话...”的状态提示。点击 mention 时，插件页直接加载相应的云端插件详情。

除下述 Wework 个人市场的本地卸载外，本地自定义市场和 OpenAI 官方市场的卸载继续走 Codex app-server。Wegent 云端插件卸载则删除账号安装意图、设备期望状态及对应的本地启用配置。使用共享包存储时，Executor 保留不可变包和 Claude / Codex 缓存，并在能力清单中持久保存缓存路径的插件归属，使重装可以复用先前托管的目录；没有匹配归属记录的已有目录仍拒绝覆盖。个人本地插件和 OpenAI 市场配置不会被一并清理。连接器登录态仍按插件授权策略处理。

## 独立 Codex Home

Wework 使用独立的 Codex home，避免直接污染用户命令行 Codex 的配置目录。默认路径来自 executor home 下的 `codex` 子目录，也可以通过 `WEGENT_CODEX_HOME` 显式覆盖。

Wework 首次启动时使用自己的 Codex home。启动和配置导入均跳过原生 Codex 登录凭据。

在“设置 → 个人 → 模型 → Codex 订阅 → 管理账号”中选择“登录”。Wework 通过本机 Executor 调用 Codex app-server 的 ChatGPT 浏览器登录协议，在系统浏览器中打开授权页，并按 `auth.json` 的摘要变化判断登录是否完成；登录成功后，认证仍由独立的 Wework Codex home 保存。登录回调使用 Codex app-server 的本地成功页，不会跳转到 Codex 应用。取消、超时、页面离开或浏览器打开失败都会取消对应登录会话，前端不会读取或展示 token、认证文件路径和文件摘要。

当 Codex 云配置故障影响本地或云端自定义模型时，执行器重启为路由模式，使用进程内凭据存储。已保存的账号仍留在 Wework，恢复订阅时可继续使用。

登录后，认证信息区域展示当前设备保存的 Codex 账号列表。选择“添加账号”会先保存当前 `auth.json` 的私有快照，再开始新的浏览器登录；新登录完成后，列表同时保留原账号和新账号。选择列表中的“切换”只原子替换当前 `auth.json` 并重启 Codex app-server 进程，不会创建、恢复或切换 Wework 会话，也不会修改任务保存的 Codex thread ID。为避免正在运行的请求跨账号继续执行，存在活跃 turn 或待处理 app-server 请求时切换会被拒绝，任务结束后可重试。

账号元数据直接从 `auth.json` 的非敏感 JWT 声明读取，不依赖 `account/read`，因为自定义模型 provider 下该 RPC 可能不返回账号。账号索引和认证快照保存在 Wework Codex home 的 `wework-account-profiles` 目录；Unix 上文件权限为 `0600`。如果 Wework Codex home 的 `auth.json` 是指向用户原生 Codex home 的软链，切换会更新软链目标文件并保留软链本身。

桌面应用可从“设置 → 通用 → 从其他 AI 应用导入工作内容 → 导入”手动导入 Codex 配置、插件和技能。选择 Codex 后，可在同一对话框进入模型设置登录。

导入 Codex 配置时，会移除源配置中的顶层 `model` 字段，让目标运行时的模型目录决定默认模型；不会修改原生 Codex 的源配置文件。

迁移完成后状态写入 Wework Codex home，插件页面和对话运行时都继续从同一个 Codex app-server 读取插件状态。设置页也暴露远端 apps 开关，便于用户后续修改自己的 Wework Codex 配置。

### 运行配置规范化

executor 在启动 Codex app-server 前会解析并规范化 Wework Codex home 下的 `config.toml`：缺少配置文件时自动创建，缺少 personality 时默认写入 `pragmatic`，并把旧版 `instructions` 迁移为 `developer_instructions`。`instructions` 在新版 Codex 中是模型基础指令的完整覆盖项，保留它会移除模型自带的 personality、commentary 和过程更新规则，因此 Wework 不再使用该字段保存用户自定义指令。

用户在“设置 → 上下文”中维护的自定义指令通过 Codex app-server 的 `config/read` 和 `config/batchWrite` 读写。写入时会与 Wework 内置浏览器路由指令合并，并使用 `reloadUserConfig` 热加载已存在的线程。启动规范化是幂等的，使用 TOML 解析和原子文件替换，并保留已有配置文件权限；Unix 上新建配置文件的权限为 `0600`。

交互风格也以同一份 `config.toml` 为唯一来源。设置页修改 Friendly 或 Pragmatic 时通过 `config/batchWrite` 更新 personality，不再把 personality 保存在 localStorage，也不再在每个 thread/turn 请求中重复覆盖。

## 受管插件目录恢复

Executor 仅在启动时执行专门的目录迁移检查：在清单初始化完成后、启动 Codex 和后台连接前，按当前 Home 与插件的稳定身份检查受管安装。路径未变且运行目录完整时直接跳过，不读取并校验整包内容。已有 v2 清单和从 v1 导入的清单共用这条流程；旧绝对路径仅作为迁移线索，不能用来接管或删除原生用户目录。实际重建缓存与市场注册前，共享包必须通过已有 checksum、包记录和内容校验。

恢复保留启用状态、组件开关、云端安装 ID 和授权关联，并处理当前、上一版本与保留缓存的所有权。缺包或无关目录占用只影响对应插件：清单记录仍保留，管理页显示“需要修复”，正常同步可在取得可信包后重试。已经卸载的插件不会因为残留所有权或缓存而重新安装。

正常安装、更新和重试只处理本次请求的插件，使用当前 Home 与本次校验通过的包更新安装记录；`apply_sync` 不执行全量插件恢复，Skills 和 MCP 同步不会触发无关插件的迁移检查。

恢复采用清单锁、原子写入和逐插件操作日志。进程中断后的恢复必须区分本次已发布状态与未完成操作；无法证明归属或发现用户后来改动时保留快照并报告冲突，不覆盖未知文件。恢复不接入每条消息的发送前置流程。

Wework 的受管 Executor 环境固定设置 `WEGENT_PLUGIN_RUNTIME_TARGET=codex`，仅为插件注册 Codex 运行目录。未设置该变量的通用 Executor 保留原有双运行时插件支持，Skills、原生 Home 和凭据不随这个开关清理。Codex-only 模式不会为插件创建 Claude 侧状态，但卸载或清理失效插件时仍会移除早期双运行时安装留下的 Claude 注册信息（installed_plugins.json、settings.json 的启用项与记录的运行缓存），避免插件在卸载后仍出现在 Claude 会话中。

恢复实现位于 Executor，运行目标由 Electron 注入，错误状态由插件界面展示，三者应作为同一桌面版本发布。仅更新前端不会给旧 Executor 增加恢复能力。清单保持 v2 并保留其他字段，不删除 Skills、MCP 或整个清单；未完成的恢复日志应由配套的新 Executor 继续处理。

桌面回归 checkpoint `plugin-runtime-path-recovery` 归入现有 Cloud 分片 14：先实际安装并调用插件，再停机迁移隔离 Home，验证离线恢复、局部失败、开关、更新、卸载不复活及重装调用。运行结果以该次测试报告为准，静态契约检查不能代替桌面实跑。

## 运行时权限模式

Wework Composer 为本地 Codex 任务提供三种权限模式，并把选择保存在任务的 `modelSelection.options.permissionMode` 中。新任务和缺少该字段的历史任务默认使用“完整访问”；用户从其它模式主动切换到“完整访问”时，界面会显示明确的风险确认：

| 权限模式 | Codex permission profile | Approval policy | 行为                                                                   |
| -------- | ------------------------ | --------------- | ---------------------------------------------------------------------- |
| 只读     | `:read-only`             | `on-request`    | 允许读取工作区；写文件、运行超出权限边界的命令或请求额外权限时需要审批 |
| 工作区   | `:workspace`             | `on-request`    | 允许在工作区内读写；访问工作区之外或扩大权限时需要审批                 |
| 完整访问 | `:danger-full-access`    | granular        | 高危命令可选人工确认、AI 审核或自动执行，MCP 业务表单仍可请求用户输入  |

前端在每次本地运行时请求中发送 `runtime_permission_profile`。Executor 在 `thread/start`、`thread/resume`、`thread/fork` 和 `turn/start` 上同时设置对应的 `permissions` 与 `approvalPolicy`；从任务运行句柄恢复或继续会话时，也必须从保存的权限模式重建相同配置，不能回退为更高权限。

明确指定完整访问的请求使用 granular approval policy，启用 `sandbox_approval` 和 `mcp_elicitations`，关闭 `rules`、`skill_approval` 和 `request_permissions`。MCP elicitation 是插件主动发起的业务交互，不属于命令、文件或权限提升等执行安全审批，因此不能通过 `approvalPolicy: "never"` 一并关闭。

高危命令的处理方式保存在任务的 `modelSelection.options.commandApproval`。默认使用 Codex 原生 `auto_review` 审核高危命令。自动执行只会单次批准 Codex 风险检测产生的命令请求，规则限制和额外授权请求仍由原有审批策略处理。

桌面共享 Codex 会话由 Executor 的通知路由统一处理命令审批，覆盖主线程、原生子代理和 Goal 续跑。审批回复绑定到发出请求的 Codex 进程和具体请求。

Wework 的 Claude Code 普通对话通过非交互子进程运行，无法展示或完成 Claude CLI 自带的审批提示。因此，Claude Code 设置中的 `default` 在这条执行路径上会映射为 `bypassPermissions`；用户明确选择的 `acceptEdits`、`plan`、`auto` 或 `bypassPermissions` 仍会原样传递。交互式本地终端不经过这项映射。

Codex app-server 的 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval` 和 `item/permissions/requestApproval` 请求会映射为 Wework 的 `request_user_input` 卡片。卡片保持 `availableDecisions` 的顺序，只展示协议实际提供的决定，并使用稳定协议值回传。Executor 支持单次批准 `accept`、会话批准 `acceptForSession`、命令规则 `acceptWithExecpolicyAmendment`、网络 host 规则 `applyNetworkPolicyAmendment`、拒绝 `decline` 和停止 `cancel`；结构化规则直接使用 Codex 请求携带的 amendment，缺失或不匹配时安全拒绝，不会根据显示文本自行扩大授权。权限请求可以按 turn 或 session scope 授权，也可以在当前 turn 启用 `strictAutoReview`，逐一审查之后的命令；拒绝时不授予任何额外权限。

## 模型列表

Wework 通过本机 executor 请求 Codex app-server 的 `model/list` 获取模型目录，并将返回的 provider 和模型数组顺序原样用于模型选择器。前端不会重排官方模型、默认模型或自定义 provider，也不会补充未由 Codex 返回的模型。请求使用 `includeHidden: false`，因此 Codex 标记为隐藏的模型不会显示。

已有任务会保留创建或上次发送时保存的模型选择。如果该模型暂时不在当前模型目录中，Wework 会要求用户重新选择可用模型，并阻止继续发送；它不会把新任务的默认模型静默替换到已有任务中。

### 监督模型

任务监督与会话共用同一个模型选择组件和同一份模型目录，但分别保存最近一次选择。监督设置不能维护第二套模型过滤或排序逻辑；会话中可选的官方 Codex 模型、自定义 provider 和本地模型也必须在监督中可选。

云端 `public`、`user` 和 `group` 模型继续通过 Backend 的 `/api/model-runtime/responses` 执行。`runtime` 模型由 Wework 在保存监督设置时按会话模型的同一规则构造 `modelConfig`，通过本地 IPC 交给 Executor；Executor 只在进程内保存该配置，并为每次巡检启动独立、临时且不复用任务线程的 Codex app-server turn。这样巡检不会污染主会话记录，也不会把本地模型凭据写入任务持久化数据或日志。

### 图片附件预处理

Wework 会把当前模型类别写入本地运行时请求。Codex 官方模型直接接收原始图片；Codex provider、本地模型接口和云端模型属于非官方模型，executor 在发送图片前会生成临时的模型输入文件，并把图片短边等比缩小到最多 `720px`。长边不设上限，因此超长截图会保留完整长边比例，而不会被强制塞入固定的 `1280×720` 边界。短边本来不超过 `720px` 的图片保持原样；原始附件、聊天记录和预览地址都不会被改写。临时输入文件只在当前 turn 使用，并在 turn 结束后清理。

## 对话运行时

本地 Codex 对话由 Executor 复用同一个 app-server。普通任务的一轮执行完成后，Executor 会继续保留该线程的 owner subscription，空闲 30 分钟后再发送 `thread/unsubscribe`，使该线程内由 Codex 启动的后台终端和 MCP 会话可以在短暂的跨轮间隔中继续工作。新的 follow-up 会重新激活原线程并使旧的空闲计时失效。为限制常驻资源，每个 app-server 最多保留 4 个空闲任务线程；超过上限时优先释放最早进入空闲状态的线程。归档任务仍会立即取消订阅，不等待空闲期限。

从历史 turn fork 对话时，Executor 会把源任务保存的模型、provider、权限和工作区配置完整传给 Codex `thread/fork`，并把同一份 `executionRequest` 与 `modelSelection` 写入新任务。通过 Wework 本地模型路由执行的源线程还必须复用其现有代理注册；持久化任务数据中的模型凭据已经脱敏，不能用它重新注册或覆盖包含鉴权信息的 upstream。fork 返回的新 thread 会绑定到该代理注册，因此后续追问继续使用源模型和 provider，而不会回退到当前默认模型。

新对话的 Composer 会展开显示插件入口和最多三个可用插件预览；进入会话后，插件入口折叠为单个图标以减少工具栏占用，但点击图标仍会打开完整插件选择器。窄工具栏同样使用图标形态。

用户在输入框中选择 skill、app 或插件时，编辑器插入不可拆分的行内 mention。光标只能停在 mention 前后；复制或提交时，编辑器会把 mention 序列化为 Codex app-server 支持的 markdown 输入：

- skill 使用 `[$name](/absolute/path/to/SKILL.md)`。
- app 使用 `[$name](app://connector_id)`。
- plugin 使用 `[$name](plugin://plugin_name@marketplace_name)`。

点击 skill mention 会在右侧工作区打开对应的本机 `SKILL.md`。executor 在发送 `turn/input` 前解析这些 markdown mention，并构造成 Responses API 风格的 `input` text element；为兼容已保存的历史消息，旧的 `skill:///absolute/path/to/SKILL.md` 格式仍可解析。这样 Codex 可以识别真实的 skill/app/plugin，而不是只看到展示文本。

未被用户选择的插件不会自动注入普通对话。已安装插件只是让 Codex app-server 能发现其 skill/app；是否启用仍由 Codex app-server 的插件状态和用户在对话中的选择共同决定。

从插件详情或市场列表点击“在对话中试用”时，Wework 会按 Codex 协议写入单条 plugin mention，而不是同时写入 plugin 和 skill 两条 mention。试用内容会进入新对话草稿，相关模板会显示在输入框上方；用户发送后，消息气泡继续把 `plugin://` mention 渲染成 badge，避免把协议字符串作为普通文本展示。

### 原生工具与插件的选择

普通消息和新目标共用同一套回合设置。`PluginSelection` 根据当前路由和模型的原生能力、项目绑定以及消息或目标正文中的插件和技能引用，生成 `disabledPluginIds`。每项可替代的插件通过 `prefer_native` 注册完整插件 ID 和原生能力。运行时保留其他插件的禁用状态及全局配置。

普通消息由 `turn/start` 携带设置。设置新目标时，`thread/goal/set` 会直接启动推理，因此 Executor 先用一次 `thread/settings/update` 同时提交插件选择和协作模式。设置未变化且无需更新协作模式时可省略这次请求。目标自动继续、引导当前回合或空输入恢复中断任务时沿用原选择。

联网搜索优先使用任务的 `web_search` 设置。任务未指定时，运行时复用当前 Codex Home 的配置。项目配置可能生效时，由 Codex 的 `config/read` 按工作目录和信任设置解析。线程重载和插件选择使用同一搜索模式。原生搜索已关闭或能力不明确时保留插件。

支持独立搜索的路由默认优先使用原生搜索。托管搜索需要显式开启搜索，且提供商、传输协议和当前进程的模型配置都须支持托管工具。直连自定义服务可通过 `capabilities.external_web_access = true` 声明托管联网能力。Responses Lite 仅支持客户端工具，因此没有独立搜索端点时会保留插件。

### 内置联网搜索成功链路回归

内置联网搜索的**协议集成 E2E**复用现有 `builtin-web-search` 桌面 checkpoint。完成现有桌面 E2E 的依赖和应用构建准备后，在仓库根目录运行：

```bash
pnpm --filter wework e2e:desktop --segment builtin-web-search
```

[场景实现](../../../../wework/e2e/desktop/scenarios/builtin-web-search.scenario.mjs)先检查未指定插件时模型可见的原生搜索工具，并验证插件技能和工具均未暴露。此步骤不发起搜索请求。随后在同一线程显式选择插件，覆盖配置检查、未配置服务的失败、成功搜索和继续对话。[搜索 API fixture](../../../../wework/e2e/desktop/modules/search-api-fixture.mjs)复用现有 `DesktopE2EServer` 的 loopback HTTP 路由，返回符合 SearXNG JSON 协议的测试响应。这个用例模拟搜索 API 和模型服务；Electron、Codex、生产 MCP 工具、HTTP 传输、搜索结果规范化、模型上下文传递及桌面 UI 均执行真实流程。

模型 fixture 在 MCP 调用前确认上下文不含测试响应中的唯一摘要和来源 URL；收到后续模型请求时，读取实际 MCP output，校验查询词、provider、检索时间与预期结果，再从返回的标题、摘要和 URL 生成助手回答。场景等待这些内容和来源链接在助手正文中显示，并检查成功搜索及后续消息继续使用原任务和 Codex thread。

最后移除隔离环境的搜索配置，在新会话中直接创建目标。首轮模型请求必须能使用原生搜索，且看不到搜索插件的技能和工具。目标完成后，搜索 API 的请求总数仍应为一次。

测试沿用既有 checkpoint、HTTP server 和 CI 分片，不新增搜索服务进程、搜索引擎或镜像下载，也不需要外部服务地址或凭据。测试配置写入本次隔离 HOME 的默认配置路径，结束后只清理本次创建的配置。实际通过情况以本次执行和 CI 证据为准。

这条协议集成 E2E 验证桌面到搜索 API 的协议链路；**真实 SearXNG 部署的兼容性、鉴权、可用性和搜索结果质量仍未验证**。

## Backend 市场与上传

Backend 同时接受 Codex 与 Claude Code 插件包，支持上传、云端市场发布、安装与设备同步，并为每个存储包标准化生成两个运行时的清单。Wegent 云端市场以 Backend 的安装记录为准；本地自定义市场和 OpenAI 官方市场仍以本机 Codex app-server 为准。

Backend 重建或迁移市场目录后，会核对已安装 Kind 的 `pluginId`、`releaseId`、`source.catalogItemId` 和 `source.marketplace`。即使插件和 Release ID 都没有变化，只要 `source.marketplace` 与插件当前 visibility 推导出的市场名不一致，也必须更新安装记录并重置失败的设备安装状态。这样 visibility 从 `public` 调整到 `workspace` 时，已安装记录会从 `wework` 修复到 `wegent`，不会因为其他引用字段相同而被误判为 no-op。

## 项目空间 Issue 评论

PR Review 等插件通过 `wework_space.list_board_item_comments` 读取 Issue 动态中的讨论，通过 `add_board_item_comment` 发布可见评论。两个工具使用相同的项目、Issue 权限和动态消息存储；返回的评论 ID 就是动态消息 ID。写入后通过现有 Socket.IO 推送刷新界面，重载后仍可读取。

评论中 @ 成员时，先用 `get_assignment_candidates` 获取成员 ID 和名称，再给 `add_board_item_comment` 传入 `mentions`，例如 `{"body":"@qindi 请 review","mentions":[{"type":"user","id":"52","label":"qindi"}]}`，并显式传入目标 `space_id`、`item_id`。仅在正文写 `@姓名` 不会触发通知。共享 Backend 项目的 MCP 评论和页面共用提及权限校验、事务与通知链路：重复提及同一人只生成一条通知，自我提及不通知，无权接收的提及导致评论和通知一起回滚。不要再调用 `send_notification` 重复提醒。纯本地项目没有共享成员收件箱，结构化提及会明确报错。

```mermaid
flowchart LR
    MCP[Backend 或原生 Executor MCP] --> Activity[Issue 评论入口]
    UI[页面评论] --> Send[ProjectChatSend 与结构化 mentions]
    Activity --> Send
    Send --> Auth[已有的作者与接收人权限校验]
    Auth --> Tx[同一事务保存评论与去重通知]
    Tx --> Delivery[提交后推送动态与成员通知]
```

原生 Executor 对应的 HTTP 接口是 `GET/POST /api/v1/cloud-projects/{project_id}/loop-items/{item_id}/activity-comments`。读取默认返回最近 200 条，最多 500 条，按序号升序排列；使用 `after_sequence` 向后分页。只读成员可以读取，不能写入；其它 Issue 的消息不会出现在结果中。

旧的 `/loop-items/{item_id}/comments` 仍承载 provider 评论和历史分配事件，不能直接删除底层数据；这些历史记录不会自动迁入 Issue 动态。插件应使用项目空间工具，不再把旧接口返回 ID 视为 Issue 动态已发布的证据。

桌面 CI 的 Core 分片 15 包含 `collaboration-issue-mcp-comments`：验证 MCP 写入后可见、重载后持久化、原生 HTTP 写入实时可见、两种入口 @ 继承成员后仅一条收件箱通知、普通文本不通知、MCP 读回提及与 PR 链接、跨 Issue 隔离以及页面没有协作加载错误。测试清理先退出 Electron，再关闭云端测试服务，避免仍打开的页面因服务关闭而显示错误。
