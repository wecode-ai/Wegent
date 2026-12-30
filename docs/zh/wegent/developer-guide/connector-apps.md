---
sidebar_position: 19
---

# Connector Apps 架构与部署

Connector Apps 让 Wework 在不修改 Codex 源码、也不依赖 ChatGPT 登录的前提下连接组织内部系统。上游既可以是 MCP Server，也可以是普通 HTTP API。系统把“App”拆成三个独立职责：Wegent Admin 管理定义、可见范围和固定请求头，Wegent Backend 读取 `kinds` 中的 ConnectorApp 资源并适配上游协议，Executor 向 Codex 统一暴露本地 MCP。Wework 连接 Wegent 云端后同步可用能力，并在设置的连接页面提供应用授权和重试入口。

## 运行链路

1. 管理员在 Wegent 的“系统管理 → 应用连接”中配置远程 MCP，或配置 HTTP API 基础地址和工具定义，同时设置可见角色、工具白名单和可选固定请求头。
2. `auth_type: none` 适用于上游无需用户单独授权的系统，管理员可配置加密固定请求头。`auth_type: oauth2` 支持标准 MCP OAuth：Backend 按 RFC 9728/8414 发现授权服务器，按 RFC 7591 动态注册公开客户端，使用 Authorization Code + PKCE S256 和 RFC 8707 resource 参数完成授权；用户 token 加密保存并自动刷新。管理员可选填 OAuth scope，留空时使用授权服务器声明的全部 scope。
3. 用户将 Wework 连接到 Wegent 云端后，Wework 自动同步当前用户可用的 Connector Apps 和对应 Skills。
4. Wework 使用当前云端会话申请 15 分钟的 Connector 专用 JWT。该 JWT 只有 `connectors:invoke` 权限，不能替代用户登录令牌。
5. Executor 把自身注册为普通 stdio MCP Server `wegent_apps`。Codex 只连接这个本地进程，不接触上游固定请求头。
6. `wegent_apps` 子进程从 Executor 私有目录读取自动轮换的短期 JWT，并调用 Wegent Connector Runtime。Backend 解密管理员固定请求头，并连接上游 Streamable HTTP/SSE MCP，或把工具调用转换为普通 HTTP 请求。
7. 每个可用 App 会生成一个由 Wegent 管理的本地 Skill。Skill 包含应用描述、可使用的工具命名空间（例如 `crm__`）及必要的授权提示，不包含任何凭据。

工具名统一为 `<encoded_app_slug>__<upstream_tool_name>`：App slug 中每个 `_` 编码为 `_u`，上游工具名保持原样。例如 `reports` 的 `archive__lookup` 与 `reports__archive` 的 `lookup` 分别暴露为 `reports__archive__lookup` 和 `reports_u_uarchive__lookup`，不会发生路由碰撞。资源标识、授权 slug 和 `X-Connector-App` 仍使用原始 slug；缓存工具名由所属 App 和 `rawToolName` 重建。管理员设置工具白名单后，列表和调用两个入口都会执行同一检查，不能通过直接构造工具名绕过。

## 工具加载方式

管理员通过 `Kind.json.spec.toolLoadingMode` 选择工具加载方式。管理后台新增应用时默认使用 `lazy`；切换为 `static` 会弹出确认，提示其会一次性注入全部工具。直接调用 API 且未传该字段时，服务端仍按 `static` 处理：

| 方式     | 行为                                                                                                         | 适用场景                 |
| -------- | ------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `static` | 所有已授权 App 的工具进入共享 `wegent-connectors` MCP，每个任务都能直接看到（Static loading / 静态全局加载） | App 少、使用频率高       |
| `lazy`   | 上游工具 schema 按需加载；Chat 使用 connector Skill，编码类 Shell 和桌面使用轻量发现/调用入口                | App 多、工具重或低频使用 |

完整的 lazy 工具通过带 `X-Connector-App` 请求头的 scoped MCP 端点访问，该端点只列出并允许调用指定 App 的工具；共享 `wegent-connectors` 只返回 `static` App。`keywords` 按子串匹配，包含空格的词组要求所有词同时出现（例如 `钉钉 表格`）；命中后会 preload 对应 Skill 并挂载完整 scoped MCP。未授权 App 在对话内按需提示授权，Wework 继续使用 `connector_auth_required` 卡片。

