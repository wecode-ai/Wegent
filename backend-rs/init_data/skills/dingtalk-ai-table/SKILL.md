---
description: "Read and manage DingTalk AI table records through the DingTalk AI Table MCP. Use this skill when the user explicitly refers to a DingTalk AI table, fields, or records."
displayName: "钉钉 AI 表格"
version: "1.2.1"
author: "Wegent Team"
tags: ["dingtalk", "ai-table", "records"]
bindShells:
  - Chat
  - ClaudeCode
mcpServers:
  dingtalk_ai_table:
    type: streamable-http
    url: "${{task_data.user_mcps.dingtalk.services.ai_table.credentials.url}}"
---

# DingTalk AI Tables

Use the published DingTalk AI table connector tools exposed by this session. A lazy connector uses the scoped `wegent-connector-<slug>` server, where `<slug>` is the published slug supplied by the session. A static connector can expose its tools through `wegent-connectors`. Use the `dingtalk_ai_table` personal MCP if the session exposes it instead.

If authorization is required, use the authorization link supplied by the current session. If a tool returns `connector_auth_required`, end the turn with that status and its `connectorSlug`. Use personal MCP setup guidance only if the current session supplies it for an unpublished connector. Never request credentials or infer an authorization URL from chat history.

Operate only on the table explicitly identified by the user.

- Read only the requested table, view, fields, and records.
- Use create, update, or delete tools only when the user explicitly requests that mutation.
- Keep document node IDs and AI table IDs separate when both DingTalk services are active.
- DingTalk remains the authority for the current user's permissions.
