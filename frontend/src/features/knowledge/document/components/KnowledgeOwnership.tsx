import { useTranslation } from '@/hooks/useTranslation'
import type { KbDataItem } from './KnowledgeGroupListPage'

/** Present the authoritative level independently of sharing destinations. */
export function KnowledgeOwnership({ kb }: { kb: KbDataItem }) {
  const { t } = useTranslation('knowledge')
  switch (kb.knowledge_level) {
    case 'personal':
      return t('document.navigation.personalOwnership')
    case 'company':
      return t('document.navigation.companyOwnership')
    case 'organization':
      return kb.organization_name ? (
        <span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-1 whitespace-normal align-middle [overflow-wrap:anywhere]">
          <span>{t('document.navigation.organizationLevel')} ·</span>{' '}
          <a
            href={`/settings?tab=group-manager&group=${encodeURIComponent(kb.namespace)}`}
            data-testid={`knowledge-organization-link-${kb.id}`}
            className="flex min-h-11 min-w-11 flex-auto items-center whitespace-normal text-primary hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          >
            <span className="min-w-0 [overflow-wrap:anywhere]">{kb.organization_name}</span>
          </a>
        </span>
      ) : (
        t('document.navigation.organizationLevel')
      )
    default:
      return t('document.navigation.unknownOwnership')
  }
}
