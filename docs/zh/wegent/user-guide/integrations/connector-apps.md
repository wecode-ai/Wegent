---
sidebar_position: 4
---

# 应用连接

Connector Apps 让管理员把 MCP 服务或 HTTP API 发布给 Wegent 智能体使用。应用需要 OAuth 时，用户可以在 Wegent Web 的“设置 → 集成”、Wework 的连接设置页或对话中的授权卡片完成授权。Wework 连接到 Wegent 服务端后会同步这些能力到本地 Codex。

## 管理员配置

1. 进入 Wegent Web 的 **系统管理 → 应用连接**。
2. 创建应用并填写唯一 `slug`、名称、描述和图标。工具会以 `<slug>__<tool>` 的形式出现在运行时中。
3. 选择连接协议：
   - **MCP**：填写 Streamable HTTP 或 SSE 端点。
   - **HTTP API**：填写 API 基础地址，并为每个工具配置 method、path、JSON Schema 和参数位置。
4. 选择认证方式：**None** 适合无需用户单独授权的系统，可配合管理员托管的固定请求头；**OAuth 2.0** 使用标准 MCP OAuth 完成用户授权，可选填 scope。
5. 设置可见范围和工具白名单。白名单会同时限制工具发现和工具调用。
6. 选择按需加载（`lazy`）或静态加载（`static`），并配置用于对话命中的关键词。保存后可使用工具发现或测试入口验证配置；OAuth 应用需要先授权。

固定请求头不会在管理 API 或页面中明文回显。编辑应用时留空会保留已加密的固定请求头，也可以显式清除后重新填写。

## 私有部署 Activepieces 连接器

已有部署升级前，请备份旧目录 `piece-runtime/` 下的本地文件。首次用新配置启动前，将默认路径下的 `.env`、`oauth-clients/`、`library/` 和 `directory/private/` 迁到 `packages/activepieces/runtime/` 下的对应位置，保留原有访问权限。已通过环境变量指定外部绝对路径的文件可留在原处。

个人助理和组织应用共用安装服务和 `piece-runtime`。用户可在 Wework 助理里自行安装已审核的工具。需要向组织发布应用、指定角色或配置共享 OAuth 客户端时，由管理员在 Wegent 中操作。

在 **全部** 中可搜索随部署提供的完整本地目录。目录文件有固定版本，搜索和安装都不依赖 Activepieces 云端 API。只有安装新版本时，安装服务才从公共 npm 下载所选版本。**已安装** 里的版本保留在本地，断开外网后仍可查看和配置。调用远程工具仍需访问目标服务。

### 助理的个人连接器

用户在 **我的助理 → 助理详情 → 管理助理 → 连接 → 连接器市场** 选择工具并安装。每个安装绑定账号、助理、固定版本和选定工具。凭据按安装分别加密保存。个人安装不会把工具开放给其他助理或普通任务。用户可以在助理私聊中调用工具，也可以给支持的查询单独设置变化提醒。

部署时一次性启用安装服务和运行时。发行版提供两份文件。

- `directory/activepieces.jsonl` 负责本地搜索。更新目录不会给新代码授予执行权限。
- `directory/personal.json` 是平台维护者审查过的个人能力清单。预置包引用对应镜像版本。其他条目锁定 npm 包版本、归档完整性、解包代码的 SHA-256 和只读工具。远程工具还要限定认证字段、目标主机、请求方法和允许的返回字段。个人凭据表单使用包声明的字段。需要访问令牌时用户须自行提供令牌，个人安装不继承组织的 OAuth 客户端。

例如要增加一个兼容的列表查询，维护者先在隔离环境检查包和它的网络访问，再将上述限制写入清单。工具可附带 `changes` 声明。用 `{"path":"/updated_at"}` 比较单个对象的版本，用 `{"path":"/data","id":"/id"}` 检查列表新增，增加 `"version":"/updated_at"` 还能识别每条记录的修改。列表一次最多 128 条，标识必须唯一。只比较查询实际返回的记录，不会遍历厂商所有分页。变化检测使用定期只读查询，不运行厂商的原生触发器。

在安装服务上以只读方式挂载包含两份文件的整个 `/app/directory` 目录，只有可信维护者可原子替换其中的文件。已有安装仍引用原版本。新安装按清单和目录共同认可的版本生效，首次按需下载，已验证的相同发布包可以共用。目录与清单不匹配的版本无法新装。平台仍需通过独立进程和部署级出站策略隔离执行环境，不要将未经审查的包加入可信清单。
对于只有网页的内部系统，可以将受审查的站点读取器和私有 Activepieces 动作一起部署。使用发布命令的可选参数把描述文件写到安装服务读取的 `directory/private/`。用户在独立浏览器中亲自登录，凭个人只读密钥自行安装。参见仓库中的 `packages/activepieces/browser/README.zh.md`。

