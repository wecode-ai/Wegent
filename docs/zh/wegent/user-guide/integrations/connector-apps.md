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

每套 Wegent 可以共用一个独立的 `piece-runtime` 服务。它直接运行镜像里锁定版本的 Activepieces 包，无需部署 Activepieces 平台或连接其云服务。启用应用时，Wegent 读取动作目录，之后由后端管理授权并在调用时把必要凭据交给执行服务。需要访问第三方的动作仍会向对应平台发送请求。

### 启动并验证

1. 准备包含私有连接器功能的 Wegent 后端和前端镜像。使用 Docker Compose 2.24 或更高版本，并沿用现有 Wegent 配置，包括下文所述的加密密钥。在仓库根目录的 `.env` 中设置 `PIECE_RUNTIME_KEY`，用 `openssl rand -hex 32` 生成独立随机值。请妥善保管，避免将密钥提交到仓库或输出到日志。
2. 默认使用 `piece-runtime/profiles.example.json`。生产部署请复制到配置目录，并用 `PIECE_PROFILES_PATH` 指向该文件的宿主机绝对路径。保留要发布的应用和 `tools`，使用唯一的 `ap-` 前缀标识。可通过 `allowed_roles` 限制角色，例如 `["admin"]`。省略或留空时，所有登录用户都能看到启用的应用。
3. 在仓库根目录执行以下命令。附加配置只给后端和运行时加入专用网络，不向宿主机发布执行端口。

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.pieces.yml up -d --build
   ```

4. 在 **系统管理 → 应用连接 → 私有连接器** 启用 **Math**。在对话中明确指定工具 `ap-math__addition_math`，输入 `first_number=12` 和 `second_number=30`，检查工具记录中的结果是否为 `42`。这个动作无需外部账号。
5. 按需启用其他应用。用户在 **设置 → 集成 → 应用连接** 选择 **添加凭据** 或 **OAuth 授权**。个人凭据只在调用时由平台验证。选择 **更换凭据** 时需要重新填写全部字段。

示例只包含经过审核的只读动作。GitHub 和 GitLab 访问 GitHub.com 和 GitLab.com，可读取仓库或项目中的指定事项。Slack 支持查询频道详情，Notion 支持读取页面属性，Jira Cloud 支持查询工单，Google Sheets 支持读取电子表格元数据。当前不支持自建 GitLab 地址、任意 API 请求或写入动作。添加新能力需要审核包版本、目标主机、输入和输出字段，在 `piece-runtime/policies.mjs` 中声明动作并重新构建镜像。

### 个人令牌和 OAuth

示例使用用户提供的令牌或多字段凭据，例如 Jira Cloud 的站点地址、邮箱和 API 令牌。Wegent 按用户加密存储，执行服务不持久化凭据。请使用最小权限的令牌。手工填写的短期令牌过期后需要更换。

若要自动续期，请在相应平台为本部署注册 OAuth 应用，让每位用户分别授权。回调地址必须与后端的 `CONNECTOR_OAUTH_REDIRECT_URI` 完全一致，例如 `https://wegent.example.com/api/connector-apps/oauth/callback`。该地址应路由到 Wegent 后端。请将回调地址及客户端密钥作为环境变量仅注入后端。Compose 可通过 `PIECE_OAUTH_ENV_FILE` 指向受保护的环境文件，默认读取可选的 `piece-runtime/.env`。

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

