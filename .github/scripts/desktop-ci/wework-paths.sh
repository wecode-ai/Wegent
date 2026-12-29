select_cloud_connection_checkpoints() {
  local path="$1"
  if [[ "$pull_request" != true ]]; then
    select_target "cloud:all"
    return
  fi
  select_catalog_path_targets "$path" || true
  select_target "cloud:cloud-device-lifecycle"
  select_target "cloud:cloud-http-authorization"
  select_target "cloud:stand-in-permissions"
  select_target "cloud:permission-modes"
  select_target "cloud:window-lifecycle"
  select_target "cloud:core-task-flow"
  case "$path" in
    wework/src/api/cloud/* | wework/src/features/cloud-connection/* | \
      wework/src/lib/cloud-authorization-window* | wework/src/extensions/cloud-desktop*)
      select_account_auth_checkpoints
      select_target "cloud:stand-in-connections"
      select_target "cloud:cloud-project-creation"
      select_target "cloud:cloud-executor-restart"
      select_target "cloud:cloud-model-recovery"
      select_target "cloud:connector-oauth"
      select_target "cloud:plugin-package-integrity-recovery"
      select_plugin_sync_checkpoints
      ;;
  esac
}

classify_wework_path() {
  local path="$1"

  case "$path" in
    wework/dsh/ui-plugin-center/src/PluginDetailView* | \
      wework/dsh/ui-plugin-center/src/PluginsWorkspace* | \
      wework/dsh/ui-plugin-center/src/pluginOwnerActions.ts | \
      wework/dsh/ui-plugin-center/src/pluginOwnerLocalPackage.ts | \
      wework/dsh/ui-plugin-center/src/pluginUninstall.ts | \
      wework/src/api/local/codexPlugins.ts | \
      wework/src/features/plugins/pluginMarketplaceCache.ts | \
      wework/src/components/plugins/findMarketplaceItemForInstalled.ts | \
      wework/src/components/plugins/marketplaceCatalogMerge.ts | \
      wework/dsh/ui-plugin-center/src/plugin-dialogs/InstallPluginDialog.tsx | \
      wework/dsh/ui-plugin-center/src/plugin-dialogs/UninstallPluginDialog.tsx | \
      wework/dsh/ui-plugin-center/src/PluginVersionSubmit* | \
      wework/dsh/ui-plugin-center/src/pluginVersionSubmission* | \
      wework/dsh/ui-plugin-center/src/hooks/usePluginDetailSelection* | \
      wework/dsh/ui-plugin-center/src/hooks/usePluginVersionSubmission*)
      select_target "cloud:plugin-workspace-publication"
      select_target "cloud:plugin-toggle-persistence"
      ;;
  esac

  case "$path" in
    wework/e2e/desktop/scenarios/project-space-tool-discovery.scenario.mjs)
      select_target "core:project-space-tool-discovery"
      return
      ;;
    wework/e2e/desktop/scenarios/board-transcript-followup.scenario.mjs | \
      wework/src/features/todo/useBoardRuntimeConversations*)
      select_target "core:transcript-sync"
      return
      ;;    wework/e2e/desktop/scenarios/device-artifact-declaration.scenario.mjs)
      select_target "core:device-artifact-declaration"
      return
      ;;
    wework/e2e/desktop/scenarios/local-artifact-declaration.scenario.mjs)
      select_target "core:local-artifact-declaration"
      return
      ;;
    wework/e2e/desktop/modules/plugin-personal-sharing.mjs)
      select_target "cloud:plugin-toggle-persistence"
      select_target "cloud:plugin-write-coordination"
      return
      ;;
    wework/e2e/desktop/modules/plugin-local-sync.mjs)
      select_target "cloud:plugin-write-coordination"
      return
      ;;
    wework/e2e/desktop/scenarios/plugin-installation.scenario.mjs | \
      wework/scripts/plugin-personal-runtime.test.mjs | \
      wework/e2e/desktop/modules/plugin-personal-version-flow.mjs | \
      wework/e2e/desktop/modules/plugin-personal-recipient-install.mjs | \
      wework/e2e/desktop/modules/plugin-personal-uninstall-flow.mjs)
      select_target "cloud:plugin-toggle-persistence"
      return
      ;;
    wework/e2e/desktop/modules/github-release-asset.mjs)
      select_target "core:harness-app-lifecycle"
      select_target "core:harness-app-models"
      select_target "cloud:plugin-legacy-upgrade"
      return
      ;;
    wework/e2e/desktop/scenarios/harness-apps.scenario.mjs | \
      wework/e2e/desktop/modules/dsh-runtime-cache.mjs | \
      wework/electron/src/host/e2e-dsh-release-redirect.ts | \
      wework/e2e/desktop/modules/harness-app-*)
      select_target "core:harness-app-lifecycle"
      select_target "core:harness-app-models"
      return
      ;;
    wework/e2e/desktop/modules/smart-app-*)
      select_target "core:harness-app-lifecycle"
      return
      ;;
    wework/e2e/desktop/scenarios/streaming-text.scenario.mjs | \
      wework/e2e/desktop/modules/streaming-text-*)
      select_rendering_checkpoints
      return
      ;;
  esac

  case "$path" in
    wework/e2e/desktop/scenarios/python-runtime.scenario.mjs | \
      wework/e2e/desktop/modules/managed-python.mjs | \
      wework/e2e/desktop/modules/plugin-python-mcp.mjs | \
      wework/electron/src/runtime/python-runtime* | \
      wework/src/desktop/executionEnvironments* | \
      wework/dsh/ui-core-settings/src/ExecutionEnvironmentsSettingsPage*)
      select_target "core:python-runtime"
      select_target "core:plugin-development"
      select_target "cloud:plugin-account-auth-password"
      return
      ;;
    wework/src/features/workbench/runtimeConversationCache* | \
      wework/src/components/layout/useWorkbenchPaneSession* | \
      wework/src/features/workbench/WorkbenchProvider* | \
      wework/src/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStreamCoordinator*)
      select_target "core:goal-state-sync"
      select_target "core:native-lifecycle"
      ;;
  esac

  case "$path" in
    wework/src/components/chat/composer/Drawing* | \
      wework/src/components/chat/composer/useComposerDrawing* | \
      wework/src/components/chat/composer/drawing-canvas.css | \
      wework/vite/excalidrawAssets*)
      select_target "core:task-attachments"
      return
      ;;
    # System proxy resolution spans Electron, local runtime request routing,
    # and the proxy settings surface.
    wework/electron/src/host/system-proxy* | \
      wework/dsh/ui-core-settings/src/ProxySettingsPage* | \
      wework/src/desktop/systemProxy* | \
      wework/src/api/local/runtimeModelProxy* | \
      wework/src/api/local/codexProviderProxy* | \
      wework/e2e/desktop/modules/codex-startup-history.mjs | \
      wework/e2e/desktop/scenarios/system-pac.scenario.mjs | \
      wework/e2e/desktop/scenarios/system-proxy.scenario.mjs)
      select_target "core:system-proxy"
      select_target "core:system-pac"
      return
      ;;
    wework/e2e/desktop/modules/terminal-history-search.mjs | \
      wework/e2e/desktop/modules/cached-history-search.mjs | \
      wework/e2e/desktop/modules/conversation-search-contract.mjs)
      select_target "core:running-conversation-history"
      select_target "cloud:conversation-state"
      return
      ;;
    wework/e2e/desktop/modules/cloud-history-search.mjs)
      select_target "cloud:conversation-state"
      return
      ;;
    # Cloud device restart and upgrade actions use the sandbox process fixture.
    wework/dsh/ui-cloud-work/src/ConnectionsDeviceSettingsPage* | \
      wework/src/components/settings/ConnectionsSettingsPage* | \
      wework/dsh/ui-cloud-work/src/DeviceVersionBadge* | \
      wework/src/features/cloud-devices/* | \
      wework/e2e/desktop/modules/cloud-device-lifecycle-flow.mjs | \
      wework/e2e/desktop/support/cloud-restart-backend.py)
      select_target "cloud:cloud-device-lifecycle"
      return
      ;;
    wework/e2e/desktop/modules/plugin-auth-coordination.mjs | \
      wework/e2e/desktop/modules/plugin-account-auth-fixture.mjs | \
      wework/src/components/plugins/PluginAccountConnections* | \
      wework/src/api/cloud/pluginAccountConnections* | \
      wework/e2e/desktop/modules/dws-account-auth.mjs | \
      wework/e2e/desktop/modules/account-auth-command.mjs | \
      wework/e2e/desktop/modules/github-manage-connection.mjs | \
      wework/e2e/desktop/modules/plugin-conversation-auth.mjs | \
      wework/e2e/desktop/fixtures/dws-account-auth.py | \
      wework/e2e/desktop/fixtures/dws-store/* | \
      wework/e2e/desktop/scenarios/plugin-account-auth.scenario.mjs)
      select_account_auth_checkpoints
      return
      ;;
    wework/e2e/desktop/modules/terminal-compatibility-flows.mjs)
      select_target "cloud:core-task-flow"
      return
      ;;

    # Desktop sign-in travels through the operating system proxy, so the main
    # process and the renderer must share one network path.
    wework/electron/src/host/cloud-http* | \
      wework/electron/src/host/cloud-credential-service* | \
      wework/e2e/desktop/modules/cloud-login-proxy-fixtures.mjs | \
      wework/e2e/desktop/scenarios/cloud-login-proxy.scenario.mjs)
      select_target "core:cloud-login-proxy"
      return
      ;;

    # Documentation does not change the packaged desktop application.
    wework/*.md)
      return
      ;;

    # The native startup checkpoint owns splash-window creation and teardown.
    wework/electron/src/host/startup-splash* | \
      wework/electron/src/shell/startup-splash/*)
      select_target "core:startup-fault-isolation"
      return
      ;;

    # Keep startup interruption recovery covered when its host implementation changes.
    wework/electron/src/host/renderer-startup-loader*)
      select_target "core:startup-fault-isolation"
      return
      ;;

    # Browser-runner changes do not require a real desktop application.
    wework/e2e/tests/* | \
      wework/e2e/fixtures/* | \
      wework/playwright.config.ts)
      return
      ;;
    wework/e2e/desktop/task-flow.e2e.mjs)
      desktop_runner_changed=true
      return
      ;;
    wework/e2e/utils/mcp-elicitation-server.mjs | \
      wework/scripts/mcp-elicitation-server.test.mjs)
      select_target "core:permission-modes"
      select_target "cloud:permission-modes"
      return
      ;;

    # Workbench mode covers the Workbench Home before the managed Git/settings flow.
    wework/e2e/desktop/scenarios/workbench-mode.scenario.mjs | \
      wework/e2e/desktop/modules/custom-model-output-budget.mjs | \
      wework/e2e/desktop/modules/native-agent-mcp.mjs | \
      wework/e2e/desktop/modules/workbench-home.mjs | \
      wework/e2e/desktop/modules/workbench-schema-compatibility.mjs | \
      wework/e2e/desktop/modules/workbench-desktop-startup.mjs | \
      wework/e2e/desktop/modules/workbench-component-publication.mjs | \
      wework/electron/src/runtime/immutable-directory* | \
      wework/electron/src/runtime/workbench-environment* | \
      wework/electron/src/runtime/development-isolation* | \
      wework/electron/src/runtime/workbench-executor-schema* | \
      wework/electron/src/runtime/workbench-migration-lock* | \
      wework/electron/src/runtime/workbench-desktop-startup* | \
      wework/electron/src/runtime/workbench-mode* | \
      wework/src/features/workbench-mode/*)
      select_target "core:workbench-mode"
      return
      ;;

    # External content import crosses the settings UI and local Executor IPC.
    wework/src/api/local/codexPlugins.ts | \
      wework/src/api/local/codexPlugins.install.test.ts | \
      wework/src/api/local/codexPluginInstallation.ts | \
      wework/dsh/ui-core-settings/src/ExternalContentImportDialog.tsx | \
      wework/e2e/desktop/scenarios/external-content-import.scenario.mjs)
      select_target "core:workbench-mode"
      if [[ "$path" == wework/src/api/local/codexPlugin* ]]; then
        select_target "plugins:plugin-lifecycle"
        select_target "core:project-ai-settings"
      fi
      return
      ;;

    # Plugin development verifies the installed Codex guide, generated local
    # project, conditional conversation sidebar, isolated Wework, and HMR.
    wework/dsh/plugin-developer/* | \
      wework/e2e/desktop/modules/bundled-plugin-upgrades.mjs | \
      executor/src/local/plugin_cache.rs | \
      executor/src/runtime_work/handler/plugin_install.rs | \
      wework/src/desktop/localExecutor* | \
      wework/dsh/ui-plugin-center/src/BundledPluginUpdateNotice* | \
      wework/e2e/desktop/scenarios/plugin-development.scenario.mjs | \
      wework/electron/src/runtime/plugin-development-manager* | \
      wework/resources/bundled-plugins/wework-personal/plugins/wework-plugin-developer/* | \
      wework/src/features/dsh-plugins/pluginDevelopment* | \
      wework/src/components/layout/workspace-panels/rightWorkspaceDshSidebar* | \
      wework/src/components/layout/workspace-panels/RightWorkspacePanel.tsx)
      select_target "core:plugin-development"
      if [[ "$path" == wework/dsh/plugin-developer/codex-plugin/skills/develop-wework-plugin/assets/ui-extension-demo/* ]]; then
        select_target "plugins:core-dsh-ui-plugin-composition"
      fi
      if [[ "$path" == wework/src/components/layout/workspace-panels/RightWorkspacePanel.tsx ]]; then
        select_target "core:temporary-chat"
        select_target "core:local-harness"
      fi
      return
      ;;

    wework/dsh/voice-input/* | \
      wework/e2e/desktop/scenarios/voice-input.scenario.mjs)
      select_target "core:core-task-flow"
      return
      ;;

    # Core DSH plugin management owns an Electron-backed desktop checkpoint.
    wework/dsh/ui-plugin-center/src/CoreDshPluginManagementSection* | \
      wework/src/features/dsh-plugins/* | \
      wework/electron/src/runtime/core-dsh-plugin-manager*)
      select_target "core:plugin-development"
      return
      ;;
    wework/dsh/ui-plugin-center/src/PluginManagementWorkspace*)
      select_target "core:plugin-development"
      select_target "core:project-ai-settings"
      select_target "plugins:plugin-lifecycle"
      return
      ;;

    # Conversation authorization requires real managed membership and local auth.
    wework/src/features/plugins/localConnectorAuthGate* | \
      wework/src/features/plugins/codexConnectorAuthorization* | \
      wework/src/components/plugins/GithubCliAuthDialog* | \
      wework/dsh/ui-plugin-center/src/PluginConnectorSection* | \
      wework/src/components/plugins/LocalConnectorAuthDialog* | \
      wework/dsh/ui-plugin-center/src/PluginsWorkspace* | \
      wework/src/components/layout/DesktopEmptyTaskLauncher* | \
      wework/src/features/plugins/useLocalConnectorAuthGate* | \
      wework/src/features/plugins/prefetchLocalConnectorAuth* | \
      wework/src/components/chat/ConnectorAuthCard* | \
      wework/src/features/plugins/useLocalConnectorAuthSession* | \
      wework/src/features/plugins/githubCliAuthGate* | \
      wework/src/api/local/githubCli* | \
      wework/src/api/local/localConnectorAuth*)
      select_account_auth_checkpoints
      select_target "plugins:plugin-lifecycle"
      select_target "core:project-ai-settings"
      return
      ;;

    # Plugin features have independently bootstrapped desktop segments.
    wework/dsh/ui-plugin-center/src/* | \
      wework/src/components/plugins/* | \
      wework/src/features/plugins/* | \
      wework/src/pages/Plugin*)
      select_target "plugins:plugin-lifecycle"
      select_target "core:project-ai-settings"
      return
      ;;
    wework/dsh/ui-core-apps/src/DesktopWorkbenchLayout.tsx)
      select_shared_desktop_checkpoints "$path"
      return
      ;;

    wework/src/features/workbench/useWorkbenchSkills.ts | \
      wework/src/components/chat/composer/ComposerMentionMenu.tsx | \
      wework/src/components/chat/composer/composerMentionCandidates*)
      select_target "plugins:plugin-lifecycle"
      select_target "core:core-task-flow"
      return
      ;;

    wework/e2e/desktop/scenarios/responses-api-gateway.scenario.mjs)
      # The registered Responses checkpoint runs inside this existing Cloud lifecycle.
      select_target "cloud:plugin-account-auth-dws"
      return
      ;;

    wework/e2e/desktop/scenarios/task-model-deletion.scenario.mjs)
      select_target "cloud:cloud-model-recovery"
      return
      ;;


    wework/src/api/hybrid/cloudModelCatalog* | \
      wework/e2e/desktop/modules/cloud-model-recovery.mjs | \
      wework/e2e/desktop/scenarios/cloud-model-recovery.scenario.mjs)
      select_target "cloud:cloud-model-recovery"
      return
      ;;

    # The cloud suite covers VNC-related desktop changes.
    wework/src/components/vnc/* | \
      wework/src/pages/DeviceDesktopPage* | \
      wework/src/pages/deviceDesktopRoute.ts)
      select_cloud_connection_checkpoints "$path"
      return
      ;;

    # Cloud execution has a separate backend/executor-backed desktop suite.
    wework/src/api/cloud/* | \
      wework/src/features/cloud-connection/* | \
      wework/src/lib/cloud-authorization-window* | \
      wework/src/extensions/cloud-desktop*)
      select_cloud_connection_checkpoints "$path"
      return
      ;;

    # Native tray placement must survive process exit on macOS.
    wework/electron/src/host/tray* | \
      wework/e2e/desktop/scenarios/tray-*)
      select_target "core:tray-lifecycle"
      macos_inspector_e2e=true
      return
      ;;

    # Window and native lifecycle behavior.
    wework/src/desktop/tray* | \
      wework/src/desktop/runtimeTaskCloseGuard* | \
      wework/src/components/layout/WindowFrameControls* | \
      wework/src/components/layout/DesktopWindowsTitlebar.tsx)
      select_target "core:window-lifecycle"
      select_target "core:tray-lifecycle"
      return
      ;;

    # Windows restores precision-touchpad input through the native window
    # visibility lifecycle, so background policy changes own this checkpoint.
    wework/electron/src/host/window-background-policy* | \
      wework/e2e/desktop/scenarios/window-background-policy.scenario.mjs)
      select_target "core:window-lifecycle"
      return
      ;;

    # The native application menu spans the Electron host declaration and the
    # renderer bridge that reports capability state and runs its actions.
    wework/electron/src/host/application-menu* | \
      wework/src/desktop/applicationMenu* | \
      wework/src/desktop/ApplicationMenuWorkspaceBridge* | \
      wework/src/components/topnav/ApplicationMenuButton* | \
      wework/e2e/desktop/scenarios/application-menu.scenario.mjs)
      select_target "core:window-lifecycle"
      return
      ;;

    wework/e2e/desktop/scenarios/native-lifecycle.scenario.mjs | \
      wework/e2e/desktop/scenarios/native-guidance.scenario.mjs)
      select_target "core:native-lifecycle"
      return
      ;;
    wework/e2e/desktop/scenarios/goal-state-sync.scenario.mjs | \
    wework/e2e/desktop/scenarios/goal-stream-order.scenario.mjs | \
      wework/e2e/desktop/scenarios/goal-output-identity.scenario.mjs | \
      wework/src/features/workbench/runtimeTaskLifecycle/goalSynchronization*)
      select_target "core:goal-state-sync"
      return
      ;;




    wework/e2e/desktop/scenarios/human-interactions.scenario.mjs | \
      wework/e2e/desktop/modules/human-interaction-*.mjs | \
      wework/src/features/notifications/* | \
      wework/e2e/desktop/scenarios/stand-in-notifications.scenario.mjs)
      select_target "cloud:stand-in-assignment-notifications"
      select_target "cloud:stand-in-notifications"
      select_target "cloud:stand-in-cloud"
      select_target "core:project-assignment-notification"
      select_target "core:core-task-flow"
      select_target "core:human-interactions"
      select_target "core:human-interactions-hidden"
      select_target "core:human-interactions-issue"
      if [[ "$path" == wework/src/features/notifications/RuntimeInteractions* || \
        "$path" == wework/src/features/notifications/runtimeInteractions* || \
        "$path" == wework/src/features/notifications/useRuntimeInteraction* || \
        "$path" == wework/src/features/notifications/useInteractionDrafts* || \
        "$path" == wework/src/features/notifications/useNativeInteractionReplies* || \
        "$path" == wework/src/features/notifications/interactionArchive* || \
        "$path" == wework/src/features/notifications/interactionStorage* || \
        "$path" == wework/src/features/notifications/InteractionDraftRecovery* ]]; then
        select_target "core:runtime-input-answer-persistence"
      fi
      if [[ "$path" == wework/src/features/notifications/WeworkSchemeBridge* || \
        "$path" == wework/src/features/notifications/scheme* ]]; then
        select_target "core:collaboration-issue-comment-notification"
      fi
      return
      ;;

    # Goal creation, idle continuation, and restart recovery.
    wework/src/lib/runtime-goal* | \
      wework/src/components/chat/composer/Goal* | \
      wework/src/features/workbench/runtimeTaskReminders*)
      select_target "core:goal-lifecycle"
      if [[ "$path" == wework/src/features/workbench/runtimeTaskReminders* ]]; then
        select_target "cloud:stand-in-assignment-notifications"
        select_target "cloud:stand-in-notifications"
        select_target "cloud:stand-in-cloud"
      fi
      return
      ;;

    # The extracted priority section has its own runtime-task fixture.
    wework/src/components/layout/DesktopSidebarPrioritySection.tsx)
      select_target "core:core-task-flow"
      return
      ;;
    wework/e2e/desktop/scenarios/project-automation.scenario.mjs)
      select_target "core:project-automation"
      if [[ "$pull_request" == true ]]; then
        select_target "cloud:project-automation"
      else
        select_target "cloud:all"
      fi
      return
      ;;
    wework/e2e/desktop/scenarios/project-assignment-notification.scenario.mjs)
      select_target "core:project-assignment-notification"
      return
      ;;
    wework/e2e/desktop/scenarios/project-member-overrides.scenario.mjs)
      select_target "core:project-member-overrides"
      return
      ;;
    wework/e2e/desktop/scenarios/collaboration-shared-core.scenario.mjs | \
      wework/e2e/desktop/modules/collaboration-board-personal-view.mjs | \
      wework/e2e/desktop/modules/collaboration-board-field-drag.mjs | \
      wework/e2e/desktop/modules/collaboration-board-preferences.mjs | \
      wework/e2e/desktop/modules/collaboration-board-tag-drag.mjs | \
      wework/e2e/desktop/modules/collaboration-local-project-import.mjs | \
      wework/e2e/desktop/modules/project-only-navigation.mjs)
      select_target "core:collaboration-shared-core"
      return
      ;;
    wework/e2e/desktop/scenarios/collaboration-issue-task-discovery.scenario.mjs)
      select_target "core:collaboration-issue-task-discovery"
      return
      ;;
    wework/e2e/desktop/scenarios/collaboration-app-queue-identity.scenario.mjs)
      select_target "core:collaboration-app-queue-identity"
      return
      ;;
    wework/e2e/desktop/scenarios/collaboration-runtime-reconciliation.scenario.mjs | \
      wework/e2e/desktop/modules/database-lock.mjs | \
      wework/e2e/desktop/modules/runtime-event-proxy.mjs | \
      wework/e2e/desktop/modules/runtime-reconciliation-model.mjs | \
      wework/scripts/runtime-event-proxy.test.mjs | \
      wework/scripts/runtime-reconciliation-model.test.mjs)
      select_target "core:collaboration-runtime-reconciliation"
      return
      ;;
    wework/e2e/desktop/scenarios/collaboration-board-move-recovery.scenario.mjs)
      select_target "core:collaboration-board-move-recovery"
      return
      ;;
    wework/e2e/desktop/modules/collaboration-board-flows.mjs)
      select_target "core:collaboration-board-move-recovery"
      return
      ;;    wework/e2e/desktop/scenarios/collaboration-worktree-policy.scenario.mjs)
      select_target "core:collaboration-worktree-policy"
      return
      ;;  esac
  classify_workbench_path "$path"
}
