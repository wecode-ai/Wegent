---
sidebar_position: 62
---

# Connecting multiple systems to a collaboration project

## Backend data sources and project agents

Web and Wework share **Project settings → Data sources** for cloud projects with Wegent-managed issues. Owners and Maintainers can add sources.

1. Choose HTTPS GET, a read-only POST query, a read-only connector or a webhook. Connectors use the saving user's authorization. Webhooks preview a sample and accept deliveries after saving.
2. Map fields or use JavaScript to return an array. Each record needs a stable `key` and a `title`. Include the reference and context the agent needs in `description`. Only share data suitable for project members. Preview shows up to three rows.
3. In project automation, create an issue creation rule, choose an existing agent and describe the decision criteria, permitted tools and when to involve a person. Rules match automatically. When multiple rules apply, use **Choose an existing rule**. With no selected or matching rule, the import only creates an issue.
4. Save the source. The first pull records existing IDs by default. You can import existing records instead. Duplicate IDs leave existing issues intact. Server collection and issue creation continue when clients close. Inspect, correct and replay failed records individually.

### Project connections and temporary subscriptions

Under **Project settings → Connections**, an Owner or Maintainer chooses their own execution device and grants a specific resource, such as a mailbox or DingTalk conversation. Credentials stay on the device. Only single-agent tasks in this project running under that account on that device may use the resource. Reusing an agent in another project requires a separate grant.

Grants allow subscriptions by default. To send email or DingTalk messages, enable sending before launching a Codex task. Confirm each outgoing message. For example, instruct the agent to listen for a specific contact for four days before sending a question, check any reply, and report a timeout in the issue. The first match or timeout resumes the original task once. Delivery requires the original device online and a resumable session. A timeout does not establish success.

For completed issues with human participation, managers can preview de-identified suggestions based on handoff states and confirm a prompt or knowledge base update.

### Import and task continuation

```mermaid
flowchart LR
  A[Endpoint or push] --> B[Transform and deduplicate] --> C[Create issue]
  C -->|task.created| D[Project automation]
  D -->|Assign| E[Existing agent task]
  H[Project grants] -->|Scope resources| E
  E -->|Confirm each send| I[Connection delivery]
  E -->|External signal needed| F[Native task subscription]
  F -->|Event or timeout| E
  E -->|Decision needed| G[Issue participation]
  G -->|Reply| E
```

Send authenticated project management requests to `POST /api/v1/cloud-projects/{projectId}/data-sources`. Use `preview` before `save`. For a read-only connector, supply its qualified tool name and JSON arguments. HTTP tools must use GET. MCP tools must declare `readOnlyHint: true` and cannot declare destructive or open-world behavior. This example previews a push source.

```json
{
  "action": "preview",
  "config": {
    "name": "Tickets",
    "url": "",
    "method": "PUSH",
    "format": "json",
    "enabled": true,
    "importExisting": false,
    "interval": 5,
    "transform": {
      "key": "id",
      "title": "title",
      "description": "reference"
    }
  },
  "payload": [
    {
      "id": "42",
      "title": "Check inventory",
      "reference": "inventory-42"
    }
  ]
}
```

To save, replace `action` with `save` and remove the sample `payload`. Optional `config.automationRuleId` selects an existing issue creation rule. Its trigger conditions still apply. Mappings also support `priority`, `tags`, `start_at` and `due_at`. Use paths or a script for JSON and a script for text or hexadecimal input. Additional authorized GET responses are passed to the script as `{ data, extra }`.

- Send `deliver` with the returned source `id` and `payload`. Retain the data and retry on conflict. Use `lookup` with `id` and `key` to check progress and the linked issue.
- Page through `failures`. Use `failure` with the source `id` and failure identifier `failure` to read `row` and `revision`. Send these four fields to `retry` after correction.
- Discover authorized resources in the current task. For project execution, use `list_connection_event_providers` and `list_connection_event_resources` in `wework_space`, then call `subscribe_connection_events` with continuation instructions, recheck once and finish the turn if still waiting. Verify current state before acting on a wake-up. A source delivery only imports issues. Group roles gain no personal conversation controls.

Manage grants with `add`, `list` and `remove` at `POST /api/v1/cloud-projects/{projectId}/connections`. Pass the entire discovered resource as `source`, match event fields with `match` (for example `{"/senderId":"someone@example.com"}`) and describe the next action in `continuation`. Use `wait_for_event: true` and `timeout_seconds: 345600` to wait four days from activation. Confirm activation before calling `send_project_message`. Reuse `message_key` for the same message. DingTalk group subscriptions listen for mentions of the connected account by default.

### Deployment

Migration `c57b6f22fa12` creates the project connection grants table after the data source migration and indexes task bindings and issue executions. Assess the cost of online index creation on both existing tables before deployment. Downgrading removes the new indexes and grants and preserves device accounts.

Migration `b16e317dcf92` creates the source and import record tables. Downgrading removes configuration, progress, failed records and deduplication links. Existing issues remain.

Enable Rust Backend migrations, scheduler and workers. Collection runs every 15 seconds and the creation queue every five seconds. Each read processes one page of up to 4,096 transformed rows. Oversized pages leave the cursor unchanged. Responses are limited to 4 MiB each with a 25-second network timeout, two seconds for JavaScript and no redirects. An empty next cursor closes a cycle and commits its timestamp or opaque watermark. Use stable ordering and overlapping windows when needed.

