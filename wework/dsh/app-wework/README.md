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
- `wework.statusbar.item` / `wework.statusbar.tools` — 窗口级底栏入口和当前工作区工具，分别按 `order` 升序排列。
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

## 按账号分发桌面插件

只连接可信的后端，并使用 HTTPS。客户端直接信任当前账号的后端，管理员默认开启的插件可以在本机执行代码。SHA-256 用于检测内容变化。请保护后端、构建环境和发布目录。

1. 为每个插件准备独立的 `host.mjs`、`client.mjs` 和 `manifest.json`，例如 `{"id":"sample","version":"1.0.0"}`。
2. 在仓库根目录运行 `node wework/scripts/publish-managed-plugin.mjs <源码目录> <发布目录>`。每次部署从空目录构建，每个 ID 发布一个版本。将结果以只读方式挂载到所有后端实例，用 `WEGENT_MANAGED_PLUGIN_DIR` 指向该目录，禁止公开静态访问。
3. 在「系统管理 → 用户管理 → 桌面插件授权」按插件 ID 设置不授权、授权且默认关闭或授权且默认开启。首次授权后，用户重新连接即可刷新账号信息。已有版本授权沿用插件 ID，默认关闭。
4. 在「插件 → 管理插件 → 服务器插件」切换开关。本机选择按服务地址、账号和插件 ID 保存，优先于管理员默认值。撤权后本机开关无法继续启用插件。

升级和回滚随服务端部署生效，无需改授权。暂时下架的插件保留授权。每个账号的插件共享响应大小限制。客户端每四分钟复核授权，未变更时只续租。断开连接或同步失败时卸载插件，宿主租约五分钟后到期。
