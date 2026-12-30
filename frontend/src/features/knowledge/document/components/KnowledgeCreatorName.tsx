import { formatKnowledgePersonName } from '@/features/knowledge/utils/person-name'
import type { KbDataItem } from './KnowledgeGroupListPage'

/** Keep creator identity fields separate and choose the name at presentation time. */
export function KnowledgeCreatorName({ kb }: { kb: KbDataItem }) {
  const displayName = 'owner_display_name' in kb ? kb.owner_display_name : null
  const accountName = 'owner_name' in kb ? kb.owner_name : null
  return formatKnowledgePersonName({ displayName, accountName }) || '--'
}