Configure `WEGENT_SOURCE_<projectID>_<alias>` on API and workers with the exact url, method, headers and POST body. Bind cursorParameter and optional sinceParameter for pagination. A privateAddress pins an HTTPS domain to a private IPv4 address. Joined GET grants require allowJoin. With signingKey the HMAC-SHA256 input consists of Unix seconds, method, full URL and actual request body separated by newlines. GET has an empty body. X-Source-Time carries the timestamp and X-Source-Signature carries the hexadecimal signature. Authorized connectors handle OAuth. Keep credentials out of samples, scripts and project settings.

## Device-based integrations

A project manager writes or imports a collector in Wework and chooses this computer or an online cloud device. A single program can join multiple sources. Several programs can write to the same project. **The SDK is optional.** Programs implement business logic. Existing issues, statuses, history, workbench records and access rules store the results without adding database tables. Wegent users can read the shared results that their project permissions allow.

Enable **Settings → General → Experimental features** in Wework to see **System integrations** and **Device sync**. Both are hidden by default. Members can view workbenches, draft stories and assign work without enabling experimental features.

Disabling the switch pauses collection on this computer. Saved programs, approvals and checkpoints are retained. Re-enabling it resumes local programs previously set to sync continuously. Other devices keep running independently. To stop a program there, select its execution device and choose **Stop** first.

## Choose a path

| Available access | Approach | Example |
| --- | --- | --- |
| The source team can make changes | Provide a GET endpoint that returns a project result in JSON, using any language | `digest/integration.json` |
| The system already has APIs | Use plain JavaScript to join, filter and convert data on the device | `restock.json` |
| The integration has several inputs or complex logic | Bundle TypeScript with the optional SDK into a JSON file | `purchasing/index.ts` |
| Only a signed-in site is available | Control the built-in browser to collect cards, details, pages or a site’s JSON responses | `crawler.json`, `catalog/index.ts` |
| Records are in an HTML table | Select columns in the table helper or use the table reader directly | `support/index.ts` |
| The source has MCP or an authorized connector | Select the tools and optionally use a model to analyze changes | `operations/index.ts` |
| Members need custom interactions | Share workbench records and save editor decisions. A workbench can ship its own program | `weibo-editor/index.ts` |

