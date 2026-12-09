---
sidebar_position: 11
---

# 外部知识库 MCP

[English](../../en/developer-guide/external-knowledge-mcp.md) | 简体中文

外部知识库 MCP 为受信任的外部系统提供知识库列表、目录节点列表、文档解析内容读取、原文件下载凭证和内容检索能力。它面向业务方集成场景：先查询当前用户可访问的知识库，再浏览目录、读取文档内容或指定知识库搜索内容。

## 端点

外部知识库 MCP 默认不暴露。部署方必须显式开启：

```env
EXTERNAL_KNOWLEDGE_MCP_ENABLED=true
```

开启后挂载在 Backend：

| 路径 | 用途 |
| --- | --- |
| `/mcp/knowledge-external` | 服务元信息 |
| `/mcp/knowledge-external/health` | 健康检查 |
| `/mcp/knowledge-external/sse` | Streamable HTTP MCP transport |
| `/mcp/knowledge-external/documents/{document_id}/file` | 文档原文件下载 |

如果配置了 `API_PREFIX=/api`，Backend 也会注册 `/api/mcp/knowledge-external`。Backend 主应用 lifespan 只会在外部知识库 MCP 开启时启动 `external_knowledge_mcp_server.session_manager.run()`。如果只创建挂载应用而没有进入 session manager，Streamable HTTP 并发请求会出现 task group 未初始化问题。

## 架构概览

外部知识库 MCP 是 Backend 内的独立挂载应用，入口、鉴权、限流、工具执行和数据访问分层如下：

```mermaid
flowchart LR
    caller[外部调用方] --> gateway[API Gateway / Ingress allowlist]
    gateway --> app[Backend external knowledge MCP app]
    app --> middleware[鉴权与限流 middleware]
    middleware --> mcp[FastMCP transport 和 tools]
    mcp --> permission[KnowledgeService 权限校验]
    permission --> tools{工具类型}
    tools --> list[知识库和目录列表]
    tools --> content[文档内容读取]
    tools --> download[下载 token 签发]
    tools --> search[内容搜索]
    list --> mysql[(MySQL)]
    content --> mysql
    download --> storage[附件存储]
    search --> remote[Knowledge Runtime remote]
    middleware --> redis[(Redis 限流)]
```

## 访问控制和限流

外部知识库 MCP 面向受信任系统，不能公网裸露。部署时应通过 API Gateway、Nginx 或 Ingress 对 `/mcp/knowledge-external` 和 `/api/mcp/knowledge-external` 做来源 allowlist，例如只允许内网网段或业务方固定出口 IP。

代码层对 external MCP transport 提供 Redis-backed 基础限流，使用 `REDIS_URL` 作为存储。该限流由 external MCP 自己的开关控制，不受全局 OpenAPI `RATE_LIMIT_ENABLED` 影响。协议发现先于业务限流执行，新客户端使用不支持的版本调用 `server/discover` 时，服务端会明确告知可用旧版握手版本，使客户端改走 `2025-11-25`，且不会消耗业务请求额度：

