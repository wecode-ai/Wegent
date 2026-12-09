---
sidebar_position: 11
---

# External Knowledge MCP

English | [简体中文](../../zh/developer-guide/external-knowledge-mcp.md)

The external knowledge MCP exposes knowledge base listing, node listing, parsed document content reading, original file download credentials, and content search to trusted external integrations. It supports the business workflow where a caller first lists accessible knowledge bases, then browses nodes, reads document content, or searches selected knowledge bases.

## Endpoint

The external knowledge MCP is not exposed by default. Deployments must enable it explicitly:

```env
EXTERNAL_KNOWLEDGE_MCP_ENABLED=true
```

When enabled, it is mounted by Backend:

| Path | Purpose |
| --- | --- |
| `/mcp/knowledge-external` | Service metadata |
| `/mcp/knowledge-external/health` | Health check |
| `/mcp/knowledge-external/sse` | Streamable HTTP MCP transport |
| `/mcp/knowledge-external/documents/{document_id}/file` | Original document file download |

If `API_PREFIX=/api` is configured, Backend also registers `/api/mcp/knowledge-external`. The Backend application lifespan starts `external_knowledge_mcp_server.session_manager.run()` only when the external knowledge MCP is enabled. If the mounted app is created without entering the session manager, concurrent Streamable HTTP requests can fail because the task group is not initialized.

## Architecture Overview

The external knowledge MCP is an independently mounted Backend app. Its entrypoint, authentication, rate limiting, tool execution, and data access layers are organized as follows:

```mermaid
flowchart LR
    caller[External caller] --> gateway[API Gateway / Ingress allowlist]
    gateway --> app[Backend external knowledge MCP app]
    app --> middleware[Auth and rate-limit middleware]
    middleware --> mcp[FastMCP transport and tools]
    mcp --> permission[KnowledgeService permission check]
    permission --> tools{Tool type}
    tools --> list[Knowledge base and node listing]
    tools --> content[Document content read]
    tools --> download[Download token issuing]
    tools --> search[Content search]
    list --> mysql[(MySQL)]
    content --> mysql
    download --> storage[Attachment storage]
    search --> remote[Knowledge Runtime remote]
    middleware --> redis[(Redis rate limits)]
```

## Access Control and Rate Limiting

The external knowledge MCP is intended for trusted systems and must not be exposed directly to the public internet. Deployments should use an API Gateway, Nginx, or Ingress allowlist for `/mcp/knowledge-external` and `/api/mcp/knowledge-external`, for example allowing only internal network ranges or fixed caller egress IPs.

The code also provides Redis-backed rate limiting for the external MCP transport, using `REDIS_URL` as storage. This limiter is controlled by external MCP settings and is not affected by the global OpenAPI `RATE_LIMIT_ENABLED` switch. Protocol discovery runs before transport quota accounting. A newer client that probes `server/discover` with an unsupported protocol version receives an explicit advertisement of the legacy handshake versions, allowing it to negotiate `2025-11-25` without consuming a business request:

Clients that send `initialize` directly still negotiate their handshake version through the SDK using `params.protocolVersion`.

