import type {
  RuntimeControlInput,
  RuntimeControlReceipt,
} from '../../electron/src/host/e2e-runtime-request'
import type {
  DesktopControlCommand,
  DesktopControlExtensionResult,
} from '@/extensions/desktop-control-contract'
import { isKnownRuntimeProviderId } from '@/providers'
import { getLocalTerminalSnapshot } from '@/lib/local-terminal'
import { requestLocalExecutor } from '@/desktop/localExecutor'
import {
  normalizeCloudBackendUrl,
  readStoredCloudConnection,
} from '@/features/cloud-connection/cloudConnectionStorage'
import { applyLocalExecutorCloudConnection } from '@/features/cloud-connection/localExecutorCloudConnection'
import { getDesktopE2ERuntimeConfig } from './runtime-config'
import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { createEmbeddedBrowserCursorObservation } from './embedded-browser-cursor-observation'
import { flushDesktopLocalStoragePersistence } from '@/desktop/localStoragePersistence'
import { createInteractionDraftStore } from '@/features/notifications/useInteractionDrafts'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import {
  localConnectorAuthHealth,
  localConnectorAuthLogout,
  localConnectorAuthStart,
  localConnectorAuthPoll,
  type LocalConnectorAuthTarget,
} from '@/api/local/localConnectorAuth'

/** Keep authenticated Runtime control transport in the existing native IPC owner. */
export function dispatchDesktopRuntimeControl(command: DesktopControlCommand, clientId: string) {
  const bridge = (
    window as Window & {
      weworkElectronVerification?: {
        requestRuntime: (input: RuntimeControlInput) => Promise<RuntimeControlReceipt>
      }
    }
  ).weworkElectronVerification
  if (!bridge) throw new Error('Runtime verification bridge is unavailable')
  if (command.action !== 'fetchLocalRuntime' || typeof command.value !== 'string') {
    throw new Error('Expected an authenticated Runtime control command')
  }
  return bridge.requestRuntime({
    command: { id: command.id, action: command.action, value: command.value },
    clientId,
  })
}

interface VerificationControlDependencies {
  elementEnabled: (element: HTMLElement) => boolean
}

type InteractionDraftStore = ReturnType<typeof createInteractionDraftStore>

let browserCursorObservation: {
  id: string
  observation: ReturnType<typeof createEmbeddedBrowserCursorObservation>
} | null = null

const interactionDraftStores = new Map<string, InteractionDraftStore>()

/** Reuse one production draft store for repeated commands in a renderer. */
function interactionDraftStore(accountKey: string): InteractionDraftStore {
  const existing = interactionDraftStores.get(accountKey)
  if (existing) return existing
  const store = createInteractionDraftStore(accountKey)
  store.subscribe(() => {})
  interactionDraftStores.set(accountKey, store)
  return store
}

/** Validate the account-scoped draft selector and optional replacement text. */
function interactionDraftCommand(command: DesktopControlCommand): {
  accountKey: string
  id: string
  text?: string
} {
  const input = JSON.parse(command.value ?? '{}') as {
    accountKey?: string
    id?: string
    text?: string
  }
  if (!input.accountKey?.trim()) throw new Error('An interaction draft account key is required')
  if (typeof input.text !== 'undefined' && typeof input.text !== 'string')
    throw new Error('An interaction draft text must be a string')
  return { accountKey: input.accountKey, id: input.id ?? '', text: input.text }
}

/** Read the merged account draft snapshot after queued writes settle. */
async function readInteractionDraftSnapshot(command: DesktopControlCommand): Promise<string> {
  const { accountKey } = interactionDraftCommand(command)
  const store = interactionDraftStore(accountKey)
  await store.flush()
  return JSON.stringify(store.getSnapshot())
}

/** Write one draft through the production cross-window merge path, then flush it to disk. */
async function writeInteractionDraft(command: DesktopControlCommand): Promise<string> {
  const { accountKey, id, text } = interactionDraftCommand(command)
  if (!id) throw new Error('An interaction draft ID is required')
  const store = interactionDraftStore(accountKey)
  store.setDraft(id, text ?? '')
  await store.flush()
  await flushDesktopLocalStoragePersistence()
  return JSON.stringify(store.getSnapshot())
}

