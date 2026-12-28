import {
  createAsyncResource,
  getIdleResourceSnapshot,
} from '../../../packages/chat-core/src/async-resource'
import type { CodexInlineVisualization } from '../../../packages/chat-core/src/codex-directives'
import { MAX_INLINE_VISUALIZATION_BYTES } from '../../../packages/chat-core/src/inline-visualization'
import { collectWorkspaceFileBytes } from '../../../packages/chat-core/src/workspace-file-bytes'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import { throwIfAborted } from './mobileAbort'
import type { RuntimeApi } from './runtimeApi'

export type MobileVisualizationLocation = CodexInlineVisualization & {
  target: MobileWorkspaceFileTarget
  path: string
  title: string
  resource: ReturnType<ReturnType<typeof createVisualizationResources>>
}

type VisualizationLoader = (path: string, signal: AbortSignal) => Promise<string>
type VisualizationResource = ReturnType<typeof createVisualizationResource>

// The provider owns one pool per account, device and task. Bind resources on
// subscription so even rows rendered in the same batch share one read.
export function createVisualizationResources(load: VisualizationLoader) {
  const active = new Map<string, VisualizationResource>()
  const recent = new Map<string, { resource: VisualizationResource; expires: number }>()
  return (path: string) => ({
    getSnapshot: () => active.get(path)?.getSnapshot() ?? getIdleResourceSnapshot(),
    reload: () => active.get(path)?.reload(),
    subscribe(listener: () => void) {
      const cached = recent.get(path)
      const resource =
        active.get(path) ??
        (cached && cached.expires > Date.now()
          ? cached.resource
          : createVisualizationResource(path, load))
      recent.delete(path)
      active.set(path, resource)
      const unsubscribe = resource.subscribe(listener)
      return () => {
        unsubscribe()
        if (resource.hasSubscribers()) return
        active.delete(path)
        if (resource.getSnapshot().status !== 'ready') return
        recent.set(path, { resource, expires: Date.now() + 30_000 })
        if (recent.size > 4) recent.delete(recent.keys().next().value!)
      }
    },
  })
}

let webViewModule: Promise<typeof import('react-native-webview')> | undefined

function loadWebView() {
  return (webViewModule ??= import('react-native-webview').catch(error => {
    webViewModule = undefined
    throw error
  }))
}

function createVisualizationResource(path: string, load: VisualizationLoader) {
  return createAsyncResource(path, async signal => {
    const [{ WebView }, fragment] = await Promise.all([loadWebView(), load(path, signal)])
    return { WebView, fragment }
  })
}

// A fragment must be complete before any of its scripts run. Text previews can be truncated.
export async function readMobileVisualization(
  api: Pick<RuntimeApi, 'readWorkspaceFileChunk'>,
  target: MobileWorkspaceFileTarget,
  path: string,
  signal: AbortSignal
): Promise<string> {
  const bytes = await collectWorkspaceFileBytes(async offset => {
    throwIfAborted(signal)
    const chunk = await api.readWorkspaceFileChunk(
      target.deviceId,
      path,
      offset,
      target.path,
      target.taskId,
      signal,
      'visualization'
    )
    throwIfAborted(signal)
    if (chunk.size > MAX_INLINE_VISUALIZATION_BYTES)
      throw new Error('交互内容超过 1 MiB，无法预览。')
    return chunk
  }, 'html')
  const fragment = new TextDecoder().decode(bytes)
  if (!fragment.trim()) throw new Error('交互内容为空，请确认原文件已生成。')
  return fragment
}
