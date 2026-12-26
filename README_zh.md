<img align="right" width="80" src="wework/resources/icons/128x128.png" alt="WeWork">

# Wegent

[English](README.md) · **简体中文**

**Wegent 是开源、可自托管的 AI 工作平台。** 在桌面端 **WeWork**，个人助理可以接手分给你的工作，项目智能体可以协调同事和其他智能体共同交付。独自工作时，你还可以让另一个模型监督 Codex，发现跑偏就及时纠正。

**[下载 WeWork](https://github.com/wecode-ai/Wegent/releases/latest)** · [协作关系图](#人和-ai-怎么协作) · [快速开始](#快速开始) · [自托管](#自托管) · [90 秒协作演示](https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-zh-20261109.mp4) · [文档](https://wecode-ai.github.io/wegent-docs/zh/)

![WeWork 左侧是任务对话，右侧在内置浏览器中预览交互式流量仪表盘（演示数据）](docs/assets/images/wework-readme/zh/overview.webp)

## 人和 AI 怎么协作

**你和同事可以各自配备助理，项目也能由[智能体牵头](docs/zh/wework/projects.md#project-members)。** 你的助理可以找同事协作、跟进答复。同事决定亲自处理还是让自己的助理代办。项目智能体按职责分派工作，收齐各方成果后统一交付。

```mermaid
flowchart TB
    accTitle: WeWork 如何连接负责人和不同团队
    accDescr: 负责人设定目标并按需了解成果。你的团队与协作团队通过 WeWork 交接工作，成员各自授权助理，项目智能体负责分工与汇总。
    lead(["部门负责人"]) --- me(["你的团队"])
    lead <-->|定目标 · 按需汇总| hub["WeWork"]
    lead --- peer(["协作团队"])

    me <-->|本人授权| mine["你的助理"]
    hub <-->|发起与跟进| mine
    hub <-->|接手与交付| theirs["同事的助理"]
    peer <-->|本人授权| theirs
    hub <-->|分工与汇总| agent["项目智能体"]
    mine -.- tools["钉钉 · 知识库 · GitHub"]
    agent -.- tools
    theirs -.- tools

    classDef org fill:#e4eeff,stroke:#4774ba,color:#143c75,font-size:20px,font-weight:bold,stroke-width:2px
    classDef brand fill:#133d73,stroke:#133d73,color:#fff,font-size:28px,font-weight:bold
    classDef ai fill:#e5f7f3,stroke:#459487,color:#15544d
    classDef tool fill:#f4f6f9,stroke:#cad4e0,color:#526176,font-size:14px
    class lead,me,peer org
    class hub brand
    class mine,theirs,agent ai
    class tools tool
    linkStyle default stroke:#65859f,stroke-width:1.6px
```

- **跨团队跟进，事项留在原项目。** 在[父事项下关联另一个项目已有的事项](docs/zh/wework/projects.md#link-sub-issues)，两边各用自己的看板，访问权限保持不变。
- **负责人能直接拿到成果链接。** 群组所有者可以让自己的助理[汇总成员的 PR 和共享知识库文档](docs/zh/wework/personal-stand-in.md#从-group-成员收集工作成果)。群组直接成员的默认助理只返回所有者有权查看的成果链接。成员可关闭这项共享，私聊内容不会公开。
- **只分享对话里的几行。** [选中文字创建事项](docs/zh/wework/tasks.md#share-conversation-as-issue)，提交前核对可见范围。后续对话不会同步过去。项目成员可以从关联任务中挑选文件、消息和说明，[交付到原事项](docs/zh/wework/projects.md#编辑交付物)。
- **同事看过了，还是助理接手了？** [事项回执](docs/zh/wework/personal-stand-in.md#issue-分配接收回执)分别记录「本人已读」和「助理已接收」的时间。直接回复助理的评论，它就能在原会话继续处理。
- **项目能沿用你的助理团队分工。** 管理员可以把[个人助理团队](docs/zh/wework/personal-stand-in.md#assistant-teams)的各个岗位绑定到已授权的项目智能体。个人连接和审批权留在本人账号。

## 个人助理能替你跟进到哪一步

- **分给你的事项，助理可以先做。** 为[指定项目](docs/zh/wework/personal-stand-in.md#stand-in-source-session-policy)开启自动处理，按标签筛选事项。有人指派事项或在评论里 @ 你时，匹配的助理就能接手。
- **评审意见直接交回写初稿的助理。** 多位助理[分工协作](docs/zh/wework/personal-stand-in.md#assistant-role-delegation)时，返工沿用原会话和工作目录。某一步失败可以单独重试，其他助理的成果仍然保留。
- **办完的事进报告，需要你决定的事单独提醒。** [工作报告](docs/zh/wework/personal-stand-in.md#助理聊天与桌面通知)汇总自动处理的结果，列出还在等谁回复、等哪项检查。昨天没办完的事留在今天的「持续跟进」。

<details>
<summary>查看助理团队分工和协作界面</summary>

![按角色设置每位助理的职责，指定牵头助理汇总结果](docs/assets/images/wework-readme/zh/team.webp)

[个人助理](docs/assets/images/wework-readme/zh/assistant.webp) · [定时任务](docs/assets/images/wework-readme/zh/schedule.webp) · [项目看板](docs/assets/images/wework-readme/zh/project.webp) · [事项与交付](docs/assets/images/wework-readme/zh/issue.webp) · [智能体配置](docs/assets/images/wework-readme/zh/agent.webp)

</details>

## 长任务不用一直盯着

- **整份清单按顺序执行。** [按顺序发送](docs/zh/wework/tasks.md#sequential-messages)能把列表拆成多条消息，每条都能带附件。前一步设了目标，就等目标完成再发下一条。失败时保留余下步骤，整组可以保存复用。
- **让另一个模型检查 Codex 有没有跑偏。** 开启[监督](docs/zh/wework/tasks.md#使用助理监督)，自选巡检模型和频率。发现遗漏要求或反复卡在同一步时，可以先给你建议，也可以自动发出纠正指令。
- **CI 失败或收到评审意见，原会话自动继续。** [订阅 GitHub PR](docs/zh/wework/tasks.md#connection-event-waits) 后，保持执行设备在线。等待期间由插件跟踪状态，无需反复调用模型。
- **Codex 订阅额度恢复后接着跑。** 本机 Codex 任务会[排队等待](docs/zh/wework/tasks.md#模型过载与额度恢复)，释放执行名额。重开 WeWork 仍保留等待记录，额度恢复后沿用原模型继续。
- **电脑继续跑，手机上改方向。** 在电脑上开启[远程访问](docs/zh/wework/devices.md)并保持 WeWork 在线，用同一账号在[手机](docs/zh/wework/mobile.md)上看文件改动、回答问题，或直接给运行中的 Codex 补充要求。

## 在工作台里比较方案、修改和验收

- **同一个问题，最多四个模型并排做。** 新建普通 Codex 任务时可[多选兼容模型](docs/zh/wework/user-guide/model-settings.md#parallel-models)，共享第一条消息和附件，分别追问。选择新建工作树后，每个模型都在独立的 Git 工作树里修改文件。
- **临时追问，挑出结论再带回主对话。** 选中一段回复[开侧聊](docs/zh/wework/workbench.md#temporary-chat)，只把想采用的几句放回主对话草稿。遇到 AI 等你回答的问题，也可以[先聊聊](docs/zh/wework/workbench.md#ai-questions)，想清楚再提交。
- **直接在网页和图片上提意见。** 在[浏览器](docs/zh/wework/browser.md#browser-annotations)点选元素，预览文字、尺寸和间距的变化，按住对照原版。在[图片](docs/zh/wework/tasks.md#image-preview)上可以钉多条评论，把每条意见连同位置一起发给 AI。
- **Excel 预览会提示过期风险。** [工作台](docs/zh/wework/workbench.md#file-tree-path-menu-and-ide)会重算常用公式、跨表引用和相关图表，提示无法重算的公式数量。原文件保持不变。

<details>
<summary>查看多模型分屏和工作台界面</summary>

![多模型任务分屏显示，可在每一栏独立追问](docs/assets/images/wework-readme/zh/parallel.webp)

[代码审查](docs/assets/images/wework-readme/zh/workbench.webp) · [网页批注](docs/assets/images/wework-readme/zh/browser.webp) · [应用预览](docs/assets/images/wework-readme/zh/apps.webp) · [插件市场](docs/assets/images/wework-readme/zh/plugins.webp) · [远程访问](docs/assets/images/wework-readme/zh/devices.webp)

</details>

*截图使用演示数据，分屏回答为预置示例。*

## 快速开始

### 在本机使用

1. [下载 WeWork（Wegent Desktop）](https://github.com/wecode-ai/Wegent/releases/latest)，选择适合 macOS、Windows 或 Linux 的 `WeWork_` 完整安装包。
2. 在 **设置 → 个人 → 模型** 中登录 Codex 订阅，或[添加自己的模型服务](docs/zh/wework/user-guide/model-settings.md#model-controls)。本地任务无需登录 Wegent，模型请求会发往你选择的服务。
3. 点击 **新建任务** 即可开始。处理已有文件时，先[添加本地项目](docs/zh/wework/getting-started.md#打开本地项目)。新任务可选已配置的 [Codex、Claude Code、OpenCode 或 Antigravity](docs/zh/wework/tasks.md#task-execution-tool)。

### 和团队协作

连接团队的 Wegent 服务，在 **协作 → 新建事项** 邀请同事或指派智能体。[独立事项](docs/zh/wework/projects.md#independent-issues)无需先建项目。选择项目后，团队可以在[看板](docs/zh/wework/projects.md#board-views)跟进进度。

跨项目关联和成员成果汇总从 [WeWork 0.7.5-beta.2](https://github.com/wecode-ai/Wegent/releases/tag/wework-v0.7.5-beta.2) 起提供，团队服务也需支持相应功能。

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

[Discord](https://discord.gg/MVzJzyqEUp) · [LINUX DO](https://linux.do) · 钉钉「wework社区交流」群号 `190890002451`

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
                <a href="https://github.com/sdadunderscoresdad">
                    <img src="https://avatars.githubusercontent.com/u/130071748?v=4" width="80;" alt="sdadunderscoresdad"/>
                    <br />
                    <sub><b>+7</b></sub>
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
                <a href="https://github.com/parabala">
                    <img src="https://avatars.githubusercontent.com/u/115564000?v=4" width="80;" alt="parabala"/>
                    <br />
                    <sub><b>Parabala</b></sub>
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
            <td align="center">
                <a href="https://github.com/fingki">
                    <img src="https://avatars.githubusercontent.com/u/11422037?v=4" width="80;" alt="fingki"/>
                    <br />
                    <sub><b>Fingki</b></sub>
                </a>
            </td>
		</tr>
		<tr>
            <td align="center">
                <a href="https://github.com/flyhope">
                    <img src="https://avatars.githubusercontent.com/u/5442948?v=4" width="80;" alt="flyhope"/>
                    <br />
                    <sub><b>李枨煊</b></sub>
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
                <a href="https://github.com/LiDaiyan">
                    <img src="https://avatars.githubusercontent.com/u/36092701?v=4" width="80;" alt="LiDaiyan"/>
                    <br />
                    <sub><b>Li Daiyan</b></sub>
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
                <a href="https://github.com/code-wangdi">
                    <img src="https://avatars.githubusercontent.com/u/11024395?v=4" width="80;" alt="code-wangdi"/>
                    <br />
                    <sub><b>Code-wangdi</b></sub>
                </a>
            </td>
            <td align="center">
                <a href="https://github.com/wuding129">
                    <img src="https://avatars.githubusercontent.com/u/13380031?v=4" width="80;" alt="wuding129"/>
                    <br />
                    <sub><b>Wu</b></sub>
                </a>
            </td>
		</tr>
		<tr>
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
		</tr>
		<tr>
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
            <td align="center">
                <a href="https://github.com/octo-patch">
                    <img src="https://avatars.githubusercontent.com/u/266937838?v=4" width="80;" alt="octo-patch"/>
                    <br />
                    <sub><b>Octopus</b></sub>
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
                <a href="https://github.com/DeadLion">
                    <img src="https://avatars.githubusercontent.com/u/2594907?v=4" width="80;" alt="DeadLion"/>
                    <br />
                    <sub><b>Jasper Zhong</b></sub>
                </a>
            </td>
		</tr>
		<tr>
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
