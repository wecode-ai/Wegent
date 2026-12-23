---
sidebar_position: 62
---

# 协作项目多数据源接入

## 后端数据源与项目智能体

网页和 Wework 共用云端项目的 **项目设置 → 数据源**。当项目由 Wegent 管理事项时，项目所有者和维护者可添加来源。

1. 选择 HTTPS GET、只读 POST、只读连接器或 Webhook。连接器沿用保存人的授权。Webhook 用样例试读，保存后才接收推送。
2. 映射字段或用 JavaScript 将输入转为数组。每条记录需要稳定的 `key` 和 `title`。将智能体需要的关联编号和上下文放在 `description`，仅填写可以在项目中共享的信息。试读最多展示三条。
3. 在项目自动处理中创建“新建事项”规则，选择已有智能体并写明判断标准、可用工具和需要人工确认的情况。默认按项目规则匹配。多条规则适用时，点 **选择已有规则** 指定一条。没有匹配规则且未指定时只建单。
4. 确认保存。拉取来源默认首次只记录存量编号，可勾选首次导入。重复编号不会覆盖已有事项。关闭客户端后服务端仍会采集和建单。失败记录可单独检查、修正并确认重放。

### 项目连接与临时订阅

在 **项目设置 → 连接** 中，所有者或维护者选择自己的执行设备，查找并授权一个具体资源，例如一个邮箱或一段钉钉会话。凭据留在原设备。只有在授权人账号和同一设备上运行的项目单智能体任务才能使用该资源。复用智能体到其他项目时，需要分别授权。

默认仅允许订阅。需要发送邮件或钉钉消息时，先勾选允许发送，再启动 Codex 任务，每次外发都需确认。可以在智能体指令中写明“先监听指定联系人 4 天，再发出询问。收到回复后核实内容，超时则在事项里说明仍未收到回复”。命中或到期后，原任务续接一次。设备需在线且原会话可续接，超时不能证明操作成功。

已完成事项有人工协作记录时，管理者可根据处理状态生成脱敏建议，预览后确认更新智能体提示词或写入知识库。

### 接入与任务续接

```mermaid
flowchart LR
  A[接口或推送] --> B[转换与去重] --> C[创建事项]
  C -->|task.created| D[项目自动化规则]
  D -->|指派| E[已有智能体任务]
  H[项目已授权资源] -->|限定可用范围| E
  E -->|逐次确认| I[连接发送消息]
  E -->|需要外部信号| F[任务原生订阅]
  F -->|事件或超时| E
  E -->|需要人工判断| G[事项人工参与]
  G -->|答复| E
```

向 `POST /api/v1/cloud-projects/{projectId}/data-sources` 发送项目管理者已认证的请求。用 `preview` 试读，再用 `save` 保存。只读连接器使用工具全名和 JSON 参数。HTTP 工具仅限 GET。MCP 工具须声明 `readOnlyHint: true`，且未声明破坏性操作或开放世界访问。使用下例可先试读推送来源。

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

保存时将 `action` 换为 `save` 并移除样例 `payload`。可选的 `config.automationRuleId` 指向项目已有的建单规则，规则的触发条件仍须匹配记录。映射还支持 `priority`、`tags`、`start_at` 和 `due_at`。JSON 可用字段路径或脚本，文本和二进制十六进制输入使用脚本。额外授权的 GET 数据与主响应组成 `{ data, extra }`。

- `deliver` 携带保存返回的 `id` 和 `payload`。冲突时保留数据稍后重投。用 `lookup` 和 `id`、`key` 查询建单进度及关联事项。
- `failures` 分页列出失败记录。`failure` 用来源 `id` 和失败编号 `failure` 读取 `row` 与配置 `revision`。修正后以这四个字段调用 `retry`。
- 智能体通过当前任务发现已授权的事件资源。项目执行任务通过 `wework_space` 的 `list_connection_event_providers` 和 `list_connection_event_resources` 发现资源，使用 `subscribe_connection_events` 订阅并保存续接说明，登记后核对一次当前状态，仍需等待则结束本轮。收到信号后核实最新状态并避免重复操作。数据源推送只负责建单。协作组角色不会因此获得个人会话控制权限。

通过 `POST /api/v1/cloud-projects/{projectId}/connections` 的 `add`、`list` 和 `remove` 管理授权。任务把发现的完整资源作为 `source`，用 `match` 匹配事件字段（例如 `{"/senderId":"someone@example.com"}`），用 `continuation` 描述后续工作。设置 `wait_for_event: true` 和 `timeout_seconds: 345600` 表示从订阅生效起等待四天。确认订阅生效后再调用 `send_project_message`，重试同一条消息时复用 `message_key`。钉钉群默认仅监听提及当前账号的消息。

### 部署

迁移 `c57b6f22fa12` 在数据源迁移之后创建项目连接授权表，并为任务绑定和事项执行记录添加索引。部署前评估两张现有表的在线建索引开销。回滚会删除新增索引和项目授权，保留设备账号。

迁移 `b16e317dcf92` 创建来源和导入记录两张表。回滚会删除配置、同步位置、失败记录和去重关联，保留已建事项。

部署时启用 Rust Backend 迁移、调度器和工作进程。采集每 15 秒调度，建单队列每 5 秒调度。每次读取一页，转换后每页最多 4096 条，超限时不推进游标。单响应最多 4 MiB，网络超时 25 秒，脚本运行上限两秒，不跟随重定向。下一页游标为空时结束本轮，只在末页提交增量位置。增量参数可以传递时间戳或不透明令牌。使用稳定排序，必要时重叠拉取，由编号去重。

