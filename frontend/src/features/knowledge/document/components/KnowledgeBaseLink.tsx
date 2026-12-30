import type { MouseEvent, ReactNode } from 'react'
import { buildKbUrl } from '@/utils/knowledgeUrl'
import type { KbDataItem } from './KnowledgeGroupListPage'

/** Preserve in-page selection while retaining native link navigation. */
export function KnowledgeBaseLink({
  kb,
  onSelect,
  className,
  children,
}: {
  kb: KbDataItem
  onSelect: () => void
  className: string
  children: ReactNode
}) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return
    event.preventDefault()
    onSelect()
  }
  return (
    <a
      href={buildKbUrl(kb.namespace, kb.name, kb.knowledge_level === 'company', undefined, {
        knowledgeBaseId: kb.id,
      })}
      onClick={handleClick}
      data-testid={`open-kb-${kb.id}`}
      className={className}
    >
      {children}
    </a>
  )
}
