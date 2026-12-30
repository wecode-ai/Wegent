import { parseComposerReferences } from '@wegent/collaboration/composer'
import type { RuntimeAdditionalContext } from '@/types/api'
import {
  isRuntimeWorkspaceDisplayKey,
  parseRuntimeRemoteProjectStateId,
} from './runtime-project-identity'

const CONTEXT_KEY = 'selectedExecutionTargets'
const DEVICE_REFERENCE = 'wework-device://'
const PROJECT_REFERENCE = 'wework-project://'
const isExecutionReference = (href: string) =>
  href.startsWith(DEVICE_REFERENCE) || href.startsWith(PROJECT_REFERENCE)

type Target =
  | { kind: 'device'; deviceId: string }
  | {
      kind: 'project'
      deviceId: string
      projectKey?: string
      workspacePath?: string
    }

function nonemptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function decodeTarget(href: string): Target | null {
  const isProject = href.startsWith(PROJECT_REFERENCE)
  const prefix = isProject ? PROJECT_REFERENCE : DEVICE_REFERENCE
  let address: Record<string, unknown>
  try {
    address = JSON.parse(decodeURIComponent(href.slice(prefix.length)))
  } catch {
    return null
  }
  const deviceId = nonemptyString(address?.deviceId)
  if (!deviceId) return null
  if (!isProject) return { kind: 'device', deviceId }
  const savedKey = nonemptyString(address.projectKey)
  const remoteAlias = savedKey ? parseRuntimeRemoteProjectStateId(savedKey) : null
  const suppliedKey = Object.hasOwn(address, 'nativeProjectKey')
    ? nonemptyString(address.nativeProjectKey)
    : remoteAlias
      ? remoteAlias.hostId === deviceId
        ? remoteAlias.projectKey
        : undefined
      : savedKey
  const workspacePath = nonemptyString(address.workspacePath)
  const projectKey =
    suppliedKey &&
    workspacePath &&
    isRuntimeWorkspaceDisplayKey(suppliedKey, deviceId, workspacePath)
      ? undefined
      : suppliedKey
  if (!projectKey && !workspacePath) return null
  return { kind: 'project', deviceId, projectKey, workspacePath }
}

/** Pass only the selected execution addresses for this assistant turn. */
export function appendAssistantExecutionMentionContext(
  message: string,
  currentContext: RuntimeAdditionalContext | undefined
): RuntimeAdditionalContext | undefined {
  if (!message.includes(DEVICE_REFERENCE) && !message.includes(PROJECT_REFERENCE)) {
    return currentContext
  }
  const targets: Target[] = []
  const seen = new Set<string>()
  let unresolved = false
  for (const { href } of parseComposerReferences(message, isExecutionReference)) {
    const target = decodeTarget(href)
    if (!target) {
      unresolved = true
      continue
    }
    const key =
      target.kind === 'project'
        ? [target.kind, target.deviceId, target.projectKey, target.workspacePath].join('\0')
        : `device\0${target.deviceId}`
    if (seen.has(key)) continue
    seen.add(key)
    targets.push(target)
  }
  if (!targets.length && !unresolved) return currentContext
  const value = [
    'These are the explicit Wework execution targets selected in the current user message, in mention order. Use them for the operations the user directs at those targets. Selecting a target does not by itself request a task or grant additional permissions.',
    'A selected project requires its projectKey. When projectKey is missing, report that Wework could not verify the selected project on that device. Ask before creating a standalone directory task.',
    'To create a user-owned task, use wework_control.create_conversation with options.deviceId set to the selected deviceId. For a project, options.runtimeProjectKey is required. Pass the selected workspacePath as workspace_path when provided. For a device-only task without a specified directory or project, use options.standaloneChatWorkspace=true.',
    'For assistant-owned work that must run on the selected target, use wework_stand_in.create_task with execution.deviceId and, for a project, the required execution.projectKey. If that tool cannot address the selected project, report the blocker.',
    'For execution requested on a selected device or project, use the matching native task route. Run directly in this conversation only if its actual execution environment already matches the selected target and the user has not requested a new task. Never substitute the assistant default workspace, a similarly named project, or another device. If the mapping is ambiguous, ask which selected target applies.',
    'If project-bound creation fails, report the tool error without retrying as a directory-only task. Verify the actual returned task address and its workspace before claiming where it was created or that it is running.',
    ...(unresolved
      ? [
          'Some references in this message could not be resolved. If the user requests execution at an unresolved reference, ask them to select it again before dispatching.',
        ]
      : []),
    JSON.stringify(targets).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'),
  ].join('\n')
  return { ...currentContext, [CONTEXT_KEY]: { kind: 'application', value } }
}