HTTPS 凭据使用服务端环境变量 `WEGENT_SOURCE_<项目ID>_<别名>`，API 和工作进程需要相同授权。绑定完整 url、method、headers 及 POST 的 body。分页时还要绑定 cursorParameter 与可选的 sinceParameter。指定 privateAddress 可将 HTTPS 域名固定至私网 IPv4。额外 GET 必须设置 allowJoin。签名配置 signingKey 使用 HMAC-SHA256，输入依次为 Unix 秒、方法、完整 URL、实际请求体，以换行分隔，GET 请求体为空。时间放在 X-Source-Time，十六进制签名放在 X-Source-Signature。OAuth 由已授权连接器管理。勿把密钥放在配置、脚本或样例中。

## 设备上的系统接入

项目管理者在 Wework 里编写或导入程序，指定本机或自己的在线云设备执行。一个程序可以连接多个来源，多个程序可以将结果写入同一项目。**业务逻辑由程序实现，SDK 可选。** 项目继续使用已有事项、状态、历史、工作台记录和访问控制，无需增加数据库表。Wegent 网页端可以查看有权限的项目结果。

先在 Wework 的 **设置 → 通用 → 实验性功能** 打开开关。**系统接入** 和工作台的 **设备同步** 默认隐藏。成员查看工作台、撰稿和分工无需开启实验性功能。

关闭开关会暂停本机采集，已保存的程序、授权和同步进度仍保留。重新开启后，本机会恢复之前已启用持续同步的接入程序。其他设备上的程序独立运行。如需停止，请先选中对应的运行设备并点 **停止**。

## 选择接入方式

| 现有条件 | 怎么做 | 示例 |
| --- | --- | --- |
| 系统团队可以改造 | 用任意语言提供一个只读 GET 端点，直接返回协作结果 | `digest/integration.json` |
| 有现成接口 | 在设备上用 JavaScript 读取接口，自行关联、过滤、转换 | `restock.json` |
| 需要跨来源或复杂规则 | 用 TypeScript 和可选 SDK 编写程序，打包为一个 JSON | `purchasing/index.ts` |
| 系统无法改造，只有已登录网页 | 编写爬虫操作内置浏览器，读取卡片、详情、分页或网页请求的 JSON 响应 | `crawler.json`、`catalog/index.ts` |
| 数据在标准 HTML 表格中 | 用表格助手选择列，或直接在程序里读取表格 | `support/index.ts` |
| 有 MCP 或已授权连接器 | 程序指定需要的工具，设备按现有授权读取。按需让模型判断 | `operations/index.ts` |
| 需要定制交互 | 用项目工作台展示共享记录，保存编辑操作。同步程序可随工作台一起发布 | `weibo-editor/index.ts` |

