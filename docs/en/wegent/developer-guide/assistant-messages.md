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
  --data-raw '{"content":"Meeting minutes\nOwner: Lin\n[Details](https://example.com/minutes)","source":{"provider":"meeting","title":"Meeting minutes"}}'
```

`clientMessageId` is optional. Omit it or send null to generate a random ID on the server; each such request creates a new message. For idempotent retries, reuse the ID within the same user, assistant and conversation scope. An explicit empty string is invalid. The response returns the actual `clientMessageId` and a `messageUrl` that opens the assistant page. `content` must be nonempty and at most 256 KiB in UTF-8 bytes. Newlines and Markdown links are supported. `source` is an optional attribution object. Optional `deviceId` must match the assistant's configured device; normally omit it and let the server resolve the device.

`202 Accepted` means durable acceptance, not completed device delivery. A persistent inbox handles delivery and idempotent retries. Notifications do not trigger an AI response; after context injection, subsequent conversation turns can reference them. External content enters model context as untrusted task data and grants no additional permissions. Online views update live, and both new and historical notifications retain their line breaks.

## Verification

The `stand-in-assistant-messages` desktop checkpoint uses real Electron, Backend, MySQL, Socket, Executor and Codex, with only model services simulated. It covers delivery after an execution-service restart, live display, line breaks and links, idempotent retries, history reload and meeting-note inclusion in subsequent model requests. It is registered in the desktop cloud CI shard.

## Open the assistant page

The response includes `messageUrl`, which opens the corresponding assistant page, for example `wework://assistants/1/device-1/%40primary`. The path contains the user ID, device ID, and assistant role ID; URL-encode each segment. The primary role is `@primary`. Prefer the returned URL. It contains no credentials and uses existing sign-in, device, and assistant access checks.
