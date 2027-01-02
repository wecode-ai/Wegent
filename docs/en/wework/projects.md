---
sidebar_position: 3
---

# Projects and workspaces

<a id="project-controls"></a>

On the Wegent website, use **Copy web link** in a cloud project or Issue header. Wework shows both **Copy web link** and **Open in browser** when the connection provides a website address. On the web, choose **Open in Wework** to return to the desktop. Links preserve the workspace and project and require existing access. Local projects have no web actions.

<!-- ui-source: ../packages/collaboration/src/project-manage/ProjectSettingsPage.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/GroupConfigurationView.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/GroupCreationDialog.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/GroupRulesSection.tsx -->
<!-- ui-source: ../packages/collaboration/src/project-manage/AutomaticProcessingDialogFooter.tsx -->
<!-- ui-source: ../packages/collaboration/src/project-manage/ProjectEnvironmentConfiguration.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/ResourceCatalogPage.tsx -->
<!-- ui-source: ../packages/collaboration/src/templates/CollaborationTemplatePage.tsx -->
<!-- ui-source: ../packages/collaboration/src/milestones/MilestonesPage.tsx -->
<!-- ui-source: src/features/todo/WeworkCollaborationPlatform.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/CollaborationPlatformNavigation.tsx -->

### Connect an external agent

<a id="external-agents"></a>

Cloud project administrators can open **Project settings → Project members → Invite agent → Connect external agent**. Enter a name and select a connection type.

- **A2A 1.0 (JSON-RPC)**. Enter the Agent Card URL and a bearer token if required. Saving verifies the endpoint and protocol. Mention the agent in an Issue to send text. The sender can mention it again in the same thread to provide input, or select **Cancel task** and wait for the service to confirm.
- **HTTP hook and callback**. Enter the hook URL, select the HTTP method and body format, and adjust the template for the service. Presets cover JSON, XML, form data, and plain text. Keep the callback URL, callback credential, invocation ID, and delivery ID in the payload. Save, then mention the agent in an Issue to trigger it.
- **WebSocket worker**. Save and copy the connection URL and the credential shown at creation. Start the Worker in the external system. Invocations queued while the Worker is offline are available for up to one day. A running Worker can continue the same reply after a short disconnect.

Project members can follow progress, incremental output, and the final status in the Issue. See the [external agent protocol](./external-agent-protocol.md) for deployment and integration examples.

## Open an Issue by reference

<a id="open-issue-by-reference"></a>

Choose **Collaboration → My work → Find issues** or the magnifying glass above the sidebar in Collaboration (**Search issues**), enter a full reference such as **WEG-123**, then click **Open Issue** or press **Enter** to query and open an accessible Issue directly. Opening its project or loading the board first is unnecessary. **⌘K (macOS) or Ctrl+K (Windows/Linux)** opens the same entry. Failures show the cause. Check the reference, access, or connection and retry. Changing the reference or closing the dialog prevents stale navigation. If the same reference exists locally and in the cloud, results show Local or Cloud so you can choose the intended source. A failed source remains visible alongside successful matches and prevents automatic navigation. Choose a known result explicitly or query again. Switching accounts or backend addresses invalidates old lookup results. Press **Esc** to close. The personal task workspace also offers a magnifying glass at the top of its expanded sidebar for loaded-item search, including **#123**, **123**, and Issue IDs.

## Collaboration groups and global resource catalogs

<a id="workspace-resource-controls"></a>

The **Collaboration** tab counts open issues assigned to you under **Assigned to me**, including local projects, cloud projects and independent issues. Opening an issue leaves the count unchanged. A **+** after the number indicates a partial count.

Open **Collaboration** on the desktop. Select **My work** in the sidebar. Choose **Assigned to me**, **Participating** or **Created by me** at the top of the content pane.

**Projects** lists local and cloud projects. Select **Browse workflows** in the header to preview and reuse team roles. From an open project, select **Projects** next to its name to return to the list. Open **Agents** to find or manage an agent, delegate work or view **Execution devices**.

In **Collaboration**, workspaces start under **Collaboration groups**. Click **+** beside that heading to create a personal group at the same level. Open **… → Move to group** on a workspace and select a destination or **Create group and move here**. The workspace moves with its projects. You can undo the move. Use **…** beside a custom heading to rename or delete it. Deletion returns its workspaces to **Collaboration groups**.

Click the gear beside a heading or choose **… → Manage groups** on a workspace to reorder peers, pin them or uncheck them to hide them. The default group remains available. **Reset layout** returns all workspaces to the default group and clears manual order, group pins and hiding. It keeps custom groups and project pins. Click a heading or workspace arrow to collapse it independently. Layout changes are saved automatically for your account on this device. They do not change team membership, permissions or project ownership.

Open **… → Pin project** on a project row to move it to **Favorite projects** near the top of the sidebar. Choose **Unpin project** in the same menu to return it to its original group. You can pin local and cloud projects. Pins are saved for the current account on this device.

Under **Collaboration groups**, select **Personal group → … → New project**. New collaboration projects are stored in the cloud. If prompted, sign in and select **New project** again. **Personal group → … → Group settings** opens the corresponding personal group for your account. Project storage and the device that runs tasks are independent choices.

Select the arrow beside a group to expand or collapse its projects. The project list scrolls independently. The project picker on the home page fits the window and scrolls internally. People who only have project access can open that project directly. Seeing the parent group name does not grant access to the group.

### Delegate an issue or invite an Agent to a project

<a id="agent-invitation"></a>

<!-- ui-source: ../packages/collaboration/src/project-agent-config/AgentInvitationPage.tsx -->

1. Open **Collaboration → Agents → Discover** and browse cloud agents you can access or search by name, public description or maintainer. Each category previews up to four agents, ranked by distinct tasks successfully executed in the last 30 days. Repeat runs count once. Counts may lag by about an hour. Select **View all** beside a category heading to see the rest. To manage local agents, switch to **I maintain**. **Shared with me** lists agents shared with you, your Wegent groups or everyone. Wework hides personal cloud agents that use runtimes the desktop editor does not support, such as Chat. Select both **Device included** and **Model included** to find agents that offer both resources to you. Access and availability are checked at run time.
2. In **Discover** or **Shared with me**, select an agent card to view details. Depending on your permissions, you can **Delegate once**, **Invite to project** or **Manage**. When delegating, describe the outcome or select **Use example** to insert the agent’s first quick phrase and edit it. The project, collaborators and due date are optional. Start the task from the saved issue.
3. For ongoing work, select **Invite to project**. The invitation page shows the selected agent at the top. Find and select a project, check the sharing scope, then select **Add to project**. If the project list fails to load, select **Retry**. Local agents can join local projects.

#### Contact an agent in an independent issue

<a id="agent-collaboration"></a>

1. Open a saved cloud agent under **Collaboration → Agents → I maintain**. Check the owner or group under **Basic profile → Ongoing collaboration**. Authorized maintainers can select **Enable collaboration**. This takes effect immediately and preserves existing sharing, resource grants and project bindings.
2. If you have delegation access, open the profile under **Discover** or **Shared with me**, check the scope and select **Contact agent**. Create an independent issue. Choose an online device and cloud model or use the resources offered to you, enter a message and select **Send**. Work begins when you send the message. **Delegate once** remains available separately.
3. Reopen the independent issue in **My work** and select **Contact agent** to review the result and follow up. Use **Previous result** to step through your own requests to that agent in the issue, including one-time runs and failed attempts. Select **Latest result** to return. For older records, you can only follow links saved before the upgrade. Changing the instance, device, model or grant starts a fresh conversation. Work in a project uses that project's permissions.
4. To retire the address, return to **Basic profile → Ongoing collaboration**, select **Disable collaboration** and confirm. Re-enabling creates a new address. Verify the new recipient before sharing anything. You can still delegate once on earlier servers. After the server upgrade, select **Refresh** to check the recipient and results without sending a message.

#### Manage project invitations

- **Owners** configure each cloud agent under **Access and sharing → Project invitations**. Approval is required by default. Choose the model and environment to offer independently. Clearing **Require my approval for each invitation** allows project managers with shared access to join under those terms. Offered resources consume the provider’s quota. Personal, group and everyone grants do not transfer.
- **Project managers** can start from project members or an agent profile. Choose **Review invitation** for a shared agent. Check the project, agent, model and environment. The project supplies unchecked resources. Pending invitations do not allow assignment. Withdraw them in project members or revise and resend a declined request.
- **Owners** review requests under **Agents → I maintain**. The badge counts unread invitations. Opening one marks it read. Accept the whole agreement or decline and ask the requester to revise it. Accepting gives the owner no project membership.
- Under **Manage → Projects and versions**, join a project, review invitations, inspect current resources or leave. Managers can also remove the agent from project members. Leaving revokes that project’s binding and offers, requests cancellation of running work and preserves history. The next invitation from that project requires approval. Other projects retain their rules.

### Create and manage an agent

<a id="agent-management"></a>

<!-- ui-source: ../packages/collaboration/src/agent-form/AgentManagementPage.tsx -->

Select **Collaboration → Agents → New agent** to create a cloud agent. Sign in to your cloud account if prompted. The last project you visited has no effect on where the agent is saved.

Use **Saved in** to store the agent in your personal resources or a Wegent group. **Maintainers** shows who can maintain the agent. Select it to open **Access and sharing** and add people or Wegent groups.

In a local or cloud project, open **Project settings → Project members** and select **Assistants** while creating or editing an agent. For a new agent, fill in the basic profile and select **Create agent to add collaborators**. This saves the agent and opens the role editor. Assignments apply only to the current project.

When adding an existing agent, select **Configure environment and model** to choose project resources. The person who added the agent can change these settings under **Project members → More** with project management access. You can select an offered device and model independently. The choices apply only to this project.

Under **Assistants**, select a role to see **Run model** below **Default assignee**. If you can edit the assigned agent, you can override a fixed model and select **Save role**. All roles assigned to that agent within this team share the override. Select **Use project settings** to clear it.

Select a card under **I maintain** to edit an agent. Creation and editing share the same page, with controls based on your permissions. Existing local agents stay on this device.

- In **Basic profile**, enter a name, category and public description. Owners can also configure instructions, skills and tools. New agents have no fixed device or model. You can offer resources separately to each recipient. After saving, select **Delegate work** if available.
- Expand **Skills and tools** and select **Bind to Agent**. Under **MCP services**, select **Add service** and enter a name and HTTP or HTTPS URL. To add several services, choose **JSON configuration**. Select **Apply** and save the agent. Edit or remove existing services individually.
- The provider determines authentication requirements. For HTTPS URLs without user information, a query or a fragment, the editor reads public OAuth resource metadata automatically without signing in or sending configured headers. OAuth support does not establish account authorization. Advanced settings display ordinary header values and mask common credential fields. JSON shows the raw configuration. Missing metadata or a cross-origin restriction does not establish anonymous access.
- In a connected WeWork client, an address without custom headers can match a single visible OAuth app. Choose **Use this app**. If the app is disconnected, select **Connect app**, approve in the browser, then return and save. You can also save first and reopen the service later. Disconnecting affects every agent using your connection. Recipients can authorize their own account under **Collaboration → Agents → Shared with me → Agent details → Manage my connections**.
- If there is no matching app and the public HTTPS service supports OAuth discovery and dynamic client registration, choose **Add to my apps** and authorize your account. Sharing the agent passes only the service reference. Each recipient authorizes independently. Keep secrets out of the URL. Contact an administrator if the provider requires a pre-registered client.
- For organization apps, use the corresponding connector and sign in when prompted. For custom services, expand **Advanced · Request headers** if required. Review the destination and fixed credentials before sharing because shared runs may reuse those credentials. Send Wegent task identity only to trusted services. The service checks the actual permissions.
- Open the agent details and select **Manage → Assistants**. This agent leads the work and appears at the root of the tree. It can work alone or delegate parts of an issue to collaborators before delivering the result. If the agent has no project or existing workspace binding, select **Invite to project** and choose a project you manage. Then configure the collaborators for that project on the agent page.
- If you can manage roles, select **Add collaborator** under **Collaborators**. Enter a **Role name** and **Deliverables**. Choose a colleague or another agent as the default assignee, or keep **Unassigned**. Select **Add collaborator** for a new role or **Save role** when editing one. Confirming removal also clears related stage assignments.
- **Projects and versions** shows linked workspaces and the current version. If authorized, you can also invite the agent to a project here.

#### Create an agent from an assistant

<a id="agent-from-assistant"></a>

Sign in to your cloud account in the desktop app to create an independent agent from your own assistant. The copy reuses its name, instructions and any skills and plugins available at the destination. Edits leave your assistant unchanged. Conversations, memory, personal connections and permissions stay private.

- **Start with a new agent.** Open **Collaboration → Agents → New agent**, select **Import assistant** and choose a personal assistant you can access. If you have a draft, select **Replace** to overwrite the name and instructions. Review **Saved in** and the instructions, then select **Create Agent**. Find the new agent under **I maintain**. You can save it in your personal resources and share it later.
- **Create and share directly.** Under **Assistants → Personal assistants** in the sidebar, right-click the assistant and select **Create a group or project agent**. Under **Save location and group access**, choose a group you can publish to. Alternatively, keep **Personal resources** and use **Add to cloud project** to choose a project you can manage and share with. You can select both. For a group alone, keep **No project**. Select **Create and share** to return to Assistants. Select **View agent** in the confirmation to open the new agent.

Review the instructions for private information before saving. The form lists and skips missing or unauthorized skills and plugins. Install the plugins or obtain access, then select **Check again**. If a group becomes unavailable, choose another group or check again after access is restored. If the agent was created but sharing or adding it to the project failed, check your access and connection, then select **Resume sharing**. This retries only the unfinished steps and leaves you with one agent.

