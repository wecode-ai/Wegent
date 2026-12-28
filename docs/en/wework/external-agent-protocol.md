---
sidebar_position: 20
---

# External agent protocol

Cloud projects can deliver Issue invocations to external agents through A2A, an HTTP hook or a WebSocket Worker. See [project settings](./projects.md#external-agents) for the configuration entry.

The standalone Rust backend registers `external_agent_a2a` for A2A delivery and status checks, `external_agent_delivery` for HTTP hooks and `external_agent_expiry` for invocation cleanup. Enable the scheduler (`SCHEDULED_TASKS_ENABLED=true`) in at least one process and the worker (`EMBEDDED_CELERY_ENABLED=true`) in at least one process. The same process can run both roles. Embedded deployments must register delivery separately.

## A2A 1.0 (JSON-RPC)

Allow the service's HTTPS origin in `WEWORK_EXTERNAL_HOOK_ORIGINS`. On registration, the server reads the Agent Card and pins the same-origin A2A 1.0 JSON-RPC interface and tenant. URLs cannot include query strings. Use anonymous access or an HTTP bearer token. The encrypted connection belongs to the registered agent. Disable the original agent and register a new one to change the service.

Mention the agent in an Issue to send text. Attachments stay local. A service can return a direct message or a task. The server uses GetTask to read progress and text or JSON artifacts. When the task needs input, the original sender replies in the thread and mentions the agent again. For authentication, authorize at the service first and tell the agent to continue. Never paste credentials into the Issue. Ordinary discussion stays in the Issue. After completion, another explicit mention in that thread starts a new request in the existing context.

Wait for the service's actual response to a cancellation. Known tasks can be queried after a connection loss. If delivery is uncertain and no task ID is available, check with the service before sending again. This integration uses polling and does not require subscriptions or push notifications.

## HTTP hook

Set `WEWORK_EXTERNAL_HOOK_ORIGINS` to the comma-separated list of allowed receiver origins. The callback URL uses `WEGENT_BACKEND_PUBLIC_URL`. Production connections use HTTPS.

Projects can configure POST, PUT, and PATCH. Templates can use `{{input}}`, `{{invocationId}}`, `{{deliveryId}}`, `{{projectId}}`, `{{issueId}}`, `{{callbackUrl}}`, and `{{callbackToken}}`. In JSON, each variable expands to a complete value, so omit surrounding quotes. Form data and XML use their respective escaping rules. An HTTP 2xx response acknowledges delivery. The service reports execution status through callbacks.

POST to the supplied callback URL with `Authorization: Bearer <callbackToken>` and a JSON body:

```json
{
  "invocationId": "from the hook payload",
  "deliveryId": "from the hook payload",
  "seq": 1,
  "type": "append",
  "text": "Checking deployment records."
}
```

Supported events include `progress`, `append`, `succeeded`, and `failed`. Start the sequence at 1 and reuse it when retrying an event. A successful terminal event with no `text` keeps the accumulated reply. Providing `text` sets the final reply.

## Worker SDK

Run `pnpm pack` in `packages/wework-worker` and install the generated package in your Worker project. Use Node.js 22 or newer.

```js
import { createWorker } from '@wework/worker'

const worker = createWorker({
  endpoint: process.env.WEWORK_ENDPOINT,
  token: process.env.WEWORK_WORKER_TOKEN,
})

worker.onTask(async (task, reply) => {
  await reply.progress('Gathering results')
  await reply.append(await generateReport(task.input, reply.signal))
})

await worker.start()
```

The SDK finishes the invocation when the handler returns. Returning a string sets the final reply directly. The Worker authenticates to the Socket.IO namespace `/wework-worker` over WebSocket. It uses the connection to claim work, renew leases, and submit replies. On a short disconnect it retries unacknowledged replies with their original sequence. If a Worker exits, another instance can claim a task after its lease expires. Use the stable `task.invocationId` to make side effects idempotent.
