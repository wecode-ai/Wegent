---
sidebar_position: 31
---

# Project workbenches with Smart Apps

> Architecture and deployment guide. Section 9 describes acceptance criteria. Consult the verification report for actual results.

## 1. Product boundary and architecture

Projects own collaboration resources, membership and authorization. A workbench is an installation of a Smart App in a project. DSH is an optional local runtime. One app identity can publish desktop and project Web builds independently. Web-only apps are supported.

The host keeps project identity, the workbench switcher, native collaboration and authorized project settings outside the app. The app owns the entire remaining area, including scrolling, navigation, routes, layout and interactions. A canvas, a master-detail screen and a dozen-page product use the same contract. Issue integration is optional. The native workbench retains each client's current board, table, planning and file features.

```mermaid
flowchart TB
    A["Smart App identity"] --> D["Desktop DSH release"]
    A --> W["Project Web release"]
    D --> L["Personal installation, local DSH and HostPipe"]
    W --> S["Validated, authorized package delivery"]
    P["Publisher project distribution grant"] --> I["Installation pins Web release"]
    W --> I
    I --> H["Shared ProjectWorkbenchHost"]
    B["Wegent Web"] --> H
    E["Wework project page"] --> H
    H --> F["Isolated iframe with full content area"]
    S --> F
    F <-->|MessageChannel| H
    H --> G["Authorized platform services"]
    G --> C["Issues, files and agents"]
    G --> X["Connectors and business services"]
    G --> T["App storage and resource links"]
```

This design targets cloud collaboration projects available on both clients. Personal tasks, local projects, existing desktop installations and older clients retain their behavior. Browser use requires no desktop device. The platform does not host DSH or run arbitrary server code from app bundles. Apps may contribute native Issue panels, server actions and automation events.

## 2. Existing integration points

- `wework/electron/src/runtime/workbench-dsh-runtime.ts` prepares a profile and local packages and starts the bundled runtime. A web profile still needs DSH. The backend Smart App package parser and desktop validator require a DSH type, installPackage, profile, Node and DSH versions. Keep these checks for desktop packages.
- `SmartApp` supplies a stable identity. `SmartAppRelease` is unique by app and version. Personal downloads resolve latest_release_id. Project releases use their own index and require project authorization.
- `CollaborationApp` and `CloudTodoWorkspaceView` use `CollaborationProjectViewShell`. Web already contributes milestones, calendar and Gantt. Place workbench selection outside this shell so app routes stay internal.
- Resolve explicit navigation before `projectViewFromQuery` or `cloudTodoWorkspaceNavigation` defaults to board. Keep `board_views.default_view_id` for board configuration only.

## 3. Authoring and distribution

Extend the existing assistant and scaffold with project templates, SDK types, preview and verification. Share components and domain logic. Isolate identity, files, models and persistence behind adapters. Node, local databases and HostPipe logic stay local or move to an authorized service provided by the author. The platform never converts local code or transfers personal data automatically.

Publish a project ZIP with `project-app.json` and a build directory against an existing or new application. Keep `plugin-manifest.json` for DSH. Validate ownership, paths, links, expansion limits, entry, protocol and declared capabilities. Scan the artifact, bind its manifest and digest to an immutable release and serve only the build directory. Never execute archive scripts on the asset service.

Preview and publication scan decoded files for sensitive paths, private key markers, mismatched asset types, remote scripts and refresh redirects. The server binds a canonical manifest and sorted paths and contents to a SHA-256 digest. Authors can expand the release report for checks, file count, bytes and digest. Client-provided scan results are rejected. Static checks complement origin isolation, CSP, sessions and capability authorization.

Merge available surfaces by app ID in the new marketplace. Show personal installation and project installation separately. Keep Web-only identities outside the legacy published DSH catalog and preserve its download pointer. Preview with sample data by default. Live project operations retain normal approval checks.

```json
{
  "schemaVersion": 1,
  "version": "1.2.0",
  "surface": "project",
  "runtime": "web",
  "entry": "dist/index.html",
  "protocolMajor": 1,
  "required": ["project.context"],
  "optional": ["issues.read", "issues.create", "resources.link", "ui.openIssue"],
  "settingsSchema": {
    "type": "object",
    "properties": { "source": { "type": "string", "title": "Source ID" } }
  }
}
```

The service determines app identity. Pages, menus, layouts and business types stay internal. The host renders basic JSON Schema settings. Apps may implement advanced settings. Store credential references only.

## 4. Distribution and management