### 管理员安装，用户直接使用

1. 管理员打开 **系统管理 → 应用连接 → 连接器市场**，按应用名或包名搜索，例如 `WordPress`。
2. 核对版本，点击 **安装**。Wegent 校验包名、版本和完整性。安装后，用户暂时还不能使用。
3. 填写接收请求的 API 域名，例如 `blog.example.com`。选择 **Get Post by ID**，只保留 `id` 和 `title`。仅本地工具可留空域名。
4. 确认信任该版本和目标服务，在 **更多设置** 核对使用范围和请求方式，点击 **确认并启用**。
5. 用户在 Wework 的 **设置 → 集成 → 外部系统 → 应用连接** 找到 WordPress，填写自己的站点地址、用户名和应用密码。
6. 新建任务，输入“查一下 WordPress 第 4 号文章的标题”。用户只能读取自己有权访问的文章。

目录中的应用需满足下文的包格式、认证方式和只读工具要求才能启用。若不兼容，界面会说明原因。

### 更新本地目录

日常搜索和安装不需要运行脚本。要同步新连接器或新版本，维护者在有公网权限的隔离环境中，使用 Node.js 22.15 或更高版本，从仓库根目录执行以下命令。首次准备环境时运行一次 `npm ci --ignore-scripts`。

```bash
cd packages/activepieces/runtime
npm ci --ignore-scripts
npm run update-directory -- --check
npm run update-directory
```

第一条更新命令只预览变更。第二条将新目录写入 `directory/activepieces.jsonl`。脚本从 npm 的 Activepieces 组织查找包，复用未改变的版本，校验新包的完整性，并在权限受限的子进程中加载包以提取工具和认证字段。预览也需要检查新包。请使用不含生产凭据、限制网络访问的隔离环境，审核目录差异后再分发。不要向安装服务授予目录写权限。

Compose 将整个目录只读挂载到安装服务。用审核后的文件原子替换部署目录中的同名文件，下次搜索即可看到新目录，无需重启。多台主机应使用同一份目录。刷新失败时保留原文件，已安装的版本和用户授权不会被自动更改。回退时换回之前的目录文件即可。

如果刷新时提示 `activepieces.jsonl.pending` 已存在，先确认所有主机上的更新任务都已停止，再清理中断任务留下的临时文件。

### 启动并验证

