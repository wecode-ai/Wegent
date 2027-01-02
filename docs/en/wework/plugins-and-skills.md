---
sidebar_position: 8
---

# Plugins and Skills

A Skill gives AI task-specific instructions and resources. A plugin can package Skills, commands, tools, and application entries.

## Look up Wework documentation

**Wework Docs** ships with the application and is installed by default, without a separate download or authorization. Ask questions such as “How do I configure a model in Wework?”, “How do projects differ from workspaces?”, or “How do I use the built-in browser?”. The agent can automatically use the `wework-docs` Skill, or you can select it explicitly in a conversation.

The Skill includes the Chinese and English Wework documentation shipped with the build, supports offline reading, and cites its sources. Documentation describes product usage; actions available in a conversation still depend on its tools, device, and permissions. Latest release information and account availability require separate verification.

You can also ask “Where are proxy settings?”, “How do I open a terminal?”, or “Why can't I find Worktrees?”. The Skill starts with [Interface navigation and feature locations](./interface-navigation.md) to give the starting region, click path and visibility conditions.

## Use plugins

<a id="device-management"></a>

### Manage plugins and sign-in by device

1. Open **More tools → Plugins** to search for plugins or filter by source. This computer is selected by default.
2. Click the device name next to **Plugin marketplace** to see its connection status. When the device is accessible, choose **Installed plugins**, **Account sync** (requires a cloud connection) or **App sign-in** to open the corresponding tab in **Plugins & sign-in**. You can also switch devices or view **Skills** in the dialog.
3. To switch devices, use the same menu to search for and select a cloud device, remote device or another computer that allows remote access. Use the ID to distinguish identical names. Switching devices keeps your marketplace search and source filter. Choose **Manage devices** to open **Cloud work**.

- **Installed plugins** shows the full list of plugins reported by the device, their sources and versions when available. On this computer and supported cloud or remote devices, click **Enable plugin** or **Disable plugin** to apply the change and reload the list. Use **Manage plugins** to enable or disable account-managed plugins. Another computer’s live list is read-only. Use **Plugins → Manage plugins** on that computer to change individual plugins.
- **Account sync** requires a cloud connection. If a count appears next to the device name, click it to compare target versions with reports from the selected device. For missing reports, version mismatches or failures, click **Sync to device**, review the target and changes on the current tab, then click **Confirm sync**. Click **Cancel** to return to the list. Sync applies versions, enabled states and removals for all account-managed plugins. Refresh the reports to check the result. Sign in to apps separately.
- **App sign-in** lists apps registered with the device runtime. For connections offered only by a plugin, manage authorization in its details. Expand an app marked **Not checked** to check its account, sign in, check dependencies or verify again. Collapse it to see the result. Switching devices or reloading the directory clears the check. Native Git device-code sign-in applies to the target device. Managed authorization may need plugins on this computer. Account authorization and dependency changes can affect other devices using that account. For local-only actions, open **Plugins → plugin details → App authorization** on the computer named in the prompt. The mailbox list only confirms configuration.
- **Skills** shows available skills, sources and paths. Refresh reloads only the current list.

To refresh just the selected remote device, click its name, then the **Refresh device status** icon beside **Manage devices**. The refresh button at the top right of the marketplace refreshes both the marketplace and the selected remote device. If loading fails, retry next to the message. Another computer must allow [remote access to local tasks](./devices.md). If a device goes offline or loses access, restore connectivity or permissions and refresh, or select another device.

App sign-in requires a connection service on the selected device, even when that device is online and can list plugins. If the service stays unavailable, check that it is running. For self-hosted remote devices, install the complete Executor distribution with the connection runtime.

In plugin details or **Manage plugins → Codex plugins**, click the device name to choose **Installed plugins**, **Account sync** or **App sign-in**. You can also open the dialog from **Manage by device** on the Codex plugins page or **Cloud work → select a device → Plugins & sign-in**. Filter by enabled or disabled status in Manage plugins. Remote views also show pending and failed syncs. These entry points share the selected device with the marketplace and plugin details for the signed-in session. Existing tasks and assistants keep their execution devices. Trying an enabled remote plugin preselects that device in a new chat. Check the device and the draft before sending.

Open plugin details in the marketplace to check the version. When available, expand **Last sync reports from other devices** and select a device to check its live status. To add a managed plugin for a cloud device, click **Install for account**. Account installations, updates, activation changes and removals sync to all compatible devices. Creating or importing plugins and adding marketplaces from the **Create** menu take place on this computer. Edit local MCP servers and plugin configuration on the computer that owns them.

### Local installation and synchronization to other devices

On versions that support local execution, when the capability is enabled for your account, keep your account signed in, the network available and the local runtime running. You can install, remove, update and refresh/repair plugins even while this device is not connected to the cloud. Other cloud devices synchronize independently in the background; their offline state or sync failures do not delay local completion. Older versions retain their original connection requirements.

An installed plugin can still require account authorization. Open its details and connect the required apps before using their protected capabilities. Refreshing does not authorize apps or switch accounts. After an interruption, reopen the plugin page and refresh to recover unfinished local work.

<!-- ui-source: dsh/ui-plugin-center/src/PluginSettingsPage.tsx -->

### Individual plugin operations

| Goal                       | UI steps                                                                       | Conditions or limits                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Find and install           | More tools → Plugins → search/filter source → details → Install              | Review trust confirmation for unofficial plugins; cancel leaves them uninstalled                                 |
| Try a task                 | Details → example task / start conversation → review composer → send           | Filling the composer is not sending or authorizing                                                               |
| Authorize an app           | Details → App authorization → matching app → native login → return and verify | Authorization is app-, account- and execution-device-specific                                                    |
| Configure a plugin         | Details → Plugin configuration → Default configuration                         | Available for installed plugins that declare this entry; each click opens the plugin's own settings              |
| Enable, disable, uninstall | Plugin management list → plugin action                                         | Disable retains installation; uninstall is not deletion of created content                                       |
| Import ZIP                 | Plugins → Create → Import plugin → choose ZIP → review → confirm               | Standard format and trust rules apply                                                                            |
| Share, edit or delete      | Personal plugin details → Share or … menu                                      | Depends on ownership, publication state and version support; preserve implementation-status qualifications below |
| Online Codex connectors    | Settings → Integrations → Plugins → Load online connectors                     | Codex runtime configuration; does not replace app login or plugin installation                                   |

For inconsistent installation state, use management's refresh/repair entry and inspect errors. Repeated uninstall/reinstall does not resolve authorization, offline devices or permissions.

Open **More tools → Plugins** to inspect installed plugins and manage their capabilities. Review a plugin's tools and permissions before enabling it for a workspace.

Plugins shipped with Wework, such as Wework Docs, Smart App Builder, Image generation, and Web search, show **Built-in Plugins** as both their source and category. Use the source filter to view them separately. Built-in plugins do not offer Delete plugin; they can still be disabled or uninstalled, and their bundled source files are protected. Plugins you create or import into the personal marketplace remain **Personal**. Same-named plugins in other marketplaces can be managed independently.

