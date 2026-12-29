import { useMemo } from 'react'
import type { RuntimeMessageSequenceStep } from '@/api/runtimeMessageSequence'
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
  pendingHandoff,
  normalOnly,
  optimistic,
  deviceId,
  devices,
  services,
  create,
}: {
  scope: string
  draftOwner: ScopedDraftStore
  task?: RuntimeTaskAddress | null
  pendingHandoff?: boolean
  normalOnly: boolean
  optimistic?: boolean
  deviceId?: string | null
  devices: DeviceInfo[]
  services?: WorkbenchServices | null
  create?: ComposerMessageSequenceTarget['submit']
}): ComposerMessageSequenceTarget | undefined {
  const { t } = useTranslation('common')
  const runtime = services?.runtimeWorkApi
  const attachmentApi = services?.attachmentApi
  const sequence = useRuntimeMessageSequence(
    runtime?.controlRuntimeMessageSequence,
    optimistic ? null : task
  )
  return useMemo<ComposerMessageSequenceTarget | undefined>(() => {
    if (!task && !create) return undefined
    if (task && !runtime?.controlRuntimeMessageSequence) return undefined

    return {
      scope,
      draftOwner,
      pendingHandoff,
      normalOnly,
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
      createPreparation: () =>
        createSequencePreparation(task?.deviceId ?? deviceId, devices, attachmentApi, () =>
          t('workbench.message_sequence_attachment_unavailable')
        ),
      async submit(batch, prepare, bind, modelSnapshot) {
        if (task) {
          const prepared = await prepare(task.deviceId)
          const result = await runtime?.controlRuntimeMessageSequence?.({
            address: task,
            action: 'append',
            batch: prepared,
          })
          sequence.refresh()
          if (result && 'accepted' in result && result.accepted) return task
        } else if (create) {
          return create(batch, prepare, bind, modelSnapshot)
        }
        throw new Error(t('workbench.message_sequence_submit_failed'))
      },
    }
  }, [
    scope,
    draftOwner,
    task,
    pendingHandoff,
    normalOnly,
    deviceId,
    devices,
    runtime,
    attachmentApi,
    sequence,
    create,
    t,
  ])
}

function createSequencePreparation(
  deviceId: string | null | undefined,
  devices: DeviceInfo[],
  attachmentApi: WorkbenchServices['attachmentApi'] | undefined,
  unavailable: () => string
): ReturnType<NonNullable<ComposerMessageSequenceTarget['createPreparation']>> {
  // A retry shares completed uploads only with its original submission.
  const uploadedFiles = new Map<string | File, Attachment>()
  const preparedSteps = new Map<string, RuntimeMessageSequenceStep>()
  async function upload(file: string | File) {
    const cached = uploadedFiles.get(file)
    if (cached) return cached
    const selected = typeof file === 'string' ? (await readDroppedFiles([file]))[0] : file
    if (!attachmentApi || !selected) {
      throw new Error(unavailable())
    }
    const attachment = await attachmentApi.uploadAttachment(selected)
    uploadedFiles.set(file, attachment)
    return attachment
  }

  return async (batch, drafts, preparationDeviceId) => {
    const targetDeviceId = preparationDeviceId ?? deviceId
    const steps: RuntimeMessageSequenceStep[] = []
    for (const [index, step] of batch.steps.entries()) {
      const key = JSON.stringify([batch.id, targetDeviceId, step.id])
      const cached = preparedSteps.get(key)
      if (cached) {
        steps.push(cached)
        continue
      }
      const draft = drafts[index]
      const records = [...(step.attachments ?? [])]
      for (const file of [...(draft.attachmentPaths ?? []), ...(draft.files ?? [])]) {
        records.push(await upload(file))
      }
      const { content, attachments } = composeImageMarkupMessage(step.content, records)
      const transport = targetDeviceId
        ? await prepareRuntimeAttachmentsForDevice(
            targetDeviceId,
            devices,
            step.attachmentIds,
            attachments,
            attachmentApi?.uploadLocalAttachmentToCloud
          )
        : { attachments }
      const prepared = { ...step, content, ...transport }
      preparedSteps.set(key, prepared)
      steps.push(prepared)
    }
    return { ...batch, steps }
  }
}
