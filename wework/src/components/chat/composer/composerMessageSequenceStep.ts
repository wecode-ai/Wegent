import type { QuickPhraseStep } from '@wegent/chat-core/composer-quick-phrases'
import {
  workspacePathReferenceText,
  type ComposerPathTransfer,
  type ComposerAppliedInsertion,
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

function mergeStepTransfers(
  step: ComposerMessageStep,
  transfers: { selectionOffset: number; result: ComposerPathTransfer }[]
) {
  const files = [...(step.files ?? [])]
  const references = transfers.flatMap(({ selectionOffset, result }) => {
    for (const file of result.attachmentFiles) files.push(file)
    const text = workspacePathReferenceText(result.referenceEntries)
    return text ? [{ offset: Math.min(selectionOffset, step.content.length), text }] : []
  })
  references.sort((left, right) => left.offset - right.offset)

  let start = 0
  const content: string[] = []
  for (const { offset, text } of references) {
    content.push(step.content.slice(start, offset))
    if (offset > start) content.push(' ')
    content.push(text, ' ')
    start = offset
  }
  content.push(step.content.slice(start))
  return { content: content.join(''), files }
}

export function applyStepTransfer(
  step: ComposerMessageStep,
  transfer: PendingSequenceTransfer,
  result: ComposerPathTransfer,
  applyExternalInsertion?: (before: string, after: string) => ComposerAppliedInsertion | undefined
): ComposerMessageStep {
  const merged = mergeStepTransfers(step, [{ selectionOffset: transfer.position.offset, result }])
  const shift = merged.content.length - step.content.length
  const index = step.pendingTransfers?.indexOf(transfer) ?? -1
  const insertion = shift ? applyExternalInsertion?.(step.content, merged.content) : undefined
  return {
    ...step,
    ...merged,
    content: insertion?.value ?? merged.content,
    pendingTransfers: step.pendingTransfers?.flatMap((pending, pendingIndex) => {
      if (pending === transfer) return []
      if (!shift) return [pending]
      const offset = pending.position.offset
      const shiftPending =
        offset > transfer.position.offset ||
        (offset === transfer.position.offset && pendingIndex > index)
      const nextPosition = { offset: offset + (shiftPending ? shift : 0) }
      return [
        {
          ...pending,
          position: insertion?.mapPosition(pending.position, shiftPending ? 1 : -1) ?? nextPosition,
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