Marketplace source tabs appear in this order: **All → OpenAI official → Wework official → Enterprise internal → Personal creations → Built-in Plugins**, followed by user-added third-party marketplace tabs. The **Manage plugins → Codex plugins** list uses the same source order, with third-party marketplace plugins after built-in plugins. Entries within each source retain their existing order.

When installing an unofficial plugin from Enterprise, Personal, or an external marketplace, including public community submissions, the confirmation dialog warns that it may execute code, access local files, or send data to external services. Public visibility does not establish official provenance. Only continue if you trust its source. Focus starts on **Cancel**, and Escape closes the dialog. Trying an uninstalled unofficial plugin also requires confirmation before installation and placing the example in a new conversation. Plugins bundled with Wework do not show the unofficial-source warning; personal and third-party plugins with the same name still require source confirmation. OpenAI official and Wework official plugins retain their existing installation flow. Personal ZIP imports show the same source warning in the preview dialog.

<a id="plugin-configuration"></a>

### Plugin configuration and image generation

Open **More tools → Plugins → plugin details → Plugin configuration → Default configuration** to use a plugin's own settings. Only plugins declaring this entry show the section, and installation is required before opening it. The section appears after App authorization and before Included capabilities, with the plugin's title and description. A regular configuration command disables the button while running. An interactive page releases the button after startup, so another click reopens the same managed session. Errors appear in that plugin's details while other plugins remain usable.

Plugin configuration and app authorization are independent: configuration manages providers and defaults, while authorization connects external accounts. A configuration-only plugin may have no App authorization section.

The bundled **Image generation** plugin (`wework-image-generation-builtin`) is installed by default. The agent defaults to the native image tool actually exposed in the current task and uses the plugin only when that tool is absent. An explicit user choice of the plugin or a configured plugin provider takes precedence. Installation, enablement, or automatic Skill activation is not an explicit choice; model names and configuration switches do not establish tool availability. The native path does not check plugin configuration. This is an agent tool-selection rule, not host-enforced routing. Failures, timeouts, quota limits, partial results, and unknown outcomes do not trigger automatic resubmission through another channel or provider; another generation requires explicit user authorization.

Before using the plugin path, open Default configuration to set the image service, endpoint, default model, API key, and image parameters on a local page. After saving, ordinary requests can describe an image or an edit without selecting a model. It supports OpenAI Images, Seedream, and configured synchronous JSON gateways. Provider accounts determine model access and billing; a configuration check does not call or verify a real model.

Parameters explicitly requested for this call go in `options` and override the selected provider's `defaults`; unspecified parameters retain their defaults without changing persistent configuration. For background removal or transparency, explicitly set `background: "transparent"` and `output_format: "png"` when supported, or use user-requested `webp` when the provider supports it. A prompt alone cannot guarantee transparency, and JSON gateways must map these parameters rather than imply support. Verify actual alpha pixels and foreground preservation before claiming success: PNG/RGBA or a checkerboard preview is insufficient. This guidance does not establish verified internal-gateway support.

Only when the effective `background` is `"transparent"`, the plugin checks saved images and returns per-image `transparency.status`: `present` means actual pixels have alpha below 255, `absent` means confirmed opaque, and `unverified` means a reliable check is unavailable. The bounded check supports common non-interlaced 8-bit PNGs. Other bit depths, interlacing, animation, WebP/GIF, or malformed data produce `unverified`; JPEG and confirmed opaque RGB images produce `absent`. Without other download or save errors, a non-`present` result reports `partial`, `generation_state: "completed"`, and `transparency_not_confirmed`; mixed failures retain the original error code. Saved images and their per-image metadata remain available, without automatic resubmission. `present` does not establish complete background removal or foreground preservation. Calls not requesting transparency are unaffected.

If CLI execution returns `session_id` without `exit_code`, keep reading the same process and accumulate stdout until it exits, then parse the final JSON. Empty intermediate output is not completion. Do not resubmit, substitute a directory listing for the result, or replace background removal with unrequested Python color-key processing.

Advanced settings use the same `{{...}}` placeholder syntax. For a gateway requiring the current task username, use `"headers": { "X-Task-User": "{{user.name}}" }`; `X-Task-User` is only an example header name, and `user.name` is the only supported identity reference in headers. Advanced environment bindings can still use `"header_env": { "X-Task-User": "WEGENT_SKILL_USER_NAME" }`. Legacy username aliases are normalized to `{{user.name}}` when existing configuration is read or saved; use the canonical form for new configuration. Request bodies retain business parameter templates such as `{{model}}` and `{{prompt}}`, without identity context or expression evaluation. Standard API key providers do not require task identity.

Saved non-sensitive `headers` and environment variable name bindings in `header_env` are shown for editing. A header group containing credentials remains hidden and is retained when unchanged; entered JSON replaces the group, and `{}` clears it. API keys and resolved environment values are never shown.

Settings can save an identity binding without task context and never persist the resolved username. When the plugin path is selected, the Skill invokes the plugin CLI in the current task shell. Generation and editing strictly validate required identity before sending a request; missing context is rejected without asking for a username in chat or substituting an OS username, a manually entered value, or a global environment variable. Standard MCP clients do not automatically inherit Wework task context, and a failed CLI operation is not automatically resubmitted through MCP.

Save errors identify the field and reason, expand its section, and focus the invalid input while preserving the unsaved key and other drafts. JSON syntax, service URLs, credentials, environment bindings, and local file permissions have separate messages. Errors never display secrets, header contents, or raw JSON. If Finish setup rejects the default provider, the page identifies its service ID and reason and focuses the Default provider selector. Correct and save that service, or select a configured default provider, then finish again. Reopen configuration from the plugin details when the window expires.

Configuration and credentials stay on the device and should not be entered in chat. Settings changes do not require reinstalling the plugin. For edits, provide local originals; results are saved as new files and each image is displayed once in the reply. Maintainers supply private company endpoints and authentication through private configuration; the public bundled package contains public-service examples only.

