import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import {
  workspacePathReferenceText,
  type ComposerInputHandle,
  type ComposerPathTransfer,
  type ComposerPosition,
  type MapComposerPosition,
} from '@wegent/collaboration/composer'
import type { Attachment } from '@/types/api'

export interface PendingSequenceTransfer {
  result: Promise<ComposerPathTransfer>
  position: ComposerPosition
}

export type ComposerMessageStep = QuickPhraseStep & {
  id: string
  attachments?: Attachment[]
  files?: File[]
  pendingTransfers?: PendingSequenceTransfer[]
  pathTransferFailed?: boolean
}

export class SequenceTransferError extends Error {
  readonly stepId: string
  readonly transfer: PendingSequenceTransfer

  constructor(stepId: string, transfer: PendingSequenceTransfer) {
    super('Message sequence attachment transfer failed')
    this.stepId = stepId
    this.transfer = transfer
  }
}

export function updateStepContent(
  step: ComposerMessageStep,
  content: string,
  mapPosition?: MapComposerPosition
) {
  return {
    content,
    pendingTransfers: mapPosition
      ? step.pendingTransfers?.map(transfer => ({
          ...transfer,
          position: mapPosition(transfer.position),
        }))
      : step.pendingTransfers,
  }
}

function referenceInsertion(content: string, offset: number, references: string) {
  const before = /\S/.test(content[offset - 1] ?? '') ? ' ' : ''
  const after = /\S/.test(content[offset] ?? '') ? ' ' : ''
  return before + references + after
}

function mergeStepTransfers(
  step: ComposerMessageStep,
  transfers: { selectionOffset: number; result: ComposerPathTransfer }[]
) {
  const files = [...(step.files ?? [])]
  const byOffset = new Map<number, string[]>()
  for (const { selectionOffset, result } of transfers) {
    for (const file of result.attachmentFiles) files.push(file)
    const text = workspacePathReferenceText(result.referenceEntries)
    if (!text) continue
    const offset = Math.min(selectionOffset, step.content.length)
    const references = byOffset.get(offset)
    if (references) references.push(text)
    else byOffset.set(offset, [text])
  }

  let start = 0
  const content: string[] = []
  for (const [offset, references] of Array.from(byOffset).sort(([left], [right]) => left - right)) {
    content.push(
      step.content.slice(start, offset),
      referenceInsertion(step.content, offset, references.join(' '))
    )
    start = offset
  }
  content.push(step.content.slice(start))
  return { content: content.join(''), files }
}

export function applyStepTransfer(
  step: ComposerMessageStep,
  transfer: PendingSequenceTransfer,
  result: ComposerPathTransfer,
  applyExternalInsertion?: ComposerInputHandle['applyExternalInsertion']
): ComposerMessageStep {
  const offset = Math.min(transfer.position.offset, step.content.length)
  const references = workspacePathReferenceText(result.referenceEntries)
  const text = references ? referenceInsertion(step.content, offset, references) : ''
  const insertion = text
    ? applyExternalInsertion?.(step.content, transfer.position, text)
    : undefined
  const content =
    insertion?.value ?? step.content.slice(0, offset) + text + step.content.slice(offset)
  const index = step.pendingTransfers?.indexOf(transfer) ?? -1
  return {
    ...step,
    content,
    files: [...(step.files ?? []), ...result.attachmentFiles],
    pendingTransfers: step.pendingTransfers?.flatMap((pending, pendingIndex) => {
      if (pending === transfer) return []
      if (!text) return [pending]
      const offset = pending.position.offset
      const shiftPending =
        offset > transfer.position.offset ||
        (offset === transfer.position.offset && pendingIndex > index)
      const nextPosition = { offset: offset + (shiftPending ? text.length : 0) }
      return [
        {
          ...pending,
          position: insertion
            ? insertion.mapPosition(pending.position, shiftPending ? 1 : -1)
            : nextPosition,
        },
      ]
    }),
  }
}

export async function resolveSequenceStepTransfers(step: ComposerMessageStep) {
  if (!step.pendingTransfers?.length) return step
  const transfers = await Promise.all(
    step.pendingTransfers.map(async transfer => {
      try {
        return { selectionOffset: transfer.position.offset, result: await transfer.result }
      } catch {
        throw new SequenceTransferError(step.id, transfer)
      }
    })
  )
  return { ...step, ...mergeStepTransfers(step, transfers), pendingTransfers: undefined }
}