1. 准备包含私有连接器功能的 Wegent 后端和前端镜像。使用 Docker Compose 2.24 或更高版本，并沿用现有 Wegent 配置，包括下文所述的加密密钥。在仓库根目录的 `.env` 中设置 `PIECE_RUNTIME_KEY`，用 `openssl rand -hex 32` 生成独立随机值。请妥善保管，避免将密钥提交到仓库或输出到日志。
2. 默认使用 `packages/activepieces/runtime/profiles.example.json`。生产部署请复制到配置目录，并用 `PIECE_PROFILES_PATH` 指向该文件的宿主机绝对路径。保留要发布的应用和 `tools`，使用唯一的 `ap-` 前缀标识。可通过 `allowed_roles` 限制角色，例如 `["admin"]`。省略或留空时，所有登录用户都能看到启用的应用。
3. 在仓库根目录执行以下命令。附加配置将后端、安装服务和执行服务接入专用网络，不向宿主机发布安装和执行端口。

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.pieces.yml up -d --build
   ```

4. 在 **系统管理 → 应用连接 → 私有连接器** 启用 **Math**。在对话中明确指定工具 `ap-math__addition_math`，输入 `first_number=12` 和 `second_number=30`，检查工具记录中的结果是否为 `42`。这个动作无需外部账号。
5. 按需启用其他应用。用户可直接在 [Wework 桌面端](#wework-connections)连接账号，也可在 Wegent 网页的 **设置 → 集成 → 应用连接** 选择 **添加凭据** 或 **OAuth 授权**。选择 **更换凭据** 时需要重新填写全部字段。

示例只包含经过审核的只读动作。GitHub 和 GitLab 访问 GitHub.com 和 GitLab.com，可读取仓库或项目中的指定事项。Slack 支持查询频道详情，Notion 支持读取页面属性，Jira Cloud 支持查询工单，Google Sheets 支持读取电子表格元数据。当前不支持自建 GitLab 地址、任意 API 请求或写入动作。

Compose 会自动创建 `piece-marketplace` 持久卷，安装服务可写，执行服务只读。非 Compose 部署将后端的 `PIECE_INSTALLER_URL` 指向内部安装服务，在安装服务设置 `PIECE_LIBRARY_DIR`，在各执行副本设置 `PIECE_MARKETPLACE_DIR`，挂载同一份内容。三个服务共用 `PIECE_RUNTIME_KEY`。下载新版本时，安装服务只需访问 `registry.npmjs.org`，无需用户凭据。启用后，工具调用会在隔离子进程中执行第三方代码。请同时配置容器出站策略。

### 可选的离线导入、升级和回滚

使用市场时可跳过手工发布。若无法访问公共网络或需要独立审核，可继续用单独的本地版本库。市场版本库和手动导入的版本库各可存放 128 个已发布版本。

**1. 部署方准备版本库。** Compose 默认把宿主机的 `packages/activepieces/runtime/library` 只读挂载给执行服务。可用 `PIECE_LIBRARY_PATH` 指定其他绝对路径。非 Compose 部署在运行时设置 `PIECE_LIBRARY_DIR`。只允许受信任的发布者写入此目录，确保所有执行副本能读到同一份文件，文件系统支持硬链接。目录内保留各版本的清单和包，最多 128 个版本。

**2. 审核包和动作。** 在隔离的发布环境使用 Node.js 22.15+ 和 jq。先核对包来源、完整性、许可和源码，检查动作的认证、出站地址、请求次数和返回字段。`inspect` 会执行包的初始化代码，子进程无法安全运行任意不可信 JavaScript。以下示例使用仓库锁定的开发依赖 JSON 0.2.3，生产镜像不含该包。

```bash
cd packages/activepieces/runtime
npm ci --include=dev --ignore-scripts --no-audit --no-fund
work=$(mktemp -d)
pkg="$PWD/node_modules/@activepieces/piece-json"
node import.mjs inspect "$pkg" > "$work/inspection.json"
jq '{name, version, auth, actions, review}' "$work/inspection.json"
```

**3. 发布已审核的动作。** 确认清单后，从 `review` 保留包名、版本和文件摘要，明确填写工具列表。以下示例使用默认挂载目录。若另设了 `PIECE_LIBRARY_PATH`，请替换最后一个参数。

```bash
jq '.review + {tools: ["convert_text_to_json"]}' "$work/inspection.json" > "$work/review.json"
node import.mjs publish "$pkg" "$work/review.json" "$PWD/library"
```

命令返回版本摘要 `digest`。包或审核策略变化都会产生新摘要。发布不会改动已启用的应用。其他包只需把 `pkg` 换成已审核、解包后的目录，再按其检查结果选择工具。远程动作还需限定主机、方法和输出字段。例如为 GitHub 的检查结果补充以下字段，保留原有的 `piece`、`version`、`bundleSha256`。

```json
{
  "tools": ["get_repository"],
  "auth": { "type": "SECRET_TEXT" },
  "host": "api.github.com",
  "method": "GET",
  "outputs": { "get_repository": ["id", "full_name"] }
}
```

**4. 管理员启用。** 在 **系统管理 → 应用连接 → 导入本地版本** 选择版本，核对摘要，填写名称和唯一的 `ap-` 标识，设置可见范围并勾选工具，点击 **导入并启用**。用户在 **设置 → 集成 → 应用连接** 查看应用或连接自己的账号。用 `ap-json` 导入示例后，可调用 `ap-json__convert_text_to_json`，输入 `{"text":"42"}`，预期返回 `42`。

**5. 切换版本。** 在 **管理版本** 选择同一包的新版或旧版，核对工具和认证后确认。更改已发布配置、升级、回滚或停用均会作废旧授权，用户需重新连接。保留旧文件即可回滚。下架前先停用所有引用该版本的应用，再移除对应清单和包。运行时离线时仍可停用。

**发布中断后如何恢复。** 在同一发布环境再次发布时，工具会回收能确认原进程已退出的本地暂存文件。无法确认归属的文件会保留。

发布时，`.cjs` 包会先于同一摘要的 `.json` 清单出现。**无论版本库是否已满，手动检查或清理文件前，都要暂停所有写入该版本库的发布任务，确认各主机上均无发布进程运行。** 在整个清理过程中保持暂停。

1. 清理遗留的 `*.pending` 和 `*.pending.data` 暂存文件。
2. 逐个核对疑似孤立的 `.cjs` 包。只有确认同一摘要的 `.json` 清单不存在，且没有应用引用该版本时，才将包移出版本库。
3. 清理完成后恢复发布。

支持独立的 Activepieces v2 CommonJS 包，包大小上限 8 MiB，清单上限 128 KiB。每个版本最多开放 128 个面向 AI 的只读、幂等动作。参数支持文本、数字和复选框，默认仅使用必填参数。远程动作需限制在一次发往指定主机的 HTTPS 请求，文本参数限单个标识符。对象输出需选定字段。可选单令牌、基础认证、简单多字段凭据或 OAuth。需要写操作、多步换取安装令牌、私钥签名或动态参数的动作不能直接导入。

### 个人令牌和 OAuth

示例使用用户提供的令牌或多字段凭据，例如 Jira Cloud 的站点地址、邮箱和 API 令牌。Wegent 按用户加密存储，执行服务不持久化凭据。请使用最小权限的令牌。手工填写的短期令牌过期后需要更换。

若要自动续期，请在相应平台为本部署注册 OAuth 应用，让每位用户分别授权。回调地址必须与后端的 `CONNECTOR_OAUTH_REDIRECT_URI` 完全一致，例如 `https://wegent.example.com/api/connector-apps/oauth/callback`。该地址应路由到 Wegent 后端。请将回调地址及客户端密钥作为环境变量仅注入后端。Compose 可通过 `PIECE_OAUTH_ENV_FILE` 指向受保护的环境文件，默认读取可选的 `packages/activepieces/runtime/.env`。

