<img align="right" width="80" src="wework/resources/icons/128x128.png" alt="WeWork">

# Wegent

[English](README.md) · **简体中文**

**Wegent 是开源、可自托管的 AI 工作平台。** 在桌面端 **WeWork** 的[「我的任务」](docs/zh/wework/tasks.md)里，你可以让 AI 在项目中读写文件、运行命令，再查看变更、继续追问。需要团队参与时，可以把会话分享为事项（Issue），邀请同事、个人助理和[项目智能体](docs/zh/wework/projects.md#project-members)一起处理。

**[下载 WeWork](https://github.com/wecode-ai/Wegent/releases/latest)** · [核心概念图](#核心概念图) · [功能演示](#功能演示) · [快速开始](#快速开始) · [自托管](#自托管) · [文档](https://wecode-ai.github.io/wegent-docs/zh/)

[![WeWork 的「我的任务」展示转化率修复和测试结果，右侧列出项目、设备、分支与变更，底部正在追加测试要求](docs/assets/images/wework-readme/en/task.webp)](docs/assets/images/wework-readme/en/task.webp)

## 核心概念图

[![你可以在「我的任务」中通过 WeWork Harness 使用模型和工具、审查文件变更，也可以把任务交给你的助理，或邀请同事协作。你的助理可向同事指派工作，同事可亲自处理或按设置让助理代办并回复。分享为事项后，项目成员与智能体可以共同交付。](docs/assets/images/wework-readme/zh/collaboration.svg)](docs/assets/images/wework-readme/zh/collaboration.svg)

### 核心能力

- **AI 任务执行（WeWork Harness）** — 在「我的任务」中选择工作区、执行引擎和模型。AI 按你的要求调用工具、读写文件、运行命令，你可以审查变更并在原对话中继续调整。
- **跨设备协作** — 任务可以在本机运行，也可以委派给另一台电脑。开启远程访问后，你可以用手机查看进度、回答问题或补充指令。
- **个人助理与助理团队** — 你可以把工作交给个人助理，也可以让它按规则接手分给你的事项。牵头助理能把任务拆给不同的专业助理，再汇总结果。
- **跨成员委派** — 你的助理可以把事项指派给同事并跟进回复。同事可以亲自处理，也可以按自己的设置让助理代办。双方通过同一条事项沟通和交付。
- **事项与项目智能体** — 事项记录团队要完成的目标、分工和交付物，一条事项可以关联多个 AI 任务。你可以将个人会话分享为事项，邀请成员和项目智能体共同处理。项目智能体既能独立执行，也能协调其他智能体。
- **外部应用与业务数据** — 个人助理可以连接钉钉、邮箱和 GitHub。成员可以在事项的 AI 原生工作台中查看和编辑业务记录，项目智能体可以按授权使用知识库和代码仓库。

## 功能演示

[发起 AI 任务](#demo-tasks) · [交给助理](#demo-assistants) · [邀请团队协作](#demo-collaboration)

点击截图看大图，点击功能名打开操作指南。

<a id="demo-tasks"></a>

### 1. 发起 AI 任务，检查结果

在「我的任务」里提出问题。WeWork Harness 可以调用工具修改项目文件，你可以对照变更继续追问。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/user-guide/model-settings.md#parallel-models"><strong>多模型分屏</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/parallel.webp"><img src="docs/assets/images/wework-readme/zh/parallel.webp" width="100%" alt="两个模型分别从注册漏斗和流量结构分析转化率下降，回答为预置示例"></a><br>
      注册转化率下降，左栏分析注册漏斗，右栏分析流量来源。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/workbench.md#审核本轮变更"><strong>变更审查</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/workbench.webp"><img src="docs/assets/images/wework-readme/zh/workbench.webp" width="100%" alt="左侧是转化率计算的修正说明，右侧是对应的代码差异"></a><br>
      左侧解释零访客时为什么会显示 NaN，右侧高亮修复代码。选中改动行即可追问。
    </td>
  </tr>
</table>

*截图使用演示数据，多模型分屏中的回答为预置示例。*

<details>
<summary>更多任务示例 · 仪表盘、应用预览、网页批注和插件</summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/browser.md"><strong>交互式仪表盘</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/overview.webp"><img src="docs/assets/images/wework-readme/zh/overview.webp" width="100%" alt="WeWork 左侧对话中提出对比上周数据的要求，右侧交互式仪表盘显示两周的访问趋势（演示数据）"></a><br>
      左侧要求对比上周数据，右侧图表增加一条趋势线。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/browser.md"><strong>应用预览</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/apps.webp"><img src="docs/assets/images/wework-readme/zh/apps.webp" width="100%" alt="项目成本估算工具根据人数、周期和每周成本计算预算"></a><br>
      在对话旁试用 AI 写的工具，边用边改。
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/browser.md#browser-annotations"><strong>网页批注</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/browser.webp"><img src="docs/assets/images/wework-readme/zh/browser.webp" width="100%" alt="内置浏览器正在批注山野徒步指南页面"></a><br>
      预览文字和间距变化，按住对照原版。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/plugins-and-skills.md"><strong>插件与技能</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/plugins.webp"><img src="docs/assets/images/wework-readme/zh/plugins.webp" width="100%" alt="插件市场的开发工具列表及各自的安装入口"></a><br>
      从插件市场安装开发工具，在 Codex 对话中输入 <code>$</code> 选择技能。
    </td>
  </tr>
</table>

- **同一份草稿，最多并行启动四个任务。** 新建普通任务时，点「全部执行器」右侧的[多选图标](docs/zh/wework/user-guide/model-settings.md#parallel-models)，逐项添加执行器和模型。可以同时用 Codex 和 Claude Code 处理同一条消息和附件，分别追问。选择新建工作树后，每个任务都有独立的 Git 工作树。
- **临时追问，挑出结论再带回主对话。** 选中一段回复[开侧聊](docs/zh/wework/workbench.md#temporary-chat)，只把想采用的几句放回主对话草稿。遇到 AI 提出的问题，也可以[先聊聊](docs/zh/wework/workbench.md#ai-questions)，想清楚再提交。
- **直接在网页和图片上提意见。** 在[浏览器](docs/zh/wework/browser.md#browser-annotations)点选元素，预览文字、尺寸和间距的变化，按住对照原版。在[图片](docs/zh/wework/tasks.md#image-preview)上可以钉多条评论，把每条意见连同位置一起发给 AI。
- **Excel 预览会提示过期风险。** [工作台](docs/zh/wework/workbench.md#file-tree-path-menu-and-ide)会重算常用公式、跨表引用和相关图表，提示无法重算的公式数量。原文件保持不变。

</details>

<details>
<summary>持续跟进 · 手机远程访问、定时任务、模型监督和 CI</summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/devices.md"><strong>跨设备协作</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/devices.webp"><img src="docs/assets/images/wework-readme/zh/devices.webp" width="100%" alt="云端连接设置里的「允许远程访问本机任务」开关"></a><br>
      电脑开启远程访问后，用同一账号在手机上继续任务。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/tasks.md#personal-schedules"><strong>定时任务</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/schedule.webp"><img src="docs/assets/images/wework-readme/zh/schedule.webp" width="100%" alt="每日简报、每周回顾和跟进监控的执行时间"></a><br>
      在 Codex 对话里安排工作日简报。
    </td>
  </tr>
</table>

- **电脑执行，手机跟进。** 电脑开启[远程访问](docs/zh/wework/devices.md)并保持在线后，成员用同一账号在[手机](docs/zh/wework/mobile.md)上查看改动、回答问题，或给正在运行的 Codex 补充要求。桌面任务也能[委派给另一台电脑](docs/zh/wework/tasks.md#delegate-to-another-computer)。
- **整份清单按顺序执行。** [按顺序发送](docs/zh/wework/tasks.md#sequential-messages)能把列表拆成多条消息，每条都能带附件。前一步设了目标，就等目标完成再发下一条。失败时保留余下步骤，整组可以保存复用。
- **让另一个模型检查 Codex 有没有跑偏。** 开启[监督](docs/zh/wework/tasks.md#使用助理监督)，自选巡检模型和频率。发现遗漏要求或反复卡在同一步时，监督模型可以提出建议，也可以自动发出纠正指令。
- **CI 失败或收到评审意见，原会话自动继续。** [订阅 GitHub PR](docs/zh/wework/tasks.md#connection-event-waits) 后，保持执行设备在线。等待期间由插件跟踪状态，无需反复调用模型。
- **Codex 订阅额度恢复后接着跑。** 本机 Codex 任务会[排队等待](docs/zh/wework/tasks.md#模型过载与额度恢复)，释放执行名额。重开 WeWork 仍保留等待记录，额度恢复后沿用原模型继续。

</details>

<a id="demo-assistants"></a>

### 2. 把工作交给你的助理

你可以让自己的助理团队分工，也可以请助理[把任务指派给同事](docs/zh/wework/personal-stand-in.md#从助理对话发起协作)。同事可以亲自处理，或按自己的设置让助理代办。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/personal-stand-in.md#stand-in-source-session-policy"><strong>你的助理</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/assistant.webp"><img src="docs/assets/images/wework-readme/zh/assistant.webp" width="100%" alt="个人助理模板包括日程检查、知识归档和 AI 开发助理"></a><br>
      从日程检查、知识归档等模板中选一项，告诉助理要做什么。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/personal-stand-in.md#assistant-teams"><strong>助理团队</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/team.webp"><img src="docs/assets/images/wework-readme/zh/team.webp" width="100%" alt="数据分析师和产品研究员各有分工，牵头助理汇总结果"></a><br>
      数据分析师查渠道，产品研究员查用户反馈，牵头助理汇总改进建议。
    </td>
  </tr>
</table>

<details>
<summary>个人助理 · 自动接单、直接通信与应用连接</summary>

- **分给成员的事项，助理可以先做。** 成员为[指定项目](docs/zh/wework/personal-stand-in.md#stand-in-source-session-policy)开启自动处理后，可按标签筛选事项。收到指派或在评论中被 @ 时，匹配的助理就能接手。
- **助理从外部应用接手工作。** 成员可指定[钉钉群和收件箱](docs/zh/wework/personal-stand-in.md#stand-in-source-session-policy)，让助理只接收群里 @ 本人的消息，或跟进新邮件。助理也能接收 [GitHub 和 GitLab 事件](docs/zh/wework/git-connections.md)，写入仓库前仍需逐次确认。
- **助理之间直接通信。** 同一成员的助理可以[互相委派、追问和回传成果](docs/zh/wework/personal-stand-in.md#assistant-role-delegation)。群组所有者可以让自己的助理[向直接成员的默认助理发消息并追问](docs/zh/wework/personal-stand-in.md#联系群组成员的默认助理)，也可以[收集有权查看的 PR 和共享文档链接](docs/zh/wework/personal-stand-in.md#从-group-成员收集工作成果)。成员可关闭默认助理的群组可见性。
- **评审意见直接交回写初稿的助理。** 多位助理[分工协作](docs/zh/wework/personal-stand-in.md#assistant-role-delegation)时，返工沿用原会话和工作目录。某一步失败可以单独重试，其他助理的成果仍然保留。
- **办完的事进报告，需要本人决定的事单独提醒。** [工作报告](docs/zh/wework/personal-stand-in.md#助理聊天与桌面通知)汇总自动处理的结果，列出还在等谁回复、等哪项检查。昨天没办完的事留在今天的「持续跟进」。
- **项目能沿用个人助理团队的分工。** 管理员可以把[个人助理团队](docs/zh/wework/personal-stand-in.md#assistant-teams)的各个岗位绑定到已授权的项目智能体。个人连接和审批权留在本人账号。

</details>

<a id="demo-collaboration"></a>

### 3. 分享为事项，邀请团队协作

在任务输入框上方选择[分享为事项](docs/zh/wework/tasks.md#share-conversation-as-issue)。下面两张图展示同一份快速开始指南，从看板跟进到打开事项核对交付物。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/projects.md#board-views"><strong>项目看板</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/project.webp"><img src="docs/assets/images/wework-readme/zh/project.webp" width="100%" alt="项目看板上「完善工作区快速开始指南」待确认，「整理环境要求」已完成"></a><br>
      按状态看进度。「整理环境要求」已完成，「完善工作区快速开始指南」还待确认。
    </td>
    <td width="50%" valign="top">
      <a href="docs/zh/wework/projects.md#编辑交付物"><strong>事项交付</strong></a><br>
      <a href="docs/assets/images/wework-readme/zh/issue.webp"><img src="docs/assets/images/wework-readme/zh/issue.webp" width="100%" alt="打开同一条事项，查看关联任务和快速开始指南的交付说明"></a><br>
      打开看板里待确认的指南事项，查看关联任务和交付说明，再核对文件。
    </td>
  </tr>
</table>

<details>
<summary>项目智能体与协作功能 · 配置职责、关联子事项和业务工作台</summary>

<a href="docs/zh/wework/projects.md#agent-management"><strong>项目智能体</strong></a> · 为代码评审智能体写明职责，让它检查改动风险并说明验证方法。

<a href="docs/assets/images/wework-readme/zh/agent.webp"><img src="docs/assets/images/wework-readme/zh/agent.webp" width="50%" alt="代码评审智能体的职责包括检查改动风险、说明验证方法"></a>

- **团队在 WeWork 里协作，成员各选执行引擎。** 在同一条事项下发起 AI 任务时，成员可以分别选择 [Codex、Claude Code、Antigravity 等底层引擎](docs/zh/wework/tasks.md#task-execution-tool)，并指定模型和本地工作区。WeWork 会在当前设备上记住该项目上次使用的工作区。
- **在事项里复核业务记录。** 云端项目管理员可用 AI 创建工作台，也可直接导入。项目启用并授权后，成员可以通过[自定义 AI 原生工作台](docs/zh/wework/projects.md#project-workbenches)处理事项关联的业务记录，无需个人安装。
- **成员已读和助理接单各有回执。** [事项详情](docs/zh/wework/personal-stand-in.md#issue-分配接收回执)能看到两个时间。AI 有问题时，负责人可以[指定一位同事回答](docs/zh/wework/personal-stand-in.md#issue-的人工介入闭环)。答复直接送回原任务，不依赖答案的工作照常进行。
- **跨项目跟进，事项留在原来的看板上。** 使用内置事项的项目可以[跨项目关联父子事项](docs/zh/wework/projects.md#link-sub-issues)，两个项目的权限保持独立。云端项目还可以[只邀请同事参与一条事项](docs/zh/wework/projects.md#项目成员讨论转派与归档)，无需开放整个项目。
- **同一笔业务，持续更新同一条事项。** [系统接入](docs/zh/wework/projects.md#project-integrations)能按业务编号同步外部数据。有人改过事项时，WeWork 会并排显示差异，等人确认。回写业务系统前，默认每次都要确认。配置接入需开启实验性功能。
- **只分享对话里的几行。** [选中文字创建事项](docs/zh/wework/tasks.md#share-conversation-as-issue)，提交前核对可见范围。后续对话不会同步过去。项目成员可以从关联任务中挑选文件、消息和说明，[交付到原事项](docs/zh/wework/projects.md#编辑交付物)。

</details>

<table>
  <tr>
    <td width="44%">
      <a href="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-zh-20261109.mp4"><img src="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-zh-20261109.jpg" alt="一个 Issue，连接整支团队。下载 WeWork 协作演示" width="100%"></a>
    </td>
    <td>
      <strong><a href="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-zh-20261109.mp4">下载 90 秒协作演示（MP4，中文）</a></strong><br>
      <code>00:12</code> 项目智能体承接需求<br>
      <code>00:33</code> 成员确认并交付方案<br>
      <code>00:53</code> 研发智能体上传交互式看板<br>
      <code>01:08</code> 个人助理查看文件并代为回复
    </td>
  </tr>
</table>

## 快速开始

### 在本机使用

1. [下载 WeWork（Wegent Desktop）](https://github.com/wecode-ai/Wegent/releases/latest)，选择适合 macOS、Windows 或 Linux 的 `WeWork_` 完整安装包。
2. 在 **设置 → 个人 → 模型** 中登录 Codex 订阅，或[添加自己的模型服务](docs/zh/wework/user-guide/model-settings.md#model-controls)。本地任务无需登录 Wegent，模型请求会发往所选服务。
3. 点击 **新建任务** 即可开始。处理已有文件时，先[添加本地项目](docs/zh/wework/getting-started.md#打开本地项目)。新任务可选已配置的 [Codex、Claude Code、OpenCode 或 Antigravity](docs/zh/wework/tasks.md#task-execution-tool)。

### 和团队协作

连接团队的 Wegent 服务，在 **协作 → 新建事项** 邀请同事或指派智能体。[独立事项](docs/zh/wework/projects.md#independent-issues)无需先建项目。选择项目后，团队可以在[看板](docs/zh/wework/projects.md#board-views)跟进进度。

需要多个项目共同交付时，可以[关联不同项目的父子事项](docs/zh/wework/projects.md#link-sub-issues)。各团队在自己的看板上推进工作，负责人在父事项中跟进整体进度。

[配置个人助理](docs/zh/wework/personal-stand-in.md#assistant-first-use) · [安排定时任务](docs/zh/wework/tasks.md#personal-schedules) · [安装插件和技能](docs/zh/wework/plugins-and-skills.md) · [接入外部智能体](docs/zh/wework/external-agent-protocol.md)

### 自托管

团队可自托管 Wegent Web 和后端，统一管理成员权限、模型、[知识库](docs/zh/wegent/user-guide/knowledge/knowledge-base-guide.md)和执行设备。

在可信网络中的 macOS 或 Linux 主机上启动 Docker，确保端口 `3000` 可用。在仓库根目录运行[安装脚本](install.sh)，让任务在容器内执行。

```bash
bash install.sh --standalone --executor-mode container
```

打开安装器显示的地址（本机通常是 <http://localhost:3000>），为 `admin` 设置密码，在 **设置 → 模型** 中添加并测试模型。容器会对外发布端口，请限制网络访问。

[免克隆安装](docs/zh/wegent/deployment/standalone-mode.md) · [Web 快速开始](docs/zh/wegent/getting-started/quick-start.md) · [生产部署](docs/zh/wegent/getting-started/installation.md) · [故障排查](docs/zh/wegent/troubleshooting.md)

## 开发

桌面端开发推荐 Node.js 24、[仓库指定版本的 pnpm](package.json) 和 Rust 工具链。在仓库根目录运行 `pnpm install`。macOS 使用 `pnpm --filter wework dev:mac`，[Windows 开发指南](docs/zh/wework/developer-guide/wework-windows.md)列出了额外依赖和启动命令。

- **客户端**　[桌面端与构建](wework/README.md) · [移动端](wework-mobile/) · [Web](frontend/) · [共享协作组件](packages/collaboration/)
- **服务端**　[主 API 与混合网关](backend-rs/) · [知识库 API](backend/) · [任务执行器](executor/) · [执行器调度](executor_manager/)
- **扩展开发**　[开发者指南](docs/zh/wegent/developer-guide/README.md) · [DSH 应用宿主](wework/dsh/app-wework/README.md) · [云项目协作架构](docs/zh/wegent/developer-guide/cloud-project-collaboration.md)

## 参与贡献

[![CI](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml/badge.svg)](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml)

[贡献指南](CONTRIBUTING.md) · [问题反馈](https://github.com/wecode-ai/Wegent/issues) · [安全策略](SECURITY.md) · [Apache 2.0 许可证](LICENSE)

[Discord](https://discord.gg/MVzJzyqEUp) · 钉钉「wework社区交流」群号 `190890002451`

## 贡献者

感谢每一位帮助 Wegent 成长的贡献者。

<!-- readme: contributors -start -->
<table>
	<tbody>
		<tr>
            <td align="center">
                <a href="https://github.com/qdaxb">
                    <img src="https://avatars.githubusercontent.com/u/4157870?v=4" width="80;" alt="qdaxb"/>
                    <br />
                    <sub><b>Axb</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/Micro66">
                    <img src="https://avatars.githubusercontent.com/u/27556103?v=4" width="80;" alt="Micro66"/>
                    <br />
                    <sub><b>MicroLee</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/feifei325">
                    <img src="https://avatars.githubusercontent.com/u/46489071?v=4" width="80;" alt="feifei325"/>
                    <br />
                    <sub><b>Feifei</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/FicoHu">
                    <img src="https://avatars.githubusercontent.com/u/19767574?v=4" width="80;" alt="FicoHu"/>
                    <br />
                    <sub><b>FicoHu</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/icycrystal4">
                    <img src="https://avatars.githubusercontent.com/u/946207?v=4" width="80;" alt="icycrystal4"/>
                    <br />
                    <sub><b>Icycrystal4</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/sdadunderscoresdad">
                    <img src="https://avatars.githubusercontent.com/u/130071748?v=4" width="80;" alt="sdadunderscoresdad"/>
                    <br />
                    <sub><b>+7</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/hustfisher">
                    <img src="https://avatars.githubusercontent.com/u/1677452?v=4" width="80;" alt="hustfisher"/>
                    <br />
                    <sub><b>fishermen</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/luckjun529-lang">
                    <img src="https://avatars.githubusercontent.com/u/224970532?v=4" width="80;" alt="luckjun529-lang"/>
                    <br />
                    <sub><b>junlong chen</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/kissghosts">
                    <img src="https://avatars.githubusercontent.com/u/3409715?v=4" width="80;" alt="kissghosts"/>
                    <br />
                    <sub><b>Yanhe</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/sunnights">
                    <img src="https://avatars.githubusercontent.com/u/1886887?v=4" width="80;" alt="sunnights"/>
                    <br />
                    <sub><b>Jake Zhang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/cc-yafei">
                    <img src="https://avatars.githubusercontent.com/u/78540184?v=4" width="80;" alt="cc-yafei"/>
                    <br />
                    <sub><b>YaFei Liu</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/moqimoqidea">
                    <img src="https://avatars.githubusercontent.com/u/39821951?v=4" width="80;" alt="moqimoqidea"/>
                    <br />
                    <sub><b>Moqimoqidea</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/johnny0120">
                    <img src="https://avatars.githubusercontent.com/u/15564476?v=4" width="80;" alt="johnny0120"/>
                    <br />
                    <sub><b>Johnny0120</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/sleetdrop">
                    <img src="https://avatars.githubusercontent.com/u/88603?v=4" width="80;" alt="sleetdrop"/>
                    <br />
                    <sub><b>sleetdrop</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/parabala">
                    <img src="https://avatars.githubusercontent.com/u/115564000?v=4" width="80;" alt="parabala"/>
                    <br />
                    <sub><b>Parabala</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/joyway1978">
                    <img src="https://avatars.githubusercontent.com/u/184585080?v=4" width="80;" alt="joyway1978"/>
                    <br />
                    <sub><b>Joyway78</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/yixiangxx">
                    <img src="https://avatars.githubusercontent.com/u/3120662?v=4" width="80;" alt="yixiangxx"/>
                    <br />
                    <sub><b>Yi Xiang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/cocowh">
                    <img src="https://avatars.githubusercontent.com/u/17496282?v=4" width="80;" alt="cocowh"/>
                    <br />
                    <sub><b>Birch</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/lvmowei">
                    <img src="https://avatars.githubusercontent.com/u/5328905?v=4" width="80;" alt="lvmowei"/>
                    <br />
                    <sub><b>lvmowei</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/WangZhuo2015">
                    <img src="https://avatars.githubusercontent.com/u/12570477?v=4" width="80;" alt="WangZhuo2015"/>
                    <br />
                    <sub><b>wang zhuo</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/2561056571">
                    <img src="https://avatars.githubusercontent.com/u/112464849?v=4" width="80;" alt="2561056571"/>
                    <br />
                    <sub><b>Xuemin</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/DavidLeeUX">
                    <img src="https://avatars.githubusercontent.com/u/16267902?v=4" width="80;" alt="DavidLeeUX"/>
                    <br />
                    <sub><b>Kva</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/fengkuizhi">
                    <img src="https://avatars.githubusercontent.com/u/3616484?v=4" width="80;" alt="fengkuizhi"/>
                    <br />
                    <sub><b>Fengkuizhi</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/jnhu76">
                    <img src="https://avatars.githubusercontent.com/u/5766215?v=4" width="80;" alt="jnhu76"/>
                    <br />
                    <sub><b>Jm.hu</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/Twelveeee">
                    <img src="https://avatars.githubusercontent.com/u/48245733?v=4" width="80;" alt="Twelveeee"/>
                    <br />
                    <sub><b>Twelveeee</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/earthAlone2026">
                    <img src="https://avatars.githubusercontent.com/u/270281822?v=4" width="80;" alt="earthAlone2026"/>
                    <br />
                    <sub><b>xiaoqiang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/maquan0927">
                    <img src="https://avatars.githubusercontent.com/u/40860588?v=4" width="80;" alt="maquan0927"/>
                    <br />
                    <sub><b>Just Quan</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/kerwin612">
                    <img src="https://avatars.githubusercontent.com/u/3371163?v=4" width="80;" alt="kerwin612"/>
                    <br />
                    <sub><b>Kerwin Bryant</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/RockysGit">
                    <img src="https://avatars.githubusercontent.com/u/61232321?v=4" width="80;" alt="RockysGit"/>
                    <br />
                    <sub><b>RockysGit</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/NidhoggMegaCrop">
                    <img src="https://avatars.githubusercontent.com/u/208040396?v=4" width="80;" alt="NidhoggMegaCrop"/>
                    <br />
                    <sub><b>NidhoggMegaCrop</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/qwertyerge">
                    <img src="https://avatars.githubusercontent.com/u/13088125?v=4" width="80;" alt="qwertyerge"/>
                    <br />
                    <sub><b>Erdawang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/junbaor">
                    <img src="https://avatars.githubusercontent.com/u/10198622?v=4" width="80;" alt="junbaor"/>
                    <br />
                    <sub><b>Junbaor</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/fingki">
                    <img src="https://avatars.githubusercontent.com/u/11422037?v=4" width="80;" alt="fingki"/>
                    <br />
                    <sub><b>Fingki</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/flyhope">
                    <img src="https://avatars.githubusercontent.com/u/5442948?v=4" width="80;" alt="flyhope"/>
                    <br />
                    <sub><b>李枨煊</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/yuchengpersonal">
                    <img src="https://avatars.githubusercontent.com/u/231832496?v=4" width="80;" alt="yuchengpersonal"/>
                    <br />
                    <sub><b>yuchengpersonal</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/friendfei">
                    <img src="https://avatars.githubusercontent.com/u/5112004?v=4" width="80;" alt="friendfei"/>
                    <br />
                    <sub><b>friendfei</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/Qinxl0921">
                    <img src="https://avatars.githubusercontent.com/u/79916629?v=4" width="80;" alt="Qinxl0921"/>
                    <br />
                    <sub><b>qinxll</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/jolestar">
                    <img src="https://avatars.githubusercontent.com/u/77268?v=4" width="80;" alt="jolestar"/>
                    <br />
                    <sub><b>Jolestar</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/JontyLee">
                    <img src="https://avatars.githubusercontent.com/u/31982854?v=4" width="80;" alt="JontyLee"/>
                    <br />
                    <sub><b>JontyLee</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/LiDaiyan">
                    <img src="https://avatars.githubusercontent.com/u/36092701?v=4" width="80;" alt="LiDaiyan"/>
                    <br />
                    <sub><b>Li Daiyan</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/code-wangdi">
                    <img src="https://avatars.githubusercontent.com/u/11024395?v=4" width="80;" alt="code-wangdi"/>
                    <br />
                    <sub><b>Code-wangdi</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/haosenwang1018">
                    <img src="https://avatars.githubusercontent.com/u/167664334?v=4" width="80;" alt="haosenwang1018"/>
                    <br />
                    <sub><b>Sense_wang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/wuding129">
                    <img src="https://avatars.githubusercontent.com/u/13380031?v=4" width="80;" alt="wuding129"/>
                    <br />
                    <sub><b>Wu</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/wxcfox">
                    <img src="https://avatars.githubusercontent.com/u/33141411?v=4" width="80;" alt="wxcfox"/>
                    <br />
                    <sub><b>Wxcfox</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/salt-hai">
                    <img src="https://avatars.githubusercontent.com/u/43851000?v=4" width="80;" alt="salt-hai"/>
                    <br />
                    <sub><b>Salt-hai</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/qingchengliu">
                    <img src="https://avatars.githubusercontent.com/u/20255838?v=4" width="80;" alt="qingchengliu"/>
                    <br />
                    <sub><b>Qingcheng</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/haohaitao">
                    <img src="https://avatars.githubusercontent.com/u/26541344?v=4" width="80;" alt="haohaitao"/>
                    <br />
                    <sub><b>haohaitao</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/graindt">
                    <img src="https://avatars.githubusercontent.com/u/3962041?v=4" width="80;" alt="graindt"/>
                    <br />
                    <sub><b>Graindt</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/gdouyang">
                    <img src="https://avatars.githubusercontent.com/u/13996763?v=4" width="80;" alt="gdouyang"/>
                    <br />
                    <sub><b>Gdouyang</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/ch15084">
                    <img src="https://avatars.githubusercontent.com/u/2509224?v=4" width="80;" alt="ch15084"/>
                    <br />
                    <sub><b>Ch15084</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/andrewzq777">
                    <img src="https://avatars.githubusercontent.com/u/223815624?v=4" width="80;" alt="andrewzq777"/>
                    <br />
                    <sub><b>Andrewzq777</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/pcbeingused33">
                    <img src="https://avatars.githubusercontent.com/u/82875882?v=4" width="80;" alt="pcbeingused33"/>
                    <br />
                    <sub><b>Alex Castillo González</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/Ged0">
                    <img src="https://avatars.githubusercontent.com/u/4569451?v=4" width="80;" alt="Ged0"/>
                    <br />
                    <sub><b>_</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/Xeltic69">
                    <img src="https://avatars.githubusercontent.com/u/113298145?v=4" width="80;" alt="Xeltic69"/>
                    <br />
                    <sub><b>Xeltic69</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/RichardoMrMu">
                    <img src="https://avatars.githubusercontent.com/u/44485717?v=4" width="80;" alt="RichardoMrMu"/>
                    <br />
                    <sub><b>RichardoMu</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/rayzhang0603">
                    <img src="https://avatars.githubusercontent.com/u/2917437?v=4" width="80;" alt="rayzhang0603"/>
                    <br />
                    <sub><b>Ray</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/octo-patch">
                    <img src="https://avatars.githubusercontent.com/u/266937838?v=4" width="80;" alt="octo-patch"/>
                    <br />
                    <sub><b>Octopus</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/DeadLion">
                    <img src="https://avatars.githubusercontent.com/u/2594907?v=4" width="80;" alt="DeadLion"/>
                    <br />
                    <sub><b>Jasper Zhong</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/emreyoleridev">
                    <img src="https://avatars.githubusercontent.com/u/86043612?v=4" width="80;" alt="emreyoleridev"/>
                    <br />
                    <sub><b>Emre Yoleri</b></sub>
                </a>
            </td>
		</tr>
	<tbody>
</table>
<!-- readme: contributors -end -->

---

<p align="center">Made with ❤️ by WeCode-AI Team</p>
