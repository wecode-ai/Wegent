---
sidebar_position: 1
---

# ⚙️ Settings

The Settings module provides configuration functionality for the Wegent system, including management of Agents, Models, Shells, and Skills.

---

## 📋 Documentation in This Module

| Document                                                | Description                                                    |
| ------------------------------------------------------- | -------------------------------------------------------------- |
| [Agent Settings](./agent-settings.md)                   | Configure Agents, Bots, prompts, and collaboration modes       |
| [Configuring Models](./configuring-models.md)           | Configure AI models (Anthropic Claude, OpenAI GPT, etc.)       |
| [Configuring Shells](./configuring-shells.md)           | Configure runtime environments (ClaudeCode, Dify, Chat)        |
| [Managing Skills](./managing-skills.md)                 | Upload, manage, and use Skill capability extension packages    |
| [Keyboard Shortcuts](./keyboard-shortcuts.md)           | Manage local shortcuts for the Wework desktop app              |
| [Desktop App Preferences](./desktop-app-preferences.md) | Configure Wework desktop launch, background, and tray behavior |
| [Browser settings](./browser-settings.md)               | Configure built-in browser links, privacy, and downloads       |
| [Workbench tabs](./workspace-tabs.md)                   | Configure fixed, startup, and temporary regular tabs           |

---

## 🎯 Core Configuration

### Switch identity

A bot account has its own user identity and one owner. Manage it separately from the Bots that define agent behavior in Agent Settings.

1. Sign in to Wegent on the web. Open the account menu in the sidebar and select **Switch identity**.
2. Under **Create a bot account**, enter a username of 2 to 50 characters, such as `build-bot`. You are the default owner. Administrators can search by username prefix and select **Set as owner** next to another active user.
3. Check the owner and select **Create**. Select **Switch** next to the new account. Owners and maintainers can switch to this bot account. Administrators can switch to any active user or bot account.
4. The identity changes in every tab for this site in the same browser. Check the name at the top before acting. Select **Return to my account** when finished.

Bot accounts do not require a password. A temporary session lasts up to one hour and expires when the original session expires, if sooner. Return to your account before switching again or creating another bot account.

**Manage ownership and maintainers**

Owners and administrators can select **Manage** next to a bot account. Enter the person's exact username, select **Find**, and check the account.

- Select **Add maintainer** to let the person switch to and use this bot. Maintainers cannot transfer ownership or manage other maintainers. Select **Remove** next to a maintainer to revoke access.
- Select **Transfer ownership**, check the bot and the new owner, then select **Confirm transfer**. The former owner loses access. Other maintainers keep their access. A recipient who was a maintainer becomes the sole owner. Administrator permissions are unchanged.

### Agent Settings

Configure the core components of AI Agents:

```
Agent (Team) = Bot(s) + Collaboration Mode
Bot = Shell + Model + Prompt + MCP Tools + Skills
```

**Collaboration Modes**:

- **Solo**: Single bot working independently
- **Pipeline**: Sequential execution, forming a processing pipeline
- **Coordinate**: Leader coordinates parallel execution and aggregates results

The web UI currently offers Solo, Pipeline, and Coordinate for new or edited agents.

### Model Configuration

Supports multiple AI model providers:

| Provider      | Supported Models                             |
| ------------- | -------------------------------------------- |
| **Anthropic** | Claude Haiku 4, Claude Sonnet 4, Claude Opus |
| **OpenAI**    | GPT-4, GPT-4 Turbo, GPT-3.5 Turbo            |

### Shell Configuration

Supports multiple runtime environments:

| Shell          | Description                                                  | Use Case                          |
| -------------- | ------------------------------------------------------------ | --------------------------------- |
| **ClaudeCode** | Claude Code SDK, supports code execution and file operations | Code development, file processing |
| **Dify**       | External Dify API proxy                                      | Dify workflow integration         |
| **Chat**       | Direct LLM API (no Docker)                                   | Lightweight conversations         |

### Skills Management

Skills are Claude Code capability extension packages:

- **Upload Skills**: Package as ZIP file and upload
- **Manage Skills**: View, download, update, delete
- **Use Skills**: Reference Skills in Bots

### OAuth Apps Management

Application developers can create and manage external OAuth clients under **Settings → Developer Credentials → OAuth Apps** so external systems can verify the current Wegent user's identity. The page returns the `client_id` after creation; a confidential client's `client_secret` is shown only once.

Each OAuth App requires an application name, a client type, and one or more exact redirect URIs. The provider centrally manages token lifetimes, TokenIssuer, and SigningKey; developers and administrators do not configure them per application.

Developers can view and maintain only the OAuth Apps they created. Administrators use **Administration → API Keys → OAuth Apps** only for global review, disabling, and deletion.

External access tokens may read only OAuth userinfo, which returns `id`, `user_name`, and `email`; they cannot call Wegent business APIs and do not grant roles, resource permissions, Git credentials, or other internal privileges.

Changing the client type, rotating the secret, disabling the app, or deleting the app invalidates existing refresh tokens. See the [External OAuth 2.0 Integration Guide](../../developer-guide/external-oauth-integration.md) for the complete flow.

### Archived Chat Management

Desktop Wework settings can show archived Project and Conversation chats. Deleting one archived chat or using **Delete all** first opens a confirmation dialog; the app only permanently deletes the selected local runtime conversation records after confirmation. Bulk deletion applies only to the items currently listed as archived and does not affect non-archived chats.

OpenCode coding sessions can also be archived. Archiving stops the current process, preserves the session metadata, and moves the session to **Settings → Archived**. From there, users can unarchive it back into the workbench or permanently delete its record. Archiving does not delete files from the project workspace.

### Desktop App Preferences

Desktop Wework's **General** settings control the interface language, whether the main window is shown after launch, and whether the app keeps running after the main window is closed. When background running is enabled, closing the main window releases the main WebView resources without stopping running tasks. Users can click the system tray icon to reopen the main window.

Desktop Wework's **Integrations → Appshots** settings show macOS Appshots status and sound preference. The default `⌘⇧2` shortcut captures the frontmost application window and adds the PNG snapshot to the current Wework composer.

### Wework Context Settings

In desktop Wework, the left settings menu groups **General**, **Cloud connection**, **Appearance**, **Context**, **Models**, **Proxy**, **Keyboard shortcuts**, and **About** under **Personal**. On mobile, the settings home keeps a **Personal** entry; opening it provides General, Appearance, Context, Models, and About.

Use **Settings → Personal → Context** to configure two local context behaviors:

- **Terminal context injection**: Controls whether new tasks automatically include the current terminal context.
- **Wework custom instructions**: Saves local Wework instruction text and affects newly started tasks. Saving an empty value removes the local instruction configuration.

---

## 🚀 Configuration Workflow

Recommended configuration order:

1. **Configure Models** → Set up AI models and API keys
2. **Configure Shells** → Select runtime environment
3. **Upload Skills** → Add capability extensions (optional)
4. **Create Bots** → Combine models, shells, and prompts
5. **Create Agents** → Combine bots and collaboration modes

---

## 🔗 Related Resources

- [Chat](../chat/README.md) - Use configured agents for conversations
- [Knowledge Base](../knowledge/README.md) - Configure knowledge base retrieval
- [Core Concepts](../../concepts/core-concepts.md) - Understand Wegent architecture
- [YAML Specification](../../reference/yaml-specification.md) - Complete configuration format