示例都位于 `examples/project-integrations/`。表格助手可将确认过的表头交给模型推荐业务编号和标题。它仅采纳真实列名，描述用到的列需要用户勾选，之后生成同样的 JavaScript 程序。桌面操作见[系统接入](../../wework/projects.md#project-integrations)。

## 在 Wework 里编写和调试

打开 **协作 → 项目 → 项目设置 → 系统接入**。云端项目需要所有者或维护者权限。先选择运行设备，确认该设备可以访问数据源。

| 运行设备 | 可用来源 | 运行条件 |
| --- | --- | --- |
| 本机 Wework | HTTP、直连 MCP、已授权连接器、内置浏览器与表格 | 支持本地和云端项目。需要登录态的网页先在同一个 Wework 里登录。离开项目后可继续，退出应用后暂停 |
| 在线云设备或远程执行器 | HTTP、直连 MCP、该设备已授权的连接器 | 仅云端项目。设备要有配套采集运行时，能访问后端和来源。如调用模型，选择该设备可用的云端模型。关闭桌面端后设备独立执行 |

**让 AI 编写** 会打开可编辑的权限清单和 JavaScript。可手写，也可选择开发模型，描述数据来源、唯一键、变化条件、输出位置和错误处理，点击 **生成代码**。检查建议中的权限变化后选择 **应用到草稿** 或 **仅应用代码，保留清单**。给开发模型的内容包括需求、清单、代码、错误位置和调用摘要。请勿粘贴凭据或未经批准的数据。采集程序可以完全不调用模型。

**本机调试后交给云设备。** 在云端项目的代码编辑器中切换 **运行设备** 会保留当前代码和权限清单。从预览页先点 **返回代码调试**。连接成功后，在目标设备重新选择运行模型和工作台，按需授权，再用真实来源试跑。目标设备有同一程序标识时，预览会读取该设备自己的进度并提示替换。切换设备不会停止原设备的持续同步。若只需一台设备写入，请先停止原来的同步。

以下示例只读一个服务，记录状态、最后变化时间和成功轮数。分别粘贴到清单和代码框。把 URL 换成运行设备可以访问的 Wegent 后端。`127.0.0.1` 始终指运行程序的设备。

```json
{
  "version": 1,
  "id": "serviceSummary",
  "name": "服务状态简报",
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
  await debug('服务状态', { status: result.status })
  if (state.changed('status', result.status)) {
    state.set('lastChange', project.now)
  }
  state.set('runs', (state.get('runs') ?? 0) + 1)
}
```

1. 点击 **检查权限并试跑 → 读取并预览**。查看来源、调用顺序、样本、当前进度与拟提交进度。预览不提交项目写入或事件，也不推进设备进度。
2. 出错时点 **返回代码调试**，根据错误行号和字段名手动修改，或点 **让 AI 修复**。只有主动应用建议后才改变草稿。试跑样本只在当前预览里显示，不保存、不自动发送给开发模型。
3. 点 **保存并同步** 发布到所选设备并立即同步一轮。开始保存后等待设备确认。回执丢失时按本次发布编号核对，仍无法确认时请重新进入系统接入核对版本，避免重复保存。
4. 选择间隔，点 **持续同步**。每轮结束后再计时。打开 **运行详情** 可跟随新结果。已安装程序可用 **开发与调试** 再次编辑，替换后按新的授权运行一次，需重新开启持续同步。

**运行状态与恢复。** 源码、授权引用、已启用的间隔、进度和回执按账号、项目和版本保存在运行设备上。实际凭据由设备安全存储管理。只有程序显式写入的事项和工作台记录由项目成员共享。本机重开并恢复同一账号，或云端执行器重启时，只恢复此前启用且仍为当前版本的程序。用户停止、移除或替换时旧版本不会自动恢复。暂时断网或读取失败会延后重试，授权失效、权限冲突、代码错误或未确认的操作需要人工处理。切换设备不会复制进度或浏览器登录态。

### 用 MCP 和 HTTP 监测两个实际服务

`examples/project-integrations/service-monitor/` 包含可直接导入的 `service-monitor.json` 和只读 MCP 服务 `health_tools.py`。示例需要可以访问的 Wegent 后端、Chat Shell 和一个能生成文本的模型。已部署 MCP 的团队可直接把清单中的地址和工具名换成自己的。

1. 在采集设备上运行 `uv run --project backend python examples/project-integrations/service-monitor/health_tools.py`。服务只监听 `127.0.0.1:47644`，通过 `system_health` 读取 `http://127.0.0.1:8000/api/startup`。启动前可用环境变量 `STARTUP_URL` 修改固定地址。工具不接受调用者传入的 URL 或请求头。
2. 将清单中 `secondary` 的地址改为目标服务的健康检查地址。默认是 `http://127.0.0.1:8001/health`。两个来源都要返回字符串字段 `status`，MCP 工具还会返回采集时间 `at`。
3. 导入程序，选择模型，点击 **读取并预览**。确认调试样本和待创建事项，再保存并开启持续同步。程序只将两项状态发给模型。首次成功写入后，观察时间和轮数继续更新，状态不变时跳过模型和事项写入。
4. 在隔离环境中让第二项测试服务暂时不可达再恢复。检查 **运行详情** 中的调用顺序、时间和写入数。HTTP 读取失败会记录为 `unreachable`，不会推断根因。两次变化都更新同一个 `service-health` 事项并保留其协作状态。MCP 失败、权限错误或响应缺少有效字段时，本轮不会提交进度。

可在 **开发与调试** 中调整变化条件或改为写入工作台。开发模型列表加载失败时，仍可手写和试跑。模型建议与当前草稿完全相同时，编辑器会保留原稿并提示补充要求。遇到 `ReferenceError`，编辑器会用试跑位置和当前版本的代码定位漏接的 SDK 参数，提示中不会包含来源样本。

### 编写网页爬虫

先在业务系统中确认允许采集的数据。脚本自行决定如何发现记录、如何翻页、何时停止，以及如何把结果送给事项、工作台或已授权的下游。固定格式的页面可以请 AI 在开发时写一次脚本，日常同步不需要申请模型。网页需要临场判断时，再在程序里调用模型。SDK 和原生 JavaScript 都能用 `browser(id)`。

每轮采集首次操作某个来源时，Wework 在承担同步的设备上打开一个隐藏窗口，使用右侧内置浏览器的会话分区。同一来源在这轮中复用窗口，切换当前标签不影响采集。退出或取消时关闭窗口。浏览器登录凭据不会交给协作后端。站点 Cookie 和同源本地存储可复用，原标签页的内存、`sessionStorage`、临时筛选和滚动位置不会复制。需要这些状态时请在脚本里显式操作。

在 **从网页起步 → 采集脚本** 填入同源入口地址，选择 **同站浏览和接口读取**。以下程序通过网页自己的接口读取多页数据。可用本机演示站 `http://127.0.0.1:47640/sample/desk` 作为入口，避免网页自动重复请求目录首页。运行时不调用模型。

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

导入文件的 `sources` 可声明多个 `{id,kind:"browser",url,access}`。浏览器地址使用 HTTPS，本地回环服务可使用 HTTP。站点范围由协议、主机和端口共同决定。不同来源分别授权，浏览器方法返回 Promise。也可以直接调用 `call('browser.queryAll', {id:'site', selector:'article', children:['h2','a']})`。

| 最小授权 | 可以使用的方法 | 用途 |
| --- | --- | --- |
| `page`（默认） | `inspect()`、`text(css?)`、`html(css?)` | 获取可见文字和控件引用、区域文字或移除脚本和表单控件等内容的 HTML。省略选择器时默认读取正文 |
| `page` | `queryAll(css, children?)` | 每个可见元素返回 `tag,text,attributes,href?`。传入子选择器数组，如 `['h2','a']`，可通过 `row.children.h2[0].text` 访问嵌套结果。一次批量读取整页，避免逐行调用 |
| `page` | `waitFor(css)`、`waitFor({text})`、`waitFor({})`、`scroll(pixels,css?)`、`close()` | 等待可见目标、文字或 DOM 短暂稳定，滚动窗口或容器，主动释放窗口。下一次操作从入口地址重开 |
| `site` | `goto(url)`、`get(url)`、`watch(path)`、`response()` | 在同源页面间导航，或在页面中发起带登录态的 GET。也能监听页面实际发送的 Fetch 或 XHR 请求，取得对应 JSON 响应 |
| `interact` | `click(target)`、`fill(target,text)`、`select(target,text)` | 包含以上能力，还可以点击、填写或选择。目标是 CSS 选择器或当前 `inspect().controls` 中的一项。页面改变后请重新观察 |

`get()` 和 `response()` 返回 `{status,type,body}`，其中 `body` 是文本。检查 HTTP 状态后再自行解析。程序看不到请求头、响应头或 Cookie 容器。响应正文仍可能包含敏感信息，按业务需要选择允许分享的字段。程序在独立 JavaScript 环境里运行，不能向登录页注入自定义代码。请把网页中的内容当作外部数据，避免用它拼接可执行代码。

**首屏与交互请求。** 在触发加载之前调用 `await page.watch('/sample/list')`。把它放在首次操作即可观察首屏请求。随后 `await page.response()` 取第一个匹配的 JSON 响应，完成后可再次监听。只写路径时忽略查询串，传入查询串时精确匹配。每个窗口同时只保留一次监听。分页时先监听，再点击，然后读取响应，最后等待新记录出现在 DOM。完整示例见 `crawler.json`。用滚动采集虚拟列表时，每次只处理当前可见批次，按业务键去重，遇到结束标识或游标停滞就停止。

**让模型按需判断。** 在脚本里声明 `model:true`，从 `await page.inspect()` 取得 `{text,controls,truncated}`。可仅把控件名称和编号交给 `call('model.generate', {instruction,input})`，用返回的编号取出原始控件并调用 `await page.click(controls[index])`。每次确认目标仍有效，限制在获准的浏览动作，输出前核对原文。项目里的 **AI 浏览** 提供一个将编号和标题写入事项的示例。业务脚本可以自行组合接口、模型、DOM 和其他数据源。

**边界。** 预览会执行真实浏览操作，网页按钮本身可能有副作用。内置浏览器判定为需确认的动作、跨源主页面跳转、弹窗及下载会中止采集。遇到登录或人机验证，请在右侧浏览器完成，再用最终地址运行。画布图像、跨源 iframe 或要求真实用户输入的网站不保证可读。当前设备可同时保留两个采集窗口，每步最多 15 秒，单次接口正文最多 1 MiB。大型页面请按区域、游标或时间窗口分批读取。

### 零 SDK 的独立服务

下面是完整的导入文件。把地址换成可由目标设备访问的服务。服务自行管理对上游系统的访问。设备只访问声明的 GET 地址，不向服务发送模型、项目会话、设备登录信息或本地进度。

```json
{
  "version": 1,
  "id": "releaseDesk",
  "name": "发布值班",
  "issues": true,
  "program": { "url": "https://intranet.example/desk" }
}
```

下面是服务返回的 JSON。同一个 `id` 下，保持事项的 `key` 不变可更新同一条事项。状态使用目标项目支持的 ID。程序返回空数组也不会删除已有事项。

```json
{
  "issues": [
    {
      "key": "release-164",
      "title": "确认灰度结果",
      "description": "错误率 0.2%，请核对放量条件。",
      "status": "in_review"
    }
  ]
}
```

### 零 SDK 的设备程序

下面的文件直接使用宿主的 `call`。在示例服务开启后可以导入。生产接入请替换来源地址，使用自己的稳定业务编号，并校验数据。`program` 也可以由业务团队自己的构建工具生成。

```json
{
  "version": 1,
  "id": "openOrders",
  "name": "审批跟踪",
  "sources": [{"id":"orders","kind":"http","url":"http://127.0.0.1:47631/orders"}],
  "issues": true,
  "program": "async ({ call }) => { const rows = await call('sources.read', { id: 'orders' }); return { issues: rows.map(o => ({ key: o.number, title: o.item, description: o.number, status: o.approved ? 'completed' : 'pending' })) } }"
}
```

### 可选 SDK

在编辑器的权限清单中声明所需能力并设置 `"sdk": true` 即可直接编写一个接收 SDK 上下文的异步函数。也可以在仓库内开发 TypeScript 版本。

在仓库内建立 `integration.json` 和 `index.ts`。前者填写 `version`、`id`、`name` 和需要的能力。后者默认导出异步函数。`defineIntegration` 只把调用和结果组装成相同的协议。导入系统不会安装或执行包的依赖脚本。

| 常见需求 | 调用 |
| --- | --- |
| 游标分页 | `for await (const page of sources.pages('orders', {}, p => p.next ? {cursor:p.next} : null))`。返回空值时结束，重复游标会报错。HTTP 的参数需在清单声明 |
| 仅在变化时处理 | `state.changed('version', version)` 比较字符串、数字等稳定值，变更仅随成功提交推进 |
| 模型分析 | 声明 `model: true` 并绑定运行模型。用 `await model.json(instruction, input)` 解析 JSON，业务字段仍需自行校验 |
| 项目写入 | 声明 `issues: true` 后通过 `issues.upsert(key, fields)` 写事项。声明集合并选择工作台后，`await data.upsert(collection, key, value)` 自动读取版本，第三个参数也可以是根据旧值计算新值的函数 |
| 底层能力 | SDK 仍提供 `call` 和 `browser(id)`。省略 `sdk` 可以直接返回完整计划，参见 `health.json`。需要完整进程环境的程序可独立部署后通过 HTTP 接入 |

```ts
import { defineIntegration } from '@wegent/smart-app-sdk/integration'

export default defineIntegration(async ({ sources, issues, actions }) => {
  const orders = await sources.read<{ id: string; ready: boolean }[]>('orders')
  for (const order of orders) {
    issues.upsert(order.id, {
      title: order.id,
      description: order.ready ? '请核对交接内容' : '尚未齐备',
      status: order.ready ? 'in_review' : 'pending',
    })
    if (order.ready) actions.propose('handoff', order.id, { order: order.id })
  }
})
```

这个片段要求声明 `issues: true`、`orders` 来源和 `handoff` 写回目标。用仓库根目录的 `node packages/smart-app-sdk/build-integration.mjs <程序目录> <输出.json>` 打包。

## 协议 v1

`version` 为 1。`id` 以英文字母开头，其余可含字母、数字、下划线或短横线，总长不超过 64。项目程序、来源和操作各有独立 ID。程序名称 `name` 用于展示。导入时核对程序来源和代码，避免在清单、地址、日志、进度或项目数据中存放秘密。`program` 为 JavaScript 函数表达式或 `{url}`。各项能力按需要声明。

| 声明 | 使用方式 |
| --- | --- |
| `sources: [{id,kind:"http",url,query:["order"]}]` | 固定地址的 GET。`format` 默认 `json`，`text` 返回文本，`response` 返回 `{status,type,body}`。不跟随重定向，不附带用户登录凭据，`query` 指定可传的参数名 |
| `sources: [{id,kind:"browser",url,access}]` | 通过 `browser(id)` 取得设备浏览器会话。按需授权 `page`、`site` 或 `interact` |
| `sources: [{id,kind:"table",url,table,columns}]` | 在设备浏览器的会话中读取表格。清单的 `table` 从 0 开始，缺省为 0。指定 `columns` 时只将选中的列交给程序 |
| `sources: [{id,kind:"mcp",url,tool,auth:"device"}]` | 通过 Streamable HTTP 直接访问指定 MCP 工具。公开服务可省略 `auth`。私有服务在运行设备验证授权 |
| `sources: [{id,kind:"connector",connector,tool}]` | 使用当前账号已授权的连接器，校验连接器标识、工具名和只读风险声明 |
| `issues: true` | 按稳定键读取、创建和更新本程序关联的事项 |
| `collections: ["reports"]` | 用户选择有项目数据读写权限的云端工作台，读写指定集合 |
| `model: true` | 允许把程序选择的内容传给用户选定的模型。不要把未获许可的数据提交给模型 |
| `actions: [{id,url}]` | 允许向指定地址提议 POST。发送默认逐次确认，自动发送由用户按目标单独授权。加 `review:"required"` 可要求每次人工确认 |

### JavaScript 的输入与调用

函数接收一个对象。`browser(id)` 提供已授权的浏览器操作。`project` 提供 `id`、`name`、`statuses`、`model`、可选的 `modelLabel` 和本轮毫秒时间戳 `now`。`state` 是该设备上次完整推进的 JSON 进度。`call(method, params)` 只接受 JSON 参数并返回 Promise。

| 方法 | 参数 | 返回值 |
| --- | --- | --- |
| `sources.read` | `{id,args?}` | 来源数据。`args` 可传给 MCP、连接器或 HTTP 声明的查询参数 |
| `debug.inspect` | `{label,value}` | 仅预览，最多 16 个样本。标签最多 80 个字符，每个值序列化后最多 16384 个字符 |
| `issues.get` | `{key}` | 已关联事项的 `id,title,description,status,version` 或 `null` |
| `data.get` | `{collection,key}` | 工作台记录，含 `value,revision`，不存在时为 `null` |
| `data.claim` | `{collection,key,signature,output:{collection,key}}` | 当前批次可以继续处理时为 `true`。已处理、目标已有结果或其他设备正在处理时为 `false` |
| `model.generate` | `{instruction,input,cache?}` | 选定模型生成的文本 |
| `actions.status` | `{id,key}` | 本机发送回执 `none`、`pending`、`sent` 或 `declined` |

程序返回 JSON 对象。以下字段均可省略。宿主先校验整个结果，再按事项、工作台记录和外部操作的顺序执行。脚本运行在独立 Worker 中的 QuickJS 环境，不能直接使用浏览器、网络、文件、进程或模块加载器。需要原生库或其他语言时，可把运算放进独立服务。

| 输出 | 用途 |
| --- | --- |
| `issues: [{key,title,description,status}]` | 同一业务键对应一条事项。项目状态可自定义，按 `project.statuses` 适配 |
| `data: [{collection,key,revision,value}]` | 新建使用版本 0，更新使用读取时的版本。相同内容跳过，过期写入冲突 |
| `actions: [{id,key,body}]` | `id` 对应写回目标，`key` 表示一次不可重复的业务事件。发生新事件时使用新键 |
| `state: {...}` | 新的设备进度。省略则保留旧值。SDK 提供 `state.get/set/delete` |

程序和结果中的业务键必须稳定且非空。同一批结果中不能重复指定相同事项、集合记录或操作事件。脚本长度上限为 256 Ki 字符，解释器堆为 32 MiB，单轮计算约 2 秒，外部等待单独计时。单轮最多 128 次宿主调用，设备运行超时 120 秒。读取较大数据集时，请让服务提供增量结果。表格适配器支持带 `#/路径` 的页面路由，读取当前已渲染的单个表格，最多 201 行（含表头）和 50 列，遇到合并单元格、重定向或不完整列会停止。网页读取和写回使用 HTTPS，本机回环服务可用 HTTP。

### 运行模式和可恢复的状态

每次调用都从函数入口开始。普通 JavaScript 可直接写 `async ({call,run,project,state,browser}) => ...`。SDK 的 `ctx.run` 提供同一组信息。把跨轮要记住的业务事实写进 `state`，例如告警编号、证据版本和上次结论。网页会话、上次模型对话、全局变量和内存缓存都不能充当进度。

| `run.mode` | 本轮目的 | 可以保存新进度的条件 |
| --- | --- | --- |
| `preview` | 读取并预览 | 不保存。全新程序的 `run.revision` 为 0，替换预览使用现有安装版本 |
| `sync` | 首次保存、同步一次或持续同步 | 整轮成功且没有未解决的提案或被占用的批次 |
| `review` | 采用同步内容并继续 | 重新核对事项版本和提案，之后与完整同步相同 |
| `confirm`、`retry`、`decline` | 重新运行以确认、核实后重试或拒绝特定事件 | 只处理所选事件。下一次同步再根据回执和业务系统更新事项及进度 |

- `run.revision` 标识程序安装版本。来源记录版本由业务系统提供。按两者和业务编号决定能否复用旧结论。原生程序返回的 `state` 整体替换上次进度，省略时保持原值。SDK 用 `state.get/set/delete` 暂存修改。上限为 512 Ki 字符。
- HTTP 来源可声明 `query:["order"]`，用 `call('sources.read',{id:'order',args:{order:'A&B'}})` 或 `sources.read('order',{order:'A&B'})` 传值。只接受字符串、有限数字和布尔值。宿主负责 URL 编码。不能覆盖地址里已有的参数、路径或域名。表格不接受参数。
- MCP 优先返回 `structuredContent`。只有一个文本块时尝试解析 JSON，否则保留文本。多块结果保留 `content`。连接器优先返回结构化结果，其次是 `content` 或原结果。
- 可以捕获 `error.code` 为 `read`、`page`、`browser`、`browserTarget`、`tool` 或 `model` 的读取错误。适用时有 `error.source`。部分证据可以转人工，勿把失败的调查标记为已完成。未捕获错误、权限拒绝、认证失效和取消会终止执行。
- 单轮内即使输入相同，两次模型调用也独立执行。预览到首次保存、待决操作到人工复核之间，前 16 次调用可以按调用位置、所选模型、指令和输入复用结果。普通新一轮同步重新开始。需要新采样时使用 `model.generate(instruction,input,{cache:false})` 或给 `call('model.generate',...)` 的参数加 `cache:false`。
- `data.claim` 默认返回布尔值。原生参数加 `detail:true`，或 SDK 第五个参数传 `{detail:true}`，可区分预览可用 `available`、已取得 `acquired`、已完成 `processed`、已有输出 `exists` 和暂被占用 `occupied`。只有前两项相当于 `true`。占用不会推进本机进度。
- 对互相独立的来源，可同时发出两次 `sources.read`，用 `Promise.all` 等待两者，或用 `Promise.allSettled` 分别检查结果。解释器最多重叠执行两个已排队且相邻的来源读取，按请求顺序交回结果。每次调用都计入单轮 128 次的限额。浏览器操作、批次占用和写入仍按顺序执行。
- 对设备独占更新的完整快照，SDK 可用 `data.put(collection, key, value, revision, { newerBy: 'end' })`。原生程序在 `data` 数组的记录中增加 `newerBy: 'end'`。这里的 `value.end` 应使用同一格式且按字典序递增的非空字符串，或单调递增的安全整数。遇到相同或更晚的快照时跳过写入。写入时发生版本冲突，宿主只重新读取一次，有更新且记录仍在时才尝试保存。人工编辑请沿用普通的版本检查。
- 完整榜单等快照可独立使用时，允许在辅助读取或模型分析失败后显式返回 `{ incomplete: 'read' }` 或 `{ incomplete: 'model' }`。此时只能提交带 `newerBy` 的完整快照，不能写到本轮 `data.claim` 的批次或输出键，也不能同时提交事项、外部动作或进度。SDK 会省略暂存的 `state`。预览报告失败且不写入。同步可保存有效快照，仍报告本轮失败并保留原进度。取消、认证失败和权限拒绝不能借此继续执行。
- `actions.status(id,key)` 和 `call('actions.status',{id,key})` 读取本机回执。尚无回执为 `none`，发送结果未知为 `pending`，收到成功响应为 `sent`，明确拒绝为 `declined`。用目标系统账本判断实际入账。遇到拒绝应让程序处理决定并停止提议相同事件，否则进度会继续等待。事件编号取决于账号和项目范围、程序 ID、目标地址、动作 ID 和业务键。同一事件一旦有回执，再换正文会冲突。
- **运行详情** 显示上次运行的时间、调用顺序、错误、写入计数、最近事件编号以及运行设备保存的进度。预览或等待时可对照程序提出的进度。`model.generate (cache)` 表示复用，`mcp.upstream !tool` 表示工具返回失败。设备保留最近一轮记录，不记录每次调用的参数、响应或模型推理过程。开始后没有完成记录时，请先核对实际结果。进度内容本身可见，请勿存入凭据。

### 保存、冲突与故障

1. 预览读取真实来源，可调用付费模型。它不会写入事项、工作台记录或发送清单中的操作事件。网页交互会真实执行。保存后重新检查授权和来源，相同输入可以复用此次预览的模型结果。项目状态、安装版本、账号或访问权限不符合要求时停止。程序可以选择只输出少量摘要，以免将敏感原文分享给整个项目。
2. 运行设备保存安装版本、进度、键与事项的关联、内容摘要和发送回执。创建使用稳定请求编号。相同输入跳过事项写入。输入变化时先读取当前版本，遇到与上次写入不同的人工修改会暂停。读取 `issues.get` 不代表同意覆盖人工修改。核对项目原文和同步内容后，可选择采用本次内容。程序会重读来源并校验事项版本，不会在内容已经变化时沿用原确认。需要根据人工决定流转时，程序可显式调用 `issues.get` 后生成新结果。删除来源记录不会级联删除协作事项。
3. 发送前重新计算并比较事件。接收端收到 `Idempotency-Key` 请求头及 `{eventId,integration,id,key,body}`。必须在目标系统内对事件编号去重，并校验业务条件。发送前记录待核实，成功后记录已发送。连接中断不能证明写入失败，需人工查询后再用同一编号重试。自动同步不会盲目重发。来源或回执变化后，旧确认失效，需要重新同步并核对。仍有未确认操作时不推进本轮进度。
4. 项目和外部系统之间没有分布式事务。后面一项冲突时，已写入的事项会保留关联，整轮进度保持原值。设备端以稳定业务键恢复，接收端应按业务编号设置唯一性约束。换账号、设备或重装程序前，核对进度并停止旧设备，避免运行两个写入者。设备间不会自动迁移程序或接管离线任务。
5. 需要跨设备协调模型分析时，在项目工作台中使用 `data.claim`。程序指定一个批次记录及独立的输出记录。版本检查保护批次和已有输出。设备必须连续观察同一待处理版本至少 125 秒才能接管，前台任务为 155 秒。设备释放批次时在同一次版本写入中记录 `finishedAt` 和结果 `written`（写入输出）、`empty`（成功但无输出）或 `failed`（失败，沿用旧签名）。前台预览保留设备上次的结果。不要在批次键中存放业务正文。

<a id="agent-workflows"></a>

## 三种 Agent 工作流

在仓库根目录安装工作区依赖后，用 Node.js 24 启动三个本机服务。每个目录独立保存业务数据。三个程序都需要在设备上选择可用文本模型，模型判断可能不同。示例只操作测试数据，引用的公开案例用于说明选型。

```sh
DIR=$(mktemp -d)
DEMO=examples/project-integrations/agent-workflows/demo.mjs
node "$DEMO" "$DIR" build
printf '%s\n' "$DIR"
node "$DEMO" "$DIR" serve
```

在 Wework 的测试项目中打开 **项目设置 → 系统接入**，依次导入打印目录下 `programs/` 内的三个 JSON。检查权限，选择模型，预览并保存。另开终端，在相同仓库目录设置相同的 `DEMO` 和打印出的 `DIR`。每条命令后点一次 **同步一次**，也可以在本机开启持续同步来观察变化。

| 示例和参考 | 动手验证 | 判断依据 |
| --- | --- | --- |
| `diligence.json` · [OpenAI 供应商对比](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt) | `node "$DEMO" "$DIR" diligence both`。将 `both` 换成 `clear`、`research`、`delivery`、`conflict` 或 `missing` | 采购表和网页卡片来自 47731。资料齐全时无需模型，缺项时由模型选取质保或交期资料。查看带版本的证据链接。冲突或缺失时转人工，沿用事项 RFQ-218 |
| `incident.json` · [Datadog 告警调查](https://docs.datadoghq.com/bits_ai/bits_autonomous_operations/) | `node "$DEMO" "$DIR" incident misleading`。再试 `release`、`upstream`、`unclear`、`unavailable`、`partial`、`restore`、`ack`、`recover` | 47732 提供 HTTP 告警和两个只读 MCP 工具。检查灰度和稳定版都变慢时是否继续查库存或转人工。第二次查询失败应保留已有证据，恢复后同版可重查。成功后重复同步只读告警。复核且监控恢复后关单 |
| `refund.json` · [Intercom 人工审批](https://www.intercom.com/help/en/articles/14468561-human-in-the-loop-approvals-for-fin-procedures) | `node "$DEMO" "$DIR" refund apply` 后同步，再执行 `approve` 并同步。用 `inspect` 查看账本 | 47733 提供工单、订单、政策、审批和测试账本。区分询问、申请、主管审批和设备确认。主管同意后仍应为 0 次发送。在设备确认前用 `correct` 修改同一申请的金额，再用 `approve` 重新审批，旧确认必须失效。`amend` 会换用新申请编号 |

试验自定义数据可执行 `node "$DEMO" "$DIR" incident measure '灰度版本上线后，结算请求变慢。' 721 53 746 754 601`，数字依次为结算 P95 毫秒、受影响人数、灰度版、稳定版和库存 P95 毫秒。退款可用 `refund ask '你好'` 测补问，用 `refund reject` 测主管拒绝，或在设备选择 **拒绝发送**。

验证[审批后中断恢复](https://openai.github.io/openai-agents-python/human_in_the_loop/#recovering-after-a-crash)时，先对新申请完成主管审批和同步。在点击 **确认并发送** 前执行 `node "$DEMO" "$DIR" refund drop`。服务会在入账后断开连接。先用 `refund inspect` 确认 `attempts` 为 1 且已有回执，再同步两次，应从账本恢复且次数仍为 1。要测试另一笔入账，停止服务并改用新目录。

## 运行示例

仓库使用 Node.js 24 和 pnpm，先安装工作区依赖。命令在仓库根目录运行。演示服务只监听本机回环地址，数据保存在指定临时目录内独立的 SQLite 文件。可以使用已构建的 JSON 和演示脚本直接运行 `serve`，无需安装 SDK。

```bash
DEMO=$(mktemp -d)
node examples/project-integrations/demo.mjs "$DEMO" build
node examples/project-integrations/demo.mjs "$DEMO" order PO-218 CAMERA '采访相机' 3
node examples/project-integrations/demo.mjs "$DEMO" stock CAMERA 1
node examples/project-integrations/demo.mjs "$DEMO" report INC-68 '素材上传超时' 23
node examples/project-integrations/demo.mjs "$DEMO" serve
```

另开终端，将 `DEMO` 设为启动时打印的目录。每次变更后执行一次同步，或在设备上启用持续同步。

| 导入文件 | 操作与预期 |
| --- | --- |
| `purchasing.json` | 初始待审批。执行 `approve PO-218` 后显示库存不足。执行 `stock CAMERA 9` 后核对并确认发货。下轮同步显示已完成，库存为 6 |
| `support.json` | 用内置浏览器读取 `http://127.0.0.1:47633/desk`。执行 `resolve INC-68` 后，同一事项更新为已完成 |
| `digest.json` | 独立服务返回按北京时间统计的出库日报。重复同步同一天只更新同一条事项 |
| `restock.json` | 执行 `stock CAMERA 2`，提示补 3 件。执行 `stock CAMERA 8` 后原事项完成 |
| `operations.json` 或 `operations-model.json` | 前者只读本地 MCP，后者另需文本模型。执行 `report INC-79 '审核队列延迟' 17` 后，查看值班事项和建议，关闭工单再核对 |
| `weibo-editor.json` | 需要真实企业 MCP 授权、已授权的热搜工作台和模型。演示服务不提供微博数据 |

表中的变更命令均接在 `node examples/project-integrations/demo.mjs "$DEMO"` 后。`inspect` 可核对当前仓库、工单和订单。各演示程序使用标准项目状态。

### 验证右侧内置浏览器的登录会话

运行 `node examples/project-integrations/browser-session.mjs`。这个本机站点使用独立的临时访问标记，不需要真实账号。按下面的顺序验证。

1. 在项目设置的 **系统接入 → 从网页起步 → 表格助手** 中填写 `http://127.0.0.1:47640/sample/desk`，表格序号填 1。第一次读取会被要求登录，站点终端应出现 `sign-in required`。
2. 在同一台 Wework 的右侧内置浏览器打开 `http://127.0.0.1:47640/visit`，获得仅供本站演示的访问标记。
3. 返回项目，用第一步的原地址重新读取表头。站点应显示 `granted`。用「资产号」作编号、「设备名称」作标题，预览应出现「相机支架」。保存后再次同步应显示「无变化」。
4. 终端按 Ctrl+C 并重新启动站点会让旧标记失效。再次同步时检查暂停提示，在右侧重开访问页后，原程序可以继续同步。

登录后也可以在独立的空项目里验证以下三种路径，避免把不同程序的相同业务编号当作同一个事项。

- 导入 `crawler.json`，查看两页卡片和 3 条事项。可选地在启动演示站时追加一个 JSON 文件路径，内容为包含 `id,title,location` 的设备对象数组。改动文件后同步，稳定编号应更新原事项。
- 导入构建出的 `catalog.json`，直接用同源 GET 读取两批数据。两种程序均不需要配置模型。
- 在 **从网页起步 → AI 浏览** 中输入 `http://127.0.0.1:47640/sample/editor`，目标填「打开待选话题，采集话题编号和标题」。选择能输出 JSON 的模型。查看 **调用顺序**，确认模型先选择栏目，再从加载出的正文提取两个话题。这个页面使用本机示例数据。

### 只用 Python 标准库完成交接

`examples/project-integrations/handoff/service.py` 是独立的收发服务。它只监听本机的 47638 端口，数据保存在指定目录的 `handoff-receipt.json`。运行它无需 Node.js、SDK 或第三方 Python 库。

```sh
HANDOFF=$(mktemp -d)
uv run --no-project examples/project-integrations/handoff/service.py "$HANDOFF" serve --drop-first
```

直接导入 `examples/project-integrations/handoff/integration.json`。预览应显示 B-703 和待确认的签收请求。保持人工确认，保存并同步后点 **确认并发送**。演示开关 `--drop-first` 会在首次请求到达后断开连接，模拟未签收且无回执的情况。省略该开关可验证正常签收。

在第二个终端把 `HANDOFF` 设置成启动时显示的目录，运行下面的核对命令。

```sh
uv run --no-project examples/project-integrations/handoff/service.py "$HANDOFF" inspect
```

先对照事件编号，确认 `attempts` 为 1、`received` 为 0。多次同步不会自动重发。核实后点击 **已核实，重试** 并再次同步。此时 `attempts` 为 2、事件编号不变、`received` 为 1，原事项应已完成。切换项目时使用新的临时目录，以免共用同一张示例交接单。

## 热搜工作台实例

构建前，在 `examples/project-integrations/weibo-editor/integration.json` 中将 `https://mcp.example.com/trends` 和下表的工具名替换为自己的服务地址和实际工具名。工作台内置同步使用 `examples/project-workbench/weibo-hot-editor/project-app.json` 中的 `readOperations`，请同步更新对应的工具名。保留来源别名。按服务协议调整 `lib/weiboSignals.js` 中的榜单类型（示例为 `main`）、参数及返回字段映射。

在仓库根目录运行 `node examples/project-workbench/weibo-hot-editor/build.mjs <新目录>`，导入生成的目录或将其内容打成 ZIP。包根目录应包含 `project-app.json` 和 `dist/`。编辑操作和项目默认视图见[热搜选题与设备同步](../../wework/projects.md#热搜选题与设备同步)。

| 来源别名 | MCP 示例工具名 |
| --- | --- |
| `rankHistory` | `trend_history` |
| `rising` | `rising_terms` |
| `popular` | `popular_posts` |

推荐用 **系统接入** 独立运行。构建 `node packages/smart-app-sdk/build-integration.mjs examples/project-integrations/weibo-editor ./weibo-editor.json`，在项目里选择可访问内网的设备，导入 JSON，选择已安装的热搜选题台和运行模型。三个来源使用同一 MCP 端点，在密码框中填写服务提供的完整 Authorization 头值并点 **验证并授权**。网页登录与 MCP 鉴权相互独立。若服务未标注是否只读，核对列出的工具后再确认。明确标为写入或破坏性的工具无法作为采集来源。不要在程序、会话或工作台配置中填写密钥。

先读取并预览，再保存并同步，最后在选定设备开启持续同步。已授权连接器、工具和模型映射的安装也可以用内置的 `projectFeed` 在本机采集。两种方式共用同一份程序，只需开启其中一种。编辑查看项目数据无需持有采集设备的凭据。

### 先更新热搜榜，再给出选题建议

1. 读取最近十个完整分钟的热搜榜。每分钟须有 50 个不同的词，时间连续且覆盖请求窗口。每个词保留这一段时间的排名与热度，未上榜的分钟留空。主榜不完整时保留上一次有效榜单。
2. 比较首尾两分钟，发现新进榜、上升至少三位或进入前十的词时，并行读取上升词和热门微博。根据变动、候选词和相关微博编号去重后再调用模型。即使没有触发分析，榜单也能更新。
3. 校验候选话题和引用的微博编号。每条建议可以包含零至两份文案。待核实的高风险选题不保留模型文案。没有合适选题时记录空结果。整批建议不合格，或可恢复的辅助读取、模型调用失败时，独立保存已校验的主榜，保留旧建议及其时间，失败的批次可再分析。

三类数据都复用工作台的项目记录和版本检查，无需建表。

| 集合 | 写入方 | 用途 |
| --- | --- | --- |
| `hot_desk_state_v1` | 同步程序 | `board` 保存最新完整榜单，按 `end` 推进。`live` 和 `snapshot` 分开记录实时分析与文件采样的进度 |
| `hot_desk_v1` | 同步程序或编辑共享预览 | 每个批次保存建议、依据和来源时间，已有批次不被同步覆盖 |
| `hot_desk_assignments_v1` | 编辑 | 按北京时间的日期、来源和规范化话题确定稿件。当天同一话题的多次上榜共用一份分工、文案和复审记录 |

采集程序只声明前两个集合。项目更新不会替编辑保存未提交的文字。分工、复审和交接由示例工作台管理，宿主执行项目权限与记录版本检查。需要强制审批或合规审计的业务仍应在权威服务中校验。工作台不会自动发布微博。
