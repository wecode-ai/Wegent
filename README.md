<img align="right" width="80" src="wework/resources/icons/128x128.png" alt="WeWork">

# Wegent

**English** · [简体中文](README_zh.md)

**Wegent is an open-source AI workspace you can host yourself.** In **WeWork**, the desktop app, your assistant can pick up work assigned to you. A project agent can lead a team of people and other agents. Working solo? Ask a second model to check Codex’s progress and correct it as it runs.

**[Download WeWork](https://github.com/wecode-ai/Wegent/releases/latest)** · [Who works with whom](#how-people-and-ai-work-together) · [Quick start](#quick-start) · [Self-host](#self-host) · [90-second demo](https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.mp4) · [Docs](https://wecode-ai.github.io/wegent-docs/)

![A WeWork conversation alongside a live preview of a traffic dashboard with demo data](docs/assets/images/wework-readme/en/overview.webp)

## How people and AI work together

**Everyone can have their own assistant, and an [agent can lead a project](docs/en/wework/projects.md#project-members).** Your assistant can ask a teammate for help and follow up on their reply. They decide whether to handle the work themselves or let their assistant take it on. A project agent can divide work by role and bring the results together.

```mermaid
flowchart TB
    accTitle: How WeWork connects a director and two teams
    accDescr: The director sets goals and requests updates. Teams hand work to each other through WeWork. Each person controls their own assistant. A project agent divides the work and brings results together.
    lead(["Director"]) --- me(["Your team"])
    lead <-->|Goals & updates| hub["WeWork"]
    lead --- peer(["Partner team"])

    me <-->|You decide| mine["Your assistant"]
    hub <-->|Request & track| mine
    hub <-->|Accept & deliver| theirs["Their assistant"]
    peer <-->|They decide| theirs
    hub <-->|Coordinate| agent["Project agent"]
    mine -.- tools["DingTalk · Docs · GitHub"]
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

- **Track work across teams without moving issues.** [Link an existing issue from another project](docs/en/wework/projects.md#link-sub-issues) to a parent issue. Each team keeps its own board and access rules.
- **Get a progress report with links to the work.** Group owners can ask their assistant to [collect links to PRs and shared knowledge base documents](docs/en/wework/personal-stand-in.md#collect-work-from-group-members) from direct members’ default assistants. Owners only see work they can already access. Members can opt out, and private conversations stay private.
- **Share just a few lines of a conversation.** [Turn selected text into an issue](docs/en/wework/tasks.md#share-conversation-as-issue) and check the audience before sharing. Later messages stay out of the issue. From a linked task, choose which files, messages, and notes to [deliver back to the project issue](docs/en/wework/projects.md#editing-deliveries).
- **See who picked up the work.** [Separate receipts](docs/en/wework/personal-stand-in.md#issue-assignment-reception-receipts) show when your teammate read the issue and when their assistant accepted it. Reply directly to the assistant’s comment to continue the same conversation.
- **Reuse your assistant team’s roles in a project.** Project managers can [map each role](docs/en/wework/personal-stand-in.md#assistant-teams) to an authorized project agent. Your personal connections and approval rights stay with you.

## What your assistant can take off your plate

- **Start work on incoming issues.** Enable automatic handling for [selected projects](docs/en/wework/personal-stand-in.md#stand-in-source-session-policy) and filter by label. A matching assistant can get started when someone assigns you an issue or mentions you in a comment.
- **Ask the original assistant to revise its draft.** When [assistants divide the work](docs/en/wework/personal-stand-in.md#assistant-role-delegation), revisions use the original conversation and working directory. Retry a failed step without losing the other assistants’ results.
- **Get routine updates in one report.** The [work report](docs/en/wework/personal-stand-in.md#stand-in-chat-and-desktop-notifications) lists automatic runs, pending replies, and outstanding checks. Unfinished work carries over to today’s report. Decisions that need you get a separate alert.

<details>
<summary>See assistant roles and collaboration views</summary>

![A lead assistant coordinates a data analyst and a product researcher with distinct responsibilities](docs/assets/images/wework-readme/en/team.webp)

[Personal assistants](docs/assets/images/wework-readme/en/assistant.webp) · [Schedules](docs/assets/images/wework-readme/en/schedule.webp) · [Project board](docs/assets/images/wework-readme/en/project.webp) · [Issue deliveries](docs/assets/images/wework-readme/en/issue.webp) · [Agent settings](docs/assets/images/wework-readme/en/agent.webp)

</details>

## Keep long tasks moving

- **Queue a whole checklist.** [Split a list into messages](docs/en/wework/tasks.md#sequential-messages), each with its own attachments. A step with a goal holds the queue until the goal is complete. If a step fails, the rest stay queued. Save the sequence to use it again.
- **Ask a second model to keep Codex on track.** Choose a [supervisor](docs/en/wework/tasks.md#use-the-personal-supervisor) and how often it checks progress. If Codex misses a constraint or gets stuck in a loop, the supervisor can suggest a correction or send it automatically.
- **Resume when CI fails or a reviewer comments.** [Watch a GitHub PR](docs/en/wework/tasks.md#connection-event-waits) from a conversation to pick up failures, merge conflicts, or review feedback. Keep the device online. The plugin tracks changes without repeated model calls.
- **Pick up where you left off after a usage limit.** Local Codex tasks [wait for your subscription quota to reset](docs/en/wework/tasks.md#model-overload-and-quota-recovery), freeing a slot for other work. The wait survives an app restart and the task resumes with the same model.
- **Leave the computer running and steer from your phone.** Enable [remote access](docs/en/wework/devices.md) and keep WeWork online. Sign in with the same account on [mobile](docs/en/wework/mobile.md) to inspect file changes, answer questions, or redirect a running Codex task.

## Compare, edit, and review in one workspace

- **Try up to four models side by side.** Start a regular Codex task with [multiple compatible models](docs/en/wework/user-guide/model-settings.md#parallel-models). Each gets the same prompt and attachments, with independent follow-ups. Choose new worktrees to give each model its own Git worktree.
- **Take a detour without interrupting the main chat.** [Open a side chat](docs/en/wework/workbench.md#temporary-chat) on a passage and bring only the useful lines back to your draft. When AI needs a decision, [talk it through](docs/en/wework/workbench.md#ai-questions) before submitting your answer.
- **Point to exactly what you want changed.** Select an element in the [browser](docs/en/wework/browser.md#browser-annotations), preview text, size, and spacing changes, and hold to compare with the original. Pin multiple comments to an [image](docs/en/wework/tasks.md#image-preview) and send each one with its location.
- **Catch stale Excel results in preview.** The [file viewer](docs/en/wework/workbench.md#file-tree-path-menu-and-ide) recalculates common formulas, cross-sheet references, and linked charts. It flags how many results may be stale and leaves the workbook untouched.

<details>
<summary>See split view and the desktop tools</summary>

![Two model conversations side by side, each with its own follow-ups](docs/assets/images/wework-readme/en/parallel.webp)

[Code review](docs/assets/images/wework-readme/en/workbench.webp) · [Browser annotations](docs/assets/images/wework-readme/en/browser.webp) · [App preview](docs/assets/images/wework-readme/en/apps.webp) · [Plugins](docs/assets/images/wework-readme/en/plugins.webp) · [Remote access](docs/assets/images/wework-readme/en/devices.webp)

</details>

*Screenshots use demo data. The split view shows sample responses.*

## Quick start

### Work locally

1. [Download WeWork (Wegent Desktop)](https://github.com/wecode-ai/Wegent/releases/latest). Choose the full installer starting with `WeWork_` for macOS, Windows, or Linux.
2. In **Settings → Personal → Models**, sign in with your Codex subscription or [add a model provider](docs/en/wework/user-guide/model-settings.md#model-controls). Local tasks need no Wegent sign-in. Model requests go to your chosen provider.
3. Select **New task**. To work on existing files, [add a local project](docs/en/wework/getting-started.md#open-a-local-project) first. Choose from the tools you have configured, including [Codex, Claude Code, OpenCode, and Antigravity](docs/en/wework/tasks.md#task-execution-tool).

### Work with your team

Connect to your team’s Wegent service and select **Collaboration → New issue** to invite teammates or assign an agent. [Independent issues](docs/en/wework/projects.md#independent-issues) need no project. Choose a project to track progress on its [board](docs/en/wework/projects.md#board-views).

Cross-project issue links and group work summaries are available starting with [WeWork 0.7.5-beta.2](https://github.com/wecode-ai/Wegent/releases/tag/wework-v0.7.5-beta.2). Both require a compatible team server.

[Set up an assistant](docs/en/wework/personal-stand-in.md#assistant-first-use) · [Schedule tasks](docs/en/wework/tasks.md#personal-schedules) · [Install plugins and skills](docs/en/wework/plugins-and-skills.md) · [Connect external agents](docs/en/wework/external-agent-protocol.md)

### Self-host

Host the Wegent web app and backend to manage team permissions, models, [knowledge bases](docs/en/wegent/user-guide/knowledge/knowledge-base-guide.md), and execution devices.

To try standalone mode on a trusted network, start Docker on macOS or Linux and make sure port `3000` is available. Run the [installer](install.sh) from the repository root to execute tasks inside the container.

```bash
bash install.sh --standalone --executor-mode container
```

Open the address the installer prints (usually <http://localhost:3000>), set the `admin` password, then add and test a model in **Settings → Models**. Restrict network access to the published port.

[Install without cloning](docs/en/wegent/deployment/standalone-mode.md) · [Web quick start](docs/en/wegent/getting-started/quick-start.md) · [Production deployment](docs/en/wegent/getting-started/installation.md) · [Troubleshooting](docs/en/wegent/troubleshooting.md)

## Development

For desktop development, use Node.js 24, the [pnpm version listed in the workspace manifest](package.json), and the Rust toolchain. Run `pnpm install` at the repository root. On macOS, run `pnpm --filter wework dev:mac`. See the [Windows guide](docs/en/wework/developer-guide/wework-windows.md) for additional dependencies and startup commands.

- **Clients** · [Desktop and builds](wework/README.md) · [Mobile](wework-mobile/) · [Web](frontend/) · [Shared collaboration components](packages/collaboration/)
- **Services** · [Primary API and hybrid gateway](backend-rs/) · [Knowledge base API](backend/) · [Executor](executor/) · [Executor manager](executor_manager/)
- **Extensions** · [Developer guide](docs/en/wegent/developer-guide/README.md) · [DSH app host](wework/dsh/app-wework/README.en.md) · [Cloud collaboration architecture](docs/en/wegent/developer-guide/cloud-project-collaboration.md)

## Contributing

[![CI](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml/badge.svg)](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml)

[Contributing guide](CONTRIBUTING.md) · [Report an issue](https://github.com/wecode-ai/Wegent/issues) · [Security policy](SECURITY.md) · [Apache 2.0 license](LICENSE)

[Discord](https://discord.gg/MVzJzyqEUp) · [LINUX DO](https://linux.do) · DingTalk group “wework社区交流” (`190890002451`)

## Contributors

Thanks to everyone who helps Wegent grow.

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
