import { AppearanceSettingsPage } from './AppearanceSettingsPage'
import { HooksSettingsPage } from './HooksSettingsPage'
import { AboutSettingsPage } from './AboutSettingsPage'
import { AppshotsSettingsPage } from './AppshotsSettingsPage'
import { ArchivedConversationsSettingsPage } from './ArchivedConversationsSettingsPage'
import { ComputerUseSettingsPage } from './ComputerUseSettingsPage'
import { ContextSettingsPage } from './ContextSettingsPage'
import { ExecutionEnvironmentsSettingsPage } from './ExecutionEnvironmentsSettingsPage'
import { GeneralSettingsPage } from './GeneralSettingsPage'
import { HarnessSettingsPage } from './HarnessSettingsPage'
import { KeyboardShortcutsSettingsPage } from './KeyboardShortcutsSettingsPage'
import { ModelSettingsPage } from './ModelSettingsPage'
import { ProxySettingsPage } from './ProxySettingsPage'
import { QuickPhrasesSettingsPage } from './QuickPhrasesSettingsPage'
import { RuntimeSettingsPage } from './RuntimeSettingsPage'
import { WorkspaceOpenersSettingsPage } from '@/components/settings/WorkspaceOpenersSettingsPage'
import type { WeworkDshSettingsModuleProps } from '@/features/dsh-runtime/DshSettingsSurface'

export default function CoreSettingsPage({
  page,
  services,
  onBack,
  onOpenCloudSettings,
  onOpenRuntimeTask,
  onRefreshWorkLists,
}: WeworkDshSettingsModuleProps) {
  switch (page.id) {
    case 'about':
      return <AboutSettingsPage />
    case 'appearance':
      return <AppearanceSettingsPage />
    case 'appshots':
      return <AppshotsSettingsPage />
    case 'archived-conversations':
      return (
        <ArchivedConversationsSettingsPage
          api={services?.runtimeWorkApi}
          onOpenRuntimeTask={onOpenRuntimeTask}
          onRefreshWorkLists={onRefreshWorkLists}
          onLeaveSettings={onBack}
        />
      )
    case 'computer-use':
      return <ComputerUseSettingsPage />
    case 'context':
      return <ContextSettingsPage />
    case 'execution-environments':
      return <ExecutionEnvironmentsSettingsPage />
    case 'general':
      return <GeneralSettingsPage />
    case 'harnesses':
      return <HarnessSettingsPage />
    case 'hooks':
      return <HooksSettingsPage />
    case 'keyboard-shortcuts':
      return <KeyboardShortcutsSettingsPage />
    case 'model-settings':
      return <ModelSettingsPage onOpenCloudSettings={onOpenCloudSettings} />
    case 'proxy':
      return <ProxySettingsPage />
    case 'quick-phrases':
      return <QuickPhrasesSettingsPage />
    case 'runtimes':
      return (
        <RuntimeSettingsPage
          runtimeProfileApi={services?.runtimeProfileApi}
          deliveryApi={services?.deliveryApi}
          deviceApi={services?.deviceApi}
          modelApi={services?.modelApi}
        />
      )
    case 'workspace-openers':
      return <WorkspaceOpenersSettingsPage />
    default:
      throw new Error(`Unknown core settings page: ${page.id}`)
  }
}