直接发送 `initialize` 的客户端仍由 MCP SDK 按 `params.protocolVersion` 协商握手版本。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_ENABLED` | `true` | 是否开启 external MCP transport 限流 |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_REQUESTS` | `120` | 每个窗口内每个转发客户端允许的请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_TOKEN_RATE_LIMIT_REQUESTS` | `1200` | 每个窗口内同一 Token 跨所有转发客户端允许的请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_TRUSTED_CLIENT_IP_HEADER` | 空 | 可选的可信网关请求头，只接受单个 IP 地址 |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_WINDOW_SECONDS` | `60` | 限流窗口秒数 |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_ENABLED` | `true` | 是否开启搜索工具级限流 |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_REQUESTS` | `30` | 搜索工具每个窗口允许的请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_WINDOW_SECONDS` | `60` | 搜索工具限流窗口秒数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_ENABLED` | `true` | 是否开启文档文件下载限流 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_IP_RATE_LIMIT_REQUESTS` | `300` | token 校验前每个客户端 IP hash 窗口允许的下载请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_IP_RATE_LIMIT_WINDOW_SECONDS` | `60` | token 校验前客户端 IP hash 限流窗口秒数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_DOCUMENT_RATE_LIMIT_REQUESTS` | `60` | token 校验前每个客户端 IP hash 和文档 ID 窗口允许的下载请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_DOCUMENT_RATE_LIMIT_WINDOW_SECONDS` | `60` | token 校验前客户端 IP hash 和文档 ID 限流窗口秒数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_REQUESTS` | `20` | token 校验后每个窗口允许的下载请求数 |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_WINDOW_SECONDS` | `60` | token 校验后下载限流窗口秒数 |

transport 限流分别应用客户端级限流和跨客户端、按 Token 汇总的额度。客户端地址默认由 ASGI 服务器提供，代理部署可使用 Uvicorn 的 `FORWARDED_ALLOW_IPS` 配置信任的代理地址。若网关始终覆盖指定请求头、写入单个可信客户端 IP，且后端仅能通过该网关访问，可以配置 `EXTERNAL_KNOWLEDGE_MCP_TRUSTED_CLIENT_IP_HEADER`（例如 `X-Full-Forwarded-For`）。请求头缺失或无效时使用 ASGI 客户端地址。

transport 和下载接口触发限流时，响应携带当前固定窗口的 `Retry-After`。搜索工具额外按认证用户 ID 限流。文档文件下载 endpoint 使用独立额度。Token 校验前按客户端 IP 以及客户端 IP 加文档 ID 限流，校验后按认证用户 ID 和文档 ID 限流。Redis 不可用时，启用限流的请求返回 `rate_limit_unavailable`。Redis key 使用地址和 Token 的哈希。生产环境应保留网关层 allowlist 和限流。

## 鉴权

所有非公开 MCP transport 请求都必须先解析出外部知识库认证用户，才能进入 MCP server。根元信息和健康检查是公开路径。文档文件下载不使用 Bearer 鉴权，而是使用 `wegent_kb_get_document_download` 返回的短期文档下载 token。

默认鉴权只接受用户自己生成的 API token：

```http
Authorization: Bearer <wg-...>
```

鉴权通过后，默认使用 API token 关联的用户作为认证用户。`X-User-Name` 不参与默认鉴权，只作为扩展信号预留给内部部署替换鉴权 handler 时使用。

默认实现不接受 `X-API-Key`。如果外部调用方传入 `X-API-Key`，不会建立外部知识库 MCP 用户上下文。

部署方可以通过 `set_external_knowledge_auth_handler()` 替换鉴权逻辑。替换 handler 会收到可选的 Bearer token 和 Starlette `Request`，认证成功时返回 `ExternalKnowledgeUser`，认证失败时返回 `None`。handler 可以忽略 Bearer token，并从受信任网关透传的 header（例如 `X-User-Name`）解析用户。

文档文件端点要求调用方在请求头携带 `X-Wegent-Download-Token`。该 token 由 `wegent_kb_get_document_download` 返回，默认有效期为 300 秒，并绑定认证用户、文档 ID 和 `disposition`。文件端点在 token 校验通过后仍会重新校验文档权限和文件可用性。

```python
from app.mcp_server import ExternalKnowledgeUser, set_external_knowledge_auth_handler


def enterprise_auth_handler(token, request):
    employee_id = request.headers.get("X-User-Name")
    if not employee_id:
        return None
    user = resolve_user_from_employee_id(employee_id)
    if user is None:
        return None
    return ExternalKnowledgeUser(id=user.id, user_name=user.user_name)


set_external_knowledge_auth_handler(enterprise_auth_handler)
```

### 创建者信息解析

`wegent_kb_list_knowledge_bases` 和 `wegent_kb_list_nodes` 会在知识库和文档节点上返回 `creator`。默认解析器从 Wegent `users` 表读取 `user_id` 和 `user_name`，并返回空 `attributes`。文件夹节点没有独立创建者信息，`creator` 为 `null`。

内部部署如果需要把用户映射为员工、组织或外部账号信息，可以替换 creator resolver。resolver 收到当前数据库 session 和已经去重的正整数用户 ID 列表，返回以 `user_id` 为 key 的 `ExternalKnowledgeCreatorInfo` 映射。resolver 异常时主响应不会失败，系统会记录日志并回退到默认用户表解析。

```python
from app.schemas.knowledge_external import ExternalKnowledgeCreatorInfo
from app.services.knowledge.external_creator import (
    set_external_knowledge_creator_resolver,
)


