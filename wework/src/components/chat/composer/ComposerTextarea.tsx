import { forwardRef, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { ComposerAutocompleteInput } from '@wegent/collaboration/composer/ComposerAutocompleteInput'
import { createComposerAutocompleteState } from '@wegent/collaboration/composer'
import type { ComposerHostBindingProps } from '@wegent/collaboration/composer/composerAutocompleteInputTypes'
import type { ComposerInputHandle } from '@wegent/collaboration/composer'
import { useTranslation } from '@/hooks/useTranslation'
import { Terminal } from 'lucide-react'
import { useContext } from 'react'
import { PluginTrialSelectionContext } from '@wegent/collaboration/composer/PluginTrialSelectionContext'
import { composerAppPluginKey } from '@/features/plugins/composerPluginMetadata'
import { executeDshAction, type WeworkDshAction } from '@/features/dsh-runtime/dshActions'
import { executeDshCommand } from '@/features/dsh-runtime/dshExtensions'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useDshSlotEntries } from '@/features/dsh-runtime/useDshSlotEntries'
import { buildPluginDetailRoute } from '@/features/plugins/pluginNavigation'
import { navigateTo } from '@/lib/navigation'
import { resolvePluginLogo } from '@/components/plugins/plugin-assets'
import { useOptionalAppearance } from '@/features/appearance'
import { canOpenNativeWorkspacePathPicker } from '@/lib/native-workspace-path-picker'
import type { LocalDeviceApp } from '@/types/api'
import { useReferenceNavigation } from '../useReferenceNavigation'
import { useComposerCatalogBinding } from './ComposerCatalogContext'
import {
  getDesktopComposerEditorServices,
  desktopComposerTransferServices,
  pickComposerWorkspacePaths,
} from './desktopComposerServices'
import { useDesktopComposerBindings } from './useDesktopComposerBindings'
import { useDesktopComposerContributions } from './useDesktopComposerContributions'
import { createComposerPluginComparator } from './composerPluginSort'
import { ComposerPluginIcon } from './ComposerPluginIcon'
import { debugComposerEvent } from './composerDebug'
import { DesktopToolServices } from '../DesktopToolServices'
import { useComposerDrawing } from './useComposerDrawing'
import type { ComposerTextareaProps } from './composerTextareaTypes'
import { createComposerCatalogStore } from '@wegent/collaboration/composer/createComposerCatalogStore'
import type { RuntimeComposerCommand } from '@wegent/chat-core/runtime-composer-snapshot'

