---
sidebar_position: 19
---

# Model settings

<!-- ui-source: dsh/ui-core-settings/src/ModelSettingsPage.tsx -->

<a id="parallel-models"></a>

## Run multiple models in split view

New regular tasks on desktop send to one model by default. To compare responses, send the same message to several models from one execution tool or to different tools such as Codex and Claude Code. Existing conversations and goal tasks do not show this action. Tools that only offer a native CLI without selectable conversation models cannot participate.

1. Choose **Tasks → New task**. Open the model picker at the bottom right of the composer. In a wide window, click the primary model under the execution tool you want. In a narrow window, choose the tool first, then the model.
2. Reopen the picker and hover over the icon to the right of **All tools** in the left pane. When you see **Multi-select**, click the icon to open the **Parallel tasks** list and see each task’s tool and model.
3. Click **Add task**. In a wide window, scroll to any tool in the list and click a model. In a narrow window, choose the tool first, then the model. Repeat for up to four tasks in total, including the primary task.
4. Click a task you added and choose a replacement model as in step 3. You can also remove that task. Click the row marked **Primary** to change the primary model or its reasoning effort. Replace or remove any unavailable entries before sending.
5. Check that the selected tools support the current permissions, then send. Wework never raises permissions automatically. Each row creates a separate task with the same first message and attachments. Four tasks open in a 2×2 grid with the primary task in the upper left.

Switching tools preserves the draft's permissions. Claude Code requires **Full access**. For a read-only or workspace-only draft, choose a tool that supports that restriction or explicitly switch to full access if you need it. Claude Code asks you to confirm risky commands when the draft requests AI review. It keeps **Run risky commands automatically** if you explicitly selected it.

To send only to the primary model, click **Switch to single task**. Wework keeps your list. In a new task on the same account and device, click the **Multi-select** icon to restore your last list.

Each task pane shows its model in the title bar. Follow up in any pane, or use the sidebar to select or archive grouped tasks individually.

Each task uses the selected execution target and workspace mode. Tasks in a shared directory use the same directory. In new-worktree mode, each task gets its own worktree.

<a id="model-controls"></a>

## Individual model controls