For the reverse workflow, see [Add an assistant from an agent](./personal-stand-in.md#assistant-from-agent).

### Give someone access or add a maintainer

<a id="agent-access"></a>

As the administrator (owner) of a cloud agent, open **Access and sharing** or select **Maintainers** in **Basic profile**. A Wegent group (namespace) is separate from the collaboration workspace that contains projects. For either type of access, choose **People** to search by name or email, or **Groups** to search for a Wegent group. You can choose groups you own or where you have Developer access or higher. When a member leaves, they lose access through that group.

| Access | Where to grant it | What recipients can do |
| --- | --- | --- |
| Use | Who can use → Specific recipients → Add recipient | Find the agent and delegate work without editing it |
| Maintain | Maintainers → Add maintainer | Delegate work and edit only the name, category, public description and additional instructions |

To let every signed-in user on this Wegent instance find the agent and delegate work, select **Everyone** under **Who can use → Specific recipients → Add recipient**. This grants use access only. Add people or Wegent groups separately as maintainers.

Additional instructions apply to this agent alone. The owner controls the base prompt, skills and sharing. By default, you share only the agent definition. Recipients cannot see your model keys.

Creating an agent also saves the selected permissions. If the agent was created but sharing failed, choose **Retry**. When editing an existing agent, select **Save permissions** separately. Saving the profile leaves pending access changes unsaved.

### Who provides the device and model

In **Access and sharing**, add a recipient, then set **Provide device** and **Provide model** independently on their row. If you select **None**, recipients supply that resource themselves unless another grant covers it. They can use the resources you offer only through this agent.

| Scenario | What to do | Result |
| --- | --- | --- |
| Work on your own issue | Keep **Only me** and confirm the device and model when delegating | Your device stays private |
| Share with colleagues | Under **Specific recipients**, offer both resources to Alex and choose **None** for both on Sam’s row | Alex can use your resources. Sam receives only the agent definition unless another grant provides resources |
| Let everyone delegate work but offer your computer only to Alex | Keep both defaults at **None** on the **Everyone** row. Add Alex and choose the device only on Alex’s row | Alex can use this computer through the agent. If you select a device or model on the **Everyone** row and save, every signed-in user on this instance can use it through the agent |
| Offer Wegent group resources | Save the agent in a group and add a person or group. If you own the group or have a direct Owner role, choose personal resources or devices and models from that group | The save location determines which group resources are eligible. The recipient’s group, collaboration workspaces and other members’ private devices add no options |
| Run project work on your device | After the agent joins the project, the agent owner selects it under **Specific recipients → Add recipient → Project**, offers resources and saves permissions | Only that project can use this grant. Inviting an agent never carries over resources offered to a person, a group or everyone |

For an agent saved in a Wegent group, you can offer a personal device together with a model from that group. Check the source and ID below each name to distinguish resources with the same name. Changing the save location during creation clears previous group selections and keeps personal selections. If you switch back, select the group resources again. For a computer running Wework, the [device owner must also allow remote task access on that computer](./devices.md#collaboration-device-defaults).

For personal issues, Wework checks the device and model separately. For each, it checks direct offers first, then eligible Wegent group offers in ascending order of group ID, then **Everyone**. For example, Alex can use a model you offer to everyone together with a device you offer directly to Alex.

To withdraw one resource, choose **None** on the recipient’s row and save permissions. To revoke the entire grant, remove the recipient and save. Other grants remain effective. Switching to **Only me** or **Admin and maintainers** clears the recipient list, including **Everyone** and project grants, when you save.

When an agent runs a personal issue with a shared device or model, closing the delegation window leaves the run active. Reopen the same issue and agent to see the latest status and result. You can submit again when the run ends.

### Create a project and choose collaborators

Open a project to switch between board, table, calendar, Gantt, and milestones. Open an issue for details. Project managers can manage members and Agents in **Settings**.

For remote projects, **Choose a group** initially selects **Personal group**, or you can choose an existing group. The first use creates an independent personal group, which later requests reuse. Existing business groups and their projects are not adopted or moved. The add-folder button beside **Collaboration groups** creates a group. Switching groups preserves the project name and description and clears the previous group's member, agent, and template selections. Configure these again in the target group before creating.

When creating a cloud project, open **Project collaborators → Add collaborators** to select group members, or enter a name or email in the search field to find other existing users. After you select someone, the picker stays open so you can choose another result or start typing the next name. Selected people appear in the collaborator list and can be removed before creation. Clicking **Create project** grants project membership only, with the Developer role. Search failures display an error. Change the query to retry.

Start with the project name, then confirm its group, visibility and collaborators. Template discovery, member configuration and agent roles use views within the same creation window. **Back to project** or Escape returns to the previous configuration level while preserving the project draft. After selecting a template, the main form shows a template and role-count summary. Use **Configure collaborators** to adjust roles. Missing members are identified beside their fields. Complete and confirm the configuration before creating the project.

Templates supply defaults only for empty project names and descriptions. Existing content remains intact when you select, leave or remove a template.

If the model list fails to load while configuring agent roles, select **Reload models**. Your instructions and participants remain intact. You can also return to the project and create it without those role assignments.

Generated responsibilities appear as separate entries on individual lines. Streaming previews, editable results and the saved project draft preserve the same entry boundaries for review and editing.

If generation omits allocation principles or an execution workflow, the interface identifies the missing sections and keeps the incomplete preview, requirements and participants. It cannot be saved as a completed result. Generate again manually, or return to the project and continue with direct collaboration.

Use Tab to move between controls in the model picker and arrow keys to select a model. Escape closes the picker and restores the previous focus. Responsibility generation announces preparation, progress and completion. In the English interface, built-in template names, roles and default project content appear in English; personal and third-party templates retain their authors' original content.

Closing, canceling or pressing Escape on a creation form with unsaved content first offers **Keep editing** or **Discard draft**. An empty form closes directly. Returning from unsaved generated responsibilities also requires an explicit discard decision. This confirmation appears within the same creation window.

Cloud project names allow up to 100 characters and local project names up to 255, excluding surrounding spaces. If a name exceeds its limit, an inline message shows its length and the limit while preserving the input. Shorten the name to continue creating the project.

If a Git repository address has an invalid format, the creation window expands advanced settings, focuses the address and explains the problem beside the field. Correct the address to continue; the other project settings remain intact.

Select a group name to open its home and review cross-project operations and items needing attention. When the content exceeds the window height, scroll down in the main content area on the right to reach the remaining projects and items.

Collaboration groups manage membership and shared resources. Each agent defines the roles and deliverables of its assistants. Groups and projects have separate access controls.

| Feature                           | Entry and steps                                                                                                                              | Conditions and limits                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Agents and execution devices | Open **Collaboration → Agents** to browse agents or select **Execution devices** | Editing and deletion depend on your permissions |
| Group name/description            | Group-name … → Group settings → Basic information → edit → Save                                                                              | Requires group management permission; not project renaming                                                                  |
| Cloud group members               | Group settings → Collaboration members → Members → Invite → search/choose role → click result                                                | Clicking submits; role/removal actions request immediately and remain constrained by inherited membership/management rights |
| Transfer ownership                | Owner selects a new owner on the group members page, reviews and transfers                                                                   | Previous owner retains administrator permissions; unrelated to assigning an Issue                                           |
| Set up assistants | Agents → Agent details → Manage → Assistants | If you have permission, add roles, assign people or agents, and save the assignments |
| Group execution environment       | Group settings → Execution environment → add/share                                                                                           | Separate from project repository initialization; depends on storage type and capabilities                                   |

### Offline registration retention

<a id="offline-device-cleanup"></a>

**Collaboration → Agents → Execution devices** shows online devices only. Registrations offline for more than seven days, with no queued or running work, are automatically deactivated while preserving tasks and execution history. Unavailable online state prevents cleanup. Legacy records with no known last-online time start the retention period when first observed offline. Managed cloud host records are retained so their management and destruction controls remain available.

### Register a group Runner

When supported for a cloud group, use the create action under **Group settings → Execution environment** to open **Register group runner**. Enter its name and register. Follow the dialog to securely configure `DEVICE_ID`, `WEGENT_AUTH_TOKEN` and `WEGENT_BACKEND_URL` on the target server and run Executor, then verify online status in Wework.

Credentials are shown only this time. Do not put their values in chat, documents or screenshots; retain them through your organization's secure process before closing. Removing a public group environment revokes its credentials. Registration does not prove the process started, and cloud connection status does not establish Runner availability.

## Collaboration templates and configuration sharing

See [Develop Wework with Wework](./self-iteration.md) for an example of product, engineering, testing and analytics agents handling feedback, verifying changes and following PRs.

<a id="collaboration-template-models"></a>

When creating a cloud project from a template that assigns new issues, select an available device and confirm or change the agent model. Wework preselects a unique default model when available. Rules marked as enabled take effect once the team’s agents have execution environments and models. Matching new issues then go directly to the designated lead.

When applying a template to an existing project or group, choose **Apply template** directly or expand **Runtime (optional)** to select an environment and models. Agents of the same runtime share the selected model without changing device defaults. You can supply missing options when work starts. If the runtime is incomplete, the rule stays off. Once configured, enable it under **Project settings → Automatic processing**. If the list fails to load, refresh it without losing the names or members you selected.

<a id="template-controls"></a>

### Start from a template and track an issue

1. Choose the group and template in **New project**. Check the template, groups and rules before creating the project. If you switch groups after configuring a template, choose **Keep editing** to stay in the current group. Confirming the switch clears the template configuration. Select a template in the destination group.
2. For an existing project, open **Project settings → Configuration sharing → Choose template**. After import, check how many groups and agents were added. For templates with an assignment rule, choose **View automatic processing** to check activation. Only new matching issues are routed. If several rules match, choose one in the run history. For existing issues, select **Assignee** in issue details and choose the environment and model for this assignment when prompted.
3. In **Project stages**, a successful assignment moves the card to the matching stage and keeps unrelated tags. Pick a stage under **All columns** to bring it into view. An active **Needs my input** filter shows the hidden count. Choose **Clear Needs my input** to remove it. The stage shows the assigned work. Check the issue status and delivery record for completion and acceptance.
4. On one device, agents in a default cloud project can exchange files in the project directory without binding a directory or repository or adding setup steps. Use separate subdirectories for concurrent issues. On another device, download inputs from **Files → Shared files** or retrieve the published delivery assets.
5. If the agent lead stops, wait for all assignments in the round to finish. Users with execution permission can choose **Resume collaboration** on an eligible issue in progress. Review the last round and check that external operations have stopped before choosing **Confirm and resume**. The previous lead run stops. The new run receives the previous progress and keeps the files and deliveries. An ordinary comment does not grant dispatch authority. Answer any pending directed question on its original thread.

To put AI in charge of a recurring handoff, start with one example from your team. Once tests pass, who prepares the release checklist, and who signs off?

1. Open **Collaboration → Projects → Browse workflows**. Find **Product lifecycle** and select **View template**. Check which new issues go to whom, then review the assigned role, deliverables and acceptance criteria at each stage. **Release and delivery** calls for human confirmation before release. The separate **Requires approval before running** label appears only for agents configured to require approval.
2. Choose **Create a new project**, review roles and create the project in the form. To keep working in your team’s project, choose **Apply to an existing project** and search by name or key. Only active projects where you are an Owner or Maintainer appear.
3. For an existing project, verify its name, group and local or cloud location, then check the roles. The project keeps its existing lead and assignments. Agents with the same name stay separate. If the template includes a board, applying it adds that board and makes it the default. Select **Apply template** to confirm.
4. If the template assigns new issues and the existing project supports **Automatic processing**, that page opens after you apply it. Check whether the rule is enabled, what triggers it and which agent receives the work. Local projects with GitHub, GitLab or DingTalk AI Table boards save the rule as a disabled draft.

To delete an imported personal template, open **Collaboration → Projects → Browse workflows → My templates → Delete template** on its card, check its name and confirm. Cancel leaves it unchanged. Only your own personal templates have this action. Built-in and other users’ templates cannot be deleted. Unsynced drafts can be deleted offline. Synced templates require a cloud connection and are removed from your account and this device. Existing projects and agents are unaffected. On failure, the template remains available and you can retry in the dialog.

| Action                            | UI steps and result                                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find templates | Collaboration → Projects → Browse workflows → Discover, Available or My templates. Search, refresh or use More |
| Use a template you haven’t downloaded | View template → Download for a new project or Download for an existing project. Confirm the project and roles after the download |
| Choose a template while creating a project | Discover → View template → Use template. Review roles and return to the project form |
| Import YAML                       | Import → .yaml/.yml (up to 1 MiB) → preview → save to My templates; resolve validation errors                                                                                   |
| Save/export project configuration | Project settings → Configuration sharing (requires template-store support) → import, save to My templates or export configuration YAML                                          |
| Save or export roles | Agents → All projects → Choose a project → Project agents → Edit roles → Configuration sharing. Review the file for sensitive information before sharing |
| Sync/publish                      | Sync pending local content; publishing requires reviewing its confirmation before submitting. Save, sync and publish differ; unavailability does not mean content became public |

## New Issue content and assignee

### Track separate assignments

To collect several reports, ask your assistant to create a private independent issue and a separate child for each confirmed recipient. Each person receives their own brief. Invitations to the parent do not extend to its children. Confirm the accounts first if department ownership is unclear.

When you ask for progress in the original conversation, the assistant can check current status, assignee and due date in batches using the original child IDs. Retries, revisions and further delegation do not inflate this count. Inaccessible items are reported separately. Check the current assignee and permissions before sending a reminder.

Expand **Sub-issues** on the parent. When some items are complete, select **Incomplete only** to find remaining work and **Back to all** to restore the list. A count of 3/5 means three of the five visible direct children are marked complete. Open each issue to verify the latest report. This list also includes direct children added later.

<a id="personal-collaboration-home"></a>

### Personal collaboration home

On the desktop, open **Collaboration → My work**. When **Assigned to me** finishes loading with no issues and the composer is closed, you can start here.

- **Track your own work**. Select **New issue**, keep **No project** and yourself as the assignee, enter a title and click **Create Issue**. The issue is private by default. You can also [delegate it to a teammate or agent](#independent-issues).
- **Set up a team workflow with AI**. Select **Browse workflows** to review responsibilities and acceptance criteria before [creating a project or applying a template to an existing project](#template-controls).

If you can create issues in a project, select **Project work** in the header (the pencil icon when space is limited) and choose **Record an issue** or **Create task**. The composer starts collapsed. **Collapse the composer** retains your draft and attachments on this page. If you have no writable projects, the pencil in the header opens **New issue** directly.

In a wide desktop window, drag the edge between the left Collaboration navigation and the content area to resize the navigation. Switching to Tasks uses the same width. Tab to the divider, use the Left and Right Arrow keys to resize, or use Home and End to reach the current minimum and maximum. Narrower windows reserve space for the content and restore the preferred width when space becomes available. Select **Collapse sidebar** beside the Collaboration heading or drag the divider toward the left edge to hide the navigation. Select **Expand sidebar** in the content area to restore it, or use the configured sidebar shortcut (Command+B by default on macOS) to toggle it.

In a narrow window, select **Collaboration navigation** above the page to reveal **My work**, **Projects**, **Agents** and your collaboration groups. Selecting a destination closes it. Select the entry again or press Escape to return to the content. The navigation temporarily occupies the content area while drafts remain intact. The top workspace strip reveals its current tab after switching or resizing. Arrow keys, Home and End move tab focus. Enter or Space activates it.

On desktop, select **Collaboration → New issue** in the left sidebar. Enter the title, project and assignee in the right pane. To create an issue on the current board, use the creation action on that board.

If the list already has issues, use **New issue** in the sidebar or **Projects → Browse workflows**. To start with an empty project, choose **Collaboration groups → Personal group → … → New project**.

**Collaboration project** selects where the Issue is saved; **Code workspace (optional)** in **Create task** selects the code directory used for execution. These selections are independent. Work that does not need a repository can run without a code directory. The recording area stays compact; mode switches retain drafts and attachments.

Selecting, switching or clearing a code workspace on the home updates execution context while retaining the collaboration page and draft. The connection dialog contains keyboard focus and returns it to the original entry when closed. Small viewports keep the input toolbar visible with touch targets of at least 44px.

Connection failures retain the entered address and explain how to check the service address and network or contact the team administrator. Expand **Technical details** to inspect the underlying error.

When disconnected, **New issue** explains cloud storage and sign-in. After you sign in, the independent issue form opens. Cancel to return to your work. Use arrow keys, Home and End to switch creation modes. Tab moves focus to the selected mode.

Sidebar titles use a consistent type scale and wrap to display their full content. The original content remains in the description. Unsent text, goal mode, attachments and the selected collaboration project survive a round trip through global settings and remain isolated by account and service. Opening navigation pauses read receipts for the hidden assistant conversation. Narrow windows reveal and focus the opened Issue; **Back to issues** restores the previous list position, while assistant/Issue tab navigation keeps keyboard focus in the tablist. Issue rows avoid repeating the source text used as the title prefix, while narrow details group primary properties compactly. Comments remain in the activity section.

In a wide window, drag the right sidebar divider to resize the panel or double-click to reset its width. **Hide sidebar** beside the home heading gives the issue list more space. **Show sidebar** restores the assistant or details with unsent input intact. Opening or creating an issue reveals the sidebar. If the loaded issues do not match the current view and more results are available, keep loading. If a read fails, select **Retry**.

The **Assistant tasks** entry above the chat shows pending items from the visible Issue list and running counts from known collaboration tasks. Counts appear only for known work; unread task sources are not treated as zero. Opening it uses the existing work list without additional background polling.

<a id="issue-discussion-runs"></a>

On desktop, open **Issue details → Discussion** to see the newest comments and replies first. Use **By author**, **@Me** or **Unread** to filter messages. For messages longer than four lines, choose **Show full text** to read the rest.

- Select the one-line quote in a reply to jump to the original comment or human assignment. If you start in **Unread**, the reply stays in the list when you return. Deleting the original removes the quote and keeps the reply.
- Select **View conversation** to read the exchange from oldest to newest. Returning to the list restores your filters and moves keyboard focus back to the **View conversation** button on the original comment. In either view, **Reply** uses the same composer at the bottom.
- If you haven't selected a reply target, sending posts a separate comment. Once saved, the discussion list scrolls to the new comment. If your filters would hide it, use the back button beside the comment to restore them. If sending fails, your view and draft stay in place.

Each linked run appears on its own line below the comment or reply text. Select the status of the run you want to inspect. If you can open the task, hovering over the status shows **View execution**. Runs without a linked comment or reply appear as separate entries in the discussion list.

Automatic assignments and execution records without a message do not count toward the discussion total. You can reply directly to human assignments. Open **My tasks** for linked work and **History** for Issue changes.

In the desktop Issue details, properties, linked tasks, discussion, and history have separate sections. When a linked task is waiting for command approval, open its native approval card within the Issue to review the command and choose whether to allow it. DingTalk AI Table Issues read their fields from the source table. Select a member field and enter the DingTalk user and organization IDs. Choose **Add member** for a multiple-member field or **Select member** for a single-member field, then choose **Save** to write back to the table.

The Issue comment toolbar adapts to its own width: sending uses an arrow in narrow panes, while assignment and lane movement retain separate controls. Open either picker to inspect its selected target. Sending still commits staged changes together.

Expand the composer, choose **Record an issue**, select a project and enter the details. Type **@** to mention a member or an agent. An explicit assignee takes precedence over mentions. Select **Record** to create the issue. Automatic handling follows the assistant settings.

To begin immediately, switch to **Create task**. The draft and attachments carry over to the task composer with model, plugin, workspace, plan mode and voice controls. Submitting generates the issue title and starts the linked task. The list stays on the left and the new issue and task open on the right. If the task fails to start, retrying keeps the draft and reuses the same issue.

On the desktop, **My work** shows unfinished issues **Assigned to me** by default. Choose **Participating** or **Created by me** to see issues you participate in or started. Use the filter menu to show **Unfinished**, **Completed** or **All** issues in the selected list. When signed in to the cloud, choose **Show archived independent issues** to see archived issues. Under **Participating**, check **Exclude issues assigned to me** to see work assigned elsewhere or still unassigned. Select a project heading to collapse or expand it, or use **Collapse all / Expand all** when multiple groups are visible.

**Assigned to me** prioritizes questions, reviews and approvals addressed to you, followed by unstarted assignments, ongoing work and other unfinished issues. Within each category, priority precedes recent activity. **Participating** keeps issues needing your intervention first and otherwise uses recent activity. New comments and execution completion count as activity. Execution heartbeats do not. Projects needing intervention come first, with other projects retaining their existing order. Both local and cloud stores apply ordering before pagination. Use **Issue order** above the list to select **Needs my attention**, **Longest assigned**, **Recent activity**, or **Priority**. The timer shows how long an issue has been assigned to you. It resets on reassignment and stays hidden when the assignment time is unknown. Newly created Issues appear near the top and open on the right. Use **Open in project** in the detail header to view the Issue in its project.

Starting work through **Create task** prevents assistants from automatically taking over that assignment or reserving extra role tasks. Once AI title generation finishes, its title updates the new Issue's provisional title, preserving any manual title edit. A later reassignment can be handled by assistants again. Ordinary assignments made through **Record an issue** still follow assistant settings; one automatic assignment selects one matching role. A reservation awaiting Runtime creation shows **Waiting for assistant** and cannot open as a running task. After the Runtime creates the task, its original conversation becomes available.

Select an issue in the home list for details or a linked task to open its execution. After creating an issue, the home page switches to **Assigned to me** or **Participating** based on the assignee.

The right workspace uses the task interface's tab style and opens **Assistant** by default. The assistant tab remains available alongside at most one Issue detail tab. Selecting another Issue replaces the current detail without navigating the list. Selecting it again focuses that detail. The tab shows the Issue title, with its project and number in the tooltip. Closing the detail returns to the assistant. Unsubmitted edits are retained and restored when reopening the Issue. Only the visible stand-in conversation confirms messages as read. Details reuse the full board Issue workflow. Expand **My tasks** to see the linked executions. If you can create a task, select **Create task** in that section to open the conversation in the same right-hand tab. Linked tasks use the same second pane. Closing the conversation returns to the Issue and closing the Issue returns to the home list.

The **Assistant** tab opens a conversation using the default assistant’s identity, configuration, and execution device from My assistants, with separate collaboration history. This conversation stays in the home assistant and is excluded from the ordinary task sidebar. Send your request to discuss projects and Issues using existing collaboration tools and current permissions. No specific business workflow or automatic board subscription is preset. Select **Assistant tasks** to view Issue-related work grouped by assistant and processing status. Select **Chat** to return without losing your draft. Open a work item to continue its original conversation, or a pending Issue to open its details. **Assistant settings** opens the default assistant settings. The work list retains board connection guidance. Chatting does not require automatic processing to be enabled.

Issue rows show title, status, assignee, tags, date and a content excerpt. When an actual assignment comment exists, **Assignment comment** shows its text and author. Assignment context and task bindings load in the same bounded page without per-Issue requests. The linked-task summary shows the task count, the first two names and up to two live statuses. Narrow lists prioritize the count and status, wrapping them when needed. A single task opens directly. Select the summary to choose between multiple tasks. Collaboration items awaiting you show a bell and **Needs my input**, linking to the Issue. Projects use readable group names, cards use #numbers, and detail tabs show Issue titles, with project names and numbers in their tooltips.

If Issue details includes an **Activity** section, click **Newest first** beside the heading to switch to **Oldest first**. Click again to switch back. This changes only the order of activity entries. Replies within each entry stay in chronological order.

When **Activity** has more than 20 entries, the earliest two and latest ten stay visible. Expand the middle to see the rest. Comment links and reply targets remain visible.

The reply composer names its recipient. Ordinary discussions show **Continues this discussion**; **Continues the existing execution** appears only when an execution session is bound. Replies to human assignments explicitly indicate a new personal task and name the work to start. Cancel the reply to return to the new-discussion composer.

Click the bell on the right of the status bar to view notifications. Reading them does not resolve pending work. Failed list requests show an error and retry action. Reopening the home or focusing the app refreshes the list.

Type **#** and select a matching Issue from this project. After switching projects, recheck/reselect references rather than retaining invalid old-project links. This creates an Issue, not a runtime task, so do not assume task plan-mode/plugin/Skill-slash controls are available. Review project, assignee and references before submitting, then continue in details.

## Manage milestones

Open **Milestones** in the project. The Issue-detail selector only associates existing milestones and is not the management page.

Open a milestone to see the priority of each linked Issue. Use the dropdown arrow next to **Status**, **Assignments**, or **Tags** to filter linked Issues. Select **All** to clear that filter. **New Issue** preselects the current milestone. Add tags in the properties under the title and enter the description in the body field.

| Feature         | Steps                                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse/filter   | Switch Open/Closed, select a milestone for its Issues and use Back to leave details                                                                                    |
| Create/edit     | Create or edit a row, enter title, description and due date, then Save; Cancel discards                                                                                |
| Close/reopen    | Use the row action; this changes the milestone state without automatically completing its Issues                                                                       |
| Delete          | Verify the target and review confirmation/permissions; deletion differs from closing                                                                                   |
| Archived Issues | When the selected milestone contains archived Issues, use its Archived entry to view those records; not the Closed milestone filter or globally archived conversations |

## Members, discussion assignment and archival

In any cloud project, including GitLab and GitHub projects, open **Participants → +** on an Issue. Search by username or email, select one or more people and click **Add**. Confirm invitations to people outside the project. Canceling sends no invitations. Native Issues also support assigning people outside the project. External assignments follow the provider’s rules.

Ask your personal assistant to find people by username or email, list participants, or invite or remove someone from a single cloud project Issue. If access is unavailable, the shared link suggests asking the sender to check the link or invite you.

Guests can open the invited Issue from **Participating** or a direct link, read and edit content, change status, comment, invite others and use supported attachments. Invitations grant no access to the project, other Issues, repositories, project settings or execution resources. Removal revokes access immediately unless another grant applies, such as being the current assignee of a native Issue. Multiple invitations are processed individually. Errors remain visible and successful invitations are retained.


| Feature                            | Steps                                                                                                                       | Conditions and result                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Add a project member | Project settings → Project members → People → Invite member → search by username/email → choose role → select a result | Selecting the result adds the person immediately. Available to cloud project managers |
| Responsibilities, role and removal | Edit responsibilities/capabilities on the row and blur to save; change role/remove where allowed                            | Inherited membership, effective role and permissions constrain actions; not every member can be removed            |
| Delete a comment or reply | Issue details → Discussion → **Delete** under the comment → Confirm | You can delete your own comments and replies. Project Owners and Maintainers can also delete comments by others. Deletion keeps existing replies and cannot be undone. |
| Discuss, assign or move            | Issue details → discussion composer → Assign to or Move to → select target → Send and update                                | Selection only stages changes; without text, select Update issue; use × to cancel a selection                      |
| Close and reopen                   | Issue details → arrow beside Send inside the composer, bottom right → Close issue or Reopen issue                           | With a draft, the action is Comment and close; details stay open and closure uses the existing Completed state     |
| Manual work                        | Update progress/completion using the status selector; communicate explanations and results through comments and attachments | Ordinary properties autosave; discussion assignment submits with Send, not an extra acceptance form                |
| Archive Issue                      | Details → Actions → Archive issue → Confirm archive                                                                         | Archival, not permanent deletion; check subtasks/linked runs and do not assume success if stopping execution fails |
| Restore Issue                      | Project board → Archived → Restore; Load more for further entries                                                           | Different from archived runtime conversations in global settings; project visibility still applies                 |

Assignee and destination chips in the discussion composer stage changes for the next submission. Selecting them neither posts a comment nor updates the issue. **Send and update** saves the comment first, then applies the selected lane and closure changes before assigning the selected assignee so the recipient can read the updated issue. With no comment, **Update issue** applies changes alone. With no staged changes, sending retains ordinary comment behavior. Cancel a staged change with its × control, **Keep current** in the assignee menu, or **Cancel lane change** in the destination menu. A comment accompanying changes records discussion without starting an extra AI execution for the previous assignee; assignment automation keeps its existing behavior.

With assignment permission, open the **Assignee** picker below the Issue title. A current human assignee in a native cloud or local project has a **Redeliver to …** shortcut in the quick actions section. Selecting it immediately creates a fresh delivery and receipt, notifies the current assignee, and preserves the original Issue and comments. If the most recent distinct previous assignee is still eligible, select **Return to …** to transfer the Issue immediately and notify the recipient. Repeated deliveries to the same person do not change which assignee is previous. The **Recent transfers** section shows up to three other eligible people from the current Issue's existing assignment history, ordered from most recent to oldest. It lists each person once and excludes the current and previous assignees. These existing recipient options move into the recent transfers section and use the ordinary assignment behavior.

The discussion composer's assignee picker provides the same shortcuts and recent transfers section for review handoffs. Selecting a recipient stages the action until submission. For redelivery alone, select **Redeliver** or **Send and redeliver** to save any comment before triggering the delivery. Assignment history labels explicit redelivery as **Redeliver**; older clients can display it as a regular reassignment. If an older cloud service cannot confirm redelivery, the client prompts you to upgrade the service. Returning to the previous assignee uses the normal discussion assignment send action. If an issue refresh makes a selected assignee or shortcut unavailable, the picker displays **Select assignee again**; select another recipient or cancel the selection to continue sending.

Select **Move to** to search the current board's destination lanes, or select an existing chip to change the destination. **Board position** displays the saved view and matching lanes until submission. Details opened from a card retain its view and source lane; home, search and direct links use the project's default view. When an issue matches multiple lanes without an explicit source, choices show “source → destination” to avoid removing unrelated tags. Moving uses the same rules as dragging; a tag named “Closed” does not close an issue.

The send button and its **Send options** menu share a button group inside the bottom-right corner of the composer. **Close issue** in that menu works without a comment. With a draft, **Comment and close** saves it before completing the issue; staged assignments and moves also participate. The action becomes **Reopen issue**, restoring the most recent valid unfinished state, or the project's first unfinished state when history is unavailable. Closure requires issue editing permission, an existing Completed state and at least one unfinished state.

Failed comment persistence retains the draft and selections without applying changes. If the comment succeeds but assignment or movement fails, an error states that the comment is already sent and retains unfinished selections. Retrying performs remaining work without repeating the original comment or successful changes. A concurrent change to the source lane requires reselection instead of overwriting another member's move.

<a id="code-project-menu"></a>

## Individual code-project menu operations

Hover **left sidebar → Projects → project** and select …, or right-click the project. This menu manages a code project, not a project-space board's settings.

| Feature                   | Steps and effect                                        | Conditions or limitations                                                                              |
| ------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Pin/unpin project         | Toggle in the menu to organize frequently used projects | Requires available project state and owning device                                                     |
| Edit/rename               | Open the corresponding action, review fields and save   | Editable fields depend on source; renaming does not move code                                          |
| Change project color     | Open the color action from the project menu and pick the target color directly in the fan picker             | The color tints the project folder icon; Default sits in the fan beside the colors. Not the global theme setting  |
| Reveal in file manager    | Choose Finder/system file manager                       | Requires an accessible local path                                                                      |
| Create permanent worktree | Select the action and complete its dialog               | Requires a supported Git source; differs from a temporary task worktree eligible for automatic cleanup |
| Archive all chats         | Confirm the scope to archive in the background        | Archives project conversations and preserves the repository                                          |
| Remove project            | Select Remove and review confirmation                   | Handle uncommitted work and linked worktrees first; removing a record is not a backup                  |

For project-space Issues, open **Left sidebar → Collaboration → project**, then use the board view menu, Issue details or project settings. Role and visibility rules govern available actions. The following sections explain individual fields and workflows.

Projects group conversations that use the same codebase. A project can map to folders on one or more execution devices.

## Existing folders and Git projects

When the project list is empty, the sidebar's **Projects** section shows **+ New project** directly. Select it to choose a **Local project** or **Cloud project**; cloud projects still require a cloud connection. Wework hides this empty-state action while project data is synchronizing so an unfinished load is not mistaken for an empty list.

Choose **Local project** to open the system folder picker. Select an already registered project directly rather than adding it again. Registered entries survive refresh/restart and are not hidden merely because their source is inside a `Codex` directory.

In the sidebar, select **New project**. In the **Create project** dialog, choose **Cloud project**. Select **Back to location**, then choose **Cloud project** again on that screen to keep your device selection and draft. Choosing **Local project** discards the cloud draft. Select **×** to exit the entire flow.

In local mode, choose **Local project** and select one or more folders in the system directory picker. This entry always uses the local execution device, even when cloud or remote devices are connected. To use another device, choose **Cloud project**, then open an existing directory, create a blank project, or enter a Git repository URL to clone on the target device. Git projects use the repository name as the directory name by default and allow an optional branch and target parent directory. After submission, the dialog closes immediately and the project list shows clone progress; failed clones can be retried or dismissed there.

<a id="add-device-from-project"></a>

After choosing **Cloud project**, select **Add device** beside the remote host picker. If no device is available, the dialog opens the add-device flow directly. The choices match **Settings → Personal → Cloud connection → Add device**. You can create a cloud device managed by Wegent or generate a startup command for a remote Docker device you manage. When the new device is online and version compatible, the project dialog selects it so you can open or create a directory.

In the cloud-project creation dialog, **Use existing folder** and **Create**
also open the system directory picker when the selected execution device is
the current Wework machine. Cloud and remote devices continue to use the
in-app directory picker because their directories must be read and created by
the selected device. Desktop automation keeps the controllable in-app picker
so CI can verify the flow reliably; ordinary Wework sessions do not use that
automation compatibility path.

The local create-project dialog uses the first source folder's name as the project name by default; you can edit the name or add and remove source folders before confirming. Wework saves the folders as one Codex project and uses the first folder as its default workspace. The project list keeps one project row instead of expanding every source folder. Use **Edit project** from the project menu to rename the project, add or remove source folders, or change the primary folder. Multi-folder creation currently applies only to local Codex projects; cloud and remote projects are still added one folder at a time.

If a connected cloud device and the current local Wework executor refer to the same workspace, adding that folder as a local project merges the local and cloud records into one project row. Wework matches the executor identity, normalized workspace path, workspace kind, and worktree. The project remains deduplicated after Wework restarts, and existing cloud tasks continue to appear under the merged project.

To create a Git project, select a device, repository, default branch, and destination. If repositories are unavailable, check the Git connection and token permissions in Settings.

## Select and create branches

Use the branch menu in the composer to search and switch local branches, or create and check out a new branch. The list excludes tags and remote-tracking refs and places the current local branch first. Branch listing and current-branch queries use commands compatible with older Git versions, without depending on `git branch --format` or `--show-current`. A detached HEAD has an empty current branch name; local branches remain selectable.

Selecting a branch performs checkout on the execution device even when its name matches the last displayed branch, so cached UI state cannot prevent recovery from detached HEAD.

Pushing also uses a current-branch query compatible with older Git versions. Check out a branch before pushing from a detached HEAD.

If another device still reports `unknown option`, confirm that its Wework executor has been updated. Cloud connections to cloud or remote devices also require an updated Wegent Backend. Git queries run on the device that owns the workspace; updating Git on another machine does not change that device's queries.

## View pull request and merge request status

When a task is opened or selected, Wework reads the branch, remote URL, PR/MR status, and change counts concurrently. It displays the PR/MR status as soon as that lookup finishes instead of waiting for a slower diff count; changed-file and line counts update independently afterward. These Git queries do not start the user's login shell, so shell startup scripts, SDK initialization, and other personal environment configuration cannot block the environment panel.

During a manual environment refresh, Wework keeps the previous change statistics for the same device and workspace until the new diff statistics are ready. Intermediate branch or PR/MR results therefore do not briefly reset the counts to zero. Switching to another device or workspace does not reuse the old statistics.

For tasks using a GitHub or GitLab workspace, the environment panel looks up the pull request (PR) or merge request (MR) associated with the current branch. The request number and title stay on one line. The main icon color communicates the open, closed, or other request state, while a small lower-right icon shows checks pending, passed, or failed. A red merge-conflict icon takes priority over the check result when conflicts exist. After a GitHub PR enters the merge queue, Wework shows a yellow **In merge queue** waiting icon even when all branch checks have passed, until the PR leaves the queue or is merged. When a new commit is pushed to the same PR after a Merge Queue failure, Wework ignores historical failure events older than the current head commit and shows the new commit's check status. When a GitHub workflow check has multiple runs, Wework uses the latest result so a superseded cancelled or failed run does not override the current status. Select the status icon to open its action menu. Selecting outside the menu, pressing `Esc`, or choosing an action closes it. Choose **Open PR/MR** to open the request in your browser.

The task list in the left sidebar, project-space board, and right-side environment panel reuse the same PR/MR monitoring snapshot, status priority, and icon for a task. Failed checks, merge conflicts, Merge Queue states, drafts, closed requests, and merged requests update consistently in all three places. The environment panel also stops showing an old PR/MR after the shared monitor confirms that the current branch has none.

The shared monitor is the only owner of PR/MR status queries. The environment panel loads branch and diff information separately and does not start a second status lookup. Tasks from the same repository are grouped into one batch query, and rebuilding the runtime task list with equivalent task objects does not immediately repeat that query. Status still updates on the monitor interval, manual refreshes, and explicit refreshes after commits or pushes. Structured states such as a missing CLI, missing authentication, or lookup failure flow through the same snapshot to every surface.

The lookup runs in the task's actual workspace on its execution device: GitHub uses `gh`, and GitLab uses `glab`. In a single-machine Wework setup, the local executor runs the command directly, so a separate cloud Git service connection is not required. Install and authenticate the corresponding CLI on that machine:

```bash
gh auth login
glab auth login
```

Open **Settings → Git hosting** to inspect whether local `gh` and `glab` are installed and authenticated, open their installation guides, or copy the login commands. The page also provides a **Show PR / MR status** switch. Turning it off stops status lookup commands while keeping the create PR/MR action available. Wework reads CLI status only and does not store access tokens.

When `glab` has multiple GitLab instances configured, the settings page reports the GitLab CLI as **Ready** if at least one instance authenticates successfully; an expired or unauthenticated instance does not hide another usable instance. MR lookup for a specific repository still selects the GitLab instance from that workspace's Git remote, so the repository's own instance must also remain authenticated.

If the current branch has no PR or MR, the environment panel continues to show the create action. The create action also remains available when the CLI is missing, unauthenticated, or temporarily fails, together with a relevant recovery hint. Wework refreshes the environment after commit-and-push or push, and reopening the environment panel queries the latest status again.

## Link a project space

After enabling **Settings → General → Experimental features**, open **Edit project** for a local project and configure **Automatically join project space**. A local project is the code and execution workspace, while a project space is the task-tracking and collaboration board. Linking them does not move or copy project files, and neither resource replaces the other.

### Create a cloud project space

The sidebar places projects without another group under **Personal group**. Select **… → New project** beside the group. New projects are stored in the cloud under **Personal group** by default. You can add members in project settings even if you created the project alone. Existing local projects stay on their original device.

While creating a cloud space, the button shows **Creating…** and prevents duplicate
submissions. If creation fails, the dialog displays the error and keeps your input
so you can edit it and retry. A successful save opens the new space or continues
the project creation you started earlier.

The storage location cannot be changed after the project is created. The task source (built-in tasks, GitHub, or GitLab) controls where task data is read from; it does not change whether the project is stored locally or in the cloud.

Expand **Advanced settings** to edit the description or task source; the collapsed **Description, task source** summary previews its contents. After choosing an external task source, it also shows the selected provider and any missing required information. New cloud projects default to **Private**. Choosing **Public** gives all signed-in users read-only access to issues they can view; this is a fixed explanation, not another role selection. **Default visibility for new issues** independently offers **Visible to project users** or **Related people only**. These choices are saved when you click **Create project**.

**Add collaborators** offers People and Agents. Empty lists explain the current category. When directory search is available, search for people by name or email. If there are no matches, change the query or category. You may also create the project first and add collaborators in project settings later.

### Create a cloud collaboration project from a template

When creating a project, select **Discover**, choose a template and select **View template → Use template**. Review the lead agent and collaborators in **Confirm collaboration setup**. To reopen it from the project form, select **Configure collaborators**. Applying the template adds the lead agent with its assigned roles. Use **Add collaborators** to add people or agents. Changing template roles preserves collaborators you added manually.

**Runtime (optional)** starts collapsed below collaborators. It lists online, usable devices; selecting one shares it with the parent group and grants it to the project. Creating a project or importing a template does not require a device or model. You may retry a failed inventory load or configure it later.

When importing into an existing project, choose **Apply template** directly or expand **Runtime (optional)** to choose an authorized device and a model. Unspecified options are selected when work runs. Starting an Agent still checks device authorization and model availability. Missing configuration prompts for setup while preserving the Issue and draft.

### Configure project agents

Choose agents under **Add collaborators**. The **Current device agent** remains available in existing local projects.

When you select two or more agents, choose **Keep direct collaboration** or **Assign a lead**. Choose a model and optionally add instructions to generate a lead, member responsibilities, assignment guidelines and a suggested workflow. Review and edit the suggestions, then select **Save responsibilities**. You can adjust them later under **Agents → All projects → Choose a project → Project agents → Edit roles**.

### Invite members and delegate issues

<a id="project-members"></a>

**Project settings** opens on **Project members**. Use the top bar to switch between **Basic information**, **Project members**, **Run settings**, **Automatic processing** and **Configuration sharing**. Available actions depend on project features and your role. The back arrow returns to the board.

- Under **Project settings → Project members → Project Leader**, project managers can select an active agent they can use. The list shows that agent at the root with its assistants below it. Select **Unassigned** to clear the project leader and keep existing members.
- Select **Invite agent**, find an existing agent and select **Add to project**. This opens the invitation page from agent details with the project already selected. **New agent** uses the same editor as the Agents page and adds the agent to this project.
- Check the device, model and status in the agent list. **Joined** indicates project membership. **Can delegate** means you can assign an issue to that agent. In a cloud project, select **More → Delegate issue** beside an eligible agent or person. The regular **New issue** dialog opens with the project and assignee filled in. You can change either before submitting.
- In a cloud project, managers can select **People → Invite member** to add colleagues. Project permissions and assistant responsibilities are separate.

Inviting an existing cloud agent from its details or from Project members shares its definition with the selected project only. Other projects in the same workspace gain no access from this invitation. Project members gain no personal rights to delegate work to the agent or edit its source. Existing workspace shares and fixed bindings retain their original scope.

As the agent owner, select **Invite and configure project access** to provide a device or model. Under **Access and sharing → Specific recipients → Add recipient → Project**, select the project the agent joined. [Choose resources on the project row and save permissions](#agent-access). Invitations do not transfer resources offered to people, Wegent groups or everyone. Each assistant needs its own authorization.

In cloud projects, maintainers can choose **Agents → All projects → Choose a project → Adopt my assistant team**. Select your team and map each role, including the lead, to a distinct project Agent running the corresponding Team. The form preselects unique account Team matches using resource ownership, namespace, name and the project binding. On save, the device exports the portable execution definitions, including Bot prompts, for server-side verification. Invite and authorize any missing agents under **Project members** first. Return to this entry to bind new source roles. After saving, you can assign issues to the lead agent. Adopting the same team again reuses its existing assignments. The project operates through its virtual members. Personal connections, device routes and conversations stay with the personal assistant.

Local projects can adopt a team stored on this device while offline. Grant a workspace Agent access to the project first. For a device-private Team, select an existing project Agent to execute the role definition with project identity and grants. If the source has only a remote role name and device route, import the role onto this device and select the local role in the source team before adopting it.

In **Project settings → Project members**, open **More** next to the agent. For a shared agent, **Remove from project** removes the project link and keeps the source agent. For a project-owned agent, **Delete** removes the project configuration after confirmation. Both actions keep existing tasks and run history. Reassign or remove the agent’s roles as project leader, assistant or stage executor first. You cannot delete the system-managed current device agent.

<a id="working-methods"></a>

#### Review working methods with AI

Project managers can see current responsibilities under **Project settings → Project members → Working methods**. Select **Review with AI** to review the project. For an editable agent that has not been archived, select **Adjust** next to a specific responsibility or choose **More → Adjust working methods with AI**. **Edit** still opens the configuration editor.

Each action opens a new **Ask AI** conversation in the project. Review or rewrite the draft and send it. AI inspects the current assignments, even in a new project with no Issues. Check the source, responsible agent and scope, or suggest another approach. Check access permissions if a source cannot be read.

Compare the proposed change with the original practice before confirming. Check the tool's save and readback results. Changes apply to the project and leave the source template and past Issues intact. Use **Conversation history** to resume a previous discussion.

Applying a template records its name, version and initial responsibilities. After a change, compare the current responsibility with its original wording in Project members. Older projects without this information show only current responsibilities.

<a id="agent-capabilities"></a>

### Agent capabilities and disabled state

Open **Project settings → Project members → More → Edit** on the relevant entry. Template-imported and manually created Agents use the same editing entry in both local and cloud projects. Project Maintainers can edit project-owned definitions, including entries created by other members. Explicitly private definitions remain creator-only. Shared and personal Agent source definitions still require their original editing permission. Unchanged hidden MCP configuration is preserved. Editing a project definition does not grant access to another person's private credentials. Click **Save** to apply changes and refresh the project list. A failed write keeps the form open with its values and an error. If the write succeeds but refreshing the list fails, the editor closes and the list offers a retry that only reloads data. Saving other fields preserves untouched routing. Older Agents do not need a model-policy upgrade first.

In **How it runs → Runtime**, choose Codex, Claude Code, or ACP. For ACP, choose a device with Antigravity or another ACP tool configured in **Execution environment**, then select the tool instance and model under **Model**. Select **Save** to apply the settings to new assignments.

In a cloud project, add devices under **Project settings → Run settings**. Edit each agent under **Project members** to choose its runtime. For staged collaboration you can assign the manager and members to different fixed devices. The owner of a personal device must first share it with the group for others to use. Each device has a separate directory. Put inputs in **Files** and use issue attachments or published deliveries for handoffs.

Assignment errors identify the agent, the issue’s current device, the device required by policy and the reason for rejection. For a conflict, open **How it runs** and choose the device already linked to the issue. If permission is missing, restore the grant under **Group settings → Execution environments** or **Project settings → Run settings** and assign again. If agents that must share one device have no common candidate, the error lists the devices each member can use. Rejected assignments preserve the saved assignee and leave existing conversations on their original devices.

In a global, space or project agent create/settings form, check resource ownership and choose the capability source:


| Option/action                       | Steps and limits                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Follow runtime device (recommended) | Uses that running device's current user's plugins, Skills, MCP and local capabilities; today's device preview is not a guarantee for a different device               |
| Fix capabilities to Agent           | Search/add/remove plugins and Skills to store them with the agent; plugin capability selection is Codex-only and configured capabilities synchronize before execution |
| Advanced MCP                        | In fixed mode, edit MCP JSON in Tools and skills and check format/source trust; do not put credentials in prose or chat                                               |
| Prompt references                   | Plugin/Skill references require fixed capabilities and lock required selections; review/remove the reference before changing its required item                        |
| Save                                | Review capabilities and save. When editing an existing agent, check any saved bindings.                                                 |
| Disable                             | Disabling in project agent configuration submits immediately, without another confirmation dialog; not deletion of the source agent or termination of an existing run |
| Share and re-enable                 | For a project-only entry, this restores access for that project. Older workspace shares retain their workspace scope when reauthorized. Check the scope before proceeding.                                               |
| Remove from space                   | Removes the space association, not a project's Disable action or deletion of the source resource                                                                      |

### Add and create Agents

In a cloud project, open **Project settings → Project members** and select **New agent** if available. The same form opens as in the agent directory. The header shows which project the agent will join. Enter a name and instructions, then configure **Skills and tools** as needed. Adding the agent to the project does not share your device with the project.

If the agent was created but saving access failed, select **Retry** under **Access and sharing**. The agent joins the project once the permissions are saved. If joining failed, select the existing agent on the invitation page and choose **Add to project** again. You only need to create the agent once.

When editing responsibilities, type `$` to search available plugins and Skills. Catalog changes update the candidates while preserving your draft. If one catalog fails to load, retry from the candidate menu; other successfully loaded catalogs remain available.

When delegating an issue, confirm the resources provided and select any missing device or model. Existing agents retain their fixed devices and models. Wework still checks permissions before each run. See [Collaboration device settings](./devices.md#collaboration-device-defaults).

Cloud model requests end after 10 seconds and release the pending cache entry,
so refreshing starts a new request. You can still select and save a cloud model
while device-native model discovery fails or remains pending. Agents
load their member lists independently. If a list fails to load, select **Retry**.
You can still view loaded agents and save role changes.

Basic project settings initially show project properties. Expand **Tags** to load
task tags, with retry on failure. Once loaded, tags used by tasks remain manageable;
renaming or deleting a tag also updates the affected tasks.

### Set cloud board access

Cloud projects have two access modes: **Private** and **Public**. A public project grants every signed-in user the Viewer (read-only) or Developer (create and edit issues) role. A private project is available only through existing grants. Project roles are Owner, Maintainer, Developer, and Viewer. Owners manage the project and members; Maintainers can also manage issue security. Developers and above can assign the issue owner, and the issue creator can always assign their own issue.

Issue visibility is set separately during project creation, in project settings, and on each issue. Choose whether new issues default to **Visible to project members** or **Related people only** when creating the project; Maintainers can change the default or individual issues later. Owners and Maintainers see every issue. Other users see open issues and issues related to them: issues they created, are assigned to, collaborate on, have an active execution task for, or that are assigned to a robot they created. Unrelated issues are omitted from boards, tables, execution lists, and project conversations. Opening one directly returns not found.

DingTalk controls access to AI Table records. Wework project roles control entry and editing in its table view.

### Linking local code projects to project spaces

Opening a local code directory no longer creates a collaboration project. Existing local collaboration projects remain accessible and archived ones stay archived.

New conversations started in a local project inherit the selected project space. Before the first message is sent, the composer shows **Add to board · Project space name**. Sending creates a task in the selected local or cloud project space and links the conversation. Repeated synchronization of the same conversation does not create duplicate board tasks.

The default project space belongs to the local project's settings and is stored with that project's device-local state; the project space does not keep a reverse link. Use the composer's **+** menu to select, replace, or remove the project space for an individual conversation before sending.

Project-space lists, default-space selection, and current-task links are resolved in the background. The composer, image and file paste, attachment upload, and message sending remain available while a lookup or link is pending. Wework adds the project context or completes the task link after the result arrives instead of blocking the conversation with a linking state.

### Initialize the project execution environment

You can create and update issues manually without preparing a project directory. On the first agent run, Wework prepares it on an authorized online device. If the environment is not ready, open **Project settings → Run settings** to check the device and project setup.

After setup, the collaboration home reloads project and device status. If a warning remains, check that the device is online and review the preparation result in **Run settings**.

## Board quick start

You can create an issue even when no device has been added, the device is offline, or the environment is not initialized. Creating an issue does not redirect to execution environment settings. Manual work can continue; configure the environment when AI execution is needed.

The first time an empty project-space board is opened, Wework shows a collapsible three-step guide above the existing board:

1. Create the first issue. Choose the **Build feature**, **Fix problem**, or **Research proposal** template to start with a useful description structure.
2. Open the card details to review its description, owner, execution progress, and deliverables.
3. Drag the card from **Inbox** to **Ready** and confirm that the board action updates its status.

Each completed step is marked automatically, and the guide hides after all three steps are complete. Choose **Collapse** to reduce its footprint temporarily, or **Don't show again** to disable it for the current user and project space. Boards that already contain items do not interrupt users with this first-run guide.

Empty columns also explain what belongs in each stage and name the creation action that is currently available. During a drag, the destination column describes the resulting status. The default **My tasks** board uses task terminology, while other project spaces continue to use issue terminology.

<a id="member-dispatch"></a>

### Assign to members

Go to **Collaboration → Projects → select a cloud project → Board** and choose **Assign to members** beside the new issue button. Calendar and Gantt offer the same action. It is available to Developers and above in projects using the built-in issue service.

Enter a shared goal and select eligible project members by name. Add individual briefs where needed. Empty briefs use the shared goal. Only include content appropriate to share under project permissions. Choose **Confirm assignment** to open the parent issue you own. Each recipient gets a child issue and controls whether their assistant handles it. A **via assistant** label identifies a delegated reply without revealing a private assistant name or implying personal approval.

If delivery is uncertain, choose **Retry original request** in the same dialog to reconcile it. If the server version does not support member dispatch, assign individual issues directly.

<a id="board-views"></a>

## Save and switch board views

The native task board's view dropdown on the right provides switching, creation, and board settings on the same toolbar as **Focus view** and **Archived**. Choosing **Base board** always displays lanes in the project's configured status order, normally Inbox, Pending, In progress, In review, and Completed. Personal grouping preferences and workflow tags cannot override this order. Status and custom tags remain separate Issue properties.

Project administrators can save multiple views, bind each lane to a status or tag, reorder lanes, configure tag filters, and choose the project default view. Entering a project opens its default; subsequent switches apply to the current visit. Views and their default are shared with project members. Deleting the default view restores the base board. Lane settings and card fields are edited in one dialog and saved together; card fields apply to every view in the project.

Add an **Other (unmatched)** lane, name it **Backlog**, and move it to the left. Each view supports one such lane. It displays Issues within the view filters that match none of the other status or tag lanes. New unmatched Issues appear automatically, including those with unrelated business tags. Dragging back removes all stage tags bound by this view while preserving other tags and status. If the status still matches another status lane, change the status first. A return that would violate the view filters is also blocked. The lane’s create action keeps the normal initial status and supplies tags satisfying the view filters. The action is hidden when that status matches another lane or the filters cannot be satisfied.

Tag names allow up to 32 Unicode code points, including supplementary characters such as emoji. Stored names have no leading or trailing whitespace; lanes and filters must reference the same canonical names. Issue tags, project tags, tag lanes, and filters use the same length limit. Longer input displays an error and cannot be saved; names are never automatically truncated. Historical long tags retain their original values when read or when unrelated fields such as titles change.

Each Issue and the tag catalog saved in project settings allow up to 20 distinct tags. Dragging an Issue with 19 tags into a new tag lane adds its twentieth tag. Adding another tag at the limit displays an error, preserves the original tags and version, and shows no success feedback. Replacing a tag between two tag lanes remains available. Tag lists are never automatically truncated; historical lists above the limit remain intact when read or when unrelated fields change.

Renaming or deleting a tag in a native project saves the catalog, tags on undeleted Issues, lane bindings, and filter references together. A project version conflict or any Issue update failure rolls back the entire operation so it can be retried after resolving the error. Externally hosted Issues do not support this transaction across records. Failed bulk status changes in the table list the affected Issues and reasons; successful Issues are deselected while failed Issues stay selected for retry.

| Drag direction  | Issue changes                                                                  |
| --------------- | ------------------------------------------------------------------------------ |
| Status → Status | Update status and keep tags                                                    |
| Status → Tag    | Add the destination tag and keep status                                        |
| Tag → Status    | Update status and keep tags                                                    |
| Tag → Tag       | Remove the source tag, add the destination tag, and keep other tags and status |

An Issue can appear in both its matching status and tag lanes. After a cross-type drag, the destination card is highlighted and feedback describes the actual change. Dragging into a tag lane never reopens a completed Issue. Custom views with In progress or In review lanes also support Focus view to expand execution progress.

When an administrator opens a project with historical tag grouping, Wework saves the corrected base grouping while preserving the status order, Issues, tags, and default custom view. If saving fails, the status board remains usable; choose **Retry saving** in the message to try again. Switching views changes the current display without saving the project grouping. Concurrent view configuration changes produce a conflict message and refresh the latest configuration. Older clients cannot edit unknown view formats created by newer versions.

## Quick tag filters

Choose **All tags** in the board toolbar, type to find tags, and select one or more.
An Issue matches if it contains any selected tag. The filter preserves lane grouping
and combines with board search and saved-view conditions. Clear the selection to show
all tags; switching projects or views resets it. Filtering does not change shared views.

<a id="issue-properties"></a>

## Edit Issue properties

The description area shows a loading message while it fetches the body. If loading fails, select “Retry” to fetch the body again. An editable Issue with a confirmed empty description shows “Add a description with background, goals, or requirements…”; click the description area to start writing. Read-only Issues show “No description yet”. Hints are never saved as description content.

Issue details show status, priority, assignee, milestone (when supported), date range, tags, and participants below the title, alongside visibility and project context. When a run needs approval, **Execution status** shows “Awaiting approval”. Each linked task shows its own completion status under **Linked tasks**. Add or remove tags and participants directly. Read-only Issues display existing values with property editing disabled. Choose **All properties** in the same area to expand supplemental fields including creator, [parent issue](#link-sub-issues), and assignment details. Choose **Collapse** to collapse these controls and remove them from the Tab sequence. Tags and participants remain visible. The top-right **Actions** menu provides archival when permitted. Narrow windows prioritize the detail dialog. Closing it restores project navigation.

Tags, status, priority, assignee, date range, and milestone save immediately
for existing Issues. In native projects, parent changes save when you confirm.
Press Enter or leave the title field to save a title change.
Type in the milestone picker to search; choose **Not set** to remove its association.
New Issue properties are still submitted together when creating the Issue.

Only the description requires **Save**. Saving properties never submits an unsaved
description, and cancelling description editing does not revert saved properties.
Failures display an error and a retry action. Consecutive changes are saved in order;
submitted changes continue to finish after leaving the detail view.

<a id="link-sub-issues"></a>

## Link, change, or remove a parent issue

For example, you can track an existing acceptance test in the QA project under a release Issue in the Product project. Both Issues stay in their original projects and keep their existing access settings. You need to be able to view the parent and edit the child. Native cloud projects can link to other native cloud projects. Native local projects can link to other native local projects on the same device. Issues hosted by external providers do not support cross-project links.

1. In **Collaboration → Projects**, open the Issue you want to use as the parent. Choose **Link existing sub-issue** in the description header. If the Issue does not exist yet, use **Create child Issue** to create one.
2. Search by project name or key and choose the project containing the child. Search by title or ID and select the Issue. Use **Switch project** at the top of the list to choose another project. Read-only Issues and Issues already linked to this parent are disabled.
3. Check the project, ID, and title of both Issues, then choose **Link issues**. Each Issue can have only one direct parent. If the Issue is marked **Has a parent**, choosing **Change parent issue** replaces the previous link. Choose **Cancel** to keep it.
4. In the parent’s **Sub-issue** list, select a row to open the child in its project. Select the parent ID at the top of the child’s details to return. Details show only linked Issues you can view.

You can also start from **All properties → Parent issue** on the child. The list opens in the current project. Choose **Switch project** to find an Issue elsewhere. Select a parent and confirm. When creating an Issue, the parent you select is saved when you submit the new Issue.

To remove the link, select the **Unlink sub-issue** icon on the right of the child’s row in the parent’s **Sub-issue** list. Alternatively, on the child, choose **All properties → Parent issue → No parent issue**. Confirm with **Unlink**. Both Issues are kept.

If saving fails, check your permissions. An Issue cannot have itself or one of its descendants as its parent. If someone else changed the parent, refresh the details and select again.

## Sub-issue progress on cards

Issue cards with sub-issues show a progress ring and **Sub-issues 2/5**, meaning 2 of 5 direct sub-issues are completed. The ring turns green when all are complete. Select this control to enter the Issue's sub-issue board without opening its details.

Card progress counts only direct, unarchived sub-issues you can view in this project. Open the parent’s details to see sub-issues in other projects. Search, tag filters, and grouping do not affect the count. The control is hidden when no eligible sub-issues exist. Local and cloud projects share this presentation.

Desktop regression: `pnpm --filter wework e2e:desktop --segment collaboration-parent-board`. The new progress checks share the existing parent-board CI checkpoint and desktop runtime.

## Lane sorting

Each lane on a native project-space board has its own **Sort by** control and defaults to highest priority first. Add ascending or descending rules for priority, creation time, and update time, then move rules up or down or remove them. Rules apply from top to bottom: each subsequent rule breaks ties, and manual order breaks any remaining ties. Choose **Manual order** to reorder cards within status, priority, assignee, or tag lanes, or insert a card into another lane at a specific position. Non-status lanes can mix Issues with different statuses; reordering within a lane preserves status, assignee, and tags. Manual positions use the project’s shared order across groupings. Preferences are saved on the current device by user, project space, grouping, and lane, are restored when reopening the board, and do not affect other members. Drop onto the blank space at the end of a lane to append a card. Group fields and position are saved together; a failed save commits neither. Changes to different lane preferences in multiple windows are retained independently and synchronized to open boards.

Desktop sorting regression: `pnpm --filter wework e2e:desktop --segment collaboration-board-sorting`. This independent checkpoint runs in Core CI against the real cloud backend and local SQLite, covering default priority, independent compound lane rules, restoration after window reloads, rejected within-lane reordering under automatic sorting, and persistence of manual drags and cross-lane moves.

Post-save refresh recovery regression: `pnpm --filter wework e2e:desktop --segment collaboration-board-move-recovery`. This independent Core CI checkpoint uses a real Developer member with three visible Issues interleaved with hidden siblings. It verifies backward moves, visible order after interrupted snapshot delivery, recovery on reload, and fields and ordering across concurrent moves and out-of-order snapshots. The test faults only transport of real backend responses and verifies that hidden Issues remain invisible.

## Calendar, Gantt, and table views

Use the project-space header to switch among **Board**, **Calendar**, **Gantt**, and **Table**. Issue details use one date-range control for the start and end dates. If only one date is set, Calendar and Gantt treat the issue as a one-day task.

- **Calendar** displays tasks by month, week, or day. Multi-day tasks use continuous bars; when a task crosses a week boundary, each row keeps its outer spacing and continues on the next row. Dragging any segment moves the whole task and highlights the destination dates. Calendar does not expose separate start or end resize handles.
- **Gantt** displays a week, month, quarter, or year timeline. Drag the whole bar to reschedule a task while preserving its duration. Hover the bar and drag either edge to change only the start or end date. Unscheduled tasks appear below the timeline and can be dragged onto a date.
- **Table** shows title, status, priority, assignee, tags, start date, end date, execution state, and updated time by default. Issue IDs and assignment sources are hidden by default. Select a sortable header to toggle ascending and descending order; status, assignee, and tag headers provide filters. Selecting multiple rows enables bulk status changes and bulk archive, while a single-row archive uses an icon action.

Calendar and Gantt filters, grouping, and sorting are first stored as personal settings on the current device. Choose **Restore project settings** to discard personal changes. Members with project-management permission can choose **Save as project settings** so other members open the project with the same defaults.

## Project members and run settings

<a id="project-run-settings"></a>

Open **Project settings → Project members** to check the device and model for each agent. **Run settings** manages project devices and setup. Issues assigned to people require no device.

- Use the link to the agent list to return to **Project members**. Runs can follow the agent configuration, prompt for a device or use the project device pool. External agents run in their own systems.
- Choose **Project devices → Add device** to authorize a device. Expand **Project setup** to configure repositories and setup steps. Wework prepares the project directory on the first run. Managers can also save the configuration and choose **More → Prepare project directory ahead of time** on an online device.

When you switch settings pages in the same project, unsaved drafts on visited pages are retained, including project details, repositories and setup steps. Switching does not save changes or run setup commands. Save on the relevant page before leaving project settings, switching projects or reloading the app.

On the **Agents** page, open **All projects** and select a project. Under **Project agents**, find the lead agent and select **Add collaborator** to set up roles or **Edit roles** to change existing responsibilities. Expand the rows for members, rules, execution requirements and sharing to edit them. Select **Discard changes** to restore the saved settings or **Save** to submit changes.

Reference stages have a **Stage description** and an **Executor**. Selecting **Back to agents** with unsaved changes offers **Continue editing** or **Discard and return**. Sharing uses the last saved version. Save first to include recent changes.

Use the back button at the top left of the invitation page to return to the previous page. With the search box empty, you can also press Esc. Project dialogs for assigning roles and configuring automatic rules keep Tab / Shift+Tab inside the active dialog. Escape closes the topmost layer and focus returns to its trigger. Deleting an automatic rule requires confirmation. Canceling preserves it. Users without project management access can inspect rules through a read-only editor.

For projects that support automatic processing, Owners and Maintainers can open the rules directly from **Collaboration → Projects → Automatic processing** on the project row.

Under **Project settings → Automatic processing**, choose **Agent** and select the agent responsible for the issue. For an agent with collaborators, choose **Run alone** to assign only that agent or **Run with collaborators** to let the lead coordinate the work. Each agent uses its own run settings. In the processing-target list, use arrow keys or Home / End to move focus and Enter to confirm. Escape closes the list and returns focus to its trigger. When the server rejects a Cron expression, the editor preserves the draft, opens advanced settings and focuses the invalid field. Correct the expression and save again.

With **Issue created**, enter a **Tag** to process only issues that already carry that tag at creation. Save and enable the rule to activate it. Leave the field blank on a new rule to match all new issues. Use **Tag added** to handle tags applied later.

In narrow windows, **Collaboration navigation** above project settings expands Home, projects and the other collaboration entries. Selecting a location collapses it again to leave room for configuration.

Each setup step has **Setup command** and **Working directory (optional)** fields. An incomplete repository associates the validation error with its empty fields and focuses the error message. Complete or remove the repository and save again. Editing or saving configuration in settings does not execute setup commands.

Project managers can edit the name and description under **Basic information** and select **Save changes**. Under **Basic information → Tags**, enter the **Tag name** and select **New tag** to submit it.

After saving an automatic rule, you can return directly to Basic information without reloading. If **Configuration saved, but project details could not be refreshed. Retry the refresh.** appears, **Retry** only reads project details again. It never repeats the configuration write.

Project automation uses devices authorized for the project. Configure the required device and model before enabling the rule. Using your device for a manual run does not add it to the project device pool.

Opening a template under **Configuration sharing → Choose template** shows its details within the same dialog. Choose **Back to templates** to continue browsing. **Confirm collaboration configuration → Customize members** switches between the role summary and editing form. Use **Save to My templates** to retain the current configuration or **Export configuration (YAML)** to download it.

The dialog closes after saving. Check the sync status under **Save as collaboration template**. Local copies remain available offline. If synchronization fails, select **Retry sync** without saving a second copy.

Saving keeps the template private. To share it, open **Collaboration → Projects → Browse workflows → My templates**, view your synced template, and select **Publish to marketplace**. Review the content before choosing **Publish template**.

Use **Project settings → Run settings → Project setup** to add repositories and setup commands. Projects can use a blank working directory without a repository. Selecting a repository or entering its Git URL fills in its name and directory. Expand **Advanced options** to customize the name, directory or branch. Setup steps are optional.

Once setup finishes, the device row in **Project settings → Run settings** shows **Project directory ready**. A version conflict preserves your draft. **Load latest configuration** replaces it with server values. **Keep draft and refresh version** retains your input without submitting it. Review the draft before clicking **Save configuration**. A failed read can be retried without repeating a write.

Manual work does not require execution-environment initialization or an extra form. Choose status or assignee in Issue details; property changes save independently of unsaved description. See this page's [project operations](#project-controls) for discussion assignment, archive and restore.

<a id="project-conversations"></a>

## Message AI

Select the always-visible **Ask AI** button on the right of the board to expand its conversation sidebar. The **New conversation** icon next to a project in the collaboration sidebar also opens it. You can start without assigning assistants, choosing an AI lead or enabling experimental features. Both local and cloud projects are supported. New conversations run on the current computer with the current project board as their default context, subject to the user's actual access and execution permissions.

The sidebar keeps the current project and Issue capabilities visible. Ask **list issues** to query this project's Issues, or request Issue creation, status changes, or assignment changes. Results identify the project and Issue; an empty result explicitly states that no matching Issues were found in the current project. Say **list personal tasks** or **list my conversations** for personal execution tasks or conversations. The assistant asks for clarification only when the target is ambiguous. The home assistant has no implicitly selected project; name the project when needed.

The board filter toolbar adapts to its pane's available width. In a narrow pane, grouping, group-value, tag, milestone, parent-row, and Ask AI controls collapse to icons, and the search field becomes shorter. This also applies when the conversation sidebar is open. Hover or keyboard-focus an icon for its full label; filtering and switching behavior stay unchanged.

Send a message directly without selecting another project or working directory. The sidebar header identifies the current project. Start new conversations, switch between existing conversations, or reopen the sidebar and choose a previous conversation to continue it. Local and cloud project histories are kept separate. If the local execution environment is unavailable, the sidebar reports the error; send again after recovery. Creating the first conversation or refreshing the conversation list preserves a follow-up draft already being typed. Starting, returning to and switching conversations retain each conversation’s own draft.

Opening a conversation does not enable background project coordination. For work that needs a tracked owner, status, and deliverables, create a board task and assign a person or an agent.

## Issue details and execution tasks

<a id="issue-linked-existing-tasks"></a>

### Link an existing task

Creating one Issue in a personal conversation links it to the current task by default and keeps earlier Issue links. Say “Create it without linking this task” to opt out. Batch creation does not select an Issue automatically.

Say “Link this task to DEV-42” to add an existing Issue. Select the title above the composer to open the current Issue. If you then link DEV-43, say “Unlink this task from DEV-43” to remove only that link. The task and both Issues remain available. The conversation does not switch back to DEV-42 automatically. To select it, say “Link this task to DEV-42” again.

In Issue details, expand **My tasks** and select **Link existing task**, search by title or ID, and select an existing task from your current task list. Saving the link adds it to the linked task list without starting it or changing the Issue status. A personal task can link to multiple Issues. Open the original conversation from **My tasks** on any of them. Read-only Issues hide this action. A failed link keeps the picker open for retry.

In Issue activity, click an attachment link or embedded image to preview it and download the original. Images, Markdown documents and other files share resource resolution and authenticated reads for the current Issue. An attachment ID identifies a file directly; local and relative paths match the link label and full basename exactly. Only a unique match opens. Execution paths are never read as files on the viewer's device.

<a id="issue-resource-preview"></a>

### Attachment and document previews

Open an image in the Issue’s **Attachments** section. When there are multiple images, use the left and right arrows in the preview to cycle through them in attachment order, skipping other files.

Open **Collaboration → project board → Issue → a file link or image in activity**. Markdown attachments render as documents, with embedded images and file links resolved from the same Issue's uploaded attachments. Ordinary web links still open the webpage. Text, code and HTML attachments display source; download other formats to obtain the original file.

Image or file loading failures show an error and **Retry**, retaining the current Issue and preview location. Correct missing or ambiguous attachments, or use an explicit attachment link, then retry. Switching Issues resolves resources again instead of displaying a same-named file from the previous Issue.

Opening an issue from a project-space board shows its attachments directly in the detail panel, with actions to download, remove, or upload more files. The attachment section uses the same dividers and spacing as the other detail fields, and the complete row containing the file name and size downloads the file. A download shows progress; if it fails, the attachment remains available, an error is shown, and the row can be selected again to retry. The detail view keeps each file name and size visible instead of showing only an attachment count, so the context can be checked before execution starts.

Selecting **New task** in the issue detail opens the task conversation sidebar on the right. Describe the work in the composer and send it to create and link the execution task. Wework keeps this input step even when the issue is already **Pending** and never starts an empty task directly.

For substantial assigned work, collaboration Agents delegate execution to native subagents by default while the primary Agent coordinates, verifies and replies concisely. No extra delegation request is needed. Verified replies appear as Issue comments. The primary Agent can also post a material change, a blocker or a question that needs your input. Tool calls, waits and routine subagent updates stay in the execution conversation. Approval requests still appear when required. Simple questions are answered directly. Subagents retain the original task's context and permission limits without creating extra Issue execution tasks. Explicit single-agent mode still disables subagents.

Comments in the issue activity have two different execution semantics:

- Sending a new top-level comment from the bottom composer creates a separate execution task from the issue title, description, attachments, and current project configuration. The new task can read the issue context, but it does not automatically inherit another execution task's conversation history.
- Selecting **Reply** inside an execution activity continues the original execution task and model session owned by that activity. Use it to add requirements, ask follow-up questions, or request corrections without creating another parallel task.

When a team needs your input on a cloud project Issue, the manager or an assigned member mentions you in the activity feed. Select **Reply** on the question. For example, if the manager asks who should get a new feature, your reply lets it delegate work in the same conversation. If a member later asks about the default setting, reply to that question to continue the existing assignment.

The current round stays open while the team waits. Only a mentioned person who still has permission to run the agent can answer the question. Other people can join the discussion without resuming the work. A business answer does not grant permission to perform an action.

If the system schedules a retry for the manager during status reconciliation, the retry uses your original answer. If the executor reports a failure directly or the system schedules no retry, the question returns to waiting while it is still current. Select **Reply** on that same question and answer again.

The **Execution tasks** section lists these independent tasks separately. An increased task count normally means that a new top-level comment was sent; a thread reply adds another turn to the original task instead.

In the web interface, execution-activity replies retain unsent queued content. If the runtime connection or status read fails, inspect the error and retry from the reply area. The reply continues the original task after the connection recovers and its current execution state is read. Events from the old connection cannot release queued replies during reconnection, and reconnection does not create a replacement task.

The web comment composer tracks execution catalog and model discovery separately. Retry refreshes the execution catalog and models for the currently selected device. A failed refresh retains information from the same source, while failed or pending model discovery remains unready. Changing runtime connections clears the previous workspace selection and model results. Replies bound to an existing execution session do not depend on successful model discovery for a new task.

For ordinary tasks linked to local issues, the Executor writes the issue status from the runtime lifecycle. The board and the issue summary above the task composer use lifecycle transitions to refresh the issue. An ordinary private task linked to a cloud issue marks it **In progress** after task creation is accepted. When an agent has assistants, it assesses the members’ results and updates the issue status. Creating a member task does not overwrite that decision.

Use the UI's archive action for an unneeded Issue from its board card, table row or details' top-right Actions menu. Review subtasks and linked runs first; failure to stop a run means that merely submitting the request is not successful archival. Restore from the project's Archived list. Archival is not permanent deletion.

## Project-space files

The **Files** tab in a project space shows shared files and delivery snapshots together. Shared files support upload, folder creation, rename or move, delete, and open; delivery files can be edited in the corresponding Issue’s delivery details. Select the preview action next to any shared file, delivery snapshot, or local task attachment to open it in the reusable workspace file preview panel on the right. The original download or open action remains available.

Local and remote project spaces share files differently. Local project spaces aggregate attachments sent by users and generated by AI during task conversations into the **Task attachments** area by default. Remote project spaces do not expose raw task attachments; files appear in the project-space Files tab only after a task is completed and explicitly delivered. Remote delivery does not include the entire conversation by default. Select the chat messages, conversation attachments, and local files or folders that should be included in the snapshot.

When a cloud project Issue is assigned to you with **Notify assignee** selected, Wework displays a system notification on connected desktops with notifications enabled. This option also applies when reassigning an Issue to yourself and wakes eligible assistants configured for automatic handling. Selecting the current assignee again does not send another notification. Use **Redeliver to …** in the assignee menu to explicitly create a new delivery and notification, including for an Issue assigned to yourself.

## Project space automation

Project space boards include an **Automation** tab that manages robot members and the execution queue together.

### Robot members

Members with project permissions can add robots (AI members) and configure each robot's name, model, system prompt, visibility, execution environment (local or cloud), and execution mode. Tasks assigned to a robot are executed automatically by that robot.

### Execution queue

The execution queue shows waiting and running tasks in columns:

- **My tasks**: tasks assigned to the current user that are not finished yet.
- **One column per robot**: tasks assigned to that robot.

The queue can be filtered by execution state (pending approval, queued, claimed, running, failed) and searched by title; running tasks show a spinning status icon. Robots configured for manual approval put their tasks into the pending approval state until a member approves them.

### Automatic PR repair

Under **PR automatic repair** in the **Automation** tab, choose which abnormal states should continue the original task and ask AI to repair the change request. Supported triggers include failed checks, merge conflicts, Merge Queue failures, Merge Queue timeouts, and Merge Queue conflicts. An optional instruction can be appended for the AI. The configuration is stored with the project space and can be changed by members with project-management permission.

Automatic repair reuses the PR/MR monitoring state shown on the board and in the task sidebar. A trigger continues the linked task conversation rather than creating a replacement task, and a closed PR or MR does not trigger repair. The task's execution device must be online, and its `gh` or `glab` CLI must be able to read the repository.

### Automation rules and AI management

Automation rules can run on a schedule or be triggered by project events such as task creation and by webhooks. Rules can be enabled or disabled, run immediately, inspected through their run history, and cancelled while unfinished. Scheduling runs on the server, so the Wework client does not need to remain online.

A lead agent plans the work using the members and stages selected for the issue. It gives each member specific instructions for that assignment. After reviewing the results, it can continue work, request review or complete the issue. If an existing assignment has a human lead, the lead can open **Coordinate this round** in issue details, add work, select recipients, enter instructions and choose **Dispatch work**. Once results are in, select **Submit decision**, choose a status and give a reason.

Issue activity describes assignments as “Project manager assigned ‘Task title’ to Member” without repeating a manager role label. When a linked execution is available, select **View execution** to open its details.

Each rule selects one assignment strategy:

- **Manual selection** fixes one project robot. When the rule fires, the original board task is assigned directly to that robot through the same execution flow used by an ordinary human assignment.
- **AI managed** lets an AI manager use a restricted MCP to read the original task and the capability descriptions of currently available project members and project robots, then directly assign the best candidate. If none is suitable, the task stays unassigned. The manager never executes or owns the original task; its final text is an audit record and is never parsed as an assignment.

AI management supports two manager sources. **Custom AI** selects a model and a local or cloud Wework device and uses the existing Wework runtime transport with exactly three MCP operations: read the task, list assignment candidates, and assign the task. **Wegent agent** uses an accessible, fully configured Wegent agent; the Backend creates a standard Task/Subtask and provides an equivalent MCP scoped to the current project, task, and automation run. If a project robot is selected, that robot is the business-task executor; if a project member is selected, automation only changes the assignee.

After a robot is selected, automation calls the same board-assignment path as a person. The robot keeps its current model, device, code workspace, and execution mode. Local work stays **Queued** while its device is unavailable and is claimed when Wework reconnects; the Backend dispatches cloud work. Execution records do not store model credentials; runtime configuration is resolved when execution starts.

The manager's decision is shown in its own parent comment. When the selected project robot starts, it creates a separate execution comment. Only the project robot's completion can move the original task to review; completing the manager decision does not complete the task.

The Automation tab is available for local, GitHub, and GitLab project spaces. DingTalk AI Table project spaces keep their data in the external table and do not show the tab.

## Create a project from the composer

Open the project selector above a new-conversation composer to create a blank project or add an existing folder. After creation, the project appears in both the sidebar and the composer and immediately becomes the workspace for the current new conversation.

If you switch to a standalone conversation, use **New conversation** on the project row to create a fresh project conversation and select that project again. Wework does not reuse the standalone conversation's input or session state.

## Regular workspaces and worktrees

- A regular workspace runs tasks directly in the project folder.
- A Git worktree gives each task an isolated branch and folder, which is useful for parallel changes.

For worktree tasks, the file tree, terminal, and development tools use the task's worktree. Commit or preserve changes before archiving the task.

## Multiple devices

A project can reference a different folder on each local, cloud, or remote device. Select the device that contains the code when starting a task. Copying a task to another device requires a project folder on that device.

On macOS, open a folder from a terminal with `wework .` or `wework /path/to/project`.

## Editing deliveries

For the initial entry, open **current task workbench → Toggle summary → Deliver / Deliver to task…**. It requires a current task and available linked-project/delivery context. If no Issue is associated, first use the summary's project-space association action; arbitrary historical messages are not a delivery entry. Inspect summary output/source items before choosing what to include in the snapshot.

Set a title and Markdown notes when delivering, and select the messages, files, or folders to include. The title initially uses the current task title.

After confirming a delivery from a task, a successful save closes the delivery dialog and opens the linked Issue's detail drawer so you can review its delivery records. If saving fails, the dialog stays open with an error so you can retry.

The delivery is saved in the project space that owns the linked Issue.

Open a delivery from its Issue and select **Edit** to change its title, notes, files, and selected messages. **Select more source messages** reads the source conversation under current access permissions. If the source is offline, deleted, or inaccessible, existing messages can still be kept or removed. Assets referenced by deliverable requirements cannot be removed directly.

**Save changes** updates the same delivery and preserves its link, source task, and initial delivery time. Editing does not complete tasks again or advance workflows. There is no version-history UI. Cancel makes no changes. Failed saves retain the form. On a concurrent-edit conflict, preserve any text you need before choosing **Reload and discard edits** to view the latest delivery.

Local projects support offline editing. Cloud projects require access to the Issue and a Developer or higher project role. The Files tab shows the saved attachments.

Desktop regression: `pnpm --filter wework e2e:desktop --segment collaboration-delivery-editing`. This independent Core CI checkpoint creates its own project and delivery and checks editing, cancellation, version conflicts, and persistence after reloading.

## Copy an Issue web link

Open an Issue in a cloud project space and click **Copy web link** in its detail header to copy its address on the connected Wegent website. The button confirms success with **Copied**; if copying fails, click again to retry. Recipients still need to sign in and have access to the project.

Local project space Issues have no corresponding Wegent webpage, so this action is hidden. It is also hidden until the cloud website address is available.

<a id="independent-issues"></a>

## Independent Issues and My issues

When creating or editing an independent issue, add an agent and open **Runtime (optional)**. Select a device and model for each agent. You can pair your device with an offered model or an offered device with your model. Saved settings are private to you and apply to that agent in this issue.

Open an independent or project Issue from **Collaboration → My work → Participating**. Both use the same details panel on the right. Choose **All properties** below the title to see who created the Issue and when. Select the participants to view the list or add people if permitted. Expand **My tasks** to see linked tasks and available actions.

When a cloud Issue is created, the creator and invited participants receive a notification in their connected private IM chats. When participants are added later, only the newly invited people receive an invitation notification. The message includes the Issue title and a link to open it, and follows the IM setting under **Notification settings → Collaboration notifications**. **Save without notifying** skips the assignee notification.

In Wegent on the web, the Collaboration sidebar offers **New issue**. Choose **Home**, then select **Assigned to me**, **Participating** or **Created by me** in the content pane. Choose View issue on the web in an independent Issue notification to open the details in the matching list. Sign in to view the to-do, download shared attachments, and join the discussion.

<!-- ui-source: ../packages/collaboration/src/platform/IndependentIssueDialog.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/IndependentIssueEditor.tsx -->
<!-- ui-source: ../packages/collaboration/src/platform/PersonalIssuesView.tsx -->

On the collaboration home and personal Issue pages, a small icon in the filter toolbar indicates loading and keeps existing rows in place during refresh.

Open **Collaboration → My work**. Choose **Assigned to me**, **Participating** or **Created by me** in the content pane. Each view includes local and cloud project issues and independent cloud issues for your account. Choose **Show archived independent issues** in the filter menu to view archived items. Rows show the creation time. When the list narrows, the status and assignee move below the title.

On **My work**, selecting an issue opens a tab on the right. Saving a new or shared independent issue opens a detail drawer. In the three personal issue views, the drawer stays expanded when you switch issues. A linked task opens a second drawer. Close it to return to the issue, or select the project heading in the list to open its board.

Connect a cloud account and choose **Collaboration → New issue**. To track it yourself, enter a title, keep **No project** and yourself as the assignee, then select **Create Issue**.

1. Enter the title. Add context or the expected outcome if needed. Keep **No project** or choose a project.
2. Select the assignee at the top and search **People** or **Agents**. Select the lead agent and review the assistants and their roles below it. Select **Add collaborators** to invite others.
3. Open **More settings** to set status, priority and due date. For an independent issue assigned to an agent, the form shows device and model settings by default. Project issues follow the project’s run settings. Adding a device immediately updates project access, which persists even if you cancel the issue. See [Collaboration device settings](./devices.md#collaboration-device-defaults).
4. Add, preview or remove attachments as needed. Check the audience in the footer and select **Create Issue** or **Delegate**. You can start a task from the saved issue. **Save draft** keeps the issue and attachments in this session only. Choose run settings again when you resume the draft.

Independent issues are private to the creator until invitations are added. Inviting an agent with assistants grants access to its members at the time of invitation. Later membership changes do not expand access. If you close the form with unsaved changes, choose **Keep editing** to retain your input.

Project and assignee pickers focus a search field when opened. Search projects by name, key or group. Group names and project keys distinguish duplicate names. Use Up/Down to browse candidates, Home/End to reach the first or last, and Enter on a focused candidate to select it. Enter in search does not submit the Issue. Escape closes the picker and restores trigger focus.

The project list announces loading while title and description remain editable. Same-name participant candidates show identifiers, retained after selection and in the assignee picker. Invitations still use the original identities.

The closed project picker keeps the project name and key; the candidate list retains full group context. Participant search announces result counts or no matches. An unconfirmed-save warning updates with the current interface language.

If the connection fails during saving, the current form keeps its contents and reports that the save result is unconfirmed. Check whether the Issue already exists before retrying. Closing the form does not delete an Issue that was saved.

In Issue details, the creator can invite colleagues from **Participants → +** and revoke direct invitations from the participant list. Invited people can read, edit, comment and work on the Issue. Managing invitations and deleting the Issue require the creator. Revoking a direct invitation also clears the person's assignment if they are the assignee. Any access they have as an assistant to an invited agent remains valid. Every subsequent read and write checks the current invitations. Assignees must be the creator or an invited participant.

Independent and project Issues share the list, its **Load more** action, and the detail panel. In an independent Issue, the creator and priority appear below the title. Edit the title, description, status, and priority in the detail, and post comments in **Activity**.

Open an Issue to discuss, edit or archive it. **Show archived independent issues** lists archived records for restoration. Only the creator can confirm deletion. Saves require the observed version; a concurrent change preserves the draft and reports a conflict so the current content can be reviewed before resubmitting.

The creator can **Associate project** after reviewing the permission change: project permissions will apply and existing participants receive no automatic project membership. One transaction preserves the Issue and comments, allocates a project sequence number, and opens the existing project detail. Target-project edit permission is required; project operations and permissions apply afterwards.

**Ask AI to help** creates a personal task from the currently authorized Issue content using the task page's selected device, workspace and model. It does not automatically change the Issue status or publish results; add the shareable conclusions as comments. Independent Issues are cloud-shared; cloud connection failures do not block local projects or the rest of the workbench.

To find another agent you can use, open **Collaboration → Agents → Shared with me**. Your assistant remains on the right in **My work**.

Independent Issue details show invited agents and their assistants. Before **Ask AI to help**, choose a processing agent. The action rereads Issue access and starts a task with that Agent without requiring a project. Project Issues retain project access control. If project association fails, the form explicitly states that the Issue is saved and the association is incomplete. Correct the selection and retry without duplicate creation, or close to retain the saved Issue. Any later unsaved edits still require a discard decision.

If an edit encounters a version conflict, the local draft is retained. **Reload latest content** still lets you choose **Keep editing**; only **Discard changes and reload** discards local changes and reads the latest Issue. You can then edit the refreshed content.

<a id="comment-child-issues"></a>

## Create child Issues from comments

In the Issue comment composer toolbar, use the **Assignment mode** branch icon and select **Create child Issue**, write a comment, choose an assignee, and select **Send and create child Issue**. The original comment is saved before the child is created. The selected assignee owns the child; the parent assignment remains unchanged. A failed creation or assignment keeps an actionable error, and retry reuses a child already created. Creation uses a stable operation identifier, so concurrent requests or a lost response do not create duplicate children.

In Issue details, the action row beneath each top-level comment places **Create child Issue** beside **Reply**; replies within a thread retain their own **Create child Issue** action. Use the action on any existing visible comment, including comments with or without mentions. The popover pre-fills an editable title from the comment and lets you choose an assignee before clicking **Create** (or **Cancel** to dismiss); confirming also adds a discussion reply linking to the new child. Current Issue edit and comment permissions apply; mentions grant no additional access. Children retain the stricter of parent visibility and the project default so copied comments do not become project-public.

The action row beneath an assistant reply provides **Copy** in the same row as **Create child Issue** and other comment actions. It copies the reply's original Markdown before rendering, preserving headings, lists, code blocks, and links for pasting into another task, conversation, or AI agent. The action briefly shows **Copied** after success. If copying fails, it shows **Copy failed**, and clicking again retries. User comments and execution events do not show this action.

<a id="project-integrations"></a>

## System integrations

Enable **Settings → General → Experimental features** in Wework to see **System integrations** and **Device sync**. Both are hidden by default. Members can view workbenches, draft stories and assign work without enabling experimental features.

Disabling the switch pauses collection on this computer. Saved programs, approvals and checkpoints are retained. Re-enabling it resumes local programs previously set to sync continuously. Other devices keep running independently. To stop a program there, select its execution device and choose **Stop** first.

Open **Collaboration → Project → Project settings → System integrations** in Wework. Local projects run on this device. In a cloud project, an Owner or Maintainer can select this Wework instance, an online cloud device or a remote Executor under **Execution device**. Check network access from that device first. Programs and checkpoints live there. Project members read the shared issues and workbench data under the existing project permissions.

- Choose **Import program** to load JSON. A program can contain plain JavaScript, point to an HTTP service that produces project results, or use the optional SDK.
- Choose **Develop with AI**. Select a development model, describe the sources, business keys, change criteria and destination, and select **Generate code**. You can also edit the JavaScript and JSON directly. Check proposed permission changes and choose **Apply to draft** or **Apply code only**. Select **Review and test**.
- In a cloud project, preview locally and choose **Edit and debug**. Changing **Execution device** keeps the code and manifest. Authorize sources, select any required runtime model and workbench, and preview on the destination. Switching leaves progress and schedules on the original device. Stop the previous schedule first to keep one writer.
- For private MCP, verify the endpoint and tool names. Enter the full Authorization header value and choose **Verify and authorize**. Only approve unclassified tools after verifying they are read-only. Keep credentials out of programs and model prompts.
- For internal sites, select **This Wework instance**. Under **Review permissions** during import or **Permissions** for an installed program, check the browser or web table URL and choose **Open source in the built-in browser**. Sign in on the right, confirm the page is accessible, then close the panel and choose **Read and preview** during import. Opening the source does not run the program or save settings. Each run opens the declared URL in a hidden window using the same browser session. Temporary filters in the original tab stay there.
- If the browser still stops during preview, check for a redirect to another site or a step that requires manual confirmation. Signing in leaves the program's same-origin restrictions in place.

**Script** suits sites with a stable structure. Enter the page URL and an optional program name. Edit the JavaScript or choose **Develop a crawler with AI** to create a chat draft. Add the goal before sending. AI can write a script once for future local runs. Use **Read this page** for a single page. Choose **Same-origin browsing and requests** for detail pages, same-origin GET or a site’s JSON responses. Choose **Same-origin requests and interaction** for clicks, input or selections. Check **Allow model calls** only when the code needs a model during execution. Choose **Review program** and review the code and permissions. See the [developer guide](../wegent/developer-guide/collaboration-data-sources.md) for multi-page and API examples.

**AI browsing** lets the model decide how to proceed based on the page. Enter the URL, goal and optional name. Select **Review program** and choose a model. This starter sends visible text and control information to that model, performs browser actions and extracts IDs and titles for issues. Confirm the model is permitted to receive this information. Inspect the page if extraction fails, sign-in expires or the site needs human approval.

**Table helper** handles visible HTML tables with headers. Enter the URL and table number starting at 1, then **Read headers**. Choose the business ID and title manually or click **Suggest with AI**, select a model, then **Send headers and suggest**. Only column names go to the model. Check that the ID is unique and stable. Select optional description columns and click **Review program**. The starter uses Pending or the project’s first status. For custom logic, use **Draft with these columns** and add the URL and business rules in the chat draft.

Select a model or a workbench with approved data access when requested. **Read and preview** accesses real sources and performs browser actions. Model charges may apply. Only approve trusted interactions since website buttons can have side effects. Project writes and declared events wait until saving. Review **Calls**, issue and workbench results and choose **Save and sync**. Saving reads sources again. The history shows `model.generate` for a model call and `model.generate (cache)` for a reused result. Failed previews show error codes such as `!tool` beside the call. Choose **Edit and debug** to make changes or select **Fix with AI**. The development model receives your description, code, manifest and diagnostics. Use `await debug('sample', value)` to inspect samples during preview. Wework does not automatically include them in development prompts. The runtime model is separate. Deterministic programs can omit it.

Select the time under **Last run** to open **Run details** and compare saved and proposed progress, calls, writes, receipts and the last event ID. Choose **Sync once** to recheck sources and pending proposals. Expand an issue to see evidence links or choose **Show source** to read the original content.

**Sync once** runs immediately. Choose an interval and select **Start sync**. The interval starts after each run. Local collectors continue when you leave the project and pause when Wework closes. Cloud devices continue independently with HTTP, direct MCP, approved connectors and cloud models. Use this computer for browser and table sources.

Opening Wework under the same account or restarting the cloud Executor restores enabled programs. Transient connectivity failures retry with backoff. Stopped watches stay stopped. Use **Edit and debug** to replace a program, then re-enable the watch if needed. To move a program, stop the old watch and import and authorize on the new device. Checkpoints stay on the original device.

If an issue has been edited or another device finds a different version of the same business record, sync pauses and shows the existing and proposed values side by side. Open the issue to check it, or choose **Apply proposed change and continue**. The host reads the source again and verifies the issue version before updating it.

Review each destination, key and payload before confirming a send. Actions that require review cannot use automatic delivery. Choose **Decline → Decline event** to save a refusal on this device. Both decisions recheck the source and require a new review if the content has changed. Sync again or wait for the next watch cycle to update issues from the business outcome. If a receipt is unconfirmed, check the event ID in the target system before retrying. Removing a program under **Permissions** keeps existing issues and receipts. See the [integration protocol and examples](../wegent/developer-guide/collaboration-data-sources.md).

<a id="project-workbenches"></a>

## Project workbenches

In **Collaboration**, open a cloud project. Use **Workbench** above the project content to switch between **Native collaboration** and enabled apps. Native collaboration keeps the board, files and project settings available. Each app controls its own layout and may request native Issue details, a member picker or the project assistant when authorized. Local projects and personal tasks do not show the switcher.

Project administrators can use **Manage workbenches** beside the switcher or open **Native collaboration → Project settings → Workbenches → Manage workbenches**. Install an available release, review capabilities and configuration, then choose the default. Publishers can import a build directory, publish and grant access to this project. Project members need no personal installation. External accounts still require individual authorization.

Administrators can configure, reorder, change versions, roll back, disable or uninstall apps. Opening a project uses its default workbench. Direct Issue links keep native details available. Switching workbenches does not change the project default. If an app fails to load, retry or switch back to native collaboration.

Choose **Linked business objects** in the title bar of a cloud project Issue and select the workbench. The list shows only available installation labels and reference numbers. The app checks external permissions and locates the object. Independent and invitation-only Issues omit this control.

Choose **Project settings → Workbenches → Add workbench → Create with AI**. Wework opens a new task with Smart App Builder and the project name. Select a model, add any skills, describe your requirements and send the task. Review the ZIP, then return to **Add workbench → Import workbench** to preview and publish it.

<a id="project-trends-sync"></a>

### Weibo trends and device sync

Open **热搜选题台 → 热点选题**. Browse or search the 50 trending topics on the left. Pick one to see its movement, heat chart and draft on the right. The ranking and suggestions have separate timestamps. You can write or assign any available topic without waiting for an AI suggestion. **选题建议** groups up to eight editions per page and deduplicates topics by day.

#### Take a story

- **Write it yourself.** Select **我来写**, or start typing and select **保存并认领** to save and claim the story together. Continue under **我的稿件**. Save before leaving the page.
- **Assign it to a colleague.** Select **分给同事**, choose a writer, optionally add an angle, facts to check or a deadline, then select **确认分配**. Select **连同文案一起分配** to send the draft with the assignment. The writer finds it in **我的稿件**. During drafting, the writer or a manager can reassign or release it.
- **Check the facts together.** Share leads under **讨论**. If two editors change the same story, the second editor can compare the project copy with their local text. The saved version stays intact. Use **核对更新** to check progress while editing. Check who owns the story before resolving unsaved changes.

If **分给同事** is missing, check that the project has another writer and that the administrator granted **View project members** to the workbench. Writing your own draft and opening it for review work without access to the roster.

#### Review and handoff

1. Name a reviewer or leave the review open to other editors. After **提交复审**, a reviewer sees the submitted copy and evidence in **待我复审**. Authors cannot approve their own work.
2. A reviewer can explain the requested changes and select **退回修改**. When the author resubmits, the previous reviewer is selected by default if still eligible. Select **通过并待发** to approve.
3. Under **待发**, select **我来跟进**, then **完成交接** once the handoff is complete. **团队进度** shows assignments, copy and up to 32 recent events per topic. Counts and filters apply to the current page of 16 records. Editors publish separately on Weibo.

Eligible unclaimed stories can also be marked **选为待发** or put on hold with **暂缓**. The workbench labels direct selections as unreviewed. High-risk leads flagged for verification require original copy and a second editor's review.

#### Connect live data as a manager

1. Under **Collaboration → cloud project → Project settings → Workbenches → Add workbench → Import workbench**, choose `weibo-hot-editor-1.4.2.zip`. Review its source and allow project data writes, member lookup and event subscriptions so editors can save drafts, assign colleagues and receive updates. Select **Set as default** in the workbench menu to open the ranking on project entry.
2. Under **Project settings → System integrations**, choose a local or cloud device with intranet access. Import `weibo-editor.json` and choose the installed workbench and model. Check the ranking, rising terms and popular post tools, then [authorize MCP on the device](../wegent/developer-guide/collaboration-data-sources.md). A portal login and device access are separate.
3. Select **Read and preview** to inspect the live results and call order, then **Save and sync**. Choose an interval and select **Start sync**. Keep the execution device online. Editors can close their computers when a cloud device runs the collector. Verify the binding and preview again after a workbench upgrade.
4. An installation with approved connector mappings and a model can also run locally under **热搜选题台 → Device sync**. Enable a single sync path.
