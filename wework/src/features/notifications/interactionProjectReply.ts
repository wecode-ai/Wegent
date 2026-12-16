import {
  dispatchTaskCommentReply,
  cardSessionAddress,
} from '@wegent/collaboration/execution/taskCardReply'
import {
  createExecutorClientForWorkbenchServices,
  type WorkbenchServices,
} from '@/features/workbench/workbenchServices'
import type { RuntimeInteraction } from './runtimeInteractions'
import { createWorkbenchDeviceResolver } from '@/lib/workbench-device'
import type { Attachment } from '@/types/api'
import { issueCommentBody } from '@wegent/collaboration'
import { prepareCloudAttachments } from '@/lib/cloud-attachments'

async function ownsInteraction(
  owner: ReturnType<typeof cardSessionAddress>,
  item: RuntimeInteraction,
  services: WorkbenchServices
): Promise<boolean> {
  if (!owner || owner.taskId !== item.task.address.taskId) return false
  if (owner.deviceId === item.task.address.deviceId) return true
  const { registry } = createExecutorClientForWorkbenchServices(services)
  await registry.refresh()
  try {
    await registry.resolve(owner.deviceId)
  } catch (error) {
    if (!(error instanceof Error && error.message.startsWith('executor-not-found:'))) throw error
    return false
  }
  const listed = registry.list().map(entry => entry.device)
  const devices = createWorkbenchDeviceResolver(listed)
  const ownerDevice = devices.resolve(owner.deviceId)
  const interactionDevice = devices.resolve(item.task.address.deviceId)
  const matches = Boolean(
    ownerDevice &&
    interactionDevice &&
    devices.identityKey(owner.deviceId) === devices.identityKey(item.task.address.deviceId)
  )
  if (!matches)
    console.warn('[RuntimeInteraction] Issue owner identity unavailable', {
      ownerDeviceId: owner.deviceId,
      interactionDeviceId: item.task.address.deviceId,
      ownerResolved: Boolean(ownerDevice),
      interactionResolved: Boolean(interactionDevice),
      devices: listed.map(device => ({
        id: device.id,
        deviceId: device.device_id,
        appDeviceId: device.app_device_id,
        runtimeInstanceId: device.runtime_instance_id,
        type: device.device_type,
      })),
    })
  return matches
}

/** Persist the reply on its owning Issue thread before continuing its execution. */
export async function replyToInteractionProject(
  item: RuntimeInteraction,
  text: string,
  clientMessageId: string,
  services: WorkbenchServices,
  failedText: string,
  attachments: Attachment[] = []
): Promise<void> {
  const binding = item.project
  const client =
    binding?.store === 'local' ? services.localProjectChatClient : services.projectChatClient
  if (!binding?.rootCommentId || !client?.executeTaskComment)
    throw new Error(`${failedText} [interaction_issue_client_unavailable]`)
  const prepareReply = async () => {
    if (!attachments.length) return { text, attachments }
    const api =
      binding.store === 'local'
        ? (services.projectSpaceApis?.local ?? services.deliveryApi)
        : (services.projectSpaceApis?.cloud ?? services.deliveryApi)
    if (!api) throw new Error(`${failedText} [interaction_issue_attachments_unavailable]`)
    const prepared =
      binding.store === 'local'
        ? attachments
        : (
            await prepareCloudAttachments(
              attachments,
              services.attachmentApi?.uploadLocalAttachmentToCloud
            )
          ).attachments
    const imported = await api.importLoopItemAttachments(binding.issueId, prepared)
    if (imported.length !== prepared.length)
      throw new Error(`${failedText} [interaction_issue_attachment_import_failed]`)
    return { text: issueCommentBody(text, imported), attachments: prepared }
  }
  if (item.sharedRequest) {
    const prepared = await prepareReply()
    const result = await dispatchTaskCommentReply({
      client,
      projectId: binding.projectId,
      taskId: binding.issueId,
      rootMessageId: binding.rootCommentId,
      humanRequestId: item.sharedRequest.id,
      reply: {
        id: clientMessageId,
        content: prepared.text,
        attachments: prepared.attachments,
        createdAt: new Date().toISOString(),
        status: 'queued',
      },
      onMessages: () => undefined,
      onError: () => undefined,
      sendFailedText: failedText,
    })
    if (!result.ok) throw new Error(result.error || failedText)
    return
  }
  const subscription = await client.subscribe(
    binding.projectId,
    binding.issueId,
    0,
    () => undefined,
    undefined,
    { waitForSourceRootId: binding.rootCommentId }
  )
  try {
    const messages = subscription.snapshot.messages
    const root = messages.find(message => message.messageId === binding.rootCommentId)
    if (!root) throw new Error(`${failedText} [interaction_issue_root_unavailable]`)
    const card = {
      root,
      replies: messages.filter(message => message.rootMessageId === root.messageId),
    }
    const owner = cardSessionAddress(card)
    if (!(await ownsInteraction(owner, item, services)))
      throw new Error(
        `${failedText} [interaction_issue_owner_mismatch] expected=${JSON.stringify({ deviceId: item.task.address.deviceId, taskId: item.task.address.taskId })} actual=${JSON.stringify(owner && { deviceId: owner.deviceId, taskId: owner.taskId })}`
      )
    const prepared = await prepareReply()
    const result = await dispatchTaskCommentReply({
      client,
      projectId: binding.projectId,
      taskId: binding.issueId,
      rootMessageId: card.root.messageId,
      reply: {
        id: clientMessageId,
        content: prepared.text,
        attachments: prepared.attachments,
        createdAt: new Date().toISOString(),
        status: 'queued',
      },
      onMessages: () => undefined,
      onError: () => undefined,
      sendFailedText: failedText,
    })
    if (!result.ok) throw new Error(result.error || failedText)
  } finally {
    subscription.unsubscribe()
  }
}