- Chat 中未命中的 lazy App 通过 `load_skill` 挂载 MCP；显式选择文档 Provider 时直接挂载其已授权、可见且启用的 App，未挂载时不能标记为 ready。
- 云端 Codex/ClaudeCode 中，即使没有关键词或没有命中，lazy App 仍提供 `_wegent_discover__<slug>` 和 `_wegent_call__<slug>` 两个轻量工具。请求头 `X-Connector-Loading: lazy` 让目录不探测上游；discover 返回实际白名单工具、schema 和 `rawToolName`，call 的 `name` 使用该原始上游名字，并执行原有权限检查。ClaudeCode 所有已授权 lazy App 共用短名称 `wca`、`alwaysLoad: true` 的服务器，包括关键词命中和显式 Skill 加载；关键词命中仍预加载完整 schema，其轻量调用入口保持可用。该服务器不带 App scope，列表只包含当前用户可见且已授权的 lazy App。这样即使 slug 达到 100 字符，完整 `mcp__wca___wegent_discover__<slug>` 名称也不超过 Claude 的 128 字符限制。
- 桌面同步使用 `X-Connector-Loading: compact` 读取已安装应用和 Runtime 目录。目录只含 static 工具和 lazy 轻量入口，lazy 上游仅在 discover 时连接。输入框插件列表使用 `X-Connector-Loading: cached`，按完整目录判断可用性。两种后台请求都复用有效缓存。设置页默认向上游实时读取完整目录；模式切换会更新本地 Skill 和工具目录。

管理后台新增应用时，`keywords` 默认填入应用的显示名和标识名；标识名中的 `-`、`_` 会替换为空格（例如 slug `dingtalk_ai_table` 生成 `dingtalk ai table`）。管理员手动修改关键词后，不会再随名称自动变化。

授权提示只在对话内按需出现：待授权的 `static` App 会直接提示；待授权的 `lazy` App 只有在当前消息命中名称或 `keywords` 时才提示。页面不再展示全局“待授权应用数量”Banner；“设置 → 集成”仍可查看和手动授权全部可见应用。

## HTTP API 适配

当连接协议选择 `HTTP API` 时，端点地址表示 API 基础地址。管理员通过 `http_tools` 定义每个工具：

- `name`、`description`：暴露给模型的工具名称与用途。
- `method`、`path`：允许 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`；`path` 必须是相对当前主机的绝对路径引用，不能携带其他域名、查询串或片段。
- `input_schema`：标准 JSON Schema object，Runtime 会在发送请求前再次校验参数。
- `argument_locations`：把参数映射到 `path`、`query` 或 JSON `body`。未显式配置时，GET/DELETE 参数进入 query，其他方法进入 JSON body；路径占位符会自动进行 URL 编码。
- `timeout_seconds`：单次请求超时，范围 1–120 秒。

Backend 不跟随 HTTP 重定向，避免固定请求头被带到其他主机；响应上限为 1 MB。JSON 响应同时转换为 MCP 文本内容和结构化内容，非 2xx 状态会作为 MCP Tool Error 返回。Provider 固定请求头、角色可见性和工具白名单与 MCP 上游使用完全相同的策略。

## 认证边界

Connector 当前支持以下 App 认证方式：

| 类型     | 用途                                           | 凭据位置                                                   |
| -------- | ---------------------------------------------- | ---------------------------------------------------------- |
| `none`   | 上游不需要用户单独授权，或由管理员统一管理身份 | 无用户凭据；可配置管理员固定请求头                         |
| `oauth2` | 上游要求用户级 OAuth 授权                      | 用户 access/refresh token 加密存储在 `ConnectorConnection` |

管理员可配置加密固定请求头，例如内部 API Key 或服务令牌，而无需每个用户单独连接。固定请求头不会通过管理 API 回显；管理 API 只返回是否已配置以及请求头名称。OAuth 2.0 授权使用 `/api/connector-apps/{slug}/oauth/sessions` 和 `/api/connector-apps/oauth/callback`；用户凭据只加密存储在 `ConnectorConnection`，不会通过任何 API 返回。

`none` App 的上游 401/403 是管理员凭据或权限故障，不会过期用户 OAuth 连接，也不会提示用户重新授权。SSE `endpoint` 事件只能使用与配置地址同源、且不含 URL 用户信息的消息地址，防止认证请求被转发到其他主机。

过期但仍有 refresh token 的授权仍视为可用：运行时在下次访问上游前自动续期，对话引导不会误报"需要授权"；只有当 token 端点明确拒绝该 refresh token 时才会清除它，此时连接回到"需要授权"并由对话给出授权链接。Python 工具发现与 Rust 的 `/api/connector-runtime/tools` 都执行这套判定与续期。

凭据存在但当前 `GIT_TOKEN_AES_KEY`/`GIT_TOKEN_AES_IV` 解不开时，属于环境配置故障而不是缺少授权：运行时返回 503 并写入连接的 `lastError`，不会引导用户重复授权，也不会把密文当作令牌发给上游。本地多个 worktree 共用同一个 MySQL 时，各 worktree 的 `GIT_TOKEN_AES_*` 必须指向同一对值，否则后写入的实例能正常使用、先写入的实例会解不开存量凭据。

## 部署配置

生产部署必须保护项目通用敏感数据加密配置 `GIT_TOKEN_AES_KEY` 和 `GIT_TOKEN_AES_IV`。Connector Apps 使用现有 `encrypt_sensitive_data` 机制把固定请求头加密后写入 `Kind.json.spec.providerHeadersEncrypted`。密钥必须由密钥管理系统注入，不能提交到仓库；轮换密钥前需要制定现有加密字段的迁移方案。

```bash
GIT_TOKEN_AES_KEY="$(openssl rand -base64 24 | head -c 32)"
GIT_TOKEN_AES_IV="$(openssl rand -base64 12 | head -c 16)"
```

生产部署必须配置 `CONNECTOR_OAUTH_REDIRECT_URI`，其值必须与 DCR 注册的回调完全一致，例如 `https://wegent.example.com/api/connector-apps/oauth/callback`。生产环境应使用 HTTPS。内部 MCP 可以使用 HTTP，但只能由受信任管理员配置，并应由网络策略限制 Backend 的出站范围。