| Config | Default | Description |
| --- | --- | --- |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_ENABLED` | `true` | Enables external MCP transport rate limiting |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_REQUESTS` | `120` | Requests allowed per forwarded client in a window |
| `EXTERNAL_KNOWLEDGE_MCP_TOKEN_RATE_LIMIT_REQUESTS` | `1200` | Requests allowed per token across all forwarded clients in a window |
| `EXTERNAL_KNOWLEDGE_MCP_TRUSTED_CLIENT_IP_HEADER` | Empty | Optional trusted gateway header containing a single client IP address |
| `EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate limit window in seconds |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_ENABLED` | `true` | Enables search tool rate limiting |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_REQUESTS` | `30` | Search requests allowed per window |
| `EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_WINDOW_SECONDS` | `60` | Search rate limit window in seconds |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_ENABLED` | `true` | Enables document file download rate limiting |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_IP_RATE_LIMIT_REQUESTS` | `300` | Download requests allowed per client IP hash window before token verification |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_IP_RATE_LIMIT_WINDOW_SECONDS` | `60` | Client IP hash rate limit window before token verification, in seconds |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_DOCUMENT_RATE_LIMIT_REQUESTS` | `60` | Download requests allowed per client IP hash and document ID window before token verification |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_PREAUTH_DOCUMENT_RATE_LIMIT_WINDOW_SECONDS` | `60` | Client IP hash and document ID rate limit window before token verification, in seconds |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_REQUESTS` | `20` | Download requests allowed per window after token verification |
| `EXTERNAL_KNOWLEDGE_MCP_DOWNLOAD_RATE_LIMIT_WINDOW_SECONDS` | `60` | Download rate limit window after token verification, in seconds |

Transport quotas apply per client and across all clients sharing a token. The application uses the client address supplied by the ASGI server. Proxy deployments can use Uvicorn's `FORWARDED_ALLOW_IPS` to configure trusted proxy addresses. If the gateway always overwrites a header with a single verified client IP and the backend is reachable only through that gateway, set `EXTERNAL_KNOWLEDGE_MCP_TRUSTED_CLIENT_IP_HEADER` to its name, for example `X-Full-Forwarded-For`. A missing or invalid value uses the ASGI client address.

Rate-limited transport and download responses include `Retry-After` for the current fixed window. The search tool has a user ID quota. Downloads use separate quotas by client IP and client IP plus document ID before token verification, then by authenticated user ID and document ID after verification. Requests subject to rate limiting return `rate_limit_unavailable` if Redis is unavailable. Redis keys store hashes of addresses and tokens. Keep gateway allowlists and rate limits in production.

## Authentication

All non-public MCP transport requests must resolve to an authenticated external knowledge user before they can reach the MCP server. The root metadata endpoint and health check are public. Document file downloads do not use Bearer authentication; they use a short-lived document download token returned by `wegent_kb_get_document_download`.

Default authentication accepts only user-generated API tokens:

```http
Authorization: Bearer <wg-...>
```

After authentication succeeds, the owner of the API token becomes the authenticated user. `X-User-Name` is not used by default authentication. It is kept only as an extension signal for deployments that replace the auth handler.

The default implementation does not accept `X-API-Key`. Supplying `X-API-Key` does not establish an external knowledge MCP user context.

Deployments can replace authentication with `set_external_knowledge_auth_handler()`. The replacement handler receives the optional Bearer token and the Starlette `Request`, then returns `ExternalKnowledgeUser` on success or `None` on failure. The handler may ignore the Bearer token and resolve the user from trusted gateway headers such as `X-User-Name`.

The document file endpoint requires the `X-Wegent-Download-Token` request header. The token is returned by `wegent_kb_get_document_download`, expires after 300 seconds by default, and is bound to the authenticated user, document ID, and `disposition`. After token verification, the file endpoint rechecks document permission and file availability.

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

### Creator Resolution

`wegent_kb_list_knowledge_bases` and `wegent_kb_list_nodes` return `creator` on knowledge bases and document nodes. The default resolver reads `user_id` and `user_name` from the Wegent `users` table and returns empty `attributes`. Folder nodes do not have independent creator information, so their `creator` is `null`.

Internal deployments can replace the creator resolver when they need to map users to employees, organizations, or external accounts. The resolver receives the current database session and a deduplicated list of positive user IDs, then returns an `ExternalKnowledgeCreatorInfo` map keyed by `user_id`. Resolver failures do not fail the main response; the system logs the error and falls back to the default users-table resolver.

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

## Tools

All five tools accept the optional `response_format` parameter, which preserves the
original response format by default:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `response_format` | `string` | `legacy` | `legacy` retains the JSON string wrapper; `structured` returns the business object directly |

When omitted or set to `legacy`, `structuredContent.result` remains a business JSON
string and `content[].text` retains that same JSON text. With
`response_format="structured"`, `structuredContent` contains the business object
directly, without a `result` wrapper; text content still contains business JSON.
Successful responses and tool-returned business errors use the selected format.
MCP framework validation or execution errors set `isError=true` and may omit
`structuredContent`; callers should check `isError` first.

### `wegent_kb_list_knowledge_bases`

Returns knowledge bases accessible to the authenticated user.

Parameters:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `scope` | `string` | `all` | Visibility scope, matching the internal knowledge list, for example `all`, `personal`, `group`, or `organization` |
| `group_name` | `string \| null` | `null` | Optional space or group name. Required when `scope=group`; an empty string is treated as missing |
| `query` | `string \| null` | `null` | Trimmed, case-insensitive substring of the knowledge base name or description |
| `name_only` | `bool` | `false` | Set to `true` to match names only, as the web catalog does |
| `owner_user_ids` | `list[int] \| null` | `null` | Optional creator user ID filter, at most `100` IDs. An empty list is treated as unfiltered |
| `category` | `all \| document \| code` | `all` | Knowledge base type filter |
| `include_code` | `bool` | `true` | Include code knowledge bases. Set this to the effective web preference when comparing results |
| `space_level` | `personal \| group \| organization \| null` | `null` | Space filter independent of the access scope |
| `space_namespace` | `string \| null` | `null` | Match a specific space by namespace |
| `limit` | `int` | `50` | Number of results to return, from `1` to `100` |
| `offset` | `int` | `0` | Offset, must be greater than or equal to `0` |

Behavior:

- Results are sorted by `created_at` descending, with descending library ID as a tie-breaker.
- `document_count` counts all documents in the knowledge base, including inactive documents, matching the internal knowledge list behavior.
- Each `items[]` entry returns `owner_user_id` and `creator`; `creator` contains `user_id`, `user_name`, and deployment-extensible `attributes`.
- Each `items[]` entry returns `namespace_level` and `namespace_display_name`: personal knowledge bases use `personal` / `personal`, group knowledge bases use `group` / the group display name, and organization knowledge bases use `organization` / the organization display name. `namespace_display_name` only represents the space display name and does not encode sharing or creator relation.
- `document_count` is calculated only for the current page to avoid turning one request into many count queries.
- `total` is the total number of matching knowledge bases, `total_returned` is the number returned in the current page, and `has_more` indicates whether another page exists. Callers should page with `limit` and `offset`.

### `wegent_kb_list_nodes`

Returns folder and document nodes under a knowledge base.

Parameters:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `knowledge_base_id` | `int` | required | Knowledge base ID |
| `folder_id` | `int` | `0` | Folder ID. `0` means root |
| `recursive` | `bool` | `false` | Whether to return the subtree recursively |
| `include_inactive` | `bool` | `true` | Whether to return inactive documents |
| `limit` | `int` | `100` | Non-recursive result limit, from `1` to `500` |
| `offset` | `int` | `0` | Non-recursive offset, must be greater than or equal to `0` |

Behavior:

- Within the same level, folders are returned before documents. Nodes of the same type are sorted by `created_at` descending.
- `recursive` and `include_inactive` must be strict booleans. The string `"false"` is rejected.
- `include_inactive` defaults to `true`, so inactive documents are shown to callers, matching the internal MCP behavior. Callers can use `index_status` to determine whether a document is searchable.
- Document nodes return `creator`; folder nodes do not have independent creator information, so their `creator` is `null`.
- Document nodes return stored `short_summary` and `summary_status`; `short_summary` is
  `null` when no short summary is available. Listing does not derive previews from
  attachment text or generate summaries. Folder fields are `null`.
- Non-recursive listing returns `total_available` and `has_more`; callers should page with `limit` and `offset`.
- `total_returned` counts every node in the returned tree, including nested children.
- Root recursive listing pre-counts candidate folders and documents. If the result exceeds `MAX_RECURSIVE_NODES`, it returns `result_too_large` before loading the whole tree.
- Non-root recursive listing traverses only the target folder subtree and is not affected by unrelated root nodes in the same knowledge base.
- Root recursive listing handles orphan nodes and abnormal cyclic components, returning degradation details in `warnings`.

### `wegent_kb_get_document_content`

Reads parsed text content for an accessible document.

Parameters:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `document_id` | `int` | required | Document ID |
| `offset` | `int` | `0` | Character offset, must be greater than or equal to `0` |
| `limit` | `int` | `MAX_DOCUMENT_READ_LIMIT` | Number of characters to return, from `1` to `MAX_DOCUMENT_READ_LIMIT` |

Behavior:

- The returned content comes from parsed attachment text, not the original binary file.
- Only attachment contexts owned by the document's owner are read. Usable converted
  text is preferred; missing, empty, or whitespace-only converted text uses the original
  attachment text. Original whitespace in the selected body is preserved.
- `content_available` indicates whether the document has readable parsed text.
- `has_more` indicates whether more text is available; callers should page with `offset` and `limit`.
- The response includes `index_status` so callers can inspect the document indexing state.

### `wegent_kb_get_document_download`

Returns a short-lived original file download credential for an accessible document.

Parameters:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `document_id` | `int` | required | Document ID |
| `disposition` | `string` | `inline` | File response disposition. Must be `inline` or `attachment` |

Behavior:

- The response returns `resource_url` and `headers`. Callers should request `resource_url` with the returned `X-Wegent-Download-Token` header.
- The token expires after 300 seconds by default and is bound to the authenticated user, document ID, and `disposition`.
- `inline` is allowed only for previewable MIME types; callers should use `attachment` for non-previewable files.
- The file endpoint rechecks permission; if access is revoked after token issuance, download returns `forbidden`.
- The file endpoint has independent rate limiting. It returns `rate_limited` when exceeded and `rate_limit_unavailable` when Redis is unavailable.

Downloads are split into credential issuing and file reading. The file endpoint applies rate limits before and after token verification, then rechecks permission before reading the file:

```mermaid
flowchart TD
    start[Call wegent_kb_get_document_download] --> access[Check document permission and file capability]
    access --> token[Issue short-lived download token]
    token --> caller[Caller uses resource_url and X-Wegent-Download-Token]
    caller --> preauth[Download endpoint pre-auth IP / document rate limit]
    preauth --> verify[Verify token, document_id, and expiration]
    verify --> postauth[Post-auth user / document rate limit]
    postauth --> recheck[Recheck document permission and disposition]
    recheck --> file[Read attachment and return file]