function clickAt(
  command: DesktopControlCommand,
  { elementEnabled }: VerificationControlDependencies
): string {
  const coordinates = JSON.parse(command.value ?? '{}') as { x?: number; y?: number }
  if (!Number.isFinite(coordinates.x) || !Number.isFinite(coordinates.y)) {
    throw new Error('clickAt requires finite x and y coordinates')
  }

  let element = document.elementFromPoint(coordinates.x!, coordinates.y!)
  while (element?.shadowRoot) {
    const nested = element.shadowRoot.elementFromPoint(coordinates.x!, coordinates.y!)
    if (!nested || nested === element) break
    element = nested
  }
  const clickable = (element?.closest('button') ?? element) as HTMLElement | null
  if (!clickable) {
    throw new Error(`Unable to find element at ${coordinates.x},${coordinates.y}`)
  }
  if (!elementEnabled(clickable)) {
    throw new Error(`Element at ${coordinates.x},${coordinates.y} is disabled`)
  }

  logRuntimeTaskCreateStage('e2e-coordinate-click-target', {
    ...coordinates,
    hit: describeHitElement(clickable),
    stack: document
      .elementsFromPoint(coordinates.x!, coordinates.y!)
      .slice(0, 12)
      .map(describeHitElement),
    topLayer: Array.from(document.querySelectorAll(':popover-open, dialog[open]')).map(
      describeHitElement
    ),
    dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map(describeHitElement),
  })
  clickable.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: coordinates.x,
      clientY: coordinates.y,
    })
  )
  return clickable.textContent?.trim() ?? ''
}

function describeHitElement(element: Element) {
  const style = getComputedStyle(element)
  return {
    tag: element.tagName,
    testId: element.getAttribute('data-testid'),
    slot: element.getAttribute('data-slot'),
    role: element.getAttribute('role'),
    pointerEvents: style.pointerEvents,
    inert: element.closest('[inert]') !== null,
    ariaHidden: element.closest('[aria-hidden="true"]') !== null,
    zIndex: style.zIndex,
    position: style.position,
    bounds: element.getBoundingClientRect().toJSON(),
  }
}

async function seedLocalProject(command: DesktopControlCommand): Promise<string> {
  const fixture = JSON.parse(command.value ?? '{}') as {
    name?: string
    path?: string
    roots?: string[]
    projectKey?: string
    collaboration?: boolean
  }
  const roots = (fixture.roots ?? (fixture.path ? [fixture.path] : []))
    .map(root => root.trim())
    .filter(Boolean)
  if (roots.length === 0) {
    throw new Error('seedLocalProject requires a workspace path or roots')
  }
  const projectKey = fixture.projectKey ?? crypto.randomUUID()
  const name = fixture.name?.trim() || 'AI Verify'
  const response = await requestLocalExecutor('runtime.projects.upsert_local', {
    projectKey,
    name,
    roots,
  })
  if (fixture.collaboration === true) {
    // Match the real offline project fixture used by the shared desktop suite.
    const project = await requestLocalExecutor<{ id: string }>('projects.import_code_project', {
      project_key: projectKey,
      name,
      roots,
    })
    return JSON.stringify({ id: project.id, name })
  }
  return JSON.stringify(response)
}

async function readLocalProject(command: DesktopControlCommand): Promise<string> {
  const projectId = command.value?.trim()
  if (!projectId) {
    throw new Error('readLocalProject requires a project ID')
  }
  const projects =
    await requestLocalExecutor<Array<{ id?: string; metadata?: Record<string, unknown> }>>(
      'projects.list'
    )
  return JSON.stringify(projects.find(project => project.id === projectId) ?? null)
}

async function preflightLocalWorktree(command: DesktopControlCommand): Promise<string> {
  const input = JSON.parse(command.value ?? '{}') as {
    sourcePath?: string
    ref?: string
  }
  if (!input.sourcePath?.trim()) {
    throw new Error('preflightLocalWorktree requires a source path')
  }
  return JSON.stringify(
    await requestLocalExecutor('runtime.worktrees.preflight', {
      sourcePath: input.sourcePath.trim(),
      ...(input.ref?.trim() ? { ref: input.ref.trim() } : {}),
    })
  )
}