On the Web, choose **Create with AI → Open project in Wework**. Project administrators can then follow these steps. Choose **Project settings → Workbenches → Add workbench → Create with AI**. Wework opens a new task with Smart App Builder and the project name. Select a model, add any skills, describe your requirements and send the task. Review the ZIP, then return to **Add workbench → Import workbench** to preview and publish it. You can also import a folder or ZIP containing project-app.json and dist/, or select a marketplace release.

Preview runs against sample data discarded on close. Publishing and granting to this project creates a new private app owned by the administrator, publishes the Web release and grants distribution only to this project. Choose a different name on conflict. Review capabilities and install and open the app, or install later from the market. Publishing alone leaves installed apps and the default view unchanged.

Publishers grant distribution to a specific project or approve an administrator's request via a project invitation reference. Distribution defaults off. Effective project members may use the installed project surface without individual marketplace access. A public link, individual Issue invitation or former membership is insufficient. Publishers gain no project access. Project distribution grants no personal downloads or external credentials.

Project settings expose a workbench manager to existing project administrators. Select the app, verify or request distribution, choose a release, inspect permissions and outbound destinations, bind connections, preview and enable. Multiple installations of one app have separate names, configuration, capability approvals, data and links.

- Default to native collaboration for existing and new projects. An administrator may designate one active installation. Temporary member switching preserves the project default.
- Pin releases. Show permission, schema and data compatibility changes. Use revision checks to switch release and settings atomically, expire old sessions and retain the previous settings snapshot. Only roll back to compatible, available versions. Data rollback is separate.
- Disable to stop sessions and preserve configuration. Uninstall archives the binding. Restore requires fresh authorization. Permanent purge requires separate confirmation and retention controls. Preserve linked Issues and external records. Restore native navigation when the default installation is invalidated.
- On revocation, membership loss, disablement or release blocking, deny subsequent server calls immediately and notify clients. Offline clients stop displaying content at short lease expiry and revalidate on reconnect. Revocation cannot recall delivered content. Audit grants, changes and sensitive calls.

## 5. Shared host and navigation

Implement `ProjectWorkbenchHost` in `@wegent/collaboration`. Select `native | app(installationId)`. Mount only the active branch. Adapt browser history and Next.js on Web and project space keys, back navigation and native panels on desktop. Discard stale replies on account, backend, project or instance changes. Reuse UI components and supply keyboard access, stable test IDs and Chinese and English labels.

Explicit native Issue, settings or view links take priority, followed by explicit installation links, the project default and native collaboration. `ui.openIssue` can temporarily open a native panel and restore app position. Invalid explicit links show recovery controls. Startup errors offer retry and native navigation without changing shared preferences.

Append `workbench=<installationId>&loc=<encoded-location>` to existing project URLs. Location is optional, bounded, opaque and free of secrets. Never treat it as a network destination. `navigation.setLocation` supports push and replace. Restore through initialization or `navigation.changed` using a navigation sequence to suppress loops. Clear app parameters on native navigation.

Synchronize size, visibility, language and theme. Apps report dirty state for normal exit prompts. Revocation bypasses those prompts. Batch lightweight default metadata into project context, load installations on switcher open and avoid starting inactive board requests or app polling.

```mermaid
sequenceDiagram
    actor U as Member
    participant H as Shared host
    participant B as Wegent
    participant F as App iframe
    U->>H: Open project or workbench link
    H->>B: Start installation
    B->>B: Check membership, distribution, release and installation
    B-->>H: Validated package, session and capability ceiling
    H->>F: Verify sandbox and transfer files over its private port
    F->>H: Negotiate protocol
    H-->>F: Context, capabilities and location
    F->>H: issues.get
    H->>B: Execute under member and installation session
    B->>B: Recheck installation and Issue authorization
    B-->>H: Visible fields
    H-->>F: Result
    B-->>H: Grant revoked
    H->>F: Disconnect and unmount
```

## 6. Plugin protocol v1

`@wegent/smart-app-sdk` exposes typed operations. Share method schemas, errors, fixtures and protocol versions. Use JSON-RPC 2.0 over a dedicated MessageChannel per installation session on both clients. Standalone DSH adapters may use HostPipe and expose project capabilities only in a bound context.

Register listeners before loading the sandbox. Verify the source window, opaque origin (serialized as `null`), protocol version and one-time nonce. Transfer files and the SDK session only through the private port created by that document. An origin of `null` alone never proves identity. `ready` negotiates the major version and capabilities and returns minimal project and user identity, installation, version, public configuration, theme, locale and initial location. Missing required capabilities block only that app. Handle optional capabilities dynamically. Pause high-frequency subscriptions when hidden. Close ports, requests, timers and subscriptions on switch, timeout, failure or document navigation.