## 数据与生命周期

- Connector App 定义存储在 `kinds` 表中，`kind = "ConnectorApp"`，`namespace = "system"`，`user_id = 0`，`metadata.name` 对应 app `slug`。所有目录入口只读取该系统 owner 的有效应用，其他 owner 或 namespace 的同名资源不能进入目录。
- App 可声明为 MCP 上游或 HTTP API 上游；主要配置位于 `Kind.json.spec`。
- 管理员固定请求头加密后存储在 `Kind.json.spec.providerHeadersEncrypted`。
- `kinds` 表保存 `ConnectorApp`、`ConnectorConnection` 和 `ConnectorOAuthRegistration`。OAuth 短时会话使用缓存。
- 动态客户端在每个连接器和回调地址首次授权时注册，后续授权复用匹配的注册。用户连接在授权完成时保存 `oauthRegistrationId`，续期使用该 ID 对应的客户端。升级后，缺少绑定的旧动态连接即使 access token 尚未过期，也需要重新授权。
- 共用数据库的环境滚动升级时，先将测试账号和连接器的手动刷新、任务自动刷新都路由到新版实例，并排空旧实例的相关请求，再为该账号重新授权。旧实例不会读取刷新租约，仍可能消费同一份 refresh token。若无法隔离两类请求，等旧实例排空后再测试共享库。待处理两类请求的实例全部升级且旧请求排空后，用同一份授权同时触发两类刷新，确认上游只收到一次令牌交换，再开放其他账号重新授权。
- 如果需要回滚，先暂停新版签发的授权的刷新请求，等处理这些请求的实例恢复读取注册绑定后再开放。
- 管理员从应用卡片删除应用时，会永久移除应用和用户连接。因此删除需要两次确认，且不可恢复。内置应用只在首次成功初始化时创建。重新添加应用后，下一次授权会注册客户端。
- 同一连接器和回调地址在 OAuth 配置和 epoch 稳定时复用一条注册。清除客户端会使旧注册失效，记录保留至应用删除。删除应用时，同一个数据库事务会移除这个应用的全部本地注册，包括历史 epoch 和不同回调地址的注册。
- 如果环境已部署过仍以哈希命名注册的试用版本，先排空该版本的授权写入，再运行注册名称迁移。迁移保留数据库行 ID，现有授权的注册绑定继续有效。
- 最近一次成功发现的工具摘要按用户缓存在 `ConnectorConnection` 的 `toolSummaries` 中；多实例部署共享同一数据库，因此不存在实例本地缓存不一致。动态客户端注册使用共享分布式锁，避免多个实例并发重复注册。
- 完整重新授权清空旧账号工具摘要；普通 token 刷新保留摘要。发现结果和错误按实际请求使用的凭据条件写入，旧账号的延迟响应不能覆盖新账号状态。
- OAuth 回调只允许处理一次，成功会话的轮询保持幂等。落库前重新确认应用身份、可见权限及资源地址；授权期间删除、同名重建、停用或改址的应用不能接收旧会话的授权。
- 修改 MCP 地址或认证方式会使历史注册失效，并删除该应用的旧用户连接，防止旧凭据被发送到新资源。
- 清除 OAuth 客户端后，其注册立即失效。需要重新授权的连接仍会显示，用户重新授权后方可调用工具。
- Connector 的出站请求忽略进程级代理设置。建立连接失败时会在连接层重试 2 次，只覆盖 DNS/TCP/TLS 握手，不会重放已经发出的请求；上游网关某个出口短暂返回无效证书时，重试会重新解析并连接其他出口。重试仍失败时，502 响应会区分为 TLS 证书校验失败、连接失败或超时，便于定位问题，其中鉴权类失败仍按未授权处理。
- App 停用后会立即从用户目录和 Runtime 中消失。
- 管理员可以替换或显式清除固定请求头；留空编辑框默认保留已加密的现值。
- Wework 会在下一次同步时移除不可见或已停用 App 对应的本地生成 Skill。
- Wework 的应用连接区绑定当前账号和后端；切换账号或离开页面后，旧请求和授权结果不能更新新页面。过期连接提供独立的“刷新连接”和“OAuth 授权”操作，刷新失败不会自动打开授权；成功刷新后会重新读取目录并通知本地 Runtime 同步。
- Connector 专用 JWT 只会写入 Executor 私有目录下权限为 `0600` 的运行时文件，不会写入 Codex 配置；子进程每次请求都重新读取，过期后不可使用。
- Wework 云端断开后，Executor 删除运行时短凭证文件、移除 `wegent_apps` MCP 配置和生成的 Connector Skills；本地 Codex 工作流继续可用。

