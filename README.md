# Wegent

**An open-source AI workspace for individuals and teams.**

English | [简体中文](README_zh.md)

[![CI](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml/badge.svg)](https://github.com/wecode-ai/Wegent/actions/workflows/test.yml)
[![License](https://img.shields.io/github/license/wecode-ai/Wegent)](LICENSE)
[![GitHub Issues](https://img.shields.io/github/issues/wecode-ai/Wegent)](https://github.com/wecode-ai/Wegent/issues)
<a href="https://linux.do">
<img alt="LINUX DO"
            src="https://img.shields.io/badge/LINUX-DO-FFB003.svg?logo=data:image/svg%2bxml;base64,DQo8c3ZnIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgd2lkdGg9IjEwMCIgaGVpZ2h0PSIxMDAiPjxwYXRoIGQ9Ik00Ni44Mi0uMDU1aDYuMjVxMjMuOTY5IDIuMDYyIDM4IDIxLjQyNmM1LjI1OCA3LjY3NiA4LjIxNSAxNi4xNTYgOC44NzUgMjUuNDV2Ni4yNXEtMi4wNjQgMjMuOTY4LTIxLjQzIDM4LTExLjUxMiA3Ljg4NS0yNS40NDUgOC44NzRoLTYuMjVxLTIzLjk3LTIuMDY0LTM4LjAwNC0yMS40M1EuOTcxIDY3LjA1Ni0uMDU0IDUzLjE4di02LjQ3M0MxLjM2MiAzMC43ODEgOC41MDMgMTguMTQ4IDIxLjM3IDguODE3IDI5LjA0NyAzLjU2MiAzNy41MjcuNjA0IDQ2LjgyMS0uMDU2IiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZWNlY2VjO2ZpbGwtb3BhY2l0eToxIi8+PHBhdGggZD0iTTQ3LjI2NiAyLjk1N3EyMi41My0uNjUgMzcuNzc3IDE1LjczOGE0OS43IDQ5LjcgMCAwIDEgNi44NjcgMTAuMTU3cS00MS45NjQuMjIyLTgzLjkzIDAgOS43NS0xOC42MTYgMzAuMDI0LTI0LjM4N2E2MSA2MSAwIDAgMSA5LjI2Mi0xLjUwOCIgc3R5bGU9InN0cm9rZTpub25lO2ZpbGwtcnVsZTpldmVub2RkO2ZpbGw6IzE5MTkxOTtmaWxsLW9wYWNpdHk6MSIvPjxwYXRoIGQ9Ik03Ljk4IDcwLjkyNmMyNy45NzctLjAzNSA1NS45NTQgMCA4My45My4xMTNRODMuNDI2IDg3LjQ3MyA2Ni4xMyA5NC4wODZxLTE4LjgxIDYuNTQ0LTM2LjgzMi0xLjg5OC0xNC4yMDMtNy4wOS0yMS4zMTctMjEuMjYyIiBzdHlsZT0ic3Ryb2tlOm5vbmU7ZmlsbC1ydWxlOmV2ZW5vZGQ7ZmlsbDojZjlhZjAwO2ZpbGwtb3BhY2l0eToxIi8+PC9zdmc+" /></a>

Use AI to write code, work with documents, and browse the web. Create personal assistants or work on projects with teammates and AI agents.

Run locally, choose from multiple models, work across devices, or host Wegent yourself.

[Download the latest Wegent Desktop](https://github.com/wecode-ai/Wegent/releases/latest) · [Quick start](#quick-start) · [Documentation](https://wecode-ai.github.io/wegent-docs/) · [Contributing](CONTRIBUTING.md)

![A conversation and traffic dashboard side by side in Wegent](docs/assets/images/wework-readme/en/overview.webp)

## Features

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/workbench.md"><strong>AI workbench</strong></a>
      <p>Ask AI to edit files and run tests, then review the diff line by line.</p>
      <a href="docs/assets/images/wework-readme/en/workbench.webp"><img src="docs/assets/images/wework-readme/en/workbench.webp" width="100%" alt="A conversation alongside a code diff"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/user-guide/model-settings.md#parallel-models"><strong>Parallel tasks</strong></a>
      <p>Ask multiple models the same question, compare answers side by side, and follow up with each.</p>
      <a href="docs/assets/images/wework-readme/en/parallel.webp"><img src="docs/assets/images/wework-readme/en/parallel.webp" width="100%" alt="Example responses comparing signup funnel and traffic mix explanations for a drop in conversion"></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/browser.md"><strong>Built-in browser</strong></a>
      <p>Let AI navigate websites. Select an element to show exactly what to change.</p>
      <a href="docs/assets/images/wework-readme/en/browser.webp"><img src="docs/assets/images/wework-readme/en/browser.webp" width="100%" alt="A trail guide in browser annotation mode"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/interface-navigation.md"><strong>App development</strong></a>
      <p>Build a site or tool in chat, preview changes as you go, and publish it.</p>
      <a href="docs/assets/images/wework-readme/en/apps.webp"><img src="docs/assets/images/wework-readme/en/apps.webp" width="100%" alt="Preview of a project cost calculator"></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/personal-stand-in.md"><strong>Personal assistants</strong></a>
      <p>Let your assistant remember your preferences and check your inbox and calendar for follow-ups.</p>
      <a href="docs/assets/images/wework-readme/en/assistant.webp"><img src="docs/assets/images/wework-readme/en/assistant.webp" width="100%" alt="Templates for daily checks, knowledge capture, and development"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/personal-stand-in.md#assistant-teams"><strong>Assistant teams</strong></a>
      <p>Give each assistant a role and have the lead combine their findings.</p>
      <a href="docs/assets/images/wework-readme/en/team.webp"><img src="docs/assets/images/wework-readme/en/team.webp" width="100%" alt="Responsibilities of the analyst, researcher, and lead assistant"></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/tasks.md"><strong>Scheduled tasks</strong></a>
      <p>Schedule a morning brief, a weekly review, or a check for messages that need a reply.</p>
      <a href="docs/assets/images/wework-readme/en/schedule.webp"><img src="docs/assets/images/wework-readme/en/schedule.webp" width="100%" alt="Daily brief, weekly review, and follow-up schedules"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/plugins-and-skills.md"><strong>Plugins and skills</strong></a>
      <p>Connect your tools, install skills, or turn your own workflow into a reusable skill.</p>
      <a href="docs/assets/images/wework-readme/en/plugins.webp"><img src="docs/assets/images/wework-readme/en/plugins.webp" width="100%" alt="Developer tools in the plugin marketplace"></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/projects.md#independent-issues"><strong>Issues and deliveries</strong></a>
      <p>Share part of a chat or create an issue to discuss with teammates. Link a project to deliver files and messages.</p>
      <a href="docs/assets/images/wework-readme/en/issue.webp"><img src="docs/assets/images/wework-readme/en/issue.webp" width="100%" alt="A project issue with linked tasks and a delivery"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/projects.md#agent-capabilities"><strong>Standalone agents</strong></a>
      <p>Give an agent tools and a role. Chat with it directly or assign it an issue.</p>
      <a href="docs/assets/images/wework-readme/en/agent.webp"><img src="docs/assets/images/wework-readme/en/agent.webp" width="100%" alt="Setting up a code review agent"></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/en/wework/projects.md"><strong>Shared projects</strong></a>
      <p>Work with teammates and AI. Track progress on a board, calendar, or Gantt chart.</p>
      <a href="docs/assets/images/wework-readme/en/project.webp"><img src="docs/assets/images/wework-readme/en/project.webp" width="100%" alt="Project board with issues in review and completed"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/en/wework/devices.md"><strong>Work across devices</strong></a>
      <p>Continue cloud tasks on your phone. To resume work on your computer, enable remote access and keep it online.</p>
      <a href="docs/assets/images/wework-readme/en/devices.webp"><img src="docs/assets/images/wework-readme/en/devices.webp" width="100%" alt="The Allow remote access to tasks on this computer switch in Cloud connection settings"></a>
    </td>
  </tr>
</table>

*Screenshots use demo data. The split view shows sample responses.*

## From personal work to team projects

- **Hand off work.** Share selected messages as an issue and assign it to a teammate. Projects are optional.
- **Delegate to your assistant.** For issues assigned to you, authorize your assistant to start work and ask you for decisions.
- **Assign work to agents.** Give an issue directly to an agent or bring your [assistant team](docs/en/wework/personal-stand-in.md#assistant-teams) into a project as a group.
- **Manage your organization.** Administer members, permissions, models, knowledge bases, and execution devices in one place.

## One Issue, the whole team

[![Watch the 90-second collaboration demo (English)](https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.jpg)](https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.mp4)

[Watch the full demo (90 seconds, English)](https://github.com/wecode-ai/Wegent/releases/download/readme-assets/wegent-ai-collaboration-en-20261109.mp4)

## Quick start

### Personal use: complete a task in a local project

1. [Download the latest Wegent Desktop installer](https://github.com/wecode-ai/Wegent/releases/latest) and install it.
2. Open the app, follow model setup, and add or select a local project. Local work does not require Wegent Backend login.
3. Create a task describing what to analyze, change, or verify.
4. Inspect agent activity, command output, test results, and file diffs to review the outcome.

### Team collaboration: start with an Issue

Connect to your team’s Wegent service. Choose **New issue** in Collaboration or **Share as issue** in a conversation.

- **Independent issue.** Leave the project unset, invite teammates, and choose an assignee. If you start a personal AI task from the issue, share your findings in a comment.
- **Project issue.** Choose a project now or link one later. Open a linked task, then use **Deliver** in the workbench summary to send files, messages, and notes back to the issue.

[Independent issues](docs/en/wework/projects.md#independent-issues) · [Project deliveries](docs/en/wework/projects.md#editing-deliveries) · [Personal assistants](docs/en/wework/personal-stand-in.md)

### Self-host Wegent Web and Backend

To start the self-hosted web application and Backend in standalone mode with Docker:

```bash
curl -fsSL https://raw.githubusercontent.com/wecode-ai/Wegent/main/install.sh | bash -s -- --standalone
```

Open http://localhost:3000 and follow the setup flow to create the administrator password and configure a model. See the [Installation Guide](docs/en/wegent/getting-started/installation.md) and [Standalone Mode](docs/en/wegent/deployment/standalone-mode.md) for other deployment options.

## Products

### Wework / Wegent Desktop

Wework is the Wegent desktop workbench, connecting project collaboration to execution. It retains the full local coding workflow: organize conversations by project and task, work directly with files, run commands and tests, and review changes and diffs in one workbench. Connect to Backend to use shared project spaces, cloud models, and remote execution devices.

### Wegent Web and Backend

Wegent Web provides browser-based project collaboration, remote agents, knowledge, automation, and administration. Agents use configured models, knowledge, Skills, and tools. Backend provides shared project resources, access permissions, APIs, scheduling, and execution-device management. Teams can self-host Web and Backend to manage their services and data.

## Development

Requires Node.js 22.15+ (22.x) or 23.8+ (Node.js 24 recommended), and pnpm:

```bash
pnpm install
pnpm --filter wework dev
```

To run the macOS desktop app:

```bash
pnpm --filter wework dev:mac
```

See [wework/README.md](wework/README.md) for desktop development, build, and release instructions. `wework/` is the current desktop application source directory.

In the desktop architecture, Electron provides system capabilities and process management, DeepSeek Harness (DSH) hosts the product UI and plugins, and Executor manages tasks and sessions while driving Codex execution. See the [DSH application host](wework/dsh/app-wework/README.en.md) for plugin extension points and [Cloud project collaboration architecture](docs/en/wegent/developer-guide/cloud-project-collaboration.md) for shared-resource and execution boundaries.

## Repository map

### Products and services

| Directory                  | Responsibility                                                  |
| -------------------------- | --------------------------------------------------------------- |
| `wework/`                  | Wegent Desktop (Electron, Vite, React)                          |
| `wework-mobile/`           | Independent Expo application for iOS and Android                |
| `frontend/`                | Wegent Web (Next.js, React)                                     |
| `backend/`                 | Default public API, business logic, and data models             |
| `backend-rs/`              | Rust hybrid gateway and APIs that have completed migration      |
| `executor/`                | Rust task executor, local-device runtime, and Codex integration |
| `executor_manager/`        | Server-side executor scheduling, sandboxes, and orchestration   |
| `chat_shell/`              | Lightweight chat and agent runtime                              |
| `knowledge_runtime/`       | Knowledge indexing and retrieval API                            |
| `knowledge_doc_converter/` | Document parsing and asynchronous conversion service            |

### Shared code and developer tools

| Directory           | Responsibility                                                             |
| ------------------- | -------------------------------------------------------------------------- |
| `knowledge_engine/` | Reusable Python kernel for parsing, indexing, vector stores, and retrieval |
| `shared/`           | Python models, protocols, utilities, and telemetry shared by services      |
| `packages/`         | TypeScript chat and collaboration modules shared by Web and Desktop        |
| `sdk/`              | Plugin authentication, build, creation, and DingTalk workspace SDKs        |
| `wegent-cli/`       | Python CLI for managing Wegent CRD resources                               |

### Infrastructure, tests, and documentation

| Directory   | Responsibility                                                                        |
| ----------- | ------------------------------------------------------------------------------------- |
| `docker/`   | Service images, standalone resources, and the `docker/telemetry/` observability stack |
| `scripts/`  | Installation, release, acceptance, repository-policy, and development automation      |
| `tests/`    | Cross-service Playwright integration tests and installation tests                     |
| `docs/`     | English and Chinese user docs, developer docs, architecture, and historical designs   |
| `patches/`  | Third-party dependency patches used by pnpm `patchedDependencies`                     |
| `LICENSES/` | Third-party license texts required for repository distribution                        |
| `.github/`  | CI, release workflows, composite actions, and repository automation                   |

### Root entry points

| File                                   | Responsibility                                    |
| -------------------------------------- | ------------------------------------------------- |
| `start.sh`, `install.sh`               | Local startup and self-hosted installation        |
| `build_image.sh`, `build_image_mac.sh` | Multi-architecture and host Docker image builds   |
| `docker-compose*.yml`                  | Default, build, and E2E Compose orchestration     |
| `package.json`, `pnpm-workspace.yaml`  | JavaScript/TypeScript workspace definition        |
| `pyproject.toml`, `uv.lock`            | Repository-level Python tooling and lock metadata |
| `AGENTS.md`, `CLAUDE.md`               | Contributor rules and compatibility symlink       |

## Documentation

- [Wegent Desktop documentation](docs/en/wework/README.md)
- [Desktop development and release](wework/README.md)
- [Wegent quick start](docs/en/wegent/getting-started/quick-start.md)
- [Installation and deployment](docs/en/wegent/getting-started/installation.md)
- [Core concepts](docs/en/wegent/concepts/core-concepts.md)
- [Developer guide](docs/en/wegent/developer-guide/README.md)
- [Troubleshooting](docs/en/wegent/troubleshooting.md)

## Contributing

Bug reports, documentation improvements, code contributions, and new ways of using Wegent are all welcome.

- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [GitHub Issues](https://github.com/wecode-ai/Wegent/issues)
- DingTalk Community: “wework社区交流”, group ID `190890002451`
- [Discord Community](https://discord.gg/MVzJzyqEUp)
- [License](LICENSE)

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