在线导入的 `OAUTH2` 版本可在导入前配置客户端。将 `<digest>.json` 放到仅后端可读的 `PIECE_OAUTH_PATH` 目录，默认是 `packages/activepieces/runtime/oauth-clients`。非 Compose 部署设置 `WEGENT_PIECE_OAUTH_DIR`。文件顶层使用 `client` 和 `client_secret`，其中 `client` 沿用下方示例的 `oauth` 字段内容并去掉 `client_secret_env`。公共客户端设置 `token_auth_method` 为 `none`、启用 PKCE，并省略密钥。限制文件权限并原子替换，勿将密钥放入版本库。轮换密钥无需重启。变更客户端 ID、端点或权限范围后，需重新发布应用配置。首次导入时没有该文件则使用个人访问令牌。

例如，启用 Google Sheets API 后，将示例文件中 `ap-sheets` 的 `fields` 删除，在同一对象中加入以下 `oauth` 配置。将 `client_id` 换成已注册的 Web 应用 ID，使用后端环境变量 `PIECE_OAUTH_GOOGLE_SECRET` 提供密钥。能否续期取决于平台是否颁发刷新令牌。

```json
{
  "oauth": {
    "client_id": "YOUR_CLIENT_ID.apps.googleusercontent.com",
    "client_secret_env": "PIECE_OAUTH_GOOGLE_SECRET",
    "authorization_endpoint": "https://accounts.google.com/o/oauth2/v2/auth",
    "token_endpoint": "https://oauth2.googleapis.com/token",
    "scope": "https://www.googleapis.com/auth/spreadsheets.readonly",
    "pkce": true,
    "token_auth_method": "client_secret_post",
    "authorization_params": { "access_type": "offline", "prompt": "consent" }
  }
}
```

### 负载均衡和升级

- 非 Compose 部署需要在后端设置 `PIECE_RUNTIME_URL` 和 `PIECE_RUNTIME_KEY`。服务地址指向内网入口，例如 Kubernetes Service 或反向代理。所有执行副本使用相同镜像和服务密钥，所有后端副本使用相同配置和加密密钥。跨主机传输使用 TLS，限制入口只允许后端访问，并限制执行服务的出站目标。使用静态预设时，另设 `WEGENT_PIECE_PROFILES_FILE`。
- 执行服务无状态，无需粘性会话。每次调用启动一个短时子进程，结束后退出。每个副本的 `PIECE_RUNTIME_CONCURRENCY` 默认是 4，三个副本至多并发执行 12 个动作。用 `GET /healthz` 检查存活状态，按并发量和内存监控结果扩容。负载均衡器可优先分配给活动请求较少的实例。查询版本库的进程使用独立额度，每个副本最多额外启动 4 个。
- 还要考虑后端的并发限制。每个后端进程允许每个用户同时调用 8 次，同一目标地址同时调用 32 次。启用 Redis 协调时，同一目标地址跨后端的上限为 128 次。Kubernetes Service 按连接分流，HTTP 长连接可能导致负载不均。需要按请求分流时，可在服务前配置七层代理，优先选择活跃请求少的实例。
- 单个实例满载时返回 `429 busy`，该请求尚未执行，可稍后重试。子进程的执行时限为 20 秒。超时或连接中断时结果可能未知，请关闭代理对工具请求的自动重放。
- 如果部署配置与已启用的版本不一致，Wegent 会暂停调用。管理员可以重新启用以发布新配置，或选择停用以作废旧授权。两种操作都会使旧授权失效，即使日后回滚配置也不会恢复。停用时无需连接执行服务。
- 移除或替换静态预设前，先在管理页停用该应用以作废旧授权。仅从配置文件移除条目会隐藏应用，恢复原配置后旧授权可能重新生效。后端重启时重新加载配置。条目无效或名称重复时，后端禁用受影响的条目，并在日志中记录从 0 开始的条目序号。配置文件无法解析、服务地址或共享密钥无效时，所有私有连接器暂停使用。
- 升级镜像内置的动作包时，先停用受影响的应用，等所有副本切换到新镜像后再启用。Wegent 在启用时校验动作和凭据字段，并固定动作版本。重新启用后，相关用户需要重新连接。