async function readLocalProjectRuntimeTasks(command: DesktopControlCommand): Promise<string> {
  const projectId = command.value?.trim()
  if (!projectId) throw new Error('readLocalProjectRuntimeTasks requires a project ID')
  const issues = await requestLocalExecutor<Array<{ id: string }>>('todos.list', {
    project_id: projectId,
  })
  const bindings = (
    await Promise.all(
      issues.map(issue =>
        requestLocalExecutor<Array<{ task_id: string }>>('todos.bindings', { task_id: issue.id })
      )
    )
  ).flat()
  const tasks = await Promise.all(
    [...new Set(bindings.map(binding => binding.task_id))].map(taskId =>
      requestLocalExecutor<{ success: boolean; task?: unknown }>('runtime.tasks.get', { taskId })
    )
  )
  return JSON.stringify(tasks.filter(result => result.success).map(result => result.task))
}

async function archiveLocalProject(command: DesktopControlCommand): Promise<string> {
  const fixture = JSON.parse(command.value ?? '{}') as { projectKey?: string }
  const projectKey = fixture.projectKey?.trim()
  if (!projectKey) {
    throw new Error('archiveLocalProject requires a project key')
  }
  const projects = (await requestLocalExecutor('projects.list', {})) as Array<{
    id?: string
    version?: number
    metadata?: { code_project_key?: string }
  }>
  const project = projects.find(item => item.metadata?.code_project_key === projectKey)
  if (!project?.id || typeof project.version !== 'number') {
    throw new Error(`Local collaboration project was not found for ${projectKey}`)
  }
  await requestLocalExecutor('projects.archive', {
    project_id: project.id,
    version: project.version,
  })
  return JSON.stringify({ projectId: project.id })
}

async function readLocalTerminalSnapshot(command: DesktopControlCommand): Promise<string> {
  const sessionId = command.value?.trim()
  if (!sessionId) {
    throw new Error('readLocalTerminalSnapshot requires a session ID')
  }
  return JSON.stringify(await getLocalTerminalSnapshot(sessionId))
}

function reloadApp(): string {
  window.setTimeout(() => window.location.reload(), 50)
  return ''
}

async function localConnectorAuth(command: DesktopControlCommand): Promise<string> {
  const input = JSON.parse(command.value ?? '{}') as LocalConnectorAuthTarget & {
    action: string
    sessionId?: string
  }
  if (!input.pluginKey || !input.connectorSlug) throw new Error('A connector target is required')
  const { action, sessionId, ...target } = input
  switch (action) {
    case 'health':
      return JSON.stringify(
        await localConnectorAuthHealth(target, {
          bypassCache: true,
          prepareRuntime: true,
        })
      )
    case 'logout':
      return JSON.stringify(await localConnectorAuthLogout(target))
    case 'start':
      return JSON.stringify(await localConnectorAuthStart(target))
    case 'poll':
      return JSON.stringify(await localConnectorAuthPoll(target, sessionId))
    default:
      throw new Error('Unsupported local connector verification action')
  }
}

async function reconnectLocalExecutorCloud(): Promise<string> {
  const config = getDesktopE2ERuntimeConfig()
  const connection = readStoredCloudConnection()
  if (!config.controlUrl || config.disabled || !config.cloudToken || !connection) {
    throw new Error('Cloud reconnection requires an active desktop E2E account')
  }
  if (
    !config.cloudBackendUrl ||
    normalizeCloudBackendUrl(config.cloudBackendUrl).backendUrl !== connection.backendUrl
  ) {
    throw new Error('Cloud reconnection profile changed')
  }
  await applyLocalExecutorCloudConnection({
    ...connection,
    isConnected: true,
    token: config.cloudToken,
  })
  const status = await requestLocalExecutor<{ configured: boolean; connected: boolean }>(
    'executor.backend.status'
  )
  return JSON.stringify({ configured: status.configured, connected: status.connected })
}

