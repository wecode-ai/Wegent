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

Use the `wegent-connectors` bridge for the published DingTalk AI table connector, or the `dingtalk_ai_table` personal MCP if the session already exposes it. When the application connector `dingtalk_aitable` requires authorization, use the authorization link supplied by the current session or end the turn with `connector_auth_required` and `connectorSlug=dingtalk_aitable`. Use personal MCP setup guidance only if the current session supplies it for an unpublished connector. Never request credentials or infer an authorization URL from chat history.

Operate only on the table explicitly identified by the user.

- Read only the requested table, view, fields, and records.
- Use create, update, or delete tools only when the user explicitly requests that mutation.
- Keep document node IDs and AI table IDs separate when both DingTalk services are active.
- DingTalk remains the authority for the current user's permissions.