Click the gear on the left of the status bar and choose **Personal → Models** to manage providers and model interfaces. When sending a task, [choose the execution tool, model, and reasoning effort](../tasks.md#task-execution-tool) at the bottom right of the composer.

On a new device, select **Codex subscription → Manage account → Sign in** and complete authorization in your browser.

In an existing conversation, use **Task composer → model selector → choose a model → Switch model**.
The next message uses that model. Switching between an OpenAI account, custom models and cloud
models retains the conversation, draft and workspace panels instead of creating a referenced
conversation. An in-progress reply keeps its original model; model capabilities and existing
tool permissions still apply.

Opening an existing computer conversation on Mobile restores the task's saved model, provider
and reasoning options, and follow-up messages retain those settings. If its model catalog is
still loading or unavailable, Mobile preserves the task model identity instead of substituting
the new-conversation default. Manual model choices on Mobile belong to the current conversation;
other conversations and new conversations retain their own choices.
Selecting an available execution device automatically loads its model catalog. Reasoning levels
and defaults follow the PC capability resolver without requiring the model list to be opened first.

| Feature                    | Steps and result                                                                                       | Limitations                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Local Codex subscription   | Toggle and restart when prompted; expand model or account management                                   | Local Codex and Wegent cloud accounts are separate                                                               |
| Add provider model         | Add models → select service and enter connection → discover or add models in the same form → save once | Models in a group share provider URL and key; never enter secrets in chat                                        |
| Custom endpoint            | Select Custom endpoint in the provider list; enter name, protocol, Base URL and key                    | Protocol must match the API; a passing test does not authorize external plugins                                  |
| Edit provider / add model  | Provider group → Edit → change shared settings or add models in the same form → save                   | Shared settings affect the group; a model test checks that model only                                            |
| Edit model capabilities    | Expand provider → Edit model; set context, maximum output and capabilities                             | Maximum output must be positive and smaller than an explicitly configured context                                |
| Vision sidecar             | Select an explicitly image-capable model in a text model's configuration                               | Images go to that vision model; descriptions go to the main model. Cloud references are configured in Wegent Web |
| Test connection            | Expand a model and test it, or test all models at the bottom; expand errors for details                | No save required; does not change stored settings. A blank key during editing uses the stored key                |
| Codex Catalog              | Expand Codex models → model actions → Edit Catalog; save or restore defaults                           | Cannot add models here; an executor restart may be required                                                      |
| Disable, cancel and delete | Use the model/provider action and review the affected scope                                            | Cancel does not save; deleting a provider removes its models, not conversations                                  |
| Choose for a task          | Return to the composer, open the model selector and select a model and available reasoning effort      | Options depend on capabilities; recover missing configuration in settings                                        |

Manage task models in **Settings → Models**.

- **Codex subscription**: Enable the local subscription to use your local Codex account and models. Use “View models” to adjust model capabilities and “Manage account” to sign in or manage your account. Changing the subscription switch requires restarting the app. With the local subscription enabled, use “Connection transport” in the same section to choose HTTP (the default) or WebSocket for new conversations.
  In a conversation, you can ask the model to generate an image or search the web. The local proxy forwards native tool requests to the official Codex service. Tool availability depends on the selected model and subscription account.
- **Custom models**: Select “Add models”, choose a service such as DeepSeek, and enter a connection name and API key. Discover or manually add models in the same form, then save once to use them without switching steps. Connections may be saved without models and completed later. Different connection names support multiple accounts with the same service.
- **Custom endpoint**: Choose the last option in the same provider dropdown. Enter a name, API protocol, Base URL, and any required API key, then fetch or manually add models.
- **Cloud models**: Connect to the cloud to view models provided by the server.

Models are grouped by endpoint and share its URL and key. Select “Edit” to change shared settings and models in the same form; preset endpoints and protocols are available in advanced connection settings. Search by model ID or display name above the model list. Refreshing discovery does not overwrite saved names, capabilities or enabled state. Expand a group and select “Edit model” to change a model's context length, maximum output length, capabilities, protocol, and tools. Maximum output length is measured in tokens and must be a positive integer. If a context length is set, the output limit must be smaller. Leave it blank to use the runtime default.

Codex tasks without an explicit context length use the model Catalog's context window. The maximum context and auto-compaction threshold are separate settings: with a 500,000-token context, a 95% effective context ratio, and no explicit auto-compaction threshold, the usable window is about 475k and the default auto-compaction threshold is about 450k.

When the model configures a maximum output, Codex auto-compacts at 80% of the usable input budget (context minus maximum output). Chat Completions and Anthropic Messages reserve the proxy default of 96,000 output tokens when no output limit is configured. Without a configured context length, they use the selected Wework Catalog's window. For example, a 1,048,576-token context with a 96,000-token output budget gives a usable input budget of about 952.6k and an auto-compaction point of about 762.1k. Native Responses keeps the provider default when no output limit is configured.

The context compaction threshold under **Settings → Context** (default 75%) only controls when the context indicator shows the manual compaction hint; it does not change Codex's automatic compaction threshold. Codex derives that threshold from the task model's Catalog window, its actual output budget, and the model configuration. A cloud model without a dedicated Catalog entry uses the `wework-gpt-6.1-sol` compatibility profile through the existing shared catalog flow, without requiring an official account. This profile does not cap the model's configured context window or enable official-only code mode or Responses Lite.

When adding or editing models, expand a model and select “Test connection” to test it individually, or use “Test connection” at the bottom of the dialog to test the current connection and selected models without saving. Leaving the API key blank while editing uses the saved key. The test checks authentication and tool calling. Successful tests show “Connected”; expand failed tests for details, correct the settings, and test again. Testing does not change saved settings.

Canceling does not save changes; discarding unsaved changes requires confirmation. Deleting an endpoint also removes its models, while keeping existing conversations.

This configuration UI improvement introduces no legacy migration, automatic regrouping or cleanup. Existing model IDs, conversation references and stored credentials are retained.

## Multiple interfaces for one model

In **Settings → Personal → Models**, edit the local provider and expand the model’s **Protocol and tool settings → Additional interfaces**. Enable a protocol, select a saved connection, and optionally set the upstream model ID and request path. Save the provider. The model appears once in the task picker.

For a cloud model, open **Model settings → Edit model → JSON** in Wegent Web. Add entries under `modelConfig.interfaces`, keyed by `openai-responses`, `openai-chat-completions`, or `anthropic-messages`. Each entry can override `base_url` and `model_id` and uses the credentials from `modelConfig.env`.

Codex prefers a configured Responses interface and Claude Code prefers Messages. Without a matching interface, the model uses its original interface through the existing protocol conversion.

With Antigravity installed, choose it as the execution tool in a new conversation. The model picker lists enabled local and cloud models with a Chat Completions interface, including alternate interfaces on an existing model. Codex, Claude Code, and Antigravity use the same Wework model proxy port on the execution device.

## Confirming model catalog sync to a cloud device

When selecting a local model that needs to be synced to a cloud device, review the device and model in the confirmation dialog, then sync or cancel. Multiple requests are confirmed individually in arrival order; confirming one does not approve later requests. While syncing, duplicate submission and cancellation are disabled. A failure remains visible so you can retry or cancel. Each subsequent request focuses Cancel; after the final response, focus returns to the original control.

Closing the interface hosting the dialog cancels unconfirmed requests without syncing them. A sync you already confirmed continues to completion. When the confirmation interface is unavailable, the caller receives a cancellation result; you can select the model again after the interface is restored.

## Mobile standalone and provider configuration

Open **Settings → Models and accounts**. The OpenAI account entry retains the existing Codex sign-in flow and does not require Wegent Backend login.

- **Standalone models**: The original single-model configuration remains available. Add or edit a model with its own endpoint, API key and upstream ID. Existing records are never moved, merged or deleted.
- **Model providers**: Add a provider, choose a preset or custom compatible service, enter a connection name and key, then save and manage models. Connections may initially contain no models.
- **Models**: Search configured models, refresh discovery, or add manually. Edit names, context, maximum output, image input and parallel tools. Advanced settings include protocol, path, tools, vision sidecar and capability JSON. JSON edits require explicit application; invalid text remains editable.
- **Visibility and tests**: Hiding a model retains its configuration. Test an individual model without saving drafts. Discovery and tests contact the selected service. Saved settings synchronize when phone-local execution is ready.
- **Activation and recovery**: Capabilities use the same Catalog RPC as PC. Reload only when the executor is idle; a busy executor leaves the configuration saved and reports a retry action without interrupting active tasks. Existing standalone and official-account models remain usable. Save or sync failures preserve edits; stale revisions reject overwriting newer changes.

Standalone models and provider connections have separate storage. Only their phone-local runtime catalog is combined. Keys remain in secure storage; Backend login, logout and account switching do not change local configuration. Unsaved provider/model edits require discard confirmation on leaving. Provider deletion confirms the affected models and retains conversations.

Reply suggestions are under **Settings → General → AI assistance**. See [Reply suggestions](reply-suggestions.md).

## Force sync Codex credentials

Connect to the cloud and enable the Codex subscription. Click the gear on the left of the status bar and choose **Personal → Models → Codex account → Manage account → Codex auth sync**. Save fresh credentials from a local file or an online device. Under **Target device**, select one trusted online executor and choose **Force sync**. Verify the name, ID and credential digest before choosing **Replace and sync**. Cancel leaves the device unchanged.

Only the selected device receives the replacement. Automatic sync still fills missing files only. The target executor must support force sync. Codex reloads the updated credentials when you retry in the original conversation. A busy device keeps its credentials. Sync again after tasks and background terminals finish. A verified write confirms file integrity only. If token refresh still fails, sign in again on the source device and save fresh credentials.