export type { ComposerSubmitOptions } from './composerTextareaTypes'
export type { ComposerInputHandle as ComposerTextareaHandle } from '@wegent/collaboration/composer'
const emptyNativeCommands = createComposerCatalogStore<RuntimeComposerCommand>()
function DesktopComposerBindings(props: ComposerHostBindingProps) {
  useDesktopComposerBindings(props)
  return null
}
export const ComposerTextarea = forwardRef<ComposerInputHandle, ComposerTextareaProps>(
  function ComposerTextarea(props, ref) {
    const { t } = useTranslation('common')
    const showTrialGuide = useContext(PluginTrialSelectionContext)
    const { openReference } = useReferenceNavigation()
    const catalog = useComposerCatalogBinding()
    const translate = useCallback(
      (key: string, fallback?: string, options?: Record<string, unknown>) =>
        String(t(key, { ...options, defaultValue: fallback })),
      [t]
    )
    const actions = useDshSlotEntries<WeworkDshAction>(WEWORK_DSH_SLOTS.action)
    const openPluginCenterAction = actions.find(action => action.id === 'plugin-center.open')
    const appearanceMode = useOptionalAppearance()?.resolvedMode ?? 'light'
    const [ownAutocompleteState] = useState(() => createComposerAutocompleteState(props.value))
    const autocompleteState = props.autocompleteState ?? ownAutocompleteState
    const mentionQuery = useSyncExternalStore(
      autocompleteState.subscribe,
      autocompleteState.getMentionQuery,
      autocompleteState.getMentionQuery
    )
    const contributions = useDesktopComposerContributions(mentionQuery)
    const commandsStore = catalog.nativeCommandsStore ?? emptyNativeCommands
    const nativeCommands = useSyncExternalStore(
      commandsStore.subscribe,
      commandsStore.readSnapshot,
      commandsStore.readSnapshot
    )
    const handlesSwarmMode = Boolean(props.onSetSwarmMode || props.swarmModeActive)
    const handlesGoalMode = Boolean(props.onSetGoal)
    const handlesPlanMode = Boolean(props.onSetPlanMode || props.planModeActive)
    const contributedSlashCommands = useMemo(
      () => [
        ...contributions.contributedSlashCommands,
        ...nativeCommands
          .filter(
            command =>
              !(handlesSwarmMode && command.name === 'swarm') &&
              !(handlesGoalMode && command.name === 'goal') &&
              !(handlesPlanMode && command.name === 'plan')
          )
          .map(command => ({
            id: `runtime-command-${command.name}`,
            testId: `runtime-command-${command.name}`,
            title: `/${command.name}`,
            description: command.description,
            group: t('workbench.slash_command_group_runtime', '执行工具命令'),
            searchAliases: [command.name],
            requiresEmptyComposer: true,
            insertText: `/${command.name} `,
            Icon: Terminal,
          })),
      ],
      [
        contributions.contributedSlashCommands,
        handlesGoalMode,
        handlesPlanMode,
        handlesSwarmMode,
        nativeCommands,
        t,
      ]
    )
    const editorServices = useMemo(() => getDesktopComposerEditorServices(), [])
    const { openDrawing, drawingDialog } = useComposerDrawing(props.onPasteFiles, props.disabled)
    const resolveAppLogo = useCallback(
      (app: LocalDeviceApp) =>
        resolvePluginLogo({
          pluginKey: composerAppPluginKey(app),
          logo: app.logoUrl,
          logoDark: app.logoUrlDark,
          appearanceMode,
        }),
      [appearanceMode]
    )
    return (
      <DesktopToolServices>
        {drawingDialog}
        <ComposerAutocompleteInput
          {...props}
          skillMenuClassName={props.skillMenuClassName ?? 'w-[var(--anchor-width)]'}
          slashMenuClassName="w-[28rem]"
          onDraw={props.onDraw ?? openDrawing}
          ref={ref}
          translate={translate}
          appsStore={catalog.appsStore}
          catalogEvents={catalog.catalogEvents}
          onListLocalApps={catalog.listApps ?? props.onListLocalApps}
          onListLocalSkills={catalog.listSkills ?? props.onListLocalSkills}
          getExecutionMentionCatalog={catalog.getExecutionMentionCatalog}
          editorServices={editorServices}
          transferServices={desktopComposerTransferServices}
          createAppComparator={createComposerPluginComparator}
          resolveAppLogo={resolveAppLogo}
          onSelectApp={(title, app) => showTrialGuide?.(title, app)}
          onOpenMarketplace={
            catalog.openMarketplace ??
            (openPluginCenterAction ? () => executeDshAction(openPluginCenterAction) : undefined)
          }
          onOpenMentionPlugin={reference => navigateTo(buildPluginDetailRoute(reference))}
          onOpenMentionReference={openReference}
          renderAppIcon={command => (
            <ComposerPluginIcon
              app={command.app!}
              className="plugin-icon-slot h-6 w-6 rounded-md"
              initialClassName="text-xs font-medium leading-none text-text-secondary"
              testId={`slash-command-icon-${command.testId}`}
            />
          )}
          onPickWorkspacePaths={
            canOpenNativeWorkspacePathPicker() &&
            props.workspaceTarget?.workspaceSource !== 'remote'
              ? pickComposerWorkspacePaths
              : undefined
          }
          {...contributions}
          contributedSlashCommands={contributedSlashCommands}
          autocompleteState={autocompleteState}
          onExecuteCommand={(command, composer) =>
            executeDshCommand(command.command, undefined, {
              composer,
              menuId: command.menuId,
              menuLocation: 'composer.slash',
              source: 'slash',
            })
          }
          Bindings={props.bindDesktopComposer === false ? undefined : DesktopComposerBindings}
          debug={debugComposerEvent}
        />
      </DesktopToolServices>
    )
  }
)