After generation, plugin images and native generation share one image gallery, with each image shown once. Click a gallery image to open the same [image preview](./tasks.md#image-preview) used by native generation, with zoom, download and side-panel actions. Editing tools follow the current task permissions. Hover over or keyboard-focus the image to see its prompt: a provider-revised prompt when returned, otherwise the submitted prompt. The task summary at the top right also lists the image under **Outputs**, with one entry per path. Both Git and non-Git workspaces show available outputs and sources, while Git workspaces retain their available Git actions. Older replies without prompt metadata retain their description; prompts are not invented. Missing files and unavailable execution devices show a read error.

<a id="web-search"></a>

### Configure and use web search

The bundled **Web search** plugin (`wework-web-search-builtin`) is installed by default and can be disabled or uninstalled. Open **More tools → Plugins → Web search → Plugin configuration → Default configuration** to set a SearXNG or JSON search service's full endpoint, authentication, default result count and timeout. Examples do not provide a working public search instance. Deploy SearXNG or obtain an instance from your administrator, and enable JSON output. Enter credentials only in local setup. Configuration belongs to the execution device and does not automatically synchronize to cloud devices; changes do not require reinstalling.

Web search setup has no fixed expiry. Continue using Wework after the page opens, or click its configuration entry again to reopen the same managed session. **Finish setup**, **Cancel setup**, or exiting the application ends the session. Closing a browser tab still allows reopening from Wework. The configured request timeout limits an individual search, not time spent editing settings.

Switching services retains each service's unsaved draft. **Discard current changes** is available when the current service has changes and restores its saved values; other service drafts remain available. Save or discard pending drafts before finishing setup. Refreshing retains the setup session and reloads saved configuration, while unsaved inputs do not survive a refresh. After completion or cancellation, reopen configuration from Wework.

When a JSON service's request or response mapping contains private fields, its saved values are not displayed and changing other settings retains them. To rebuild a group, select **Replace request mapping** or **Replace response mapping**, then complete every setting in that group. Selecting replacement reveals a default template; saving replaces the original group. The two groups can be replaced independently. Switching services retains replacement choices and drafts, while discarding current changes restores the saved configuration. Each **Test search** uses the current query and clears the previous results; failed or timed-out tests leave no links from an earlier query.

When native search is available in a Wework Codex task, the runtime hides the bundled search plugin and its configuration tool for that turn. Native search needs no plugin setup. To use a specific service, select **Web search** in the composer and name the service. An explicit plugin skill reference or a project binding also keeps the plugin available. Each turn uses the current model capabilities and selection. If native search is disabled or its availability is unknown, enabled plugins remain available.

`get_search_configuration` checks local settings only; `web_search` returns titles, links, snippets and optional service-supplied content and publication dates. The configured result count is both the default and per-call ceiling (at most 100); calls can request fewer results, without automatic pagination. Snippets do not establish that a full page was read, and retrieval time is not publication time. Failures, timeouts, cancellation and unknown outcomes do not trigger automatic resubmission or switching services. Keep private company endpoints and authentication in external local configuration; the public bundle contains neither.

<a id="app-connections"></a>

## Connect to an app published by your administrator

Once your administrator publishes an app in Wegent Web, you can connect your account directly in Wework without opening Wegent Web.

1. Make sure Wework is connected to the server that hosts the app. Click the gear on the left of the status bar and choose **Integrations → External systems → App connections**.
2. Find the app. If you see **OAuth Authorization**, follow the next section to sign in, then skip to step 4.
3. If you see **Add credentials**, select it, fill in the requested fields, and select **Save**. Keep passwords and tokens out of chat. **Credentials saved** means the server has encrypted and stored your credentials. The provider checks them when the tool runs.
4. After synchronization, select **New chat** and name the app and task. For example, if your administrator enabled WordPress post lookup, ask “Use WordPress to find the title of the private post with ID 4.” Replace 4 with a post ID you can access.

If your credentials expire, select **Replace credentials** on the same row, fill in all fields again, and save. To remove only your own connection, select **Disconnect** and confirm.

## Conversation picker and app authorization

- **In a conversation**, select **Connect app** on the authorization card for an app published by your administrator. Follow the prompt to save credentials or authorize in the browser. The task resumes after synchronization.
- In **[App connections](#app-connections)**, select **OAuth Authorization** for an OAuth app.
- Under **Plugin details → App authorization**, select **Log in** for a disconnected app. For grouped apps, select **Manage connection** and choose the app first.

OAuth opens in the system default browser, where the provider can reuse an existing sign-in session. Check the selected account and permissions, confirm the request yourself, and return to Wework. After a desktop authorization succeeds, the result page tries to close after 3 seconds. If the tab stays open, follow the on-screen instructions to close it manually. Closing the browser tab before authorizing leaves Wework waiting until the authorization ends or its session expires. For an attempt started in **App connections**, choose **Cancel** on that connector's row. For an attempt started from a conversation card, choose **Cancel** on that card.

The marketplace, plugin manager, and conversation picker share the installed inventory for the current account and device. The picker retains all installed, enabled plugins; scroll or search when the visible list has a fixed height. Plugins awaiting authorization remain selectable. Disabled plugins stay in the management list but are excluded from new conversation pickers.

Authorize each app separately. GitHub uses GitHub CLI (`gh`) on the execution device: Wework checks existing authentication first, offers logout when connected, and starts GitHub login only when needed. That device's `gh` manages the credentials, without authorizing ChatGPT. Environment-provided credentials cannot be removed by logout; remove them from the execution device's configuration instead.

The GitHub plugin, the GitHub.com check under **Settings → Git hosting**, and task execution use the same credential environment. Network, permission, and CLI execution errors are reported as detection failures rather than missing authentication. Open settings and plugin details refresh after login, logout, or returning to Wework. To change device-synchronized credentials, update the Git account and synchronize it again; interactive login and logout do not write to the synchronized store.

For device authorization, enter the code shown on the card into GitHub's authorization page and complete confirmation. Wework offers the browser action only after obtaining a valid device code and GitHub authorization URL. Missing codes and authorization-prompt timeouts display an error and allow another attempt. Signing into the website alone does not complete CLI authorization. Ordinary Git commits, pushes, and GitLab operations do not require GitHub login.

Other Codex apps use their own provided authorization entry. Complete that app's authorization in the browser, then return to Wework and choose **Authorization completed, verify connection**. Opening a browser does not establish a connection. A blocked, timed-out, or unavailable app catalog produces a short message and leaves the app disconnected, rather than displaying a raw HTML error page as an authorization result.

Selecting a plugin and sending a message do not check login in advance. When actual plugin use reports missing or expired authentication, Wework uses the exact plugin identity to show the local login card and continues from the blocked step after authorization. Cancelling, sending another message, or switching conversations prevents an obsolete task from continuing automatically. Pending authorization does not block ordinary chat.

<a id="plugin-authorization-recovery"></a>

### Local authentication and cloud recovery

When a conversation needs QR sign-in, the code opens above the task composer. Scan it with the corresponding mobile app. Choose **Hide QR code** to read the conversation and **Show QR code** to reopen the code. When **Code scanned** appears, confirm on your phone. The task resumes after sign-in. If the code expires or sign-in fails, choose **Refresh QR code** and scan again. **Cancel** ends the sign-in attempt.

Open **More tools → Plugins → plugin details → App authorization** for an installed plugin. For grouped apps, choose **Manage connection** and select the site. Choose **Log in** and follow the prompts. Once signed in locally, the app shows **Connected** and offers **Log out**. Plugins that support automatic sync register cloud authorization in the background. If sync fails, retries run in the background and **Log out** remains available.

When login status is pending, choose **Check again**. After a failed check, **Retry** only checks the status again. To authorize again, choose **Log in**. Locally installed plugins use local login. If authorization is pending during installation, synchronization is disabled, or the authentication environment is unavailable, the installation remains saved. You can finish authorization later from plugin details.

With an independent local credential, checking login status and signing in on this device do not wait for the Wework cloud. Operations bound to a particular managed account still require that account's authorization. External services such as GitLab must be reachable to use them.

Choose **Log out** in plugin details and confirm. Wework disables access on this device, clears the plugin login, and requests revocation of all managed accounts for the app in the background. Other devices may retain access until the cloud confirms revocation. Plugins with an isolated authorization directory preserve independent terminal access tokens. Cancel to stay signed in.

Pending sync and revocation records are stored on this device per account and contain no credentials. After temporary failures, Wework retries after approximately 30 seconds, then 1 minute, then every 5 minutes. After a restart, processing resumes under the same account without reopening plugin details. Reauthorization and account selection still require your confirmation.

Cloud authorization requires confirmed registration. The executing device refreshes authorization when needed, without requiring the original computer to be online. When a refresh cannot safely be retried, recovery checks the recorded local source for eligible new credentials and waits for an offline source to return. Recovery does not re-enable disabled synchronization, restore revoked device grants, or repeat business writes whose outcome is unknown.

For cloud-managed plugins, uninstall completes when the account removal is committed; local cleanup synchronizes asynchronously. The backend retains pending cleanup for disconnected devices or failed cleanup and resumes it on later connections, rather than keeping the marketplace button waiting for a device response. Update the backend, desktop, and executor together for these behaviors; no new database migration is required.

When installing a cloud-managed plugin, the account installation is saved first and the request waits only for the current device to synchronize. Other online devices receive the change in the background without synchronizing the current device again, and offline devices catch up on their next connection. If the current device fails to synchronize, the account installation is retained and the interface shows the device as pending synchronization with a retry action. Reinstalling an installed plugin preserves its enabled state, component selections and update policy. Runtimes supporting targeted synchronization update only the affected plugin and preserve other plugin installations. Devices are addressed by the record route id assigned during registration, so historical device records for the same computer no longer make sync results ambiguous. While online, the Runtime also checks for plugin drift on a jittered low-frequency cycle as a fallback for missed notifications.

In older versions that require device synchronization, wait for the current device to register after switching accounts or backends before installing, upgrading, or synchronizing plugins. Account plugin lists and enabled preferences remain available while the connection is pending. Versions supporting local execution use the local-runtime readiness conditions described above.

## Refresh and repair installation state

If the installed strip disagrees with marketplace cards, or a local installation remains after uninstalling, click **Refresh** at the top right of the Plugins page. Wework first refreshes plugin data, then asynchronously checks cloud-managed plugins for the current account and device and reports the result.

If local reconciliation encounters background synchronization or a plugin operation, it waits and checks the latest state again. Versions supporting local execution allow other plugin actions during this waiting phase; reconciliation yields to foreground operations. Success appears only after reconciliation and readback finish. Persistent contention beyond the waiting window asks you to retry later. Switching accounts or devices cancels the old check; network, permission, and actual installation failures remain visible.

Cloud installation records define the expected state. Reconciliation restores missing plugin contents and runtime registrations at the device's selected version and removes managed remnants of cloud-uninstalled plugins. Installed copies shared directly with you are included. Source files for plugins you created or imported, independent Skills, and MCP servers are not replaced or removed. If a cloud installation record still exists, refresh restores the installation; use the plugin's **Uninstall** action to remove it.

This feature requires matching backend, desktop, and local executor support. When offline, using an unsupported runtime, or unable to read complete plugin data, Wework reports that the check could not complete. A failed read is never treated as an empty installation list for cleanup.

<a id="plugin-management"></a>

## Manage Codex plugins and Wework plugins

Open **More tools → Plugins → Manage plugins** and select a category. Only categories available for your account and device appear. If a category lists a source address, check the address, plugin ID, and version before enabling a plugin. Its code runs locally and your choice applies only to this account and device. If a tab shows a sync error, open it and click **Retry**.

- **Codex plugins** provide Skills, MCP servers, applications, and commands to AI. They are installed through Codex or Wegent plugin marketplaces and are used in tasks and conversations.
- **Wework plugins** are DSH bundles that directly extend the local Wework desktop runtime. A Wework plugin is the outer delivery unit and may carry an official-format Codex plugin; only those nested Codex capabilities appear in conversations and the task plugin picker.
- **MCP** lets you add and manage [custom MCP servers](#custom-mcp) for Codex on this device.
- **Marketplace sources** lists Git and local-folder marketplaces added by the user and counts their installations on this device.

In **Codex plugins**, select a plugin name to open the same detail page used by the marketplace, including capabilities, app authorizations, and available actions. Plugins you created also show sharing and new-version submission prompts on that page, depending on ownership and version state. An installed plugin with a newer published release shows the current and target versions. Choose **Update** in its row and confirm to sync the release to this device.

From **Wework plugins**, choose **Install plugin** and enter an npm package, Git source, or absolute local directory to install a plugin, or search installed plugins by name, package name, or source. Before every installation or update, a native confirmation shows the source and execution risk: the plugin and its dependencies may execute code and access files and networks with the current user's permissions. Execution starts only after **Allow installation** or **Allow update**. **Cancel** is the default; cancelling or closing the window leaves the plugin configuration unchanged. The same policy covers direct API calls, accepts any npm, Git, or absolute local-directory source, and applies only to that operation. User-installed plugins can be updated, enabled, disabled, or uninstalled. Bundled Wework runtime plugins are displayed as read-only and cannot be changed or removed here.

Wework validates the resulting DSH profile after each install, update, enable, disable, or uninstall operation. If validation fails, it restores the previous dependencies and configuration so the runtime is not left unbootable. Installation and updates keep the current runtime active without applying incomplete changes. After successful changes, continue managing plugins and choose **Restart plugin runtime** once when ready. Enabled and disabled states persist across Wework restarts.

Starting a plugin development instance also requires confirmation of the linked absolute source directory. Cancellation preserves the current development instance and starts no process. Once allowed, the development session executes that source and its subsequent HMR changes.

<a id="custom-mcp"></a>

## Add and manage custom MCP servers

In Wework desktop, open **More tools → Plugins → Create → Add MCP server** to go directly to the MCP form in plugin management. You can also choose **Add MCP server** under **Plugins → Manage plugins → MCP**.

1. Enter a unique name such as `docs-search`. Avoid reserved system names.
2. Choose a transport.
   - **STDIO** starts a local program. Enter the executable name or path in **Command** and add each argument on its own row, in order. Optionally specify a working directory, set environment variables or pass through existing variables by name.
   - **Streamable HTTP** connects to an HTTP or HTTPS URL. For Bearer authentication, enter the name of the environment variable holding the token, such as `MCP_TOKEN`. Set header values directly or read them from environment variables. Header names are case-insensitive. Bearer authentication already sets `Authorization`.
3. Use only trusted programs and endpoints. **Save** stores the settings on this device and enables a new server by default. Values entered directly go into the local configuration file. Use environment variables for secrets. A successful save confirms the configuration was written. Connecting still depends on the local environment and server availability.

Saving returns you to the MCP list. Start a new Codex chat to use enabled servers. If **Save** is unavailable, check for missing required fields and duplicate variable or header names, or confirm that you have changed a setting.

Under **Plugins → Manage plugins → MCP**, use the switch to enable or disable a server. Edit the connection and save to keep the original name and enabled state. Choose remove and confirm to delete its local configuration. Servers bundled with plugins remain managed through their plugins.

The editor hides saved environment variable and header values. When keeping the same transport, leave a value untouched to retain it, enter a new value to replace it, or delete the row to remove it. Before changing the program or server URL, check which values you want to share with the new destination.

**Switching transports and saving removes the previous transport's settings.** Switching from STDIO to Streamable HTTP removes the command, arguments, working directory, and environment settings. Switching to STDIO removes the URL, headers, and bearer token environment variable name.

## Check a Git marketplace for updates

In **Marketplace sources**, choose **Check for updates** for a Git marketplace you added. Wework reads the configured branch or tag and shows any newer versions in **Codex plugins**. The check provides version information.

## Remove a custom plugin marketplace

Open **More tools → Plugins → Manage plugins → Marketplace sources**. In the marketplace row, choose **More actions → Remove marketplace**. Review the plugins installed on this device from the marketplace. If the dialog lists any plugins, choose **Uninstall and remove**. If the installations change before removal, review the updated list and confirm again.

Removal processes each plugin's logout and uninstall in sequence. If logout times out, removal stops and leaves that plugin and later plugins installed. Completed uninstalls are not rolled back; review the current list before retrying removal.

## Import a personal plugin

On the **Plugins** page, choose **Create → Import plugin** to import a standard ZIP package that follows the `wework-plugins` format. The ZIP root must contain `.codex-plugin/plugin.json`, and any Skills or MCP servers must be included in the same plugin package. Encrypted or password-protected ZIP files are not supported. To import a standalone skill, choose **Skills → Import local skill**.

If you do not have a package yet, choose **Download example plugin** in the import dialog and use it as the starting point for the manifest, Skills, and MCP configuration. After selecting a ZIP, Wework previews its name, version, and included capabilities. Packages with executable capabilities require an explicit trust confirmation before import and installation. When a package is invalid, the dialog identifies the missing file or unsupported ZIP type.

When connected to your organization server, installing or importing a plugin you created first completes the local installation. Wework then installs it for your account in the background so your cloud devices can sync it. The first sync uploads a version available only to you if the plugin has no cloud version. You can keep using the local plugin if cloud sync fails.

Synchronization and marketplace refresh preserve the author's personal source, unpublished changes, and currently installed local version. Cloud devices install the published release selected for the account. These versions may differ; synchronization never requires deleting the original. Local authorization uses the current installation's connector declaration, rather than selecting an authorization program from retained older caches. Credential migration still requires matching the published release's authorization declaration.

<a id="sync-personal-plugin-to-account"></a>

## Sync a personal plugin to the current account

Wework syncs personal plugins automatically after installation or import. If your installed personal plugin is missing its account association, connect your account and open **More tools → Plugins → Personal creations → your plugin → More actions → Resync to current account**. **Manage plugins → Codex plugins → plugin name** opens the same details. This action is hidden when the association is healthy or the plugin is uninstalled.

Use this action when an older local association cannot finish syncing after an upgrade. It confirms the association with the current account, retains an existing account installation, preserves the local original and unpublished edits, and keeps sharing permissions. The app then checks local installation state and reports success only after verification. On failure, the source remains available; check your connection and retry.

## Managed local Python

After startup, Wework asynchronously inspects locally installed, enabled plugins. Python adapters, commands, scripts, or runtime declarations request background preparation of the client-pinned Python 3.12.12. Installing or enabling a plugin also checks demand. Users without Python plugins do not automatically download Python; an existing healthy runtime is reused. Preparation does not block the main window or ordinary tasks. Chat execution, authorization, and background preparation share one installation. A failed automatic preparation is not retried repeatedly during the same application launch; users can retry from the notice or execution environment settings. The notice shows actual download progress and installation and verification stages. The interpreter and launchers remain under `managed-runtimes/python/` in application data without changing ordinary tasks' `PATH` or Python configuration.

Plugin package installation is independent of Python preparation: packages can still be installed while Python is downloading or after preparation fails. Before actual execution, the host selects an interpreter, waiting for managed Python by default. Preparation failures return a runtime error while preserving previous task results. Open **Settings → Execution environments** to inspect the installation state or retry manually.

During preparation, a validated local Python can temporarily run a plugin only when its `.codex-plugin/plugin.json` or `.claude-plugin/plugin.json` explicitly declares a compatible local Python minor version and no externally installed dependencies:

```json
{
  "runtimeRequirements": {
    "python": {
      "systemFallback": {
        "version": "3.12",
        "dependencies": []
      }
    }
  }
}
```

`version` is the accepted local interpreter major and minor version; ranges are unsupported. `dependencies` must explicitly be empty. The host searches its executable path and verifies the interpreter version and baseline standard library in isolation without executing plugin code. Temporary execution uses `-B -E -s -S` to ignore Python environment variables and user/global site-packages. Only that plugin child's interpreter and search path change; no dependencies are installed. Chat scripts, Python account adapters, and direct Python commands support this selection. Shell wrappers continue waiting for managed Python, as do plugins with missing declarations, unknown dependencies, or failed validation. Background installation continues, and the notice identifies the temporary local Python version. Running processes retain their interpreter; new invocations prefer managed Python once ready.

Codex and ClaudeCode chats receive host-owned execution instructions that route plugin Skill examples using `python`, `python3`, or `uv` to `"$WEGENT_EXECUTOR_BINARY" plugin-python /absolute/plugin/path/scripts/example.py [script arguments]`; PowerShell uses `& $env:WEGENT_EXECUTOR_BINARY plugin-python <script-path> <arguments>`. The runner checks that the script belongs to a package with a valid plugin manifest, prepares managed Python on demand, and preserves the task working directory, script arguments, output, and exit code. Python environment cleanup and the host-selected interpreter apply only to the plugin child; ordinary project scripts keep their existing environment. This routing does not intercept arbitrary shell commands. Preparation failures stop the current plugin invocation; after retrying preparation, the user can ask to continue execution.

For plugins that Wework syncs to this device, stdio MCP can declare a `python` or `python3` command, a package-relative working directory, and a bundled `.py` script. Wework selects managed Python in the runtime copy and preserves plugin identity, script arguments, and MCP approval behavior. Services that explicitly set or inherit `PATH` or Python environment variables continue to use their declared environment.

Background account synchronization and revocation only check managed runtime readiness. Python connectors are deferred until background preparation or explicit preparation completes; maintenance then resumes before creating a migration intent or claiming a revocation lease. Python and non-Python connectors within the same plugin are also independent: waiting for Python or a preparation failure does not block other connectors. Each synchronization or revocation cycle runs at most four provider operations concurrently; preparation does not occupy an operation slot. Identity and plugin definitions are validated again when claiming an operation. External callers should create manual migration intents after Python is ready so downloading does not consume their five-minute lifetime. An intent that expires while waiting is rejected and must be created again.

The managed runtime provides a shared interpreter and standard library. It does not create an application-wide virtual environment or automatically install third-party libraries for every plugin. Plugins own their dependencies: pure Python dependencies can be bundled directly; plugins that need an isolated environment should pin the complete dependency set and checksums, bundle installation artifacts for the target operating system and CPU architecture, and prepare those dependencies offline in a private plugin environment rather than installing into the shared interpreter. This is the plugin delivery contract, not a claim that every existing plugin has migrated.

## View, share, and request company-wide publishing

> Implementation status (2026-08-29): the interaction below is implemented on the current feature branch and has local verification. Production publication is not enabled: HTTPS, GitLab protection rules, native Windows/macOS Runners, and a new Release credential remain external P0 gates. This section is therefore not a production-availability claim.

The detail page for a personally created or imported plugin retains its complete usage and management surface. The header
provides **Share**, **…**, and **Chat now**. The page shows its description, trial tasks, available scope, version
information, automatic update settings, app authorizations, and included capabilities. Choosing a trial task puts the
example into the composer without sending it automatically. A personal-plugin owner can also choose **Continue editing**,
**Uninstall**, or **Delete plugin** from **…** when the current installation state and permissions allow it.

**Share** contains only two choices:

- **Selected members or departments**: select people and departments from the address book. The organization itself is
  the root department; there is no separate “Organization visibility” option. The current version becomes available as
  soon as its security scan passes, without administrator review, and remains under My creations.
- **Everyone in the company**: request publication to the current company's entire membership. A right-side drawer leads
  through **Confirm version → Permissions and risks → Confirm submission**. Submission does not make the plugin immediately
  visible to everyone.

The client loads the latest member/department ACL and the plugin's complete
publication-request state together and allows editing/submission only after both
are ready. If either load fails, it keeps the actionable dialog closed instead
of letting stale cache overwrite recipients or start a duplicate request.

A company-wide request binds the submitted version and content snapshot. During review, the personal source remains
available for chat, editing, and sharing with selected members or departments. Later edits do not replace the snapshot
under review. For example, a request may remain on v1.2.0 while the personal plugin advances to v1.3.0. To publish changed
content, address the returned feedback and submit a new revision.

The plugin detail page shows five stages:

1. **Submit request**: save an immutable snapshot of the submitted version;
2. **Automated checks**: inspect package structure, sensitive files, and risk declarations;
3. **Administrator review**: an enterprise administrator returns or accepts the request in the Web admin console;
4. **Code review**: acceptance creates a GitLab MR for risk, Windows, and macOS compatibility checks;
5. **Release**: after merge into protected master, the Pipeline publishes the enterprise version.

Administrator acceptance only starts code review; it does not mean the plugin is published. Regular users submit and
track requests entirely in Wework; the Web surface is only for administrator review. After release, the personal source
remains under My creations and a separate enterprise plugin appears under Enterprise. They may have different versions
and do not overwrite each other.

The progress view distinguishes completed, active, and pending stages. Failed automated checks list the issues to fix;
an administrator return shows its reason and risk items and allows a new revision; code-review or release failure does
not affect the existing enterprise version. A request can be withdrawn from the detail page before its MR is merged.
After release begins, administrators own the enterprise version.

The detail page retains every Request and Revision for the personal source. The
owner can switch among submissions to inspect each revision's checks, evidence,
events, and GitLab state; a newer request never hides the link to an earlier
published enterprise edition.

<a id="project-releases"></a>

## Publish a project workbench

Connect to the cloud, then open **Applications → Smart apps → Marketplace** or **My apps** and choose **Project releases**. Authors do not need project administrator rights. Choose an existing app you own or match by name to create an app if none exists. Import a folder or ZIP containing `project-app.json` and `dist/`, check the app name and version, then choose **Publish**. Existing DSH packages and personal sharing permissions are preserved.

Choose **Project access** next to a Web release and enter the project invitation from its administrator. Grants cover all versions of the app. The administrator still selects and enables the installation. Revocation affects that project. Withdrawing a version stops installations of that version across all projects.

<a id="smart-apps"></a>

## Open and manage Smart apps

In the main desktop window, select **Workbenches** beside **WeWork** at the upper left. When the sidebar is collapsed, the button moves beside the sidebar toggle. Smart apps are available by default. With **Experimental features** off, you can still create, install, open and manage workbenches. Turning off the setting keeps existing tabs open and workbenches running.

The menu lists only custom workbenches added on this computer. Select a name to open it or return to its existing tab. If you see **Failed to load. Retry**, select that row to reload the list.

Select **Manage workbenches** at the bottom to open **Applications → Smart apps → Marketplace**. The action stays visible even when the menu shows **No custom workbenches yet** or the list scrolls.

- Connect to the cloud to install official or shared workbenches from **Marketplace**.
- In **My apps**, assign a model, run a local workbench or remove it. You can manage and run local workbenches offline.

<a id="smart-app-tabs"></a>

Select **+** (Open new tab) in the top bar to choose **Task**, **Collaboration**, a tool, or an installed workbench. Closing the menu without choosing an item leaves your tabs unchanged. The **+** button stays visible as you scroll through the tabs.

To open another copy, select **+** and choose the same Smart app again. The new tab opens the app’s home page. Tabs share one app process and keep their own page state. Switching tabs or closing one leaves the other pages open.

Right-click a Smart app tab, select **Rename tab**, enter a name, and select **Save**. Only that tab gets the new name. Other tabs and the app keep their names. After a restart, pinned tabs use the name saved when you pinned them.

In the development preview, **Refresh page** refreshes only the current page. **Reload DSH** and **Add plugins** restart the workbench. If other tabs or windows are using this workbench, save your work and close those pages first.

Choose **Create workbench** at the upper right and enter a workbench name. Purpose and save location are optional. If you leave the location blank, Wework creates `WeworkSmartApps/<directory identifier>` under the system Documents folder; it generates the identifier from the name unless you change it under **Advanced**. If that location is unavailable or not writable, the dialog keeps your entries and offers a folder picker. Wework then creates a valid DSH Web-preset directory, links it directly into the local list, and opens a new chat with the bundled Smart App Builder plugin. Creation and continued development use the local device and directory and do not require a cloud connection. A dedicated development-preview tab opens in the right workspace by default. Its single toolbar row shows the workbench name, runtime status, verification result, **Verify**, **Add plugins**, **Refresh page**, and **Reload DSH**. A failed verification shows the first blocking error code, file, and repair hint, and can expand to every issue; source changes mark the previous verification as stale. Startup and reload use a DSH-specific progress view instead of the regular built-in browser's empty URL state. Refresh the current page after frontend-only changes, or reload the DSH runtime after dependency or Harness configuration changes.

A workbench is not a one-time generation. Whether it is stopped or running, choose **Add DSH plugins** from the preview toolbar or the workbench menu and enter an npm package, Git URL, archive URL, or local plugin directory. Wework stops the workbench when necessary, updates the manifest and plugin contents, and reloads it automatically. Local directories are copied into the workbench's `plugins/` directory, so exported ZIP packages include them. Choose **Develop workbench** to let Smart App Builder read the same manifest, dependencies, source, and `cordis.patch.yml` and continue applying incremental changes. **Show in file manager** opens the editable directory, and Wework validates linked contents again when listing or starting the app.

Choose **Link folder** to use an existing source directory without packaging it first. When distribution is needed, **Export installation package** requires the current source to pass verification, then rechecks the ZIP against its content fingerprint before producing a deterministic package; stale or failed verification cannot be exported. **Import release package** is available for existing ZIP files, and the managed imported directory can also be developed further. Marketplace or shared installations cannot be edited in place; choose **Copy to My workbenches** and assign the copy a new name and directory. Removing a linked workbench unregisters it without deleting its external folder. Marketplace downloads still use the native preview to confirm version compatibility and bind a model.

Connect to the cloud and find a workbench you created or imported under **My apps**. Click **Prepare listing** for its first release or **Prepare new version** if the local version differs from the listed version. Both buttons open a form. Choose the audience for the first release. New versions keep the existing audience. Review the summary and images, then click **Publish** at the bottom to submit.

Wework currently manages DeepSeek Harness Runtime `0.1.0-rc.7` and `0.1.0-rc.8`. A Smart app package must declare a compatible `requirements.dsh` value in `plugin-manifest.json`. A bare version such as `"dsh": "0.1.0-rc.7"` is exact; SemVer ranges are also supported. At launch, Wework selects the highest supported matching version and downloads and caches only that Runtime. Dependency trees for different DSH versions remain isolated.

Wework manages the DeepSeek Harness runtime and shared Node.js runtime separately, and prevents Harness from handing the page off to the system default browser when a Smart app starts. The app page is loaded only in Wework's built-in native WebView. Newly created or linked blank workbenches use the available Wework model proxy directly and do not ask for another API key inside DSH. If no model was explicitly bound, startup uses the first available Wework model. Resident Smart apps wait until model restoration has completed before starting automatically, avoiding missed restoration while the model list is still loading after a Wework reload.

To support DSH pages that call legacy services across origins, Wework relaxes same-origin enforcement only inside a Smart app's Harness WebView. The Wework product UI and the regular built-in browser retain their default web security policy. On Windows, these WebViews use a separate WebView2 data directory, and clearing browsing data clears both the regular browser and Smart app profiles. Relaxing same-origin enforcement reduces isolation between web origins, so install and run Smart apps only from sources you trust.

Wework supports the standard DSH release ZIP format. Its `plugin-manifest.json` declares each npm package's `name`, `role`, and destination `path` in `packages`, while the ZIP root contains the matching `.tgz` files. The single `profile-bundle` path must match `entry.installPackage`. The `entry` object only needs `installPackage` and `profile`; it does not declare `webUrl`. At launch, Wework assigns the local URL, installs every declared package, and binds the selected Wework model to the profile.

Choose a Wework model while installing from the marketplace. After importing a release package, you can assign a model later in **My apps**. The model is bound only to that Smart app, so other Smart apps can use different models. Each app shows its version, bound model, and **Installed**, **Running**, or **Failed to start** state; you can change the bound model while the app is stopped. Choose **Open** to start an isolated Harness instance, animate it into the top tab strip, and open it in its own workspace tab. Choose **Stop** to stop the app and close its unpinned tabs. Enable **Resident** to start the app and open its tab automatically whenever the Wework main window starts.

## Delete a personal plugin

You can delete a plugin that you created or imported from the **…** menu in its detail page. If the plugin is installed, Wework uninstalls it before deleting the local plugin source.

If the plugin has a company-wide request that has not been merged into master, deletion first withdraws the request. The
system also closes or marks any generated MR as cancelled before uninstalling and deleting the personal source.
After merge or enterprise release, the personal user cannot withdraw that enterprise version. Deleting the personal
source then affects only that source and its member/department shares; it does not delete the enterprise version under
Enterprise. An administrator owns enterprise deactivation, removal, and rollback.

For a personal plugin shared only with members or departments and not released as an enterprise version, Wework checks
usage before deletion. An unused plugin can be deleted immediately. If it still has users, grants, or device installations,
the confirmation dialog shows the affected scope and changes the action to **Deactivate and delete**. The cloud then blocks
sharing and new installations, revokes existing grants, and asks online devices to remove the plugin; offline devices remove
it the next time they connect. Tasks already running are not forcibly interrupted. If usage changes while the dialog is open,
refresh the impact and confirm again.

## Use the built-in application plugins

The Wegent cloud marketplace publishes `wegent-sites` and `weibo-miniapp-h5-develop-agent` in advance, but does not preinstall them for every user. Open **Applications** to view the **Sites** and **Mini Programs** tabs. When you click **Create** and choose an application type, Wework first checks whether the selected online device already has the matching plugin installed; if it does, Wework inserts the plugin reference into a new task composer immediately. If not, Wework idempotently installs the plugin for the account and syncs it to that device.

Built-in application plugins use `visibility=workspace`, so Sites use `plugin://wegent-sites@wegent`; Mini Programs use `plugin://weibo-miniapp-h5-develop-agent@wegent`, which also supplies its plugin-provided creation prompt. The Applications page shows an installation notice while that preparation is running. Repeated clicks reuse the plugin already installed on the current device instead of creating duplicate installation records or sending another install request.

The Sites list contains both Sites you own and Sites where you are a collaborator. A Site owner can use **… → Manage collaborators** to search valid accounts, select a member to add, or remove an existing collaborator. A username that does not appear in the search results cannot be submitted. Collaborators can continue development, edit, publish, delete, configure environment variables, and update internal Site access, but cannot manage collaborators. For an internal Site, use **… → Access permissions** to allow anonymous users, signed-in users, project members only, or selected members or departments; project owners and collaborators always retain access. Clicking a Site URL in the list opens it in the system browser. **Continue developing** makes sure `wegent-sites` is installed on the selected device and inserts both the plugin reference and Site reference into a fresh task composer so the AI receives the Site workflow and target-project context together.

<a id="site-access-permissions"></a>

#### Site access permissions

In **Applications → Sites → Site row … → Access permissions**, select the fourth option. Type in the search field that appears below it and choose a member. When the directory is available, you can also select departments. Check the path and ID to distinguish departments with the same name. Remove a selection using its tag and save to revoke that grant. Select at least one target to save, or switch to Project members only. Department grants include all subdepartments and future members.

Access and collaborator dialogs read only the current Site. Switching Sites or account connections reloads data and clears the old draft. Failed access reads prevent saving and offer Retry. Failed collaborator reads show an error and Retry rather than an empty member list. The collaborator dialog stays within a moderate height while keeping its title, search area, and close control visible. A long collaborator list scrolls independently. The search term filters existing collaborators and also requests addable accounts for the current query. The dialog reports loading, no matches, an existing collaborator, or a failed search, and failed searches offer Retry. Keyboard users can move through results with the arrow keys, press Enter to select one, then press Enter again to add it. A collaborator added while the initial list is loading remains visible when that older read completes.

Use **… → Environment variables** on a Site row to add, change, or remove `Plain` and `Secret` variables as one update. Secret values are never returned by the server; leave an already configured Secret empty to keep its value unchanged. A saved revision takes effect on the next deployment. Static Sites inject variables into the browser bundle, so their Secret values are visible to Site visitors and are suitable only for internal audiences.

The application list loads only the visible Sites or Mini Programs type. Switching types clears search, and late search or pagination results cannot enter the current list. An environment configuration deep link opens its dialog after the target Site loads. Closing the dialog clears those configuration parameters, so refreshing the list does not reopen it.

Wegent marketplace publication and upload accept packages containing either `.codex-plugin/plugin.json` or `.claude-plugin/plugin.json`. Backend adds the missing runtime manifest before storing the package, so every installed plugin is synchronized into both the Codex and Claude Code plugin directories on each device.

Local mode must be connected to Wegent cloud first. Click a plugin badge in the composer to open its matching detail page in the Wegent cloud marketplace.

## Use plugins in local harnesses

The OpenCode, Claude Code, and Kimi Code harnesses consume the Wework plugins selected
for the task. Wework prefers the [Agent Plugins](https://agent-plugins.org/) `plugin.json`,
`skills/`, and `mcp.json` standard while remaining compatible with existing Codex and Claude
plugin manifests. At session launch, Wework creates an isolated adapter for the selected harness
and translates Skills and MCP servers into that harness's native configuration. Persistent plugin
data is isolated by plugin rather than copied separately for every session.

Every local harness session also receives the `wework_browser` MCP server and its companion Skill.
The AI uses those controlled tools to open, inspect, and operate the Wework built-in browser
without launching an external browser. Restored sessions reuse the plugin set recorded when they
were created, so restarting Wework does not remove their plugin capabilities.

<a id="standalone-skills"></a>

## Manage standalone skills

Open **More tools → Plugins → Skills**. Filter by **All**, **Wegent**, **Enterprise internal** or **My skills**. **My skills** includes local imports. Cards retain the **Imported** or **My skills** label. Skills received under **Enterprise internal** are marked **Shared by others**. Manage bundled skills through their parent plugins.

- **Install and use**. Select **Install** and review the source. Choose **… → Use skill** to start a new conversation with the skill selected. Add instructions and send. Use **…** to inspect the path, enable or disable a skill.
- **Manage by device**. Use the device menu to switch the **Installed** list. Creating, importing and installing skills still affects this computer. Open **Manage skills** to manage the selected device. Filter by enabled or disabled status or search by name, description or path. Changes apply to new tasks on the selected device. This computer also lists the project selected in the marketplace. Other Wework clients expose only their available skills. Change their settings on the corresponding computer. Refresh the device list or switch devices if a device is offline. Select **Back to skill marketplace** to return to the previous search and filters.
- **Create and edit**. Choose **Create → Create skill** and enter a name, description and instructions. You can also import a directory, ZIP or Git repository. Review scripts before installing. Personal installation is the default. Select **Choose code directory** in the device menu next to the title, then choose the project scope in the preview to install under `.agents/skills`. **… → Edit skill** preserves the original identifier and accompanying files.
- **Share**. Choose **… → Share skill** on a created or imported skill. Find people or departments and check the recipients. Targeted plugin permissions cover the name, description and instructions in the preview. Remove sensitive text before sharing. Scripts, attachments and local configuration are excluded. Recipients install from **Enterprise internal**. Share again after editing to update the published version. **Only me** stops future downloads. Local copies remain available.
- **Download from Wegent**. Sign in to browse available skills or search the marketplace. The list filters out known incompatibilities and likely or confirmed access denials. Open details for setup requirements. **Install → Download and preview** checks access and inspects MCP, Chat Shell Provider and script declarations. Preview does not run scripts. Additional tools or authorization may still be required.
- **Update and remove**. Use **… → Review and update** to check Wegent versions. Updates stop if local files changed. **Uninstall** or **Delete skill** removes the local directory including edits. Previously shared versions remain available. Change visibility to private first to stop sharing. Creating or editing does not automatically upload skills. Installing, toggling or removing does not change web installations, activation or default bindings.

## Use a skill in a task

Type `$` or `/` in the composer to choose a Skill, or name the Skill in your request. Wework supplies its instructions to AI for that task.

After installing a Skill in a Codex conversation, type `$` again to open the refreshed Skill list in the same conversation.

The collaboration home uses the same slash picker when creating an Issue task. Skills become selectable once their catalog is available, without waiting for plugin icons to load.

### Inspect and toggle individual Skills

Open **More tools → Plugins → plugin details → included capabilities** and select a Skill to read its instructions and invocation. When installed and manageable, toggle individual components on their capability rows or use Disable/Restore at the bottom of Skill details. Disabling a component differs from disabling its whole plugin.

**Run Skill** requires an installed, enabled Skill and no pending start request. Review the resulting task flow before continuing; running it does not authorize external services. Global settings currently has no **Coding → Skills** page; do not follow the obsolete unified-directory migration UI instructions.

### Mini-program experience links and QR codes

In **Applications → Mini Programs**, a row offers **View QR code** and copy-link actions only when experience access is supported and an experience URL exists. Open the code for scanning or copy the URL and inspect success feedback before sharing. Missing URLs/capabilities show an empty value; do not look in site-publishing menus for this code. Close a failed QR dialog and inspect the link; confirm audience and the mini-program's access restrictions before sharing.

### Run a connector generated by a task or assistant

If an event source is missing, ask a task or assistant to build a connector. It can run without installation in the scope of that task or assistant. Desktop execution opens the native confirmation directly. For a cloud device, select **Review connector** in the original conversation and check the version, SHA-256, and scope in the native dialog. The execution device verifies and starts the frozen package after approval. Later workspace edits leave the approved package intact.

To reuse a connector across devices or conversations on the same account, publish and install it through the plugin marketplace. Confirm the release version and SHA-256 during installation. Each device verifies the package against that confirmation before activating it. Confirm again when switching to a new release.

### Add a custom plugin marketplace

Open **More tools → Plugins → Create → Add plugin marketplace**. Enter a GitHub shorthand, HTTPS/SSH Git URL or local directory as **Source**. Optionally set **Git reference** (otherwise the main branch) and **Sparse path** (currently also displayed as **稀疏路径**), then select **Add marketplace**. Leave optional fields empty unless you need a particular revision or subdirectory.

Correct validation errors in the form; Cancel/Close adds nothing. Adding a source does not install every plugin in it. Still review contents, trust prompts and execution device before installation. Private repositories use that device's native authentication; do not paste access tokens into the source field.

### Edit site information

Open **Applications → Sites → row … → Edit site**, change the title/custom domain prefix and select **Save**; Cancel discards changes. Prefixes are lowercased and the field accepts lowercase letters, digits and hyphens. Resolve conflicts or save errors shown in the dialog rather than clicking repeatedly. Availability depends on edit capability, not collaborator-management or access-management rights.

### Copy a shared plugin into personal plugins

When viewing a plugin as a sharing recipient, **… → Copy to my plugins** is available only if copying is allowed. Success imports a personal copy and opens its details; this is not copying a name or link to the clipboard. The action is disabled while preparing the copy, and failures appear on the plugin page. If it is absent, check recipient status and copy permission: access to use a plugin does not imply permission to copy it.

### Query site visit data

<a id="site-analytics-controls"></a>

Open **Task → More tools → Applications → Sites → site-row … → View visit data**. The entry appears only when the site's capabilities allow it.

1. Choose start/end dates and select **Query**, or choose **Last 7 days** / **Last 31 days**.
2. Dates use Beijing time (UTC+8), include both endpoints, span at most 31 days and cannot be reversed or in the future.
3. Inspect **Page views (PV)**, **Unique visitors in range (UV)**, daily trends and the daily table. Range UV is independently deduplicated, not a sum of daily UV.
4. If today is included, note the incomplete-data warning. No visits differs from a failed query. Contact an administrator when reporting is unconfigured; follow retry guidance for rate limits, timeouts or loading errors.
5. Close to return to the list. Querying statistics neither publishes the site nor changes access permissions, and does not imply visitor-identity details are available.

## Development and migration

If you need to build plugins, migrate open-source plugins into the Wework marketplace, or understand how the cloud catalog relates to local Codex installs, read the [Plugin Marketplace Developer Guide](./developer-guide/wework-plugin-marketplace-dev.md).
