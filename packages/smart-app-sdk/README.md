---
sidebar_position: 1
---

# 项目工作台 SDK

在 Wework 先开启 **设置 → 通用 → 实验性功能**，再从 **项目设置 → 系统接入** 选择运行设备，点 **让 AI 编写** 可以直接编辑和试跑。清单设为 `"sdk": true` 时可用 `sources.pages`、`state.changed`、`model.json`、`data.upsert` 和 `debug`。原生 `call` 与 `browser(id)` 也可直接使用。参见[不依赖 SDK 的 HTTP 示例](../../examples/project-integrations/health.json)和[使用 SDK 的微博选题程序](../../examples/project-integrations/weibo-editor/index.ts)。

[热搜选题台](../../docs/zh/wework/projects.md#热搜选题与设备同步)展示了如何将实时榜单、分析建议和多人稿件分开保存。只有完整的机器快照可使用 `data.put(collection, key, value, revision, { newerBy: 'end' })`。辅助读取或模型失败时，可按[接入协议](../../docs/zh/wegent/developer-guide/collaboration-data-sources.md)显式返回 `{ incomplete: 'read' }` 或 `{ incomplete: 'model' }`，让同步保留有效快照并报告失败。人工稿件始终按所读版本保存。

要把现有系统接入项目，可直接让服务返回 JSON、在设备上运行原生 JavaScript，或导入 `@wegent/smart-app-sdk/integration` 获得类型和辅助方法。三种方式共用[协作数据接入协议和示例](../../docs/zh/wegent/developer-guide/collaboration-data-sources.md)。网页爬虫在接入程序中直接调用 `browser(id)`。可操作 Wework 内置浏览器、读取同源 GET 或监听页面 JSON 响应。参考[原生脚本](../../examples/project-integrations/crawler.json)和[可选 SDK 示例](../../examples/project-integrations/catalog/index.ts)。固定脚本无需模型。

[三个可运行的 Agent 示例](../../docs/zh/wegent/developer-guide/collaboration-data-sources.md#agent-workflows)覆盖网页补证、MCP 告警调查和退款审批。程序用 `run.mode` 和 `run.revision` 识别本次执行，用 `state` 保存进度，用 `actions.status(id,key)` 核对本机发送结果。目标系统的业务结果需要单独查询。下文介绍自定义工作台界面。

在仓库根目录运行下列命令，创建应用并构建独立发布目录。两个目录的父目录必须存在，目标目录必须是新的。已有应用直接执行第二条命令。

```sh
node packages/smart-app-sdk/scaffold.mjs my-workbench
node packages/smart-app-sdk/build.mjs my-workbench my-workbench-release
```

发布目录只收录 `project-app.json`、`dist/` 下的静态资源和当前 SDK。把业务样例、密钥、测试和原始数据放在 `dist/` 外。SDK 使用外部 ES 模块，资源路径相对于入口页面。应用自主管理布局和页面，不能访问 Node、Electron 或主站 Cookie。开发时保留握手所需的 URL 片段，收到初始位置后再启动路由。

发布者在应用市场上传发布目录并授权给项目。项目管理员进入「项目设置 → 工作台 → 添加工作台」，选择应用和版本，核对权限后添加。验证 Web、桌面端正常加载相同的项目名称，并确认切换到原生协作后仍可打开看板。直接打开本地 HTML 缺少宿主上下文，不能验证项目握手。

```js
import { wegent } from './wegent.js'

const app = await wegent.ready()
const { project, capabilities } = app.context
if (capabilities.includes('issues.read')) {
  const issues = await app.issues.list({ limit: 20 })
  console.log(project.name, issues.items.length)
}
```

示例读取 Issue 前，须在清单的 `optional` 中声明 `issues.read` 并由管理员批准。按 `wegent.d.ts` 选择所需能力，处理授权过期、并发冲突和模型调用失败。用户审批由平台执行，业务操作超时要核对执行结果，不能直接重发。

使用 `issues.list` 时，把响应中的 `nextCursor` 原样作为下一次请求的 `cursor`。筛选或可见性检查可能产生空页，只有 `nextCursor` 为空时才结束。切换用户、项目或筛选条件后从首页重新查询。

### 可选的 Issue 面板与后台动作

在项目清单中按需合并以下字段。两项扩展相互独立，沿用同一 Web 入口。面板需要声明并获批 `ui.issuePanel` 和 `issues.read`。原生 Issue 详情按需打开面板，宿主校验访问权。应用在 `app.context.surface === 'issuePanel'` 时读取 `app.context.issueId`，自行决定如何呈现。

后台动作需要获批 `actions.run` 和 `data.write`。每次提交指定 `name` 或 `event` 之一。事件别名由调用方显式触发。当前提供者只有 `data.put`，向本实例的项目级集合写入数据。新建用修订号 0，更新用当前修订号。服务端不执行应用脚本。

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

提交后保存回执 ID。相同成员在同一实例用相同幂等键重交同一请求会得到原回执，变更内容会冲突。`pending` 表示排队，执行前重验权限和安装、分发修订，最终状态为 `succeeded`、`conflict` 或 `revoked`。离开页面后仍可执行。

### 外部操作确认与核对

调用 `app.connectors.invoke({ connection, operation, input, idempotencyKey })` 需获批 `connectors.invoke`、管理员绑定及成员的外部账号授权。只有工具明确只读、无破坏性且不面向开放环境时才可直接调用。其他情况需要项目写权限和幂等键。宿主在应用外展示连接、操作、工具、参数及风险，用户逐次确认。有效期 120 秒的确认凭证绑定会话和具体请求，仅宿主使用。

写入超时后以原参数和原幂等键增加 `checkOnly: true` 查询。查询只返回操作状态及可用时间戳，不重放业务结果。`completed` 表示工具报告成功，`rejected` 表示已拒绝，`pending` 表示处理中。超过 90 秒仍未确认的记录显示为 `uncertain`。遇到 `uncertain` 或 `not_found` 时先向源系统核实，避免重复执行。外部写入与 Issue 更新分开记账，部分成功时由业务应用核对并补偿。

预览使用隔离来源、示例上下文和临时数据。请在已授权的测试安装中校验真实操作。客服示例见 `examples/project-workbench/customer-service` 1.0.3。调度与目录分页配置见[部署说明](../../docs/zh/wegent/developer-guide/project-workbench.md)。

## Project workbench SDK

In Wework, enable **Settings → General → Experimental features**, then choose an execution device under **Project settings → System integrations**. **Develop with AI** opens an editor and preview. With `"sdk": true`, use `sources.pages`, `state.changed`, `model.json`, `data.upsert` and `debug`. Lower-level `call` and `browser(id)` are also available. See the [plain HTTP example](../../examples/project-integrations/health.json) and [Weibo collector with the SDK](../../examples/project-integrations/weibo-editor/index.ts).

The [Weibo editorial workbench](../../docs/en/wework/projects.md#weibo-trends-and-device-sync) keeps live rankings, suggestions and team drafts separate. Use `data.put(collection, key, value, revision, { newerBy: 'end' })` only for complete machine-owned snapshots. On a supplementary read or model failure, the [integration protocol](../../docs/en/wegent/developer-guide/collaboration-data-sources.md) lets you return `{ incomplete: 'read' }` or `{ incomplete: 'model' }` to preserve a validated snapshot during sync and report the failure. Always save human edits against the version the editor read.

A service returning JSON, a plain JavaScript function on a device and a program using the optional `@wegent/smart-app-sdk/integration` helpers all use the same [project integration protocol](../../docs/en/wegent/developer-guide/collaboration-data-sources.md). Call `browser(id)` in a device program to browse sites in Wework, make same-origin GET requests or observe JSON responses. See the [plain JavaScript crawler](../../examples/project-integrations/crawler.json) and [optional SDK example](../../examples/project-integrations/catalog/index.ts). Deterministic scripts run without a model.

[Three runnable agent workflows](../../docs/en/wegent/developer-guide/collaboration-data-sources.md#agent-workflows) cover web evidence, incident investigation over MCP and refund approvals. Use `run.mode` and `run.revision` to identify the execution, `state` for progress and `actions.status(id,key)` for device receipts. Check the business outcome separately at the destination. The rest of this guide covers custom workbench interfaces.

Run the two commands above from the repository root. Use new directories under an existing parent. Skip scaffolding for an existing app. Build after changes to create an upload directory containing the project manifest, static assets under `dist/` and the SDK. Keep test data, credentials and non-public sources outside that directory.

Load relative external ES modules and wait for the SDK handshake before initializing navigation. Use the host APIs with the smallest set of approved capabilities. Declare `issues.read` as optional to enable the example. Handle revocation, conflicts and uncertain outcomes without repeating mutations blindly.

Publish the output directory in the app marketplace and grant project access. A project administrator selects the release under Project settings → Workbenches → Add workbench. Verify project identity on both Web and desktop and check that switching back to native collaboration works. A local HTML preview cannot validate the host session.

### 从 Issue 定位业务对象 / Opening an object from an Issue

申请 `resources.link` 后，应用可在初始化完成时订阅 `resource.open`，在外部系统确认访问权限后自行选择页面或画布位置。宿主保留 `wegent-resource:` 前缀给不透明的关联定位串。关联被移除或权限失效时处理 `resource.unavailable`，不沿用旧对象详情。

An app granted `resources.link` can handle `resource.open` after initialization. Verify access at the source before rendering. The host reserves locations starting with `wegent-resource:` for opaque references. Clear stale content on `resource.unavailable`.

```js
const app = await wegent.ready()
app.on('resource.open', ({ issueId, resource }) => openAuthorizedObject(issueId, resource))
app.on('resource.unavailable', () => clearObject())
```

For `issues.list`, pass `nextCursor` unchanged as the next request’s `cursor`. Filtering and visibility checks can produce an empty page. Stop only when `nextCursor` is empty. Restart pagination when the user, project or filters change.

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

Preview uses an isolated origin, sample context and temporary data. Verify real calls in an authorized test installation. See `examples/project-workbench/customer-service` 1.0.3 and the [deployment guide](../../docs/en/wegent/developer-guide/project-workbench.md) for scheduler and catalog pagination details.
