# Wework DSH App

`@wegent/dsh-app-wework` 是 Wework 的 DSH UI 宿主插件。Wework 不再运行独立的
前端插件系统；插件发现、依赖、生命周期和 UI 注册统一由 Core DSH 管理。

宿主声明以下标准扩展点：

- `wework.action`
- `wework.app`
- `wework.plugins.action`
- `wework.task.status`
- `wework.composer.prediction` — 工作台按贡献顺序选择一个回复预测模块。窗口实例负责后台任务，编辑器实例发布当前建议；停用后两类实例都释放订阅。
- `wework.conversation.summary`
- `wework.browser.page` — 仅在活动标签页加载完成且 HTTPS 来源和路径精确匹配 `pages` 时渲染 `component`，仅传入 `reload()`。
- `wework.home`
- `wework.board.card.status`
- `wework.workspace.menu.section`
- `wework.project.work.section`
- `wework.project.create.section`
- `wework.runtime-profile.workspace-policy`
- `wework.route`
- `wework.sidebar.navigation`
- `wework.settings.page`
- `wework.shell.before` / `wework.shell.after` / `wework.shell.overlay`
- `wework.workspace.tab`
- `wework.workspace.sidebar.tab`

Wework 自身按 `ui-core-apps`、`ui-core-settings`、`ui-plugin-center`、
`ui-applications`、`ui-automations` 和 `ui-cloud-work` 等 DSH 插件组合运行。
扩展点不是全部平铺在 `root` 下，而是分为 catalog、workspace 和 shell 三个
DSH 子树。工作区和 Composer 扩展使用 `session-maybe` scope；全局目录和 shell
使用 `root` scope。第三方插件通过 `ctx.slots.inject(...)` 注入扩展点：

```js
const inject = ['slots', 'wework']

ctx.slots.inject('wework.workspace.tab', function* () {
  const descriptor = {
    id: 'quality-dashboard',
    label: '质量看板',
    order: 20,
  }
  yield ctx.wework.contributions.register(ctx, 'wework.workspace.tab', descriptor)
  yield ctx.slots.register(
    {
      name: 'wework.workspace.tab',
      id: descriptor.id,
      label: descriptor.label,
      order: descriptor.order,
    },
    QualityDashboard
  )
})
```

`ctx.wework.contributions` 只保存宿主需要读取的 label、icon、path、module 等描述；
组件本身直接通过原生 `ctx.slots.register(...)` 注册，因此 DSH 的 kind、scope、
子 slot、store 和 inject 语义不会被抹平。`ctx.wework.chat`、`testing` 和
`environments` 提供对应领域的 Provider 注册点。

Electron 只承载一个主 DSH `WebContentsView`。Wework 内置浏览器、文件选择器、
原生窗口和系统菜单等宿主能力继续由 Electron 实现；本插件后续只通过受限
desktop capability 调用这些能力。

该包必须显式导出 `./package.json`。DSH client module registry 通过这个子路径读取
`dsh.client` 声明；缺少导出会导致插件不进入 browser boot graph。

独立插件不能导入 Wework 私有的 React Hook。用户可见文本应通过
`ctx.wework.localization.translate({ en: '...', 'zh-CN': '...' })` 本地化；
`getLocale()` 可用于确实需要语言代码的格式化逻辑。

`wework.conversation.summary` 是环境面板下半区的贡献列表。工作区目录和执行器
由宿主固定渲染。未声明 `presentation` 的贡献仍是候选视图，宿主只渲染首个匹配项；
声明 `presentation: 'section'` 的贡献不参与候选竞争，而是在选中视图之后按贡献顺序
追加所有匹配分区，没有候选视图时也可显示分区。两类贡献都遵循通用 `when` 条件，
因此 Git 操作与输出内容、来源可以共存，不需要相互导入插件组件。
追加分区加载或渲染失败时，只在该分区显示重试入口，不影响其他摘要贡献。

扩展点本身只提供通用上下文、命令执行、资源打开和按 ID 获取宿主服务的能力；
Git、输出内容等业务数据由独立宿主服务提供，不属于扩展点协议。候选视图和追加分区
都应通过 `requiredHostServices` 声明实际使用的服务，使宿主只在该贡献匹配当前
`when` 上下文时启动对应的数据加载和刷新；输出分区不要求工作区是 Git 仓库。

“Wework 插件开发”Skill 携带的可安装示例位于
[`../plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo`](../plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo)，
覆盖以上全部扩展点。

## 按账号分发受信任的插件

管理员可在「系统管理 → 用户管理 → 桌面插件授权」按账号选择版本，选择历史版本可回滚，选择「不授权」可撤销。首次授权后重新连接以获取账号信息。已有会话在下次续期时获取变更。

1. 将自包含的 `host.mjs`、`client.mjs` 和 `manifest.json` 放进同一源码目录。清单示例为 `{"id":"sample","version":"1.0.0"}`。
2. 在隔离的发布环境中将 `WEWORK_MANAGED_SIGNING_KEY` 设为 Ed25519 私钥文件路径，在仓库根目录运行 `node wework/scripts/publish-managed-plugin.mjs <源码目录> <发布目录>`。每个版本只能发布一次，发布工具自动更新目录和公钥列表。
3. 将发布目录以只读方式挂载到各后端实例，用 `WEGENT_MANAGED_PLUGIN_DIR` 指定路径。保护发布目录，禁止公开静态访问。构建桌面端时将 `WEWORK_MANAGED_PUBLIC_KEYS` 指向已审核的 `trust.json`。新增公钥需要重新构建桌面端。
4. 一个账号的所有插件共享桌面端的响应大小限制。仅保留所需的历史版本，清理前确认没有账号依赖该版本。撤销访问请修改授权，删除文件不会撤销现有租约。

授权按用户独立保存在 `kinds` 中。只有管理员可写入。未配置目录时仍使用 `UserViewExtension`。`has_managed_plugins` 仅触发下载，每次请求都会重新检查账号授权。

每个插件包含两个独立的 ES 模块 `host` 和 `client`，由 Cordis 管理生命周期。
构建时可用 `WEWORK_MANAGED_PUBLIC_KEYS` 指向 JSON 数组文件。每项包含插件
`id` 和 PEM 格式的 Ed25519 公钥 `publicKey`。未配置公钥时默认禁用。
发布系统用对应的私钥签署 `JSON.stringify([id, version, host, client])` 的 UTF-8 字节。
服务端返回这四个字段以及标准 Base64 编码的 `signature`。版本使用三段数字。
宿主校验签名后才加载代码。SHA-256 摘要仅用于检测版本变化。
同一公钥下的版本热更新无需重打客户端。私钥、插件源码和部署配置均不入库。

模块仅在内存中加载。客户端每四分钟携带摘要复核权限，内容未变时仅续租。
空列表、断开连接或校验失败会卸载插件。客户端失联时，宿主租约五分钟后到期。
