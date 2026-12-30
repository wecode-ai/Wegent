import { Button } from '../markdown/Button'
import type { Labels } from './messages'
import type { ListName, useRegistry } from './registry'

export function PageControls({
  registry,
  list,
  labels,
}: {
  registry: ReturnType<typeof useRegistry>
  list: ListName
  labels: Labels
}) {
  const previous = registry.pages[list].previous
  const next =
    list === 'catalog'
      ? registry.state?.nextCatalogCursor
      : registry.state?.nextCursor
  if (!previous && !next) return null
  return (
    <div className="flex justify-end gap-1">
      <Button
        size="sm"
        variant="ghost"
        data-testid={'workbench-' + list + '-previous'}
        disabled={!previous || registry.pending}
        onClick={() => registry.page(list, false)}
      >
        {labels.previous}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        data-testid={'workbench-' + list + '-next'}
        disabled={!next || registry.pending}
        onClick={() => registry.page(list, true)}
      >
        {labels.next}
      </Button>
    </div>
  )
}
