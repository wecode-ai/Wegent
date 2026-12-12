import { resolveRuntimeProviderExtension } from '@/providers'
import { isPopoutWindowRuntime } from '@/appWindowIdentity'
import { ensureLocalExecutorStarted } from '@/desktop/localExecutor'
import { localSkillReference } from '@/lib/local-skill-reference'
import { navigateTo } from '@/lib/navigation'
import { requestWorkbenchNewChat } from '@/lib/workbenchComposerFocus'

export async function openFeedbackRepairChat(
  prompt: string,
  conversationReference?: string
): Promise<boolean> {
  const localExecutor = await ensureLocalExecutorStarted()
  if (!localExecutor.deviceId || !localExecutor.running || !localExecutor.ready) return false

  const skills = await resolveRuntimeProviderExtension('plugins')
    .createLocalPluginApi()
    .listSkills({ forceReload: true })
  const skill = skills.find(candidate => candidate.name === 'wework-runtime:repair-wework')
  if (!skill) return false

  const text = conversationReference ? `${conversationReference}\n\n${prompt}` : prompt
  const initialInput = `${localSkillReference(skill, 'repair-wework')} ${text}`

  // Route first so the destination tab owns the draft, including when it mounts on demand.
  if (!isPopoutWindowRuntime()) navigateTo('/')
  requestWorkbenchNewChat({ initialInput, localDeviceId: localExecutor.deviceId })
  return true
}