def enterprise_creator_resolver(db, user_ids):
    employees = load_employees_by_user_ids(user_ids)
    return {
        user_id: ExternalKnowledgeCreatorInfo(
            user_id=user_id,
            user_name=employee.display_name,
            attributes={"employee_id": employee.employee_id},
        )
        for user_id, employee in employees.items()
    }


set_external_knowledge_creator_resolver(enterprise_creator_resolver)
```

## 工具

五个工具都支持可选参数 `response_format`，默认保留原有响应格式：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `response_format` | `string` | `legacy` | `legacy` 保留 JSON 字符串包装；`structured` 直接返回业务对象 |

省略该参数或传入 `legacy` 时，`structuredContent.result` 仍是业务 JSON 字符串，
`content[].text` 保留相同的 JSON 文本。传入 `response_format="structured"` 时，
`structuredContent` 直接包含业务对象，没有 `result` 包装；文本内容仍包含业务 JSON。
成功响应和工具返回的业务错误都使用所选格式。MCP 框架的参数校验或执行错误会设置
`isError=true`，可能没有 `structuredContent`，调用方应先检查 `isError`。

### `wegent_kb_list_knowledge_bases`

返回当前认证用户可访问的知识库列表。

参数：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `scope` | `string` | `all` | 可见范围，取值与内部知识库列表一致，例如 `all`、`personal`、`group`、`organization` |
| `group_name` | `string \| null` | `null` | 可选的空间或分组名称。`scope=group` 时必填，空字符串会被视为缺失 |
| `query` | `string \| null` | `null` | 去掉首尾空白后，按知识库名称或描述做大小写不敏感的子串匹配 |
| `name_only` | `bool` | `false` | 设为 `true` 时只匹配名称，与网页目录的搜索口径一致 |
| `owner_user_ids` | `list[int] \| null` | `null` | 可选创建者用户 ID 过滤，最多 `100` 个；空列表按未过滤处理 |
| `category` | `all \| document \| code` | `all` | 知识库类型筛选 |
| `include_code` | `bool` | `true` | 是否包含代码知识库。对比网页结果时使用网页当前的显示偏好 |
| `space_level` | `personal \| group \| organization \| null` | `null` | 独立于权限范围的空间筛选 |
| `space_namespace` | `string \| null` | `null` | 按命名空间筛选指定空间 |
| `limit` | `int` | `50` | 返回数量，范围 `1..100` |
| `offset` | `int` | `0` | 偏移量，必须大于等于 `0` |

行为：

- 结果按 `created_at` 倒序排序，创建时间相同时按知识库 ID 倒序。
- `document_count` 统计知识库下的全部文档，包括 inactive 文档，保持与内部知识库列表口径一致。
- 每个 `items[]` 会返回 `owner_user_id` 和 `creator`；`creator` 包含 `user_id`、`user_name` 和部署方可扩展的 `attributes`。
- 每个 `items[]` 会返回 `namespace_level` 和 `namespace_display_name`：个人知识库为 `personal` / `personal`，群组知识库为 `group` / 群组展示名，公司知识库为 `organization` / 公司展示名。`namespace_display_name` 只表达空间展示名，不表达分享或创建者关系。
- 只对当前页知识库统计 `document_count`，避免一次请求放大成大量统计查询。
- 响应中的 `total` 表示过滤后的总知识库数量，`total_returned` 表示当前页返回数量，`has_more` 表示是否还有下一页。调用方应使用 `limit`/`offset` 翻页。

### `wegent_kb_list_nodes`

返回指定知识库下的文件夹和文档节点。

参数：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `knowledge_base_id` | `int` | required | 知识库 ID |
| `folder_id` | `int` | `0` | 文件夹 ID，`0` 表示根目录 |
| `recursive` | `bool` | `false` | 是否递归返回子树 |
| `include_inactive` | `bool` | `true` | 是否返回 inactive 文档 |
| `limit` | `int` | `100` | 非递归模式返回数量，范围 `1..500` |
| `offset` | `int` | `0` | 非递归模式偏移量，必须大于等于 `0` |

行为：

- 同一层级内先返回文件夹，再返回文档；同类型节点按 `created_at` 倒序排序。
- `recursive` 和 `include_inactive` 必须是严格 boolean；字符串 `"false"` 不会被接受。
- `include_inactive` 默认是 `true`，因此 inactive 文档会展示给业务方，与内部 MCP 保持一致。调用方可根据返回的 `index_status` 判断文档是否可用于搜索。
- 文档节点会返回 `creator`；文件夹节点没有独立创建者信息，`creator` 为 `null`。
- 文档节点返回已有的 `short_summary` 和 `summary_status`；尚无短摘要时，`short_summary`
  为 `null`。目录请求不从附件正文派生预览，也不会实时生成摘要。文件夹字段为 `null`。
- 非递归模式返回 `total_available` 和 `has_more`，调用方应使用 `limit`/`offset` 翻页。
- `total_returned` 统计响应树中的全部节点，包括嵌套 children。
- 根目录递归会先统计候选文件夹和文档数量，超过 `MAX_RECURSIVE_NODES` 时直接返回 `result_too_large`，避免先加载整棵大树。
- 非根目录递归只遍历目标文件夹子树，不受同一知识库中无关根节点数量影响。
- 根目录递归会处理孤儿节点和异常循环组件，并通过 `warnings` 返回降级信息。

### `wegent_kb_get_document_content`

读取可访问文档的解析文本内容。

参数：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `document_id` | `int` | required | 文档 ID |
| `offset` | `int` | `0` | 字符偏移量，必须大于等于 `0` |
| `limit` | `int` | `MAX_DOCUMENT_READ_LIMIT` | 返回字符数，范围 `1..MAX_DOCUMENT_READ_LIMIT` |

行为：

- 返回内容来自文档附件解析后的文本，不直接返回原始二进制文件。
- 只读取文档所属用户的附件上下文。优先选择有效转换附件的正文，转换正文缺失、为空或
  仅包含空白时使用原始附件正文；保留选中正文中的原始空白字符。
- `content_available` 表示当前文档是否有可读解析文本。
- `has_more` 表示后续还有更多文本，调用方应使用 `offset`/`limit` 分页读取。
- 返回 `index_status`，调用方可据此判断文档索引状态。

### `wegent_kb_get_document_download`

获取可访问文档的短期原文件下载凭证。

参数：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `document_id` | `int` | required | 文档 ID |
| `disposition` | `string` | `inline` | 文件响应方式，只能是 `inline` 或 `attachment` |

行为：

- 返回 `resource_url` 和请求头 `headers`。调用方应使用返回的 `X-Wegent-Download-Token` 请求 `resource_url`。
- token 默认有效期为 300 秒，并绑定认证用户、文档 ID 和 `disposition`。
- `inline` 只支持可预览 MIME 类型；不可预览文件应使用 `attachment`。
- 文件端点会重新校验权限；token 签发后权限被撤销时，下载会返回 `forbidden`。
- 文件端点有独立限流；超限返回 `rate_limited`，Redis 不可用时返回 `rate_limit_unavailable`。

下载分为凭证签发和文件读取两段。文件端点在 token 校验前后分别限流，并在读取文件前重新校验权限：

```mermaid
flowchart TD
    start[调用 wegent_kb_get_document_download] --> access[校验文档权限和文件能力]
    access --> token[签发短期下载 token]
    token --> caller[调用方使用 resource_url 和 X-Wegent-Download-Token]
    caller --> preauth[下载端点 pre-auth IP / document 限流]
    preauth --> verify[校验 token、document_id 和过期时间]
    verify --> postauth[post-auth user / document 限流]
    postauth --> recheck[重新校验文档权限和 disposition]
    recheck --> file[读取附件并返回文件]
