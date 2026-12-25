import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isRecord } from '@wegent/chat-core/runtime-transcript-blocks'
import type { WorkbenchMessage } from '@/types/workbench'

type Context = { deviceCount: number }

export const capabilities = {
  multi_device: {
    eligible: ({ deviceCount }: Context) => deviceCount <= 1,
    label: 'discovery.multi_device.label',
    instructions: 'discovery.multi_device.instructions',
  },
} as const

export type Capability = keyof typeof capabilities

// Only inspect the tail of a finished answer. Never traverse history or parse tool text.
export function suggestedCapability(
  message: WorkbenchMessage | undefined,
  context: Context
): Capability | undefined {
  if (message?.role !== 'assistant' || message.status !== 'done' || !message.blocks) return
  const blocks = message.blocks
  for (let i = blocks.length - 1; i >= Math.max(0, blocks.length - 12); i--) {
    const block = blocks[i]
    if (
      block.type !== 'tool' ||
      block.status !== 'done' ||
      !block.toolName.startsWith('wework_control.')
    )
      continue
    const result = block.toolOutput
    if (!isRecord(result) || result.isError || !isRecord(result._meta)) continue
    const id = result._meta.capabilitySuggestion
    if (typeof id !== 'string' || !Object.hasOwn(capabilities, id)) continue
    const capability = id as Capability
    if (capabilities[capability].eligible(context)) return capability
  }
}

export async function claimSuggestion(scope: string, id: Capability, source: string) {
  const update = (dismiss: boolean) =>
    invokeDesktopHost<boolean>('discovery.updateHistory', { scope, id, source, dismiss }).catch(
      () => false
    )
  // Suppress optional tips when their frequency limit cannot be enforced.
  if (await update(false)) return () => update(true)
}