Examples are in `examples/project-integrations/`. The table assistant can ask a model to suggest ID and title columns using just the headers. Only exact column names are accepted. Select any description columns yourself and review the resulting JavaScript. See [System integrations](../../wework/projects.md#project-integrations).

## Develop and test in Wework

Open **Collaboration → Project → Project settings → System integrations**. Cloud projects require an Owner or Maintainer. Choose an execution device and check that it can reach the source.

| Device | Sources | Running conditions |
| --- | --- | --- |
| This Wework instance | HTTP, direct MCP, connected apps, built-in browser and tables | Works with local and cloud projects. Sign in to protected sites in the same Wework instance. Leaving the project keeps the program running. Exiting Wework pauses it. |
| Online cloud device or remote Executor | HTTP, direct MCP and connectors authorized on that device | Cloud projects only. The device needs the collector runtime, access to the Backend and network access to the sources. Use a cloud model for inference. The device works independently when the desktop app closes. |

**Develop with AI** opens a manifest and a JavaScript editor. Write the program yourself or choose a development model. Describe the source, stable key, change detection, output and failure handling. Select **Generate code**. Review any proposed changes to permissions, then choose **Apply to draft** or **Apply code only**. The model receives the request, manifest, code, error location and call summary. Keep credentials and sensitive data out of this input. A collector can run without a model.

**Test locally and run in the cloud.** In a cloud project's editor, change **Execution device** to keep the code and manifest on screen. From a preview, choose **Edit and debug** first. After connecting, select any required runtime model and workbench, authorize sources on the destination and preview against the live source. If the same program ID already exists there, the preview uses that device's checkpoint and shows a replacement notice. Switching leaves the original schedule running. Stop it first when you want a single writer.

Try this service check. Paste the manifest and code into the respective fields and replace the URL with a Wegent backend that the device can reach. `127.0.0.1` refers to the execution device.

```json
{
  "version": 1,
  "id": "serviceSummary",
  "name": "Service summary",
  "sdk": true,
  "sources": [
    {
      "id": "health",
      "kind": "http",
      "url": "http://127.0.0.1:8000/api/startup"
    }
  ]
}
```

```js
async ({ sources, state, debug, project }) => {
  const result = await sources.read('health')
  await debug('Service status', { status: result.status })
  if (state.changed('status', result.status)) {
    state.set('lastChange', project.now)
  }
  state.set('runs', (state.get('runs') ?? 0) + 1)
}
```

1. Select **Review and test → Read and preview**. Inspect the sources, calls, samples, saved state and proposed state. Preview does not commit project writes, send declared events or advance the checkpoint.
2. On failure, select **Edit and debug**. Use the error location and field names to edit the code or choose **Fix with AI**. Applying the suggestion updates the draft. Samples appear only in the current preview. They are neither saved nor automatically sent to the development model.
3. **Save and sync** publishes to the selected device and runs once. Wait for acknowledgment. If a reply is lost, Wework checks the publication ID. If the result is unknown, reopen the page and check the version before saving again.
4. Choose an interval, then **Start sync**. The interval starts after each run. Keep **Run details** open to see the next checkpoint. Choose **Edit and debug** to change an installed program. Replacing it starts one run with the reviewed grants. Enable the watch again if needed.

**State and recovery.** The execution device keeps program versions, grant references, enabled intervals, checkpoints and receipts under the account and project. Its secure store manages credentials. Project members see the issues and workbench records that a program writes. Reopening Wework under the same account or restarting the cloud Executor resumes enabled, current versions only. Stopped, removed or replaced versions stay stopped. Transient network and read errors retry with backoff. Lost grants, permission conflicts, invalid programs and uncertain deliveries require review. Changing devices does not transfer checkpoints or browser sessions.

### Monitor two live services with MCP and HTTP

`examples/project-integrations/service-monitor/` includes an importable `service-monitor.json` and a read-only MCP server in `health_tools.py`. The example uses a reachable Wegent backend, Chat Shell and a text generation model. Teams with a compatible MCP tool can substitute its URL and name in the manifest.

1. On the execution device run `uv run --project backend python examples/project-integrations/service-monitor/health_tools.py`. The server listens only on `127.0.0.1:47644`. The `system_health` tool reads `http://127.0.0.1:8000/api/startup`. To change this fixed endpoint, set `STARTUP_URL` before starting the server. Callers cannot supply URLs or headers.
2. Set the URL for `secondary` to the other service's health endpoint. The default is `http://127.0.0.1:8001/health`. Both sources must return a string field named `status`. The MCP tool also returns its observation time as `at`.
3. Import the program, choose a model and preview. Review the sample and proposed issue, then save and start watching. Only the two status values go to the model. After the first successful sync, each round updates its timestamp and counter. Unchanged status skips generation and issue writes.
4. In an isolated environment, take the secondary test service offline and restore it. Inspect the call sequence, time and write counts in **Run details**. A failed HTTP read records `unreachable` and leaves the cause open. Both changes update the same `service-health` issue and preserve its workflow status. An MCP failure, a permission error or missing required fields leaves the last checkpoint intact.

In the editor, change the comparison or write to a workbench. Editing and preview remain available if the development model list fails to load. If a suggestion matches the current draft, the editor keeps the draft and asks for more detail. For a `ReferenceError`, the editor uses the preview coordinates and the reviewed source code to identify a possible missing SDK parameter. The hint excludes source samples.

### Write a web crawler

Check which business data you may collect. Your program decides how to discover records, traverse pages, detect completion and write results to issues, a workbench or approved destinations. For stable pages, AI can help write the program once. Scheduled reads then run without a model. Call a model only for decisions that need it. Both plain JavaScript and the optional SDK provide `browser(id)`.

The first operation on each source opens a hidden window on the selected computer using Wework’s built-in browser partition. Subsequent calls on that source reuse this window for the run. Switching the foreground tab does not affect the crawler. Completion and cancellation release the window. Browser credentials stay off the collaboration backend. Cookies and same-origin local storage are available. Recreate temporary filters, in-memory state, scroll position and `sessionStorage` state in your script if needed.

In **Start with a webpage → Script**, enter an entry URL and select **Same-origin browsing and requests**. This script traverses the catalog through the site’s own API. Start at `http://127.0.0.1:47640/sample/desk` to avoid loading the first batch twice. It needs no model.

```js
async ({ browser, project }) => {
  const page = browser('site')
  const rows = new Map()
  let cursor = 0
  do {
    const response = await page.get('/sample/list?cursor=' + cursor)
    if (response.status !== 200) throw Error('Cannot read catalog')
    const batch = JSON.parse(response.body)
    for (const { id, title } of batch.items) {
      rows.set(id, { key: id, title, description: id, status: project.statuses[0] })
    }
    cursor = batch.next
  } while (cursor !== null)
  return { issues: [...rows.values()] }
}
```

A program can declare several `{id,kind:"browser",url,access}` entries in `sources`. Use HTTPS outside loopback. Origins include the scheme, host and port. Review each source separately. Browser methods return promises. The raw protocol also works, for example `call('browser.queryAll', {id:'site', selector:'article', children:['h2','a']})`.

| Minimum access | Methods | Behavior |
| --- | --- | --- |
| `page` (default) | `inspect()`, `text(css?)`, `html(css?)` | Read visible text and control references, text from a region or HTML with scripts and form controls removed. The default region is the page body |
| `page` | `queryAll(css, children?)` | Each visible match has `tag,text,attributes,href?`. Pass child selectors such as `['h2','a']` and read `row.children.h2[0].text`. Read a whole batch in one call |
| `page` | `waitFor(css)`, `waitFor({text})`, `waitFor({})`, `scroll(pixels,css?)`, `close()` | Wait for a visible element, text or a brief pause in DOM mutations. Scroll the page or a container. Close early to free the window. The next call reopens the entry URL |
| `site` | `goto(url)`, `get(url)`, `watch(path)`, `response()` | Navigate and make authenticated GET requests within this origin. Observe JSON responses to the site’s own Fetch or XHR requests |
| `interact` | `click(target)`, `fill(target,text)`, `select(target,text)` | Adds clicks, input and selections. Pass a CSS selector or a control from the latest `inspect().controls`. Inspect again after the page changes |

`get()` and `response()` return `{status,type,body}`. Check the HTTP status and parse the text body in your program. Browser methods do not expose headers or the cookie jar. Response bodies can still contain private data. Select only approved fields for sharing. The script runs in its own JavaScript environment without injecting business code into signed-in pages. Treat web content as untrusted data and keep it out of executable code.

**Initial and subsequent requests.** Call `await page.watch('/sample/list')` before triggering a request. Make it your first operation to capture initial loading. Then use `await page.response()` for the first matching JSON response. Start a new subscription after consuming the previous response. A path alone ignores query parameters. Supplying a query requires an exact match. Each window supports one pending observation. To paginate, subscribe, click, consume the response and wait for a new record in the DOM. See `crawler.json`. For virtual lists, read each rendered batch, deduplicate by business key and stop on an end marker or stalled cursor.

**Model decisions.** Declare `model:true`, then obtain `{text,controls,truncated}` from `await page.inspect()`. For example, send just numbered control names to `call('model.generate', {instruction,input})`, validate the chosen index and use `await page.click(controls[index])`. Verify every target, permit only approved actions and check the extracted records against the source. The **AI browsing** starter turns IDs and titles into issues. Custom scripts can combine APIs, models, DOM and additional sources.

**Limits.** Preview performs real interactions. A website’s buttons can have side effects. Actions requiring approval, cross-origin main-frame navigation, pop-ups and downloads stop collection. Use the built-in browser panel for login and human verification, then run with the final page URL. Canvas images, cross-origin frames and pages requiring trusted input may be inaccessible. The device supports two concurrent collection windows, a 15-second operation deadline and up to 1 MiB per response body. Read large sources in batches by region, cursor or time window.

### Independent service without the SDK

Import the following file after replacing the address. The service manages its upstream data access. The device makes a GET request to the declared URL. It sends no project session, browser login, model credentials or local checkpoint to the service.

```json
{
  "version": 1,
  "id": "releaseDesk",
  "name": "Release desk",
  "issues": true,
  "program": { "url": "https://intranet.example/desk" }
}
```

The service returns a JSON object like the one below. Keep the issue `key` stable within a given program `id`. Select a supported project status. Returning an empty array leaves existing issues intact.

```json
{
  "issues": [
    {
      "key": "release-164",
      "title": "Check the canary",
      "description": "The error rate is 0.2%. Check rollout criteria.",
      "status": "in_review"
    }
  ]
}
```

### Device program without the SDK

Import this file while the example services are running. The program uses `call` directly. A production program should validate its inputs and use its own endpoints and stable keys. Teams can use a different build tool to generate `program`.

```json
{
  "version": 1,
  "id": "openOrders",
  "name": "Approval tracker",
  "sources": [{"id":"orders","kind":"http","url":"http://127.0.0.1:47631/orders"}],
  "issues": true,
  "program": "async ({ call }) => { const rows = await call('sources.read', { id: 'orders' }); return { issues: rows.map(o => ({ key: o.number, title: o.item, description: o.number, status: o.approved ? 'completed' : 'pending' })) } }"
}
```

### Optional SDK

In the editor, declare the required capabilities and set `"sdk": true` to write an async function using the SDK context. For TypeScript development, build the program in the repository.

Create `integration.json` and `index.ts` in a directory in the repository. Declare `version`, `id`, `name` and the needed permissions in the JSON. Export an async function from the entry module. `defineIntegration` packages calls and results using the same protocol. Importing a program installs no dependencies and executes no package lifecycle scripts.

| Task | Helper |
| --- | --- |
| Cursor pagination | `for await (const page of sources.pages('orders', {}, p => p.next ? {cursor:p.next} : null))`. Return null to finish. Repeated cursors raise an error. Declare HTTP query parameters in the manifest. |
| Change detection | `state.changed('version', version)` compares a stable primitive such as a string. The new fingerprint advances on commit. |
| Model analysis | Declare `model: true` and choose a runtime model. `await model.json(instruction, input)` parses JSON. Validate domain fields before using them. |
| Project data | Declare `issues: true` to use `issues.upsert(key, fields)`. Declare collections and select a workbench to use `await data.upsert(collection, key, value)`. It reads the record revision and accepts either a value or a function of the previous value. |
| Lower-level calls | The SDK also exposes `call` and `browser(id)`. Omit `sdk` to return the entire plan directly, as in `health.json`. Programs that require a full process environment can expose their own HTTP endpoint. |

```ts
import { defineIntegration } from '@wegent/smart-app-sdk/integration'

export default defineIntegration(async ({ sources, issues, actions }) => {
  const orders = await sources.read<{ id: string; ready: boolean }[]>('orders')
  for (const order of orders) {
    issues.upsert(order.id, {
      title: order.id,
      description: order.ready ? 'Check handoff details' : 'Waiting for prerequisites',
      status: order.ready ? 'in_review' : 'pending',
    })
    if (order.ready) actions.propose('handoff', order.id, { order: order.id })
  }
})
```

This fragment needs `issues: true`, the `orders` source and the `handoff` destination. Run `node packages/smart-app-sdk/build-integration.mjs <directory> <output.json>` from the repository root.

## Protocol v1

Set `version` to 1. An `id` starts with an ASCII letter and may include letters, digits, underscores and hyphens, up to 64 characters. Programs, sources and actions have separate IDs. The UI shows `name`. Check code and origin before import. Keep secrets out of manifests, URLs, logs, checkpoints and project data. The `program` value is a JavaScript function expression or `{url}`. Declare only the capabilities the program needs.

| Declaration | Behavior |
| --- | --- |
| `sources: [{id,kind:"http",url,query:["order"]}]` | GET a fixed URL without redirects or ambient credentials. `format` defaults to `json`. Use `text` for plain text or `response` for `{status,type,body}`. The optional `query` list specifies allowed parameter names. |
| `sources: [{id,kind:"browser",url,access}]` | Use `browser(id)` for a device browser session. Select `page`, `site` or `interact` |
| `sources: [{id,kind:"table",url,table,columns}]` | Read a table in the device browser session. Manifest index `table` defaults to 0. Only selected `columns` are passed to the program when specified |
| `sources: [{id,kind:"mcp",url,tool,auth:"device"}]` | Call a named tool directly over Streamable HTTP. Omit `auth` for public endpoints. Verify private services on the selected device. |
| `sources: [{id,kind:"connector",connector,tool}]` | Use a connected app in the current account. Check its identifier, tool name and read-only risk annotations |
| `issues: true` | Read, create and update issues linked to this program by stable key |
| `collections: ["reports"]` | Use named collections in a cloud workbench chosen by the user with approved data access |
| `model: true` | Send program-selected inputs to the chosen model. Review what can be disclosed to the model |
| `actions: [{id,url}]` | Propose a POST to the declared endpoint. Each send needs review unless the user explicitly enables automatic sends for this destination. Set `review:"required"` to require review every time |

### Inputs and calls

The function receives a single object. `browser(id)` provides approved browser operations. `project` contains `id`, `name`, `statuses`, `model`, optional `modelLabel` and `now`, the current time in milliseconds. `state` is the last completed device checkpoint. `call(method, params)` accepts JSON and returns a promise.

| Method | Parameters | Return value |
| --- | --- | --- |
| `sources.read` | `{id,args?}` | Source result. Pass arguments to MCP or connector tools or declared HTTP query parameters |
| `debug.inspect` | `{label,value}` | Up to 16 samples per preview. Each label accepts 80 characters and each serialized value accepts 16384 characters. |
| `issues.get` | `{key}` | Linked issue with `id,title,description,status,version` or `null` |
| `data.get` | `{collection,key}` | A workbench record with `value,revision` or `null` |
| `data.claim` | `{collection,key,signature,output:{collection,key}}` | True when this batch may proceed. False if finished, the destination already exists, or another device is processing it |
| `model.generate` | `{instruction,input,cache?}` | Text generated by the selected model |
| `actions.status` | `{id,key}` | Device receipt `none`, `pending`, `sent` or `declined` |

The return value is a JSON object. Every field below is optional. After validating the result the host applies issues, workbench records and outgoing operations in that order. QuickJS runs in a dedicated worker without direct access to the DOM, network, files, host processes or a module loader. Independent services can use native libraries or other languages.

| Output | Meaning |
| --- | --- |
| `issues: [{key,title,description,status}]` | A stable key addresses one issue. Use `project.statuses` to handle custom boards |
| `data: [{collection,key,revision,value}]` | Use revision 0 for creation and the observed revision for updates. Identical content is skipped. Stale writes conflict |
| `actions: [{id,key,body}]` | `id` selects a destination and `key` identifies one business event. Use a new key for a different event |
| `state: {...}` | Next device checkpoint. Omission preserves the current checkpoint. The SDK offers `state.get/set/delete` |

Keys must be stable and nonempty. Duplicate issue keys, collection addresses or action events in one result are rejected. The program length budget is 256 Ki characters, the VM heap is 32 MiB and the compute budget is about two seconds excluding host calls. A device run has a 120-second timeout and up to 128 host calls. For larger datasets use a service returning incremental results. Table extraction covers a single rendered table with up to 201 rows including headers and up to 50 columns. Merged cells, redirects or missing columns stop the read. Table reads and outbound writes require HTTPS except for local loopback HTTP.

A table URL may include a `#/path` route. Keep credentials out of both query strings and fragments. A changed source or receipt invalidates an earlier confirmation. Sync again and review the current result before sending.

### Execution modes and recovery

Every execution starts at the entry point. Use plain JavaScript with `async ({call,run,project,state,browser}) => ...` or access the same metadata through `ctx.run` in the SDK. Save business facts such as the incident ID, evidence revision and conclusion in `state`. Browser sessions, model conversations, global variables and memory caches cannot serve as checkpoints.

| `run.mode` | Purpose | When progress can advance |
| --- | --- | --- |
| `preview` | Read and preview | Never. A new program has `run.revision` 0. Replacement previews use the current installed revision |
| `sync` | First save, manual sync or watch | A full successful run with no outstanding proposals or occupied batches |
| `review` | Apply a proposed issue change and continue | Recheck the proposed change and issue version, then follow the full sync rules |
| `confirm`, `retry`, `decline` | Recompute and verify one delivery before applying a decision | Only the selected event changes. Sync again to update issues and progress from receipts and the business system |

- `run.revision` identifies the installation. Source revisions come from the business system. Key cached conclusions by both revisions and by business ID. A returned `state` replaces the entire checkpoint. Omitting it preserves the previous value. The SDK stages changes with `state.get/set/delete`. The limit is 512 Ki characters.
- Declare `query:["order"]` on an HTTP source to call `call('sources.read',{id:'order',args:{order:'A&B'}})` or `sources.read('order',{order:'A&B'})`. Use strings, finite numbers or booleans. The host encodes them and preserves the approved origin, path and fixed query parameters. Table sources accept no arguments.
- MCP prefers `structuredContent`. The host tries to parse a single text block as JSON and otherwise returns its text. Multiple blocks remain a `content` array. Connected apps return structured data first, then `content` or the original result.
- Programs can catch `error.code` values `read`, `page`, `browser`, `browserTarget`, `tool` and `model`. The host supplies `error.source` where applicable. Keep partial evidence for reviewers and leave an incomplete investigation retryable. Uncaught errors, access denials, authentication failures and cancellation terminate the run.
- Repeated model calls within a run are independent. Between preview and first save or a proposal and its review, the first 16 calls can reuse results by position, selected model, instruction and input. An ordinary new sync starts fresh. For independent samples across phases use `model.generate(instruction,input,{cache:false})` or include `cache:false` in `call('model.generate',...)`.
- `data.claim` returns a boolean by default. Pass `detail:true` in the native call or `{detail:true}` as the fifth SDK argument to distinguish `available` in preview, `acquired`, `processed`, `exists` for an existing output and `occupied` for an in-flight batch. The first two correspond to true. An occupied batch keeps the device checkpoint unchanged.
- Issue independent `sources.read` calls together. Use `Promise.all` to require both or `Promise.allSettled` to inspect each result. The interpreter overlaps at most two adjacent source reads already in the queue and delivers their results in order. Both count toward the 128-call budget. Browser steps, claims and writes remain serial.
- For a complete snapshot maintained by a machine, use `data.put(collection, key, value, revision, { newerBy: 'end' })`. Native programs set `newerBy: 'end'` on the entry in `data`. Use a nonempty string with consistent lexical ordering or a monotonically increasing safe integer for `value.end`. Equal or older snapshots are skipped. On a write conflict the host rereads once and retries only if the record still exists and the snapshot advances it. Keep normal revision checks for human edits.
- If a complete snapshot is useful on its own, explicitly return `{ incomplete: 'read' }` or `{ incomplete: 'model' }` after a supplementary read or analysis fails. Only complete snapshots with `newerBy` are allowed. Keep them separate from every cursor and output reserved with `data.claim`. Omit issues, outbound actions and state. The SDK drops staged state for this result. Preview fails without writing. Sync can save validated snapshots while reporting failure and keeping the previous checkpoint. Cancellation, permission and authentication failures still stop execution.
- `actions.status(id,key)` and `call('actions.status',{id,key})` return the local receipt. Values are `none` before a receipt exists, `pending` for an uncertain delivery, `sent` after a successful response and `declined` after a refusal. Verify settlement with the destination ledger. Handle a decline and stop proposing the same event so progress can advance. The event ID depends on account and project scope, program ID, destination URL, action ID and business key. Reusing a recorded event with a different body conflicts.
- **Run details** shows the time, calls, errors, write counts, latest event ID and saved device progress. Preview and waiting states also show proposed progress. `model.generate (cache)` means a result was reused. `mcp.upstream !tool` means the tool failed. The device keeps the latest report without call arguments, responses or model reasoning. If completion is missing, check the actual outcome first. Progress itself is visible. Keep credentials out of it.

### Persistence, conflicts and recovery

1. Preview reads real data and may call a paid model. Preview leaves issue writes, workbench updates and declared events pending. Browser interactions are real. Saving checks sources and permissions again and can reuse a preview model result for identical input. Incompatible project state, installation changes, sign-out or missing access stop the run. Return only the fields that may be shared with project members.
2. The device keeps installation versions, checkpoints, issue links, digests and delivery receipts. Creation uses a stable request ID. Unchanged results skip issue writes. When inputs change, the host checks the latest issue version and pauses for human edits that differ from the last write. Reading `issues.get` does not authorize an overwrite. Compare both versions and explicitly choose whether to apply the proposed update. A new source read and issue version check prevent a stale approval from overwriting other edits. Use `issues.get` to react to an editor's decisions in code. Disappearing source rows do not delete issues.
3. Manual confirmation recomputes and checks the event. The destination receives an `Idempotency-Key` header and `{eventId,integration,id,key,body}`. Validate business preconditions and deduplicate the event at the destination. The device records a pending receipt before sending and a sent receipt after success. A connection failure leaves the result uncertain. Check the target system before resending the same event ID. Automatic sync leaves uncertain receipts for manual review and advances no checkpoint while operations are pending.
4. Partial success is possible across systems. If a later row conflicts, the device keeps links for applied issues and preserves the previous checkpoint. Use stable keys and enforce business uniqueness at the destination. Check progress and stop the old writer before moving to a new account or device. Devices cannot migrate active programs or take over another device’s watch automatically.
5. Use `data.claim` for cross-device analysis in the same workbench. Pass a batch record and a separate destination. Version checks reserve the batch and protect existing output. A device must observe the same pending revision for at least 125 seconds before taking over an interrupted run, or 155 seconds for a foreground reservation. When releasing a claim the device writes `finishedAt` and an outcome in the same revision. The outcome is `written` for saved output, `empty` for success without output or `failed` with the previous signature for a failure. Foreground previews preserve the last device outcome. Keep business content out of the cursor key.

<a id="agent-workflows"></a>

## Three agent workflows

From the repository root with workspace dependencies installed, use Node.js 24 to start three local services. Each directory stores separate business data. Choose an available text model on the device for each program. Model decisions can vary. The services operate on test data and use the published examples as design references.

```sh
DIR=$(mktemp -d)
DEMO=examples/project-integrations/agent-workflows/demo.mjs
node "$DEMO" "$DIR" build
printf '%s\n' "$DIR"
node "$DEMO" "$DIR" serve
```

In a Wework test project, open **Project settings → System integrations**. Import the three JSON files from `programs/` under the printed directory. Inspect permissions, select a model, preview and save. In another terminal in the same repository, set `DEMO` to the same path and `DIR` to the printed directory. Choose **Sync once** after each command or watch on the device.

| Program and reference | Exercise | What to verify |
| --- | --- | --- |
| `diligence.json` · [OpenAI supplier comparison](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt) | `node "$DEMO" "$DIR" diligence both`. Replace `both` with `clear`, `research`, `delivery`, `conflict` or `missing` | Port 47731 serves a procurement brief and web cards. Complete data needs no model. For gaps the model selects warranty or delivery terms. Follow versioned links. A conflict or missing evidence calls for review on the same issue RFQ-218 |
| `incident.json` · [Datadog investigation](https://docs.datadoghq.com/bits_ai/bits_autonomous_operations/) | `node "$DEMO" "$DIR" incident misleading`. Try `release`, `upstream`, `unclear`, `unavailable`, `partial`, `restore`, `ack` and `recover` | Port 47732 serves an HTTP alert and two read-only MCP tools. When both versions are slow, check if the agent probes inventory or asks for help. A failed second tool should preserve evidence. Restore the tool and investigate the same alert revision. Repeat sync reads only the alert. Closure requires review and recovery |
| `refund.json` · [Intercom approvals](https://www.intercom.com/help/en/articles/14468561-human-in-the-loop-approvals-for-fin-procedures) | `node "$DEMO" "$DIR" refund apply`, sync, then `approve` and sync. Inspect the ledger with `inspect` | Port 47733 serves tickets, orders, policy, approvals and a test ledger. Separate inquiry, application, supervisor approval and device confirmation. Supervisor approval alone must produce zero attempts. Run `correct` and `approve` before clicking the old confirmation to verify that changing the amount invalidates that proposal under the same request ID. Use `amend` for a new request ID |

For custom measurements try `node "$DEMO" "$DIR" incident measure '灰度版本上线后，结算请求变慢。' 721 53 746 754 601`. The numbers are checkout P95 in milliseconds, affected users, canary P95, stable P95 and inventory P95. Test follow-up questions with `refund ask '你好'`, supervisor refusal with `refund reject` and device refusal with **Decline**.

For [recovery after interruption](https://openai.github.io/openai-agents-python/human_in_the_loop/#recovering-after-a-crash), approve a new request and sync. Before clicking **Confirm and send**, run `node "$DEMO" "$DIR" refund drop`. The service will disconnect after posting to the ledger. Use `refund inspect` to verify that `attempts` is 1 and a receipt exists. Sync twice. The program should recover from the ledger with only one attempt. To post another refund, stop the service and use a fresh directory.

## Run the examples

Use Node.js 24 and install the workspace dependencies with pnpm. Run these commands from the repository root. The demo binds only to loopback and keeps a separate SQLite file in the specified temporary directory. Prebuilt programs and the demo script can use `serve` without an SDK.

```bash
DEMO=$(mktemp -d)
node examples/project-integrations/demo.mjs "$DEMO" build
node examples/project-integrations/demo.mjs "$DEMO" order PO-218 CAMERA 'News camera' 3
node examples/project-integrations/demo.mjs "$DEMO" stock CAMERA 1
node examples/project-integrations/demo.mjs "$DEMO" report INC-68 'Upload timeout' 23
node examples/project-integrations/demo.mjs "$DEMO" serve
```

In a second terminal set `DEMO` to the directory printed on startup. Run each command below after `node examples/project-integrations/demo.mjs "$DEMO"`. Sync after each change or start watching on the device.

| Import | Expected behavior |
| --- | --- |
| `purchasing.json` | The order awaits approval. `approve PO-218` reveals a shortage. After `stock CAMERA 9`, review and confirm shipment. The next sync shows completion and 6 remaining |
| `support.json` | Read `http://127.0.0.1:47633/desk` with the built-in browser. After `resolve INC-68`, the original issue completes |
| `digest.json` | An independent service returns a daily report in China Standard Time. Repeated sync updates the same day's report |
| `restock.json` | `stock CAMERA 2` suggests adding 3 units. `stock CAMERA 8` completes the same issue |
| `operations.json` or `operations-model.json` | The first reads local MCP. The second also uses a text model. Try `report INC-79 'Review queue delay' 17`, check the on-call issue, resolve the incident and sync again |
| `weibo-editor.json` | Requires enterprise MCP access, an authorized installed workbench and a model. The demo supplies no Weibo data. |

Run `inspect` to verify inventory, incidents and orders. These examples assume the standard board statuses.

### Verify the session of the built-in browser

Run `node examples/project-integrations/browser-session.mjs`. This loopback site uses a temporary test marker and requires no real account.

1. In **System integrations → Start with a webpage → Table helper**, read table 1 at `http://127.0.0.1:47640/sample/desk`. The first attempt should fail and print `sign-in required` in the terminal.
2. In the right-hand built-in browser on the same Wework device, open `http://127.0.0.1:47640/visit`. This sets a marker for the local demo.
3. Return to the project and read the original address again. The terminal should show `granted`. Use 资产号 as the business ID and 设备名称 as the title. Preview should show 相机支架. Save and sync again to verify an unchanged result.
4. Restarting the server invalidates its marker. The program should pause when syncing. Open the visit page again to restore access and sync the same installation.

After sign-in, try each of the following paths in a separate empty project. Programs have independent issue identities.

- Import `crawler.json` and check the three issues from two pages of cards. Optionally pass a file path as an argument when starting the site. Supply an array of JSON records with `id,title,location`. Edit the file and sync again to update existing keys.
- Import the built `catalog.json` to read two batches through same-origin GET. Both programs run without a model.
- Choose **Start with a webpage → AI browsing**, enter `http://127.0.0.1:47640/sample/editor` and ask to open 待选话题 and collect topic IDs and titles. Choose a model that can output JSON. Check **Calls** for model selection of the section and extraction of the two topics. The site uses local demo data.

### Handoff using only the Python standard library

`examples/project-integrations/handoff/service.py` is an independent service bound to port 47638 on loopback. It stores the receipt in `handoff-receipt.json` under the supplied directory. It needs no Node.js, SDK or third-party Python package.

```sh
HANDOFF=$(mktemp -d)
uv run --no-project examples/project-integrations/handoff/service.py "$HANDOFF" serve --drop-first
```

Import `examples/project-integrations/handoff/integration.json` directly. Preview shows B-703 and a proposed receipt. Keep manual confirmation enabled, save, sync and confirm delivery. The optional `--drop-first` switch closes the first connection before signing for the equipment. Omit the switch for the ordinary path.

In a second terminal set `HANDOFF` to the directory printed at startup and check the record.

```sh
uv run --no-project examples/project-integrations/handoff/service.py "$HANDOFF" inspect
```

Compare the event ID and verify `attempts` is 1 and `received` is 0. Additional syncs should never resend. Once verified, choose **Verified, retry** and sync again. The event ID should be unchanged, `attempts` should be 2, `received` should be 1 and the original issue should be completed. Use a fresh directory for a different project.

## Weibo workbench

Before building, replace `https://mcp.example.com/trends` and the sample tool names in `examples/project-integrations/weibo-editor/integration.json` with your endpoint and actual tools. For the built-in feed, update `readOperations` in `examples/project-workbench/weibo-hot-editor/project-app.json` as well. Keep the source aliases. Adapt the ranking type (`main` in the example), parameters and response mapping in `lib/weiboSignals.js` to the service contract.

Run `node examples/project-workbench/weibo-hot-editor/build.mjs <new-directory>` from the repository root. Import that directory or a ZIP with `project-app.json` and `dist/` at its root. See [Weibo trends and device sync](../../wework/projects.md#weibo-trends-and-device-sync) for the editorial flow and the project default view.

| Source alias | Example MCP tool |
| --- | --- |
| `rankHistory` | `trend_history` |
| `rising` | `rising_terms` |
| `popular` | `popular_posts` |

To run a standalone collector, build with `node packages/smart-app-sdk/build-integration.mjs examples/project-integrations/weibo-editor ./weibo-editor.json`. In **System integrations**, select a device with intranet access, import the JSON, and choose the installed editorial workbench and a runtime model. The three sources use one MCP endpoint. Enter the full Authorization header value in the password field and select **Verify and authorize**. Portal login and MCP authorization are separate. Review tools with missing read-only metadata before approving them. Explicit write and destructive tools are rejected. Keep secrets out of code, chat and workbench configuration.

Read and preview, save and sync, then enable the watch on the selected device. An installation with approved connector tools and a model can also run the bundled `projectFeed` locally. Both paths use the same program. Enable one of them. Editors can read the project without access to the device credentials.

### Refresh the ranking independently of suggestions

1. Request the last ten complete minutes. Each minute must contain 50 distinct topics and the sequence must cover the requested window without gaps. Track rank and heat for each topic, leaving missing positions blank when it was outside the top 50. An incomplete ranking leaves the last valid list in place.
2. Compare the first and last minutes. A new entry, a rise of at least three places or a move into the top ten triggers concurrent reads of rising terms and popular posts. Deduplicate on movements, early candidates and related post IDs before inference. The ranking can still refresh without a new analysis.
3. Check candidate topics and cited post IDs. Each suggestion may contain zero to two drafts. Omit generated copy for high-risk topics requiring verification. Record an empty outcome when there are no suitable suggestions. If the entire response fails validation or a recoverable supplementary read or model call fails, save the validated ranking separately. Keep the earlier suggestions with their own source times and let the failed batch run again.

The example uses three collections in the existing project record store and needs no new tables.

| Collection | Writer | Contents |
| --- | --- | --- |
| `hot_desk_state_v1` | Collector | `board` advances by `end` and holds the latest complete ranking. `live` and `snapshot` track separate progress for live and imported analysis |
| `hot_desk_v1` | Collector or an editor sharing a preview | Suggestions, evidence and time for each batch. Sync preserves published editions |
| `hot_desk_assignments_v1` | Editors | The Beijing calendar date, origin and normalized topic identify one story. Repeated appearances on the same day share the draft, assignment and review history |

The collector declares only the first two collections. Editors must save their own changes. The workbench manages assignments, reviews and handoffs. The host enforces project access and record revisions. For mandatory approvals or compliance audits, validate decisions in the authoritative service. The workbench never posts to Weibo.
