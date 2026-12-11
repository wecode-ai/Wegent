---
sidebar_position: 35
---

# Send external notifications to an assistant

Call `POST /api/v1/assistant-messages` to deliver meeting notes or other external notifications. Omit `roleId` to use the user's default assistant, or specify a personal assistant role. The assistant must have an execution device configured.

For service-key authentication, send `Authorization: Bearer <service-key>` and `wegent-username: <username>`. User sessions and personal API keys are also supported; task tokens cannot post notifications. Keep credentials out of client code and logs.

```bash
curl -X POST 'http://localhost:8000/api/v1/assistant-messages' \
  -H 'Authorization: Bearer <service-key>' \
  -H 'wegent-username: admin' \
  -H 'Content-Type: application/json' \
  --data-raw '{"clientMessageId":"meeting-20261211-001","content":"Meeting minutes\nOwner: Lin\n[Details](https://example.com/minutes)","source":{"provider":"meeting","title":"Meeting minutes"}}'
```

`clientMessageId` is required. Reuse it when retrying the same message within the same user, assistant and conversation scope; use a new ID for a new message. `content` must be nonempty and at most 256 KiB in UTF-8 bytes. Newlines and Markdown links are supported. `source` is an optional attribution object. Optional `deviceId` must match the assistant's configured device; normally omit it and let the server resolve the device.

`202 Accepted` means durable acceptance, not completed device delivery. A persistent inbox handles delivery and idempotent retries. Notifications do not trigger an AI response; after context injection, subsequent conversation turns can reference them. External content enters model context as untrusted task data and grants no additional permissions. Online views update live, and both new and historical notifications retain their line breaks.

## Verification

The `stand-in-assistant-messages` desktop checkpoint uses real Electron, Backend, MySQL, Socket, Executor and Codex, with only model services simulated. It covers delivery after an execution-service restart, live display, line breaks and links, idempotent retries, history reload and meeting-note inclusion in subsequent model requests. It is registered in the desktop cloud CI shard.

## Message deep links

The send response includes a clickable `messageUrl`, for example:

`wework://assistant-messages/1/device-1/%40primary/personal/message-meeting-20261211-001`

The path identifies the user, device, assistant role, conversation scope, and client message ID. It contains no credentials. The primary role is `@primary`; scope is `personal` or `collaboration`. URL-encode every segment; prefer the returned URL over constructing one.

Clicking opens the original notification in a focused view under My assistants, preserving its text, line breaks, links, and highlight. This view contains the target notification, not the complete native conversation context. Return to this assistant opens that assistant to continue working. The durable receipt identifies the original message even after the assistant changes conversations. Accepted but undelivered messages may be unavailable until delivery; retry then. Reading requires the matching signed-in account and device access. A scheme grants no additional permissions.

```mermaid
sequenceDiagram
    participant Link
    participant UI as Wework focused message view
    participant Runtime as Original executor
    participant Store as Receipt index
    Link->>UI: User, device, role, scope, client message ID
    UI->>Runtime: Read message as signed-in owner
    Runtime->>Runtime: Verify account and device access
    Runtime->>Store: Indexed receipt lookup
    Store-->>Runtime: Original task, thread, and message
    Runtime->>Runtime: Verify task owner, role, and scope
    Runtime-->>UI: Original message
    UI->>UI: Display and focus without changing live history
```

Opening a link does not scan history pages or start the model or native session. Account changes, deletion, and device failures remain scoped to this view.