| Group | Proposed operations | Contract |
| --- | --- | --- |
| Context and UI | `ready`, `context.changed`, `navigation.setLocation`, `ui.openIssue`, `ui.selectMember` | Native pickers, no page registration |
| Collaboration | `project.members`, `project.statuses`, `issues.list/get/create/update/transition`, `comments.list/create`, `files.pick/preview` | Cursor pagination and existing per-resource rules |
| References | `resources.link/unlink/listIssues/listByIssue`, `resource.open` | Many-to-many links and app-defined positioning |
| Data | `data.get/put/delete/list` | Revisioned keys with indexed pages in project, user or Issue scope |
| Connectors | `connectors.invoke` | Approved operation, input and output scope, member authorization and existing approvals |
| Agents | `agents.invoke`, `ui.openAssistant` | Authorized agents, explicit context and task references |
| Events | `events.subscribe/unsubscribe`, `events.notify` | Filter by visibility, deduplicate by entity and revision, refresh after gaps |

For `issues.list`, pass `nextCursor` unchanged as the next request’s `cursor`. Filtering and visibility checks can produce an empty page. Stop only when `nextCursor` is empty. Restart pagination when the user, project or filters change.

Three independent request, response and notification examples follow.

```json
[
  {"jsonrpc":"2.0","id":"r1","method":"issues.get","params":{"issueId":"1001"}},
  {"jsonrpc":"2.0","id":"r1","result":{"id":"1001","title":"Check error state"}},
  {"jsonrpc":"2.0","method":"events.notify","params":{"type":"issue.updated","issueId":"1001","revision":12}}
]
```

Bind identity in the host session. Allowlist methods, validate requests and responses, bound payloads, concurrency, queues and subscriptions. Use controlled file handles. Use `error.data.code` for unavailable resources, authorization, conflicts, throttling, timeout and expired sessions. Preserve resource hiding. Use idempotency keys for mutations and expected revisions for updates. Surface uncertain external outcomes without blindly retrying.

Apps may use Issues as records, link independent objects or omit Issues. Business systems own business state. Wegent owns collaboration state. No implicit synchronization occurs.

```typescript
type ResourceRef = {
  type: string
  id: string
  version?: string
  locator?: string
}

const app = await wegent.ready()
const resource = { type: 'document', id: '42', version: '3', locator: 'block-7' }
await app.resources.link({ issueId: '1001', resource })
```

Namespace references by project and installation. Type and business ID identify an object within an installation. Version and locator identify a target. Linking requires Issue edit access and approved capability. Filter both directions before pagination. Fetch external labels and content only after source authorization. `resource.open` lets the app focus any position. Preserve controlled references after removal. Support transactional Issue creation with linking. Track and compensate partial external operations using idempotency records. Durable events and actions require server providers independent of open frames.

### Optional Issue panels and background actions

Merge the relevant fields below into the project manifest. These independent features use the same Web entry. Declare and obtain approval for `ui.issuePanel` and `issues.read` for panels. The host checks access when opening a panel from native Issue details. When `app.context.surface === 'issuePanel'`, read `app.context.issueId` and choose how to present the Issue.

Actions require approval for `actions.run` and `data.write`. Supply either `name` or `event`. Callers explicitly submit events. The sole provider, `data.put`, writes to a project collection in this installation. Use revision 0 to create and the current revision to update. The server never executes app scripts.

```json
{
  "issuePanel": { "title": "Feedback" },
  "actions": [
    { "name": "record", "event": "feedback.opened", "provider": "data.put", "collection": "events" }
  ]
}
```

```js
const receipt = await app.actions.run({
  event: 'feedback.opened',
  idempotencyKey: 'feedback-42-opened-1',
  key: 'feedback-42',
  revision: 0,
  value: { state: 'open' }
})
const current = await app.actions.status({ id: receipt.id })
```

Save the receipt ID. Repeating the same request with the same key as the same member in this installation returns the original receipt. Changed input conflicts. A `pending` job runs independently of the frame. The worker checks access and installation and grant revisions before execution. Terminal states are `succeeded`, `conflict` and `revoked`.

### External operation confirmation and reconciliation

Call `app.connectors.invoke({ connection, operation, input, idempotencyKey })` with approved `connectors.invoke`, an administrator binding and member authorization at the provider. Only explicitly read-only, non-destructive, closed-world tools run directly. Other calls require project write access and an idempotency key. The host displays the connection, operation, tool, arguments and risks outside the app for individual approval. The host keeps the 120-second proof bound to this session and request.