## API 分层

以下路径使用默认 `API_PREFIX=/api`；如果部署配置了其他 API 前缀，请替换为实际值。

- `/api/admin/connector-apps`：管理员目录 CRUD。
- `/api/connector-apps`：当前用户可见目录；响应中的 `connection` 字段只是兼容前端的数据投影，不对应 `connector_connections` 数据行。
- `/api/apps/list`、`/api/apps/read`、`/api/apps/installed`：Wework/Codex app 投影。
- `/api/connector-runtime/token`：用普通云端会话签发最小权限短凭证。
- `/api/connector-runtime/tools`、`/call`：仅接受 Connector 专用 JWT，供 Executor MCP 代理调用。
- `/api/mcp/connectors/sse`：面向 Chat 和云端编码类 Shell 的动态 MCP 端点，按 task token 解析调用者，列表与调用均检查可见性、授权和白名单。默认不带 `X-Connector-App` 时只暴露 `static` App；`X-Connector-Loading: lazy` 请求当前用户已授权的 lazy 轻量入口。带 App scope 时进一步限定为指定 App。桌面编码任务使用设备本地 `wegent_apps` 代理，不重复挂载云端端点。

## 外部服务预检与授权

外部服务可在调用 Wegent 内容 API 前，用 Connector App 的 slug 检查目标用户的 OAuth 授权。例如，钉钉文档使用 `dingtalk_docs`，管理员发布的 OAuth Connector 使用其配置的 slug。

- `GET /api/external/connector-apps/{slug}/authorization` 返回 `slug` 和 `status`。预检只读 Wegent 保存的授权，不联系上游。
- `POST /api/external/connector-apps/{slug}/oauth/start` 返回相同字段。当状态为 `authorization_required` 时，响应还包含 `authorize_url` 和 `expires_at`（Unix 秒）。链接有效期为 10 分钟，使用部署的 `FRONTEND_URL`，如有 Web 子路径也应包含在该配置中。

| `status` | 外部服务行为 |
| --- | --- |
| `authorized` | 可以继续调用内容 API。包括仍可用 refresh token 续期的连接。 |
| `authorization_required` | 调用授权接口，将链接展示给目标用户。 |
| `not_required` | Connector 无需用户 OAuth，可以继续调用内容 API。 |

调用方使用 `X-API-Key`。服务 API Key 通过 `wegent-username` 指定目标用户，个人 API Key 则绑定其所有者。外部应用的后端应从自己的登录身份确定目标用户名。不存在、停用或对用户不可见的 Connector 返回 `404`。使用 Bearer 等非 OAuth 凭据的 Connector 在两个接口均返回 `422`。

用户打开链接后，使用绑定的 Wegent 账号登录并确认授权，再完成上游 OAuth。凭据保存在 Wegent。用户返回后，外部服务重新调用预检，确认 `authorized` 后再请求内容。预检只覆盖 Connector App 的 OAuth 授权，历史个人 MCP URL 和具体文档的访问权限由各自的流程处理。

## 内置钉钉 Connector Apps

钉钉文档、表格、AI 表格、知识库由钉钉托管固定的 OAuth MCP 地址，用户不需要粘贴个人 URL。后端启动时（`CONNECTOR_BUILTIN_APPS_ENABLED=True`）会补齐缺失的应用定义：

