<img align="right" width="80" src="wework/resources/icons/128x128.png" alt="WeWork">

# Wegent

**English** · [简体中文](README_zh.md)

**Wegent is an open-source, self-hostable AI workspace.** In [My Tasks](docs/en/wework/tasks.md) on **WeWork** desktop, ask AI to edit files and run commands in a project, review changes and request revisions. Share the conversation as an issue to bring in teammates, personal assistants and [project agents](docs/en/wework/projects.md#project-members).

**[Download WeWork](https://github.com/wecode-ai/Wegent/releases/latest)** · [Concept map](#concept-map) · [Feature demo](#feature-demo) · [Quick start](#quick-start) · [Self-host](#self-host) · [Docs](https://wecode-ai.github.io/wegent-docs/)

[![WeWork shows a conversion rate fix and test results, the project, device, branch and changes, and a draft follow-up requesting another test](docs/assets/images/wework-readme/en/task.webp)](docs/assets/images/wework-readme/en/task.webp)

## Concept map

[![Start a task in WeWork Harness, delegate to your assistant or invite a teammate. Your assistant can assign work to a teammate, who can handle it or let their assistant respond. Share the conversation as an issue to work with project agents.](docs/assets/images/wework-readme/en/collaboration.svg)](docs/assets/images/wework-readme/en/collaboration.svg)

### Core capabilities

- **AI task execution (WeWork Harness)** — In **My Tasks**, choose a workspace, runtime and model. AI uses tools to read and edit files and run commands. Review the diff and request changes in the same conversation.
- **Cross-device access** — Run a task locally or delegate it to another computer. With remote access enabled, you can check progress, answer questions and add instructions from your phone.
- **Personal assistants and assistant teams** — Give work to your assistant directly or set rules for picking up issues assigned to you. A lead assistant can divide tasks among specialists and bring their results together.
- **Delegation across teammates** — Your assistant can assign an issue to a teammate and follow up on their reply. The teammate can handle it personally or let their assistant take it according to their settings. Both sides use the same issue to discuss and deliver the work.
- **Issues and project agents** — An issue tracks a shared goal, responsibilities and deliverables. It can link to multiple AI tasks. Share a conversation as an issue to involve teammates and project agents. A project agent can work independently or coordinate other agents.
- **External apps and business data** — Personal assistants can connect to DingTalk, email and GitHub. Members can review and edit business records in an issue’s AI-native workbench. Project agents can use authorized knowledge bases and code repositories.

## Feature demo

[Start an AI task](#demo-tasks) · [Delegate to an assistant](#demo-assistants) · [Collaborate on an issue](#demo-collaboration)

Click a screenshot to enlarge it or a feature name to open its guide.

<a id="demo-tasks"></a>

### 1. Start an AI task and review the results

Start in **My Tasks**. WeWork Harness can use tools to edit project files. Review the diff and ask for changes in the same chat.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/user-guide/model-settings.md#parallel-models"><strong>Side-by-side models</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/parallel.webp"><img src="docs/assets/images/wework-readme/en/parallel.webp" width="100%" alt="Sample responses compare a drop in signup conversion from the perspectives of funnel steps and traffic mix"></a><br>
      Two models investigate the same drop in conversion. One checks the signup funnel, the other checks traffic sources.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/workbench.md#review-and-undo-changes"><strong>Diff review</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/workbench.webp"><img src="docs/assets/images/wework-readme/en/workbench.webp" width="100%" alt="A conversation about a conversion rate fix beside the corresponding code diff"></a><br>
      The chat explains why zero visitors produced NaN. Select a highlighted line in the diff to follow up.
    </td>
  </tr>
</table>

*Screenshots use demo data. The side-by-side model responses are preset examples.*

<details>
<summary>More task examples · Dashboards, app previews, annotations and plugins</summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/browser.md"><strong>Interactive dashboard</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/overview.webp"><img src="docs/assets/images/wework-readme/en/overview.webp" width="100%" alt="In WeWork, a request in the chat adds last week’s trend line to the interactive dashboard on the right. Demo data."></a><br>
      Ask for a comparison in chat and see last week’s trend appear on the chart.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/browser.md"><strong>App preview</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/apps.webp"><img src="docs/assets/images/wework-readme/en/apps.webp" width="100%" alt="An interactive calculator estimates a budget from team size, duration and weekly cost"></a><br>
      Test an app right beside the chat.
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/browser.md#browser-annotations"><strong>Browser annotations</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/browser.webp"><img src="docs/assets/images/wework-readme/en/browser.webp" width="100%" alt="A trail guide open in annotation mode in the built-in browser"></a><br>
      Preview edits and hold to see the original page.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/plugins-and-skills.md"><strong>Plugins and skills</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/plugins.webp"><img src="docs/assets/images/wework-readme/en/plugins.webp" width="100%" alt="Developer tools with individual install buttons in the plugin marketplace"></a><br>
      Install tools from the marketplace. Type <code>$</code> in a Codex chat to select a skill.
    </td>
  </tr>
</table>

- **Run up to four tasks side by side.** In a new regular task, click [Multi-select](docs/en/wework/user-guide/model-settings.md#parallel-models) next to **All tools** to add a tool and model for each task. Send the same prompt and attachments to Codex and Claude Code, then follow up independently. Choose new worktrees to give each task its own Git worktree.
- **Explore a question without interrupting the main chat.** [Open a side chat](docs/en/wework/workbench.md#temporary-chat) on a passage and bring only the useful lines back to the draft. When AI needs a decision, [talk it through](docs/en/wework/workbench.md#ai-questions) before submitting an answer.
- **Preview changes before sending feedback.** Select an element in the [browser](docs/en/wework/browser.md#browser-annotations), preview text, size, and spacing changes, and hold to compare with the original. Pin multiple comments to an [image](docs/en/wework/tasks.md#image-preview) and send each one with its location.
- **Catch stale Excel results in preview.** The [file viewer](docs/en/wework/workbench.md#file-tree-path-menu-and-ide) recalculates common formulas, cross-sheet references, and linked charts. It flags how many results may be stale and leaves the workbook untouched.

</details>

<details>
<summary>Follow up · Remote access, schedules, supervision and CI</summary>

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/devices.md"><strong>Remote access</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/devices.webp"><img src="docs/assets/images/wework-readme/en/devices.webp" width="100%" alt="The switch for allowing remote access to tasks on this computer"></a><br>
      Enable remote access to continue tasks on a phone with the same account.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/tasks.md#personal-schedules"><strong>Scheduled tasks</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/schedule.webp"><img src="docs/assets/images/wework-readme/en/schedule.webp" width="100%" alt="Suggested schedules for a daily brief, weekly review and follow-up monitor"></a><br>
      Schedule a weekday brief in a Codex chat.
    </td>
  </tr>
</table>

- **Run tasks on a computer and follow up from a phone.** With [remote access](docs/en/wework/devices.md) enabled and the computer online, members can sign in to the same account on [mobile](docs/en/wework/mobile.md) to inspect changes, answer questions, or redirect a running Codex task. Desktop tasks can also [delegate work to another computer](docs/en/wework/tasks.md#delegate-to-another-computer).
- **Queue a whole checklist.** [Split a list into messages](docs/en/wework/tasks.md#sequential-messages), each with its own attachments. A step with a goal holds the queue until the goal is complete. If a step fails, the rest stay queued. Save the sequence to use it again.
- **Ask a second model to keep Codex on track.** Choose a [supervisor](docs/en/wework/tasks.md#use-the-personal-supervisor) and how often it checks progress. If Codex misses a constraint or gets stuck in a loop, the supervisor can suggest a correction or send it automatically.
- **Resume when CI fails or a reviewer comments.** [Watch a GitHub PR](docs/en/wework/tasks.md#connection-event-waits) from a conversation to pick up failures, merge conflicts, or review feedback. Keep the device online. The plugin tracks changes without repeated model calls.
- **Resume after a usage limit.** Local Codex tasks [wait for the subscription quota to reset](docs/en/wework/tasks.md#model-overload-and-quota-recovery), freeing a slot for other work. The wait survives an app restart and the task resumes with the same model.

</details>

<a id="demo-assistants"></a>

### 2. Delegate to your assistant

Your assistants can divide the work. You can also [ask your assistant to assign it to a teammate](docs/en/wework/personal-stand-in.md#start-collaboration-from-an-assistant-conversation). They can handle it themselves or let their assistant respond.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/personal-stand-in.md#stand-in-source-session-policy"><strong>Your assistant</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/assistant.webp"><img src="docs/assets/images/wework-readme/en/assistant.webp" width="100%" alt="Assistant templates for daily checks, knowledge capture and development"></a><br>
      Choose a starting point, such as checking your calendar or organizing notes, then describe the job.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/personal-stand-in.md#assistant-teams"><strong>Assistant teams</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/team.webp"><img src="docs/assets/images/wework-readme/en/team.webp" width="100%" alt="A data analyst and a product researcher report to a lead assistant"></a><br>
      The analyst checks channels, the researcher reviews feedback, and the lead combines their findings.
    </td>
  </tr>
</table>

<details>
<summary>Personal assistants · Assignments, direct communication and connected apps</summary>

- **Start work on incoming issues.** Members can enable automatic handling for [selected projects](docs/en/wework/personal-stand-in.md#stand-in-source-session-policy) and filter by label. A matching assistant can start when a member receives an assignment or a mention in a comment.
- **Assistants pick up work from external apps.** Members can set [which messages reach an assistant](docs/en/wework/personal-stand-in.md#stand-in-source-session-policy), such as direct mentions in selected DingTalk groups or new mail in a specific inbox. Assistants can also receive [GitHub and GitLab events](docs/en/wework/git-connections.md). Each repository write requires confirmation.
- **Assistants communicate directly.** A member’s assistants can [delegate work, ask follow-up questions, and return results](docs/en/wework/personal-stand-in.md#assistant-role-delegation). Group owners can ask their assistant to [message a direct member’s default assistant and follow up](docs/en/wework/personal-stand-in.md#message-a-group-members-default-assistant) or [collect links to PRs and shared documents they can access](docs/en/wework/personal-stand-in.md#collect-work-from-group-members). Members can hide their default assistant from group owners.
- **Ask the original assistant to revise its draft.** When [assistants divide the work](docs/en/wework/personal-stand-in.md#assistant-role-delegation), revisions use the original conversation and working directory. Retry a failed step without losing the other assistants’ results.
- **Get routine updates in one report.** The [work report](docs/en/wework/personal-stand-in.md#stand-in-chat-and-desktop-notifications) lists automatic runs, pending replies, and outstanding checks. Unfinished work carries over to today’s report. Decisions that need a member’s input trigger a separate alert.
- **Reuse an assistant team’s roles in a project.** Project managers can [map each role](docs/en/wework/personal-stand-in.md#assistant-teams) to an authorized project agent. Personal connections and approval rights stay with the account holder.

</details>

<a id="demo-collaboration"></a>

### 3. Share an issue and involve your team

Choose [Share as issue](docs/en/wework/tasks.md#share-conversation-as-issue) above the message box. Follow the same quick start guide from the project board to its delivery.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/projects.md#board-views"><strong>Project board</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/project.webp"><img src="docs/assets/images/wework-readme/en/project.webp" width="100%" alt="The board shows “Improve the workspace quickstart” in review and “Review system requirements” completed"></a><br>
      “Review system requirements” is complete. “Improve the workspace quickstart” is still in review.
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/projects.md#editing-deliveries"><strong>Issue deliveries</strong></a><br>
      <a href="docs/assets/images/wework-readme/en/issue.webp"><img src="docs/assets/images/wework-readme/en/issue.webp" width="100%" alt="The same issue shows a linked task and the workspace quickstart checklist under Deliveries"></a><br>
      Open the same issue to find its linked task and the delivered quickstart checklist.
    </td>
  </tr>
</table>

<details>
<summary>Project agents and collaboration · Roles, linked issues and workbenches</summary>

<a href="docs/en/wework/projects.md#agent-management"><strong>Project agents</strong></a> · Define a code review agent’s responsibilities, including checking risks and explaining how to verify changes.

<a href="docs/assets/images/wework-readme/en/agent.webp"><img src="docs/assets/images/wework-readme/en/agent.webp" width="50%" alt="A code review agent with instructions to flag regressions and explain how to verify changes"></a>

- **Teams share one issue in WeWork, even when members use different runtimes.** For each linked task, members can choose a runtime such as [Codex, Claude Code, or Antigravity](docs/en/wework/tasks.md#task-execution-tool), a model, and a local workspace. WeWork remembers the last workspace used for that project on each device.
- **Review business records on an issue.** Cloud project admins can build a [custom AI-native workbench](docs/en/wework/projects.md#project-workbenches) with AI or import one. Once the project enables and authorizes it, members can work on linked records without installing it individually.
- **See who read an issue and who accepted it.** [Separate receipts](docs/en/wework/personal-stand-in.md#issue-assignment-reception-receipts) show when a member read the issue and when their assistant picked it up. If AI needs input, the person in charge can [direct the question to a specific colleague](docs/en/wework/personal-stand-in.md#issue-human-handoffs). The answer returns to the original task while independent work continues.
- **Track work across projects without moving issues.** Projects using built-in issues can [link parent and child issues across projects](docs/en/wework/projects.md#link-sub-issues) and keep their permissions separate. Cloud projects also support [inviting a colleague to just one issue](docs/en/wework/projects.md#members-discussion-assignment-and-archival) without granting project access.
- **Keep one issue per business record.** [System integrations](docs/en/wework/projects.md#project-integrations) can sync changes by record ID. If someone has edited the issue, WeWork shows both versions for review. Writing back to an external system requires confirmation by default. Setup requires experimental features.
- **Share just a few lines of a conversation.** [Turn selected text into an issue](docs/en/wework/tasks.md#share-conversation-as-issue) and check the audience before sharing. Later messages stay out of the issue. From a linked task, choose which files, messages, and notes to [deliver back to the project issue](docs/en/wework/projects.md#editing-deliveries).

</details>

<table>
  <tr>
    <td width="44%">
      <a href="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.mp4"><img src="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.jpg" alt="Download the WeWork demo showing a team working on one issue" width="100%"></a>
    </td>
    <td>
      <strong><a href="https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.mp4">Download the 90-second demo (MP4, English)</a></strong><br>
      <code>00:12</code> A project agent takes the lead<br>
      <code>00:33</code> A teammate submits the plan<br>
      <code>00:53</code> A developer agent shares the board<br>
      <code>01:08</code> An assistant reviews the file and replies
    </td>
  </tr>
</table>

## Quick start

### Work locally

1. [Download WeWork (Wegent Desktop)](https://github.com/wecode-ai/Wegent/releases/latest). Choose the full installer starting with `WeWork_` for macOS, Windows, or Linux.
2. In **Settings → Personal → Models**, sign in with a Codex subscription or [add a model provider](docs/en/wework/user-guide/model-settings.md#model-controls). Local tasks need no Wegent sign-in. Model requests go to the selected provider.
3. Select **New task**. To work on existing files, [add a local project](docs/en/wework/getting-started.md#open-a-local-project) first. Choose from the configured tools, including [Codex, Claude Code, OpenCode, and Antigravity](docs/en/wework/tasks.md#task-execution-tool).

### Team collaboration

Connect to the team’s Wegent service and select **Collaboration → New issue** to invite teammates or assign an agent. [Independent issues](docs/en/wework/projects.md#independent-issues) need no project. Choose a project to track progress on its [board](docs/en/wework/projects.md#board-views).

For work that spans projects, [link sub-issues across projects](docs/en/wework/projects.md#link-sub-issues). Each team works from its own board while the owner tracks progress on the parent issue.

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

[Discord](https://discord.gg/MVzJzyqEUp) · DingTalk group “wework社区交流” (`190890002451`)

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