After a write timeout, add `checkOnly: true` to the original arguments with the same key. This returns status and an available timestamp without replaying business results. The tool reports success for `completed`. A refusal yields `rejected`. In-flight operations show `pending`, then `uncertain` after 90 seconds without confirmation. For `uncertain` or `not_found`, verify at the source before further action. Track Issue and external writes separately and reconcile partial success in the app.

## 7. Deployment, backend and storage

The Rust collaboration handlers use the existing Smart App identity. Web releases, assets, grants, installations, sessions and app data use `wb_*` resources in `loop_items` without a schema migration. Personal DSH downloads keep their own release pointers.

The cutover leaves deployed tables intact and does not import existing workbench records. Check the current database revision before deployment. If it is `e740c65d931b`, pause the normal upgrade and follow an approved recovery procedure for that revision.

| Server setting | Purpose |
| --- | --- |
| `WEGENT_WORKBENCH_API_ORIGIN` | Trusted gateway root using HTTPS or loopback. Project requests run as the current member |
| `WEGENT_WORKBENCH_MODEL_ORIGIN`, `WEGENT_WORKBENCH_MODEL` | Runtime agents.invoke calls without an agentId use a loopback OpenAI-compatible service with `/v1/chat/completions`. Keep the optional `WEGENT_WORKBENCH_MODEL_KEY` on the server |

Omitting agentId selects local model inference. Providing it requires an administrator binding and Issue creation permission and returns a collaboration record. Connectors require administrator mapping and member authorization.

To manage **Device sync** or **System integrations** in Wework, enable **Settings → General → Experimental features**. Turning it off pauses local collection. Members can still use installed workbenches.

A workbench can declare a packaged program path such as `"projectFeed": "dist/sync.js"`. Its JavaScript expression evaluates to an async function in the device interpreter. It uses the workbench subset of the [integration protocol](./collaboration-data-sources.md). Declare project collections in `feedCollections` and map program aliases to raw connector tool names in `readOperations`. Set `feedImport` to true to expose a JSON file input. A manager must start sync on the device. Opening the workbench alone starts no job.