| slug               | 名称         | MCP 地址                                           |
| ------------------ | ------------ | -------------------------------------------------- |
| `dingtalk_docs`    | 钉钉文档     | `https://mcp-gw.dingtalk.com/oauth/server/doc`     |
| `dingtalk_sheet`   | 钉钉表格     | `https://mcp-gw.dingtalk.com/oauth/server/sheet`   |
| `dingtalk_aitable` | 钉钉 AI 表格 | `https://mcp-gw.dingtalk.com/oauth/server/aitable` |
| `dingtalk_wiki`    | 钉钉知识库   | `https://mcp-gw.dingtalk.com/oauth/server/wiki`    |

`CONNECTOR_BUILTIN_APPS_ENABLED` 默认开启。Rust 和 Python 初始化共用 `shared/data/builtin-connector-apps.json` 清单，不依赖开发环境 YAML 初始化，并由拥有数据库初始化的一方执行首次 bootstrap。首次 bootstrap 会在一个事务内创建缺失的系统应用并写入 `builtin_connector_apps_initialized` 完成标记；成功后初始化不再读取目录，后续管理员的停用、加载方式和关键词设置会保留，已有相同地址的系统应用也不会重复创建。删除内置应用后不会在下一次启动时自动重建；如需恢复，需要管理员显式重建，或删除完成标记后重新执行 bootstrap。`CONNECTOR_BUILTIN_APPS_ENABLED=False` 只用于跳过后续初始化，不会恢复已删除应用。

这四个服务不再使用 provider 配置弹窗，也不再注入"打开配置弹窗"的引导。内置 App 默认使用 `toolLoadingMode: lazy`，并带有钉钉服务关键词；消息命中关键词时提前 preload 对应 `wegent-connector-<slug>` Skill，否则由模型按需 `load_skill`。未授权时仍由对话内的 Connector 授权链接引导。OAuth 授权、工具发现和白名单校验保持原有 Connector 流程不变。Wegent Web 的"设置 → 集成"不再展示钉钉 provider 卡片，改用"应用连接"卡片。

授权列表依赖当前这条消息（懒加载应用只有命中关键词才会出现），因此它被追加到当轮用户消息的 `<wegent_connector_apps>` 块中，而不是系统提示词：续跑的会话（Claude Code `--resume`、Codex thread）会保留首轮的系统提示词，否则列表会被固定在会话的第一条消息上。

**历史 API Key 配置保持兼容**：如果用户此前为这些服务保存过个人 Streamable HTTP 地址（形如 `https://mcp-gw.dingtalk.com/server/<token>?key=<key>`），运行时仍保留 Skill 的 `mcpServers` 占位符并在构建请求时沿用该地址，不会要求重新授权，对话引导也不会提示授权。只有没有个人地址时，工具才来自 Connector App；一旦该 Connector App 完成 OAuth 授权，则由它接管工具面，避免同一批工具重复暴露。

这个设计不使用 Codex 的原生 `codex_apps` Server。原生 Server 的 ChatGPT 认证和远端 App 目录属于 Codex 自身能力；Wegent 在 Executor 边界统一转换成标准 MCP，因此上游无论是 MCP 还是 HTTP API，都无需修改或登录 Codex。

## 个人 MCP 与局部同步

登录用户可以向 `POST /api/connector-apps/personal` 提交仅包含 `url` 的 JSON 对象。Backend 对公网 HTTPS 服务执行 OAuth 发现，要求支持动态客户端注册。地址不可包含用户信息、查询参数或片段。需要预注册的服务仍由管理员配置。

Backend 在现有 `kinds` 中保存 `PersonalConnectorApp` 和用户关联 `PersonalConnectorLink`。同一用户重复提交相同地址时复用原定义。分享的智能体通过 `X-Connector-App` 引用服务，接收人可读取服务信息并建立自己的授权。服务地址中不得放入凭据。运行时按当前用户读取授权，断开只影响该用户。

个人服务默认按需加载。Wework 续期运行时令牌时无需重建目录。授权变化后按应用查询，Executor 用 `appScope` 更新单个应用，空列表只移除该应用。Backend 合并同一授权的并发工具发现。配置 Redis 后可跨实例协调发现，并限制同一来源的并发。Redis 不可用时仅保留进程内限制。

共享详情仅向有委托权限的接收人返回主机器人引用的连接器标识。展开“管理我的连接”后，客户端每批查询最多 32 个标识，分别展示当前用户的授权状态。客户端每 15 分钟独立同步目录，令牌续期不触发目录同步。