export async function executeVerificationControlCommand(
  command: DesktopControlCommand,
  dependencies: VerificationControlDependencies
): Promise<DesktopControlExtensionResult> {
  switch (command.action) {
    case 'startBrowserCursorObservation': {
      if (browserCursorObservation)
        throw new Error('A browser cursor observation is already registered')
      browserCursorObservation = {
        id: command.id,
        observation: createEmbeddedBrowserCursorObservation(
          command.value ?? '',
          command.timeoutMs ?? 10_000,
          {
            subscribe: subscribeDesktopHostEvents,
          }
        ),
      }
      return { handled: true, value: command.id }
    }
    case 'finishBrowserCursorObservation':
    case 'cancelBrowserCursorObservation': {
      const current = browserCursorObservation
      if (!current || current.id !== command.value)
        throw new Error('Browser cursor observation is not registered')
      try {
        if (command.action === 'cancelBrowserCursorObservation') {
          current.observation.cancel()
          return { handled: true, value: '' }
        }
        return { handled: true, value: await current.observation.result }
      } finally {
        current.observation.cancel()
        browserCursorObservation = null
      }
    }
    case 'enqueueNativeNotificationReply':
      return {
        handled: true,
        value: JSON.stringify(
          await invokeDesktopHost('e2e.enqueueNotificationReply', JSON.parse(command.value ?? '{}'))
        ),
      }
    case 'getNativeNotificationReplies':
      return {
        handled: true,
        value: JSON.stringify(
          await invokeDesktopHost('notification.pendingReplies', {
            accountKey: command.value ?? '',
          })
        ),
      }
    case 'flushRendererStorage':
      await flushDesktopLocalStoragePersistence()
      return { handled: true, value: '' }
    case 'interactionDraftSnapshot':
      return { handled: true, value: await readInteractionDraftSnapshot(command) }
    case 'interactionDraftSet':
      return { handled: true, value: await writeInteractionDraft(command) }
    case 'reconnectLocalExecutorCloud':
      return { handled: true, value: await reconnectLocalExecutorCloud() }
    case 'disconnectLocalExecutorCloud': {
      await requestLocalExecutor('executor.backend.configure', {})
      const status = await requestLocalExecutor<{ configured: boolean; connected: boolean }>(
        'executor.backend.status'
      )
      return {
        handled: true,
        value: JSON.stringify({ configured: status.configured, connected: status.connected }),
      }
    }
    case 'startLocalModelCatalogPreparation': {
      const { ensureLocalModelCatalogReady } = await import('./local-model-catalog-readiness')
      void ensureLocalModelCatalogReady().catch(error => {
        console.warn('[desktop-e2e] Background catalog preparation failed', error)
      })
      return { handled: true, value: '' }
    }
    case 'ensureLocalModelCatalogReady': {
      const { ensureLocalModelCatalogReady } = await import('./local-model-catalog-readiness')
      await ensureLocalModelCatalogReady(
        isKnownRuntimeProviderId(command.value) ? command.value : undefined
      )
      return { handled: true, value: '' }
    }
    case 'configurePluginNativeAuthorization': {
      const { configurePluginNativeAuthorization } =
        await import('@/features/plugins/pluginNativeAuthorization')
      const config = getDesktopE2ERuntimeConfig()
      if (!config.cloudToken || !config.cloudBackendUrl)
        throw new Error('Cloud fixture is unavailable')
      return {
        handled: true,
        value: JSON.stringify(
          await configurePluginNativeAuthorization(
            `${config.cloudBackendUrl}/api`,
            config.cloudToken
          )
        ),
      }
    }
    case 'localConnectorAuth':
      return { handled: true, value: await localConnectorAuth(command) }
    case 'clickAt':
      return { handled: true, value: clickAt(command, dependencies) }
    case 'previewLargeSkillArchive': {
      const { default: JSZip } = await import('jszip')
      const { previewWegentSkill, discardSkillPreview } = await import('@/api/local/capabilities')
      const archive = new JSZip()
      archive.file('docs-e2e/SKILL.md', '---\ndescription: Verify archive preview\n---\nRead docs')
      archive.file('docs-e2e/helper.py', new Uint8Array(2 * 1024 * 1024 + 1))
      const blob = await archive.generateAsync({ type: 'blob', compression: 'STORE' })
      const preview = await previewWegentSkill('文档技能', 42, blob)
      try {
        const value = JSON.stringify({
          name: preview.skills[0]?.name,
          scripts: preview.requirements?.scripts,
        })
        return { handled: true, value }
      } finally {
        await discardSkillPreview(preview.token)
      }
    }
    case 'seedLocalProject':
      return { handled: true, value: await seedLocalProject(command) }
    case 'readLocalProject':
      return { handled: true, value: await readLocalProject(command) }
    case 'readLocalProjectRuntimeTasks':
      return { handled: true, value: await readLocalProjectRuntimeTasks(command) }
    case 'preflightLocalWorktree':
      return { handled: true, value: await preflightLocalWorktree(command) }
    case 'archiveLocalProject':
      return { handled: true, value: await archiveLocalProject(command) }
    case 'readLocalTerminalSnapshot':
      return { handled: true, value: await readLocalTerminalSnapshot(command) }
    case 'reloadApp':
      return { handled: true, value: reloadApp() }
    default:
      return { handled: false }
  }
}