```

### `wegent_kb_search_content`

Searches content in selected knowledge bases.

Parameters:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | `string` | required | Search query, at most `2000` characters |
| `knowledge_base_ids` | `list[int]` | required | Target knowledge base IDs. At most `100` unique IDs, and must be non-empty |
| `max_results` | `int` | `10` | Returned record limit in both search modes, from `1` to `50` |
| `deduplicate_by_document` | `bool` | `false` | Deduplicate by knowledge base and document ID, keeping the highest-scoring chunk per known document |

Behavior:

- `knowledge_base_ids` must be provided explicitly and must not be empty. External callers should call `wegent_kb_list_knowledge_bases` first, then search selected knowledge bases.
- `knowledge_base_ids` are deduplicated before the count limit is enforced, so repeated IDs do not amplify permission checks.
- `max_results` must be a strict integer. The string `"10"` is rejected.
- `deduplicate_by_document` must be a strict boolean: only `true` and `false` are accepted;
  the string `"false"`, integer `1`, and `null` are rejected at the MCP boundary.
  It defaults to chunk results. When enabled,
  results are deduplicated by knowledge base ID and document ID before applying `max_results`.
  Hits without a known document ID remain separate and consume record slots, so document
  mode does not guarantee `max_results` known documents.
- Document mode expands candidate `top_k` to at least `min(max_results * 4, 200)` and preserves
  any larger configured window. A bounded candidate pool cannot guarantee coverage of all documents.
- `total` is the candidate record count after hierarchical parent merging and before
  document deduplication and the final limit, rather than the raw child-chunk count or
  the number of matching documents across the entire knowledge base.
  `total_returned` counts returned records; `returned_document_count` counts distinct documents
  with known IDs in those records. The response echoes `deduplicate_by_document`.
- Inaccessible `knowledge_base_ids` are ignored and returned in `ignored_knowledge_base_ids` with `warnings`. If no requested knowledge base is accessible, the tool returns `not_found`.
- Search results prefer top-level `document_id`; if absent, they also read `metadata.document_id`, top-level `doc_ref`, or `metadata.doc_ref`.
- Document mode requires a Knowledge Runtime version that supports
  `deduplicate_by_document`. Default chunk requests omit the new field on the Runtime
  wire request and remain compatible with older Runtime versions.

Search has exactly one execution path: retrieval always runs in Knowledge Runtime. The external search tool
sends only the knowledge base IDs and the retrieval scope allowed for the call, never connection credentials
or a full execution config; Knowledge Runtime resolves the runtime configuration of each knowledge base by
reference:

```mermaid
flowchart TD
    start[Call wegent_kb_search_content] --> rate[Search tool user rate limit]
    rate --> validate[Validate query, max_results, and knowledge_base_ids]
    validate --> dedupe[Deduplicate knowledge_base_ids]
    dedupe --> access[Check each knowledge base permission]
    access --> found{Any accessible knowledge base?}
    found -->|No| not_found[Return not_found]
    found -->|Yes| spec[Build QueryRuntimeSpec with knowledge base IDs and scope]
    spec --> remote_query[RemoteRagGateway query]
    remote_query --> ok{Remote query succeeded?}
    ok -->|Yes| response[Build search response]
    ok -->|No| error[Return internal error]