You can also import the same program as a [standalone collector](./collaboration-data-sources.md#weibo-workbench) in **System integrations**. In the Weibo example, the selected device calls the authorized MCP tools and model directly. Editors only need workbench access to project data, members and events. The collector writes rankings, progress and suggestions. Editors keep assignments, drafts and reviews in a separate collection. Enable one sync path.

For a workbench declaring `projectFeed`, the manager summary and app session context include `modelGatewayConfigured`. A valid loopback endpoint and a nonempty model name enable the gateway option. This flag makes no health request and exposes no endpoint or credential. Wework can also use a device model that supports text generation. Editors can view saved editions and import replays without a model.

Update Web, Wework and the Rust backend together. Existing authenticated APIs carry the package without an additional asset domain. A custom host CSP must permit the `data:` child document and the bundled same-site decoder Worker. The opaque sandbox cannot rely on `localStorage` or `crypto.subtle`. Package dependencies with the app and persist project data through the SDK.

- Set `WEGENT_PROJECT_WORKBENCH_ENABLED=false` and restart all API and job processes to suspend workbenches, lease renewal and queue consumption. The project defaults to native collaboration. Installations and data remain intact. Check queued jobs when restoring service.
- Run a scheduler and worker. For a single process set `SCHEDULED_TASKS_ENABLED=true` and `EMBEDDED_CELERY_ENABLED=true`. Include `project_workbench_actions` alongside existing jobs in any explicit `WEGENT_RS_JOB_ALLOWLIST`. The shared `FLOW_SCHEDULER_INTERVAL_SECONDS` setting controls cadence, defaulting to 60 seconds for this job. Each run claims up to eight batches of 32 with a five-second claim budget.
- The author and management endpoints accept `action: "preview"` for uploads or accessible releases. Redis stores only the quota of eight previews per user per 300 seconds. The response includes `preview: true`, the expiration time and the package. The host supplies sample context and in-memory storage cleared on close. Test real inference, connectors and project writes in an installation.
- Page installations with `cursor` and `nextCursor`, the accompanying catalog with `catalogCursor` and `nextCatalogCursor`, and the separate author list with `cursor` and `nextCursor`. Panel filters or DSH-only apps may produce empty pages. Continue until the corresponding next cursor is empty.

Routes below use the `/api/v1` prefix. Management validates folders or ZIPs and uploads the manifest and built files. Exclude package contents and session IDs from logs.

| Method and path | Purpose |
| --- | --- |
| GET `/smart-apps/project-releases` | Cursor through the signed-in author’s applications and Web versions, including DSH-only identities |
| POST `/smart-apps/project-releases` | Publish or withdraw Web releases as the owner. Grant or revoke distribution with a project invitation reference without needing project administration rights |
| GET `/cloud-projects/{projectId}/workbenches` | Default or selected installation, paginated switcher and management catalog |
| POST `/cloud-projects/{projectId}/workbenches` | Publish, grant, revoke, install, configure, reorder, choose default, upgrade, roll back, disable and archive via action |
| POST `/cloud-projects/{projectId}/workbenches/{installationId}/sessions` | Create a short-lived member session and return `bundle`. Device synchronization sends `dataOnly: true` to omit the file query and transfer |
| POST `/workbench-sessions/{sessionId}/operations` | SDK dispatch by method and params, including renewal and close |
| POST / GET `/cloud-projects/{projectId}/workbenches/{installationId}/actions` | Submit SDK action parameters as the current member or read a receipt with `?id=receiptId` without an open frame |

Reuse app identity, object storage, collaboration grants and audit facilities. Store immutable releases unique by app and Web version, grants unique by app and project with revision history, installations indexed by project, state, order and ID, and revisioned configuration snapshots. Keep one default per project and update it transactionally on disablement.

Use unique storage keys by installation, scope, subject, collection and key. Require write privileges for shared writes, owner identity for personal data and resource checks for Issue data. Index references in both directions with uniqueness protection. Projects own installation nodes. Installations own application data. Use indexed point reads, bounded batches and versioned updates. Verify statement and examined-row budgets. Publish events after commit.

## 8. Isolation and failure handling

Wegent Web and Wework use the same loader. Authenticated endpoints check access and return `bundle: { entry, files }` with Base64 contents keyed by package path. Update the backend and clients together. No extra DNS, certificate, asset proxy or database migration is needed. Members can read the code they receive, so keep secrets out of packages.

An `iframe sandbox="allow-scripts"` loads a host-owned bootstrap document. It parses HTML and creates Blob URLs and an import map inside the sandbox. Reference script files from the entry, use relative module paths and use string literals for dynamic imports. CSP blocks direct connections, forms, subframes and workers. Top navigation, popups, host preloads, Node and Electron IPC stay disabled. Main-site cookies, credentials and session IDs stay outside the application. Each SDK operation is authorized separately.

Check membership, distribution, installation and release validity. Intersect declared, approved, current resource and external account permissions per operation. Recheck object scope on the server. Preserve collaboration invariants for restricted Issues, viewers, attachments and execution. Keep restricted data in its source instead of copying it into project-wide storage. Review third-party code and outbound data flows.

Isolate app, connector and catalog failures. Record version, load and handshake times, first display, operation latency, error codes and revocation without payloads, locators or credentials.

Customer service sample `examples/project-workbench/customer-service` 1.0.3 loads 50 items initially and supports paging or explicit full-queue loading. It records AI routing, reviews and drafts without sending customer messages.

## 9. Acceptance criteria

A team can publish an app using the AI scaffold or code without modifying the host. After an administrator installs it and selects it as the default on either client, authorized members can use the same version on both clients without installing DSH.

| Area | Pass condition |
| --- | --- |
| Compatibility | Legacy DSH packages still install and run. Project releases preserve personal download versions. Web-only apps publish independently |
| Project management | Verify settings, default switching, upgrades, rollback, disablement and restoration. Multiple installations isolate settings and data |
| Integration | Verify Issue reads and writes, native opening, many-to-many links, storage, connectors, agents and events. Deny undeclared capabilities |
| Optional extensions | Check resource access for native panels. Test unattended operation, approvals, replay and idempotency for server actions or durable events |

Use shared protocol fixtures and existing CI suites. Test a single screen, split view, nested routes, canvas location and apps without Issues. Cover explicit native links, narrow screens, shared URLs, back/forward, account changes, upgrade conflicts, dirty exits and recovery. Exercise private distribution without desktop downloads, guests, revocation, forged cross-project calls, restricted records, connector denial and old clients. Update permission architecture and contracts without changing CP invariants.

Use project switches for fault isolation. Compare native startup, request counts, teardown and query budgets at different sizes. Review performance before release. Emergency shutdown stops new leases and renewals, unmounts apps and restores native navigation. Preserve project data and settings.