## 用户可见性

Backend 根据管理员配置的可见范围返回应用；OAuth 授权只属于当前用户，不会共享给其他用户：

- `visibility: all` 的应用对所有登录用户可见。
- `visibility: roles` 的应用只对 `allowed_roles` 中的角色可见。
- 停用应用后，它会从用户目录和运行时工具列表中消失。
- 修改应用的 MCP 地址或认证方式后，旧连接会被移除，需要重新授权。

## 在网页端管理授权

在 **设置 → 集成 → 应用连接** 中查看当前账号的应用授权。标记为 **需要刷新** 的应用仍可续期，任务用到该应用时会自动尝试刷新授权，也可以点击 **刷新** 立即续期。如果授权已撤销或无法续期，点击 **OAuth 授权** 重新连接。

授权完成后，在结果页点击 **关闭窗口** 返回 Wegent。

<a id="wework-connections"></a>

## 在 Wework 中使用

管理员在 Wegent 网页端发布应用后，普通用户无需打开 Wegent 网页。

1. 连接到同一服务，在 **设置 → 集成 → 外部系统 → 应用连接** 找到应用。
2. 如果显示 **OAuth 授权**，点它并在浏览器确认。如果显示 **添加凭据**，点它并按提示填写，随后点 **保存**。**凭据已保存** 表示服务端已加密保存凭据。需要更新或移除时，在原处选 **更换凭据** 或 **断开连接**。
3. 同步完成后，点 **新对话**，写明应用名和任务。第三方应用会在调用时验证凭据。不要将密码或令牌发到对话里。

Wework 连接 Wegent 服务端后，会同步当前用户可见且可调用的 Connector Apps：

- Executor 注册本地 MCP Server `wegent_apps`。
- 每个应用会生成一个 Wegent 托管的本地 Skill。
- Codex 只能看到工具名称和 schema，不会接触管理员固定请求头。
- 若任务中弹出授权卡片，点 **连接应用**，按提示保存凭据或在浏览器完成 OAuth 授权。同步后任务会从中断处继续。
- 支持续期的 OAuth 连接过期后可自动刷新。明确撤销的授权需要重新连接。临时上游故障或凭据解密配置错误不会被当作缺少授权。

如果服务端连接断开，Wework 会移除 Connector 专用短期凭证、`wegent_apps` MCP 配置和自动生成的 Connector Skills。

## 数据与部署注意事项

Connector App 定义存储在 `kinds` 表中，使用 `kind = "ConnectorApp"`、`namespace = "system"`。管理员固定请求头会加密后写入 `Kind.json.spec.providerHeadersEncrypted`。

生产环境必须保护通用敏感数据加密密钥 `GIT_TOKEN_AES_KEY` 和 `GIT_TOKEN_AES_IV`，并为 OAuth 配置 `CONNECTOR_OAUTH_REDIRECT_URI`。固定请求头和用户 token 使用项目现有加密机制保存。

内置钉钉文档、表格、AI 表格和知识库默认开启，并使用按需加载。删除应用会物理移除定义及所有用户连接；内置应用在下次后端启动时补回，管理员停用的应用则保持停用。

如果旧连接在升级后显示「已过期」且无法刷新，请在「设置 → 集成」重新授权该应用。

更多架构、数据表和安全边界请参阅 [Connector Apps 架构与部署](../../developer-guide/connector-apps.md)。