```

The Backend-local execution path and the `RAG_RUNTIME_MODE` switch are removed. Reason: keep a single
implementation per behavior and remove the hidden "configured as remote, actually executed in the
Backend" path; a retrieval failure is reported instead of falling back to local execution.

## Error Response

Tool-returned business errors have the following object shape. Default `legacy` mode
serializes it into `structuredContent.result` and `content[].text`; `structured` mode
places the object directly in `structuredContent`:

```json
{
  "error": "max_results must be between 1 and 50",
  "code": "bad_request"
}
```

MCP framework validation or execution errors use `isError=true` and text error content.
They may omit `structuredContent` and do not necessarily have a business `code` below.

Common `code` values:

| Code | Meaning |
| --- | --- |
| `bad_request` | Invalid parameters |
| `unauthorized` | No authenticated user context |
| `not_found` | Knowledge base not found or inaccessible |
| `forbidden` | No permission to access the target knowledge base or document |
| `file_unavailable` | Original document file is unavailable |
| `unsupported_media_type` | The file does not support inline preview |
| `rate_limited` | Transport, search, or file download request exceeds the rate limit |
| `rate_limit_unavailable` | Rate limit service is unavailable and the request is rejected |
| `result_too_large` | Recursive result exceeds the limit |
| `internal_error` | Internal exception |
