import type { CloudLoopItem } from '@/api/deliveries'

import {
  localProjectAssociationFromTags,
  localProjectAssociationTag,
  visibleLoopItemTags,
  type LocalProjectAssociation,
} from '@wegent/collaboration/localProjectTags'
export {
  localProjectAssociationFromTags,
  localProjectAssociationTag,
  visibleLoopItemTags,
  type LocalProjectAssociation,
} from '@wegent/collaboration/localProjectTags'

export function loopItemLocalProject(item: CloudLoopItem): LocalProjectAssociation | null {
  if (item.local_project_id) {
    return {
      id: item.local_project_id,
      name: item.local_project_name ?? '',
    }
  }
  return localProjectAssociationFromTags(item.tags ?? [])
}

export function associateLoopItemTags(
  item: Pick<CloudLoopItem, 'tags'>,
  project: LocalProjectAssociation
): string[] {
  return [...visibleLoopItemTags(item.tags ?? []), localProjectAssociationTag(project)]
}
