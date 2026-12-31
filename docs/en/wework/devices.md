---
sidebar_position: 7
---

# Devices and cloud work

<!-- ui-source: src/components/settings/ConnectionsSettingsPage.tsx -->
<!-- ui-source: dsh/ui-cloud-work/src/ConnectionsDeviceSettingsPage.tsx -->
<!-- ui-source: dsh/ui-cloud-work/src/CloudWorkPage.tsx -->

In the full desktop workspace, open **My devices** from the [bottom status bar](./workbench.md#workspace-status-bar) to check each device’s status or select **Add device**.

- If this computer is your only device, choose **Account and settings → My devices**. Open the menu by clicking your username or email on the left. If signed out, click the arrow beside **Sign in to Wegent**. With a local-only account, click the profile icon.
- If you have another computer, a remote device or a cloud device, click the cloud beside **Plugins** on the left. It counts other online devices, including busy ones, and excludes this computer and offline devices. If all other devices are offline, the cloud shows **0** and still opens the list.

Once connected to the cloud, select **Cloud work** at the bottom of the **My devices** popover to manage devices. If the popover shows a sync error, open **Task → More tools → Cloud work**. If the device list on that page fails to load, click **Retry** beside the error message.

A failed refresh preserves devices already loaded for the current connection. Switching cloud accounts clears the previous account’s list.

## Filter and manage devices

Open **Task → More tools → Cloud work**. Select a device in the list to see its details on the right or below the list in a narrow window. **Online** includes busy devices and keeps restart progress visible. Choose **Offline** to manage disconnected devices or **All** to see both groups.

Click **Plugins & sign-in** in device details to [check plugins, app accounts and Skills](./plugins-and-skills.md#device-management). The same action is available for cloud and remote devices listed under **Settings → Connections**.

Use **Type** beside search to filter by cloud device, remote device or registered computer. Menu counts are totals by type. Choosing a type preserves the selected status. Status counts reflect the type and search text. Choose **Any type** to remove the type filter.

Search within the selected group by the start of a name, ID or IP address. You can also enter a word from a space- or hyphen-separated name, such as `b3d02` in `macOS-Device-b3d02`. Clear the search to restore the group. Devices and cloud projects each show up to six rows per page. Use the arrows below each list to change pages. Filtering devices leaves the project list and open terminals intact.

In **Cloud work**, select another computer, cloud device or remote device. Toggle **Show projects from this device on this computer** in its details. Projects from all accessible devices are shown by default. Turn the switch off to hide that device’s projects in the sidebar and cloud project list. Turn it back on to restore them. This preference is local to this computer and cloud account. It does not delete projects, stop tasks or change remote access.

Open **Task → More tools → Cloud work**. **Connection settings** at the top right opens **Settings → Personal → Cloud connection**, not a project's execution-environment page.

When signed out, the page shows **Local mode**. The **After connecting** row lists the available cloud features and provides the **Connect cloud** action. After sign-in, the **Connected to cloud** row shows the domain, account, and device count.

| Feature                       | Steps and result                                                                          | Conditions and limits                                                                      |
| ----------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Connect/disconnect Wegent     | Authorize and connect on the cloud connection page; disconnect with its connection action | Preserves local projects/conversations; model/device lists change with connectivity        |
| Add device                    | Add device → type → wizard                                                                | Remote Docker commands contain credentials; run securely on the target machine             |
| Status, resources and version | Check the status, version and usage in the selected device’s details                                                       | Offline differs from a loading error; inspect errors first                                 |
| Terminal / IDE / Desktop      | Choose an available action in the selected device’s details                                                       | Runs on that device, not an arbitrary directory on this computer                           |
| Connection information        | Device actions → connection information                                                   | Do not copy credentials into chat or public documentation                                  |
| Restart device             | Choose Restart device in the device menu or select the Update available badge, then review the confirmation                                          | Temporarily goes offline; wait for progress and recovery rather than submitting repeatedly |
| Delete device                 | Device actions → delete, verify target and confirm                                        | Neither a backup nor deletion of remote project directories                                |
| New project                   | Cloud work → New project → device and directory                                           | Cloud sign-in does not automatically select cloud execution                                |

In **Cloud work**, select the device, choose the pencil beside its name in the details, enter a name, and save. You can rename registered computers, remote Docker devices, and cloud devices on the connected account, including offline devices.

In **Cloud work → Offline**, select a registered computer and select the trash icon in its details, then select **Confirm deletion** to remove its registration. The action is hidden for the current computer and for online computers. A computer may register again when it reconnects.

If a project task is queued, awaiting approval, or waiting for the device to connect, wait for it to finish or cancel it before removing the offline computer. A task that has been claimed, is running, or is awaiting cancellation blocks removal unless its execution lease has expired. A missing expiration time still blocks removal. Removing the registration preserves task history.

Wework manages a local execution environment for local projects, conversations, Codex, and local models. Closing the window to the tray keeps local tasks running; quitting the application stops Wework-managed local processes.

## Stop or resume assistants on a device

After signing in, open **Task → More tools → Cloud work → Assistants on this device** and check the default assistant’s current execution device. This section stays above the device list. Filtering or selecting devices leaves the assistant binding unchanged. If an arrow appears next to the device name, select the name to clear filters and locate that device. Confirm **Stop all assistants on this device** to stop the default and added assistants and cancel running and queued assistant tasks on that device. Other devices keep running. Use the same section to resume intake after the device has stopped. For offline behavior and retained work, see [Execution devices and legacy recovery](./personal-stand-in.md#instance-binding-and-stopping).

## Access this computer's tasks from a phone or another computer

On the computer that should execute tasks, open **Settings → Personal → Cloud connection** and enable **Allow remote access to tasks on this computer**. The switch defaults to off and is stored only on that computer. Other devices signed in to the same account cannot change it.

If local settings fail to load, the switch stays disabled. Click **Retry** beside the error to read the settings again. Changing the interface language does not interrupt a pending save.

Once enabled, phones and other computers using the same account can select this online computer to view, create, and continue its tasks. Operations execute on the selected computer. Each installation manages its own switch independently, and the current computer is not duplicated in its own remote device list.

To edit the last message in one of this computer's tasks, open the task on this computer.

Turning the switch off blocks subsequent remote task access. Keep Wework running and connected to the cloud on the target computer. This setting does not additionally expose device terminals or IDE access.

## Connect to Wegent

<!-- ui-source: src/pages/LoginPage.tsx -->
<!-- ui-source: src/pages/OidcCallbackPage.tsx -->
<!-- ui-source: src/pages/WeworkAuthorizePage.tsx -->

<a id="cloud-device-identity"></a>

Disconnecting in **Settings → Personal → Cloud connection** clears your session and keeps the encrypted device identity already saved for that cloud.

- **If saving fails**, unlock your system keychain and select **Retry saving**. If the identity has never been saved separately, cancelling the retry discards it. The next sign-in creates a new identity and plugins may need authorization again.
- **If reconnecting reports an unreadable identity**, cancel sign-in, unlock the keychain and try again. Choose **Reset device identity** only if recovery fails. A successful sign-in that returns a refresh token replaces only that cloud’s identity. You may need to authorize plugins again after a reset. Older servers that issue only an access token cannot complete the reset.

### Login and authorization return

Depending on deployment, the authorization flow may show password login or the organization's OIDC button. Administrator password setup appears only when the service requires initial administrator setup; ordinary users should not initialize an administrator account.

Choose the offered login method and follow it. The app handles OIDC callbacks; do not manually enter code, state, tokens or callback addresses. Return to Wework after its authorization-success message. Opening the website or signing in alone does not prove the device connection completed. Restart from the original connection entry after an error, preserving its message without sharing credential-bearing links in chat.

Select **Connect to cloud**, enter the Backend address supplied by your team, choose **Authorize and connect**, and approve Wework on the authorization page.

The workbench then includes server models, cloud devices, and remote devices. Disconnecting does not remove local projects or conversations.

## Cloud and remote devices

<a id="cloud-device-upgrade-reminder"></a>

### Bookmark a cloud IDE

On deployments with an IDE proxy, wait for the IDE to load and bookmark the final `/ide/` or `/ide/project/<id>/` address. Avoid saving or sharing launch links containing `token`. When the session expires, reopen the bookmark and sign in to Wegent if prompted. Device bookmarks retain the working directory. Project bookmarks use the current device binding and project directory. The device must be online and the browser must accept cookies for the proxy.

Set Executor's `DEVICE_IDE_PROXY_ORIGIN` and Web's `RUNTIME_DEVICE_IDE_PROXY_ORIGIN` to the HTTPS proxy origin used by Backend for launch links. Set Executor's `DEVICE_IDE_WEB_ORIGIN` to the Wegent Web HTTPS origin. The proxy must strip the device prefix, set `X-Forwarded-Host`, `X-Forwarded-Proto` and `X-Forwarded-Prefix`, and restore the prefix on root-relative redirects and cookie paths.

### Cloud device upgrade reminder

The deployment sets a single reminder threshold in `CLOUD_DEVICE_UPGRADE_THRESHOLD`. For example, with a threshold of `2.0.4`, the desktop app prompts on a device running `2.0.4` or earlier when the environment has published a newer version and you send a task to that device, message an assistant running on it, open its cloud terminal, or access its cloud workspace. Opening Wework, restoring a project, browsing history, and working locally do not prompt. Each device prompts at most once a day per account in this desktop client. The automatic reminder appears only while the window is visible, no restart confirmation is open, and the device is not restarting. Sending an assistant message proceeds without waiting for a dialog choice.

Choose **Not now** to continue without restarting. The project row keeps its **Upgrade needed** badge. Use **Upgrade needed** next to the composer or **Restart to upgrade** in the dialog to use the existing restart flow. Wait for running tasks to finish. The desktop app verifies the version reported by the device after reconnecting.

If devices or cloud projects fail to load, select **Retry** in the affected list. Previously loaded items remain visible.

In the desktop app, **Task → More tools → Cloud work** includes local recovery guidance at the bottom of the page. The current Wework app manages local execution. For incompatible local versions, select **View local version** to open **Settings → Personal → About**, use the existing update controls, follow any upgrade and restart instructions, then select **Assistants** in the sidebar to reload the assistant conversation. This entry remains available without cloud devices or a cloud connection, but is hidden in web browsers. Selecting it only navigates; it does not install or restart anything automatically.

When the cloud connection is available, select **Cloud work** in the sidebar to open its dedicated page instead of General settings. The page combines:

- Computers registered to the connected account. The desktop app marks **This computer**.
- Cloud and remote device status, executor version, terminal, IDE, and other device actions.
- CPU, memory, and disk usage for cloud devices, plus connection details, restart, and delete actions. During a restart, the device briefly goes offline and running tasks may be interrupted, including tasks on other devices in the same sandbox. The page reports progress until the device reconnects. Check the Executor version reported after reconnection. Restart requires a deployment-provided implementation. The app reports when restart is unavailable.
- Projects associated with cloud or remote devices. Selecting a project returns to the standard task workbench with that project active.

Use **Connection settings** in the page header to open **Settings → Connections**. **Add device** opens the same settings page and starts the add-device flow. **New project** returns to the standard project creation flow, where the user chooses a device and a project directory on that device.

Select an online cloud device when creating a project or task. Its files, terminal, and commands stay on that device.

To add a self-managed machine, open **Settings → Connections → Add device**, choose a remote Docker device, and run the generated command on the target host. Treat the generated command as a credential.

New blank projects and Git clones default to `/home/wegent/.wegent/workspace/projects`. The generated Docker command mounts `/home/wegent/.wegent` and `/home/wegent/.wecode/wegent-executor`. Reuse those volumes when recreating the container. Outside those directories, Wework reminds you to check custom mounts and still lets you create or open the project.

If the project terminal reports a missing folder, open a terminal from the device details and check the mounts and project path. Restore files from the original volume, old container or backup, or clone the repository again and open the restored project. Creating an empty directory cannot recover uncommitted changes.

### Device-side backend address resolution

The startup command writes the backend address into the device's environment (`WEGENT_BACKEND_URL`, `WEGENT_SOCKET_URL`). At runtime the Executor only reads the device's own configuration and never consults the backend's configuration. The `backend_url` resolution order is:

1. Device environment variables (`export` in the process script or `docker run -e`).
2. The device config file `$WEGENT_EXECUTOR_HOME/device-config.json`.
3. Self-healing derivation: when `backend_url` points at loopback (`localhost`, `127.0.0.1`, `::1`) and `socket_url` does not, the Executor derives `backend_url` from `socket_url` (`ws`→`http`, `wss`→`https`, preserving the port). A working Socket.IO connection proves the address is reachable, so devices provisioned with an early command that baked in `http://localhost:8000` recover after an Executor upgrade without regenerating the command.

When running a self-hosted backend, set `WEGENT_BACKEND_PUBLIC_URL` (and `WEGENT_SOCKET_URL` when it differs) to an address reachable from devices so newly generated commands carry the correct address.

<a id="copy-task-to-device"></a>

## Continue on another device

Enable **Settings → Personal → General → Experimental features**. In an editable task that supports copying, select **More (…) → Copy to another device** in the title bar. Choose a project workspace on the target device and click **Copy**. If the task is running, **Stop and copy** stops the current response before creating the copy on the target device.

<a id="collaboration-device-defaults"></a>

## Collaboration defaults and offline registrations

Choose an online device under **Collaboration → Agents → Execution devices → Personal default environment**. Changes save immediately. You can also use **Settings → Personal → Cloud connection → Personal default environment**, including in local mode. If the saved default is unavailable, select **Clear default device**. The options include online devices only.

When you start a standalone task from the task sidebar, the default device is preselected if it is online and supports standalone tasks. You can still choose a different device. When connected to the cloud, private bot chats such as DingTalk use the account default if no device was specified. When you delegate a project Issue manually and the Agent allows device selection, an unspecified device comes from the authorized project pool unless an existing binding applies. If you choose only a model, the device must support it. If you choose only a device, its default model applies. Fixed Agent settings still apply. If no default model can be determined, choose a model.

Creating an agent requires no fixed device or model. By default, sharing gives recipients only the agent definition. The owner can offer a device and a model separately to each recipient in [Access and sharing](./projects.md#agent-access).

- **Delegate to your own agent.** When delegating an issue outside a project to your own agent, you can change the environment and model for this run. After switching environments, choose a model available there. The agent’s saved settings stay unchanged.
- **Delegate to a shared agent.** Open **Collaboration → New issue → Assignee → Agents**, choose an agent, and check which resources it provides. Select only what is missing. If you need both, choose a device first and then a model it supports.
- **Someone uses an agent you shared.** For example, if you offer Sam only a model, Sam supplies a device. If you offer Alex both a device and a model, Alex can confirm both choices.
- **Offer resources to everyone.** Select **Everyone** under **Access and sharing → Specific recipients → Add recipient**. Both device and model default to **None**. Selecting either on this row and saving lets every signed-in user on this instance use that resource through the agent. To limit access, choose the resource on the row for a specific person or group instead.
- **Project issues.** For a manual run, choose your own device or one authorized for the project. Project automation uses only project-authorized devices. An invitation shares the agent definition with the selected project only. To provide a device or model, the agent owner selects the project under **Access and sharing → Specific recipients → Add recipient → Project**, chooses resources and saves permissions. Grants to people, Wegent groups or everyone do not transfer to projects.

To receive tasks from the cloud on a computer running Wework, the device owner must enable **Allow remote access to tasks on this computer** under **Settings → Personal → Cloud connection** on that computer. This switch defaults to off. Offering a device through an agent leaves the switch unchanged.

If the app cannot identify your computer, select **Retry** or choose another available device.

These choices apply to new tasks started from the current issue details and leave personal defaults unchanged. If the assigned agent changes before you send, check the new agent’s device and model and send again. Confirm your choices again after closing the details or restoring a draft.

Permission to use or maintain an agent alone does not grant access to devices or models. **Device included** and **Model included** show which resources the agent provides for you. Existing fixed bindings retain their original scope. Wework checks access and availability on every run. If a required model is missing, select **Retry** in the delegation form or new issue conversation to reload the settings and model list. If it remains unavailable, check the connection or contact the agent’s owner.

When you select a project workspace in a new conversation, the task runs on that workspace’s device and the model list updates to match. If the Agent requires a specific device, choose a workspace on that device. If an independent issue still has an earlier device selection, choose **Use the new fixed device** to continue.

For a project issue, check authorized devices under **Project settings → Run settings**. In the issue form, adding a device under **Project device access (applies immediately) → Choose or add a device** grants project access even if you later cancel the issue. See [Project run settings](./projects.md#project-run-settings).

The directory and available choices show online devices only. If a pending Issue-form selection becomes unavailable, its name remains visible with an Unavailable label, so the displayed choice stays explicit. Concurrent application installations on one computer may have separate entries; local and registered views of the same Runtime are joined. Offline registrations older than seven days are automatically deactivated only when they have no queued or running work. Tasks and execution history are retained. Failed status reads never permit cleanup; legacy records without a known last-online time begin their retention period when first observed offline.