- 非 Compose 部署需要在后端设置 `WEGENT_PIECE_PROFILES_FILE`、`PIECE_RUNTIME_URL` 和 `PIECE_RUNTIME_KEY`。服务地址指向内网入口，例如 Kubernetes Service 或反向代理。所有执行副本使用相同镜像和服务密钥，所有后端副本使用相同配置和加密密钥。跨主机传输使用 TLS，限制入口只允许后端访问，并限制执行服务的出站目标。
- 执行服务无状态，无需粘性会话。每次调用启动一个短时子进程，结束后退出。每个副本的 `PIECE_RUNTIME_CONCURRENCY` 默认是 4，三个副本至多并发执行 12 个动作。用 `GET /healthz` 检查存活状态，按并发量和内存监控结果扩容。负载均衡器可优先分配给活动请求较少的实例。
- 还要考虑后端的并发限制。每个后端进程允许每个用户同时调用 8 次，同一目标地址同时调用 32 次。启用 Redis 协调时，同一目标地址跨后端的上限为 128 次。Kubernetes Service 按连接分流，HTTP 长连接可能导致负载不均。需要按请求分流时，可在服务前配置七层代理，优先选择活跃请求少的实例。
- 单个实例满载时返回 `429 busy`，该请求尚未执行，可稍后重试。子进程的执行时限为 20 秒。超时或连接中断时结果可能未知，请关闭代理对工具请求的自动重放。
- 如果部署配置与已启用的版本不一致，Wegent 会暂停调用。管理员可以重新启用以发布新配置，或选择停用以作废旧授权。两种操作都会使旧授权失效，即使日后回滚配置也不会恢复。停用时无需连接执行服务。
- 移除或替换配置前，先在管理页停用该应用以作废旧授权。仅从配置文件移除条目会隐藏应用，恢复原配置后旧授权可能重新生效。后端重启时重新加载配置。条目无效或名称重复时，后端禁用受影响的条目，并在日志中记录从 0 开始的条目序号。配置文件无法解析、服务地址或共享密钥无效时，所有私有连接器暂停使用。
- 升级动作包时，先停用受影响的应用，等所有副本切换到新镜像后再启用。Wegent 在启用时校验动作和凭据字段，并固定动作版本。重新启用后，相关用户需要重新连接。

## 用户可见性

Backend 根据管理员配置的可见范围返回应用；OAuth 授权只属于当前用户，不会共享给其他用户：

- `visibility: all` 的应用对所有登录用户可见。
- `visibility: roles` 的应用只对 `allowed_roles` 中的角色可见。
- 停用应用后，它会从用户目录和运行时工具列表中消失。
- 修改应用的 MCP 地址或认证方式后，旧连接会被移除，需要重新授权。

## 在网页端管理授权

在 **设置 → 集成 → 应用连接** 中查看当前账号的应用授权。标记为 **需要刷新** 的应用仍可续期，任务用到该应用时会自动尝试刷新授权，也可以点击 **刷新** 立即续期。如果授权已撤销或无法续期，点击 **OAuth 授权** 重新连接。

授权完成后，在结果页点击 **关闭窗口** 返回 Wegent。

## 在 Wework 中使用

Wework 连接 Wegent 服务端后，会同步当前用户可见且可调用的 Connector Apps：

- Executor 注册本地 MCP Server `wegent_apps`。
- 每个应用会生成一个 Wegent 托管的本地 Skill。
- Codex 只能看到工具名称和 schema，不会接触管理员固定请求头。
- 未授权应用通过授权卡片或连接设置页连接；授权完成后，等待本地能力同步再继续被中断的步骤。
- 过期连接可自动刷新；明确撤销的授权需要重新连接。临时上游故障或凭据解密配置错误不会被当作缺少授权。

如果服务端连接断开，Wework 会移除 Connector 专用短期凭证、`wegent_apps` MCP 配置和自动生成的 Connector Skills。

## 数据与部署注意事项

Connector App 定义存储在 `kinds` 表中，使用 `kind = "ConnectorApp"`、`namespace = "system"`。管理员固定请求头会加密后写入 `Kind.json.spec.providerHeadersEncrypted`。

生产环境必须保护通用敏感数据加密密钥 `GIT_TOKEN_AES_KEY` 和 `GIT_TOKEN_AES_IV`，并为 OAuth 配置 `CONNECTOR_OAUTH_REDIRECT_URI`。固定请求头和用户 token 使用项目现有加密机制保存。

内置钉钉文档、表格、AI 表格和知识库默认开启，并使用按需加载。删除应用会物理移除定义及所有用户连接；内置应用在下次后端启动时补回，管理员停用的应用则保持停用。

如果旧连接在升级后显示「已过期」且无法刷新，请在「设置 → 集成」重新授权该应用。

更多架构、数据表和安全边界请参阅 [Connector Apps 架构与部署](../../developer-guide/connector-apps.md)。