```

### `wegent_kb_search_content`

在指定知识库中检索内容。

参数：

| 名称 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `query` | `string` | required | 检索问题，最多 `2000` 个字符 |
| `knowledge_base_ids` | `list[int]` | required | 指定知识库 ID 列表，去重后最多 `100` 个，必须非空 |
| `max_results` | `int` | `10` | 两种搜索模式下均限制返回记录数，范围 `1..50` |
| `deduplicate_by_document` | `bool` | `false` | 是否按知识库和文档 ID 去重，每篇已知文档只返回评分最高的一个片段 |

行为：

- `knowledge_base_ids` 必须显式传入，且不能为空。外部调用方应先调用 `wegent_kb_list_knowledge_bases`，再指定知识库搜索。
- `knowledge_base_ids` 会先去重再校验数量上限，重复 ID 不会放大权限查询。
- `max_results` 必须是严格整数，字符串 `"10"` 不会被接受。
- `deduplicate_by_document` 必须是严格 boolean，仅接受 `true` 和 `false`；字符串 `"false"`、
  整数 `1` 和 `null` 会在 MCP 边界被拒绝。默认按片段返回；开启时按知识库 ID 和文档 ID
  去重，并在去重后应用 `max_results`。缺少文档 ID 的结果独立保留，也会占用记录名额，
  因此文档模式不保证返回 `max_results` 篇已知文档。
- 文档模式把候选 `top_k` 扩大到至少 `min(max_results * 4, 200)`，并保留已经配置的更大窗口。
  有限候选池不保证覆盖全库所有相关文档。
- `total` 表示层级父节点合并之后、文档去重和最终截断之前的候选记录数量，
  不是原始子片段数量或全库匹配文档数量；`total_returned` 是实际返回记录数，
  `returned_document_count` 是其中有明确 ID 的不同文档数；响应回显 `deduplicate_by_document`。
- 不可访问的 `knowledge_base_ids` 会被忽略，并通过 `ignored_knowledge_base_ids` 和 `warnings` 返回；如果没有任何可访问知识库，返回 `not_found`。
- 搜索结果优先读取顶层 `document_id`，如果不存在则兼容读取 `metadata.document_id`、顶层 `doc_ref` 或 `metadata.doc_ref`。
- 文档模式要求 Knowledge Runtime 升级到支持 `deduplicate_by_document` 的版本。
  默认片段模式不会向 Runtime 发送该新增字段，保留与旧版 Runtime 的请求兼容性。

搜索只有一条执行路径：检索始终由 Knowledge Runtime 执行。外部搜索工具只发送知识库 ID 与本次获准使用的检索范围，
不发送连接密钥或完整执行配置；Knowledge Runtime 按引用自行解析每个知识库的运行时配置：

```mermaid
flowchart TD
    start[调用 wegent_kb_search_content] --> rate[搜索工具级 user 限流]
    rate --> validate[校验 query、max_results、knowledge_base_ids]
    validate --> dedupe[去重 knowledge_base_ids]
    dedupe --> access[逐个校验知识库权限]
    access --> found{有可访问知识库？}
    found -->|否| not_found[返回 not_found]
    found -->|是| spec[构建只带知识库 ID 与检索范围的 QueryRuntimeSpec]
    spec --> remote_query[RemoteRagGateway query]
    remote_query --> ok{remote 成功？}
    ok -->|是| response[组装搜索响应]
    ok -->|否| error[返回内部错误]
