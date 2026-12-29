import { getKnownLocalExecutorDeviceId } from '@/desktop/localExecutor'
import { localSkillReference } from '@/lib/local-skill-reference'
import { navigateTo } from '@/lib/navigation'
import { requestWorkbenchNewChat } from '@/lib/workbenchComposerFocus'

export const smartAppBuilder = {
  pluginName: 'smart-app-builder',
  marketplaceName: 'wework-personal',
}

export function openProjectWorkbenchTask(name: string, prompt: string) {
  const { pluginName, marketplaceName } = smartAppBuilder
  const reference = localSkillReference({ name, path: `plugin://${pluginName}@${marketplaceName}` })
  // Activate the task tab before handing the draft to its composer.
  navigateTo('/')
  requestWorkbenchNewChat({
    standalone: true,
    initialInput: `${reference} ${prompt}`,
    localDeviceId: getKnownLocalExecutorDeviceId() ?? undefined,
  })
}
