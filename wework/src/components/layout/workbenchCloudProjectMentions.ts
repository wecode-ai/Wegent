import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useMemo } from 'react'
import type { ComposerCloudMentionCandidate } from '@/components/chat/composer/composerMentionCandidates'
import type { CloudProject, CloudLoopItem } from '@/api/deliveries'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { useTranslation } from '@/hooks/useTranslation'
import { cloudLoopItemStatusLabel } from './workbenchCloudProjectContextModel'

export function useWorkbenchCloudMentions(
  project: CloudProject | null,
  item: CloudLoopItem | null,
  api: WorkbenchServices['deliveryApi'],
  t: ReturnType<typeof useTranslation>['t'],
  accountId: number | undefined
) {
  const projectId = project?.id
  const itemId = item?.id
  const store = project?.project_store
  const userId = project?.current_user_id
  const role = project?.access_role
  // Share the first lookup across editors in this pane, scoped to the current permissions.
  return useMemo(() => {
    if (projectId === undefined || !api) return
    const scope = JSON.stringify([accountId, store, projectId, userId, role, itemId])
    // Closing the menu detaches the editor but cannot cancel the project requests.
    let pending: ReturnType<typeof loadWorkbenchCloudMentions> | undefined
    return createAsyncResource(scope, () => {
      pending ??= loadWorkbenchCloudMentions(projectId, itemId, api, t).finally(() => {
        pending = undefined
      })
      return pending
    })
  }, [accountId, store, projectId, userId, role, itemId, api, t])
}

async function loadWorkbenchCloudMentions(
  projectId: CloudProject['id'],
  itemId: CloudLoopItem['id'] | undefined,
  api: NonNullable<WorkbenchServices['deliveryApi']>,
  t: ReturnType<typeof useTranslation>['t']
) {
  const [files, items, deliveries] = await Promise.all([
    api.listCloudFiles(projectId),
    api.listLoopItems(projectId),
    itemId !== undefined ? api.listDeliveries(itemId) : Promise.resolve({ items: [] }),
  ])
  const spaceLabel = t('workbench.mention_cloud_space', '云空间')
  const wholeSpace = t('workbench.mention_cloud_whole_space', '整个空间')
  const todoLabel = t('workbench.mention_cloud_todo_chip', '任务')
  const statuses = new Map<CloudLoopItem['status'], string>()
  const statusLabelFor = (status: CloudLoopItem['status']) => {
    const cached = statuses.get(status)
    if (cached !== undefined) return cached
    const label = cloudLoopItemStatusLabel(status, t)
    statuses.set(status, label)
    return label
  }
  const candidate = (
    key: string,
    title: string,
    description: string,
    reference: string,
    aliases: string[],
    statusLabel?: string
  ): ComposerCloudMentionCandidate => ({
    kind: 'cloud',
    key,
    title,
    description,
    metaLabel: spaceLabel,
    testId: key.replace(/[^a-zA-Z0-9_-]/g, '-'),
    enabled: true,
    reference,
    searchAliases: aliases,
    statusLabel,
  })
  return [
    candidate(
      `cloud-project:${projectId}`,
      wholeSpace,
      t('workbench.mention_cloud_whole_space_description', '共享文件 + 看板全部内容'),
      `[$${wholeSpace}](cloud://projects/${projectId})`,
      ['云项目', 'cloud', 'workspace']
    ),
    ...items.items.map(item =>
      candidate(
        `cloud-todo:${item.id}`,
        item.id,
        item.title,
        `[$${todoLabel}:${item.id}](cloud://projects/${projectId}/todos/${item.id})`,
        [item.title, item.status, 'TODO', '任务'],
        statusLabelFor(item.status)
      )
    ),
    ...files.items.map(file =>
      candidate(
        `cloud-file:${file.id}`,
        file.name,
        file.path,
        `[$${file.name}](cloud://projects/${projectId}/files/${file.id})`,
        [file.path, file.kind, '文件', '目录']
      )
    ),
    ...deliveries.items.map(delivery =>
      candidate(
        `cloud-delivery:${delivery.id}`,
        `交付 ${delivery.id.slice(0, 8)}`,
        delivery.delivered_at ?? delivery.created_at,
        `[$交付 ${delivery.id.slice(0, 8)}](cloud://projects/${projectId}/deliveries/${delivery.id})`,
        ['交付', 'delivery', delivery.id]
      )
    ),
  ]
}