```

Backend 内的 local 执行路径与 `RAG_RUNTIME_MODE` 开关已被移除。原因：同一业务行为只保留一份实现，
并消除"配置成 remote、实际在 Backend 本地执行"的隐藏路径；检索失败不再降级为本地执行，而是按现有语义返回错误。

## 错误返回

工具返回的业务错误对象如下。默认 `legacy` 模式把它序列化到 `structuredContent.result`
和 `content[].text`；`structured` 模式直接把对象放在 `structuredContent` 中：

```json
{
  "error": "max_results must be between 1 and 50",
  "code": "bad_request"
}
```

MCP 框架的参数校验或执行错误使用 `isError=true` 和文本错误内容，可能不包含
`structuredContent`，也不保证具有下面的业务 `code` 字段。

常见 `code`：

| 错误码 | 含义 |
| --- | --- |
| `bad_request` | 参数非法 |
| `unauthorized` | 未建立认证用户上下文 |
| `not_found` | 知识库不存在或不可访问 |
| `forbidden` | 无权访问目标知识库或文档 |
| `file_unavailable` | 文档原文件不可用 |
| `unsupported_media_type` | 文件不支持 inline 预览 |
| `rate_limited` | transport、搜索或文件下载请求超过限流 |
| `rate_limit_unavailable` | 限流服务不可用，已拒绝请求 |
| `result_too_large` | 递归结果超过上限 |
| `internal_error` | 内部异常 |
