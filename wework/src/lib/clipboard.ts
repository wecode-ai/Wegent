import { browserMarkdownServices } from '@wegent/collaboration/markdown'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'

declare global {
  interface Window {
    weworkElectronClipboard?: {
      writeText(text: string): Promise<number>
    }
  }
}

const SLOW_COPY_MS = 100

export async function copyTextToClipboard(text: string): Promise<void> {
  if (isElectronRuntime()) {
    const bridge = window.weworkElectronClipboard
    const startedAt = performance.now()
    const diagnostic = (phase: 'completed' | 'failed', details: Record<string, unknown> = {}) => {
      const elapsedMs = Math.round(performance.now() - startedAt)
      if (
        phase === 'failed' ||
        elapsedMs >= SLOW_COPY_MS ||
        import.meta.env.MODE === 'e2e' ||
        import.meta.env.VITE_WEWORK_E2E === 'true'
      ) {
        console.info(
          '[Wework] Electron host diagnostic ' +
            JSON.stringify({
              capability: 'clipboard.writeText',
              transport: bridge ? 'ipc' : 'host',
              phase,
              elapsedMs,
              ...details,
            })
        )
      }
    }
    try {
      // Isolated DSH surfaces retain their existing HTTP capability boundary.
      if (bridge) {
        const writeMs = await bridge.writeText(text)
        diagnostic('completed', { writeMs })
      } else {
        await invokeDesktopHost<void>('clipboard.writeText', { text })
        diagnostic('completed')
      }
    } catch (error) {
      diagnostic('failed', { errorName: error instanceof Error ? error.name : 'UnknownError' })
      throw error
    }
    return
  }

  await browserMarkdownServices.copyText(text)
}
