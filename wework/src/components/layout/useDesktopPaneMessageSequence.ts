import type {
  RuntimeMessageSequenceBatch,
  RuntimeMessageSequenceChange,
  RuntimeMessageSequenceSnapshot,
} from '@/api/runtimeMessageSequence'
import type { ComposerMessageSequenceTarget } from '@/components/chat/composer/useComposerMessageSequence'
import { composeImageMarkupMessage } from '@/components/chat/image-preview/imageEdit'
import { readDroppedFiles } from '@/desktop/droppedFiles'
import { prepareRuntimeAttachmentsForDevice } from '@/features/workbench/useWorkbenchRuntimeMessaging'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { ScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import { useRuntimeMessageSequence } from '@/features/workbench/runtimeMessageSequenceStore'
import { useTranslation } from '@/hooks/useTranslation'
import type { Attachment, DeviceInfo, RuntimeTaskAddress } from '@/types/api'

export function useDesktopPaneMessageSequence({
  scope,
  draftOwner,
  task,
  deviceId,
  devices,
  services,
  create,
}: {
  scope: string
  draftOwner: ScopedDraftStore
  task?: RuntimeTaskAddress | null
  deviceId?: string | null
  devices: DeviceInfo[]
  services?: WorkbenchServices | null
  create?: (batch: RuntimeMessageSequenceBatch) => Promise<boolean | void>
}):
  | (ComposerMessageSequenceTarget & {
      queue?: {
        snapshot: RuntimeMessageSequenceSnapshot
        change: (change: RuntimeMessageSequenceChange, revision?: number) => Promise<void>
      }
    })
  | undefined {
  const { t } = useTranslation('common')
  const runtime = services?.runtimeWorkApi
  const attachmentApi = services?.attachmentApi
  const sequence = useRuntimeMessageSequence(runtime?.controlRuntimeMessageSequence, task)
  if (!task && !create) return undefined
  if (task && !runtime?.controlRuntimeMessageSequence) return undefined

  return {
    scope,
    draftOwner,
    queue:
      task && sequence.snapshot
        ? {
            snapshot: sequence.snapshot,
            async change(change, revision = sequence.snapshot!.revision) {
              const result = await runtime?.controlRuntimeMessageSequence?.({
                address: task,
                action: 'change',
                revision,
                change,
              })
              sequence.refresh()
              if (result && 'accepted' in result && result.accepted) return
              throw new Error(
                t(
                  result && 'code' in result && result.code === 'message_sequence_stale'
                    ? 'workbench.message_sequence_stale'
                    : 'workbench.message_sequence_submit_failed'
                )
              )
            },
          }
        : undefined,
    async prepare(batch, drafts) {
      const steps = await Promise.all(
        batch.steps.map(async (step, index) => {
          const draft = drafts[index]
          const paths = draft.attachmentPaths ?? []
          const storedFiles = paths.length ? await readDroppedFiles(paths) : []
          const files = [...storedFiles, ...(draft.files ?? [])]
          let attached: Attachment[] = []
          if (files.length > 0) {
            if (!attachmentApi || storedFiles.length !== paths.length) {
              throw new Error(t('workbench.message_sequence_attachment_unavailable'))
            }
            attached = await Promise.all(files.map(file => attachmentApi.uploadAttachment(file)))
          }
          const { content, attachments } = composeImageMarkupMessage(step.content, [
            ...(step.attachments ?? []),
            ...attached,
          ])
          const targetDeviceId = task?.deviceId ?? deviceId
          const transport = targetDeviceId
            ? await prepareRuntimeAttachmentsForDevice(
                targetDeviceId,
                devices,
                step.attachmentIds,
                attachments,
                attachmentApi?.uploadLocalAttachmentToCloud
              )
            : { attachments }
          return { ...step, content, ...transport }
        })
      )
      return { ...batch, steps }
    },
    async submit(batch) {
      if (task) {
        const result = await runtime?.controlRuntimeMessageSequence?.({
          address: task,
          action: 'append',
          batch,
        })
        sequence.refresh()
        if (result && 'accepted' in result && result.accepted) return
      } else if (await create?.(batch)) {
        return
      }
      throw new Error(t('workbench.message_sequence_submit_failed'))
    },
  }
}
