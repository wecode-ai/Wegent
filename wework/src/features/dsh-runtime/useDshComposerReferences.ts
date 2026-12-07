import { useMemo, useSyncExternalStore } from 'react'

import {
  getDshExtensionHost,
  subscribeDshExtensions,
  type WeworkResolvedComposerReferenceContribution,
} from './dshExtensions'

const emptyReferences: readonly WeworkResolvedComposerReferenceContribution[] = []
const snapshots = new WeakMap<
  NonNullable<ReturnType<typeof getDshExtensionHost>>,
  { revision: number; references: readonly WeworkResolvedComposerReferenceContribution[] }
>()

function getComposerReferences(host: ReturnType<typeof getDshExtensionHost>, revision: number) {
  if (!host) return emptyReferences
  const cached = snapshots.get(host)
  if (cached?.revision === revision) return cached.references
  const references = host.composer.references.list()
  snapshots.set(host, { revision, references })
  return references
}

export function useDshComposerReferences(
  query: string
): readonly WeworkResolvedComposerReferenceContribution[] {
  const revision = useSyncExternalStore(
    subscribeDshExtensions,
    () => getDshExtensionHost()?.getRevision() ?? 0,
    () => 0
  )
  const references = getComposerReferences(getDshExtensionHost(), revision)
  const normalizedQuery = query.trim().toLocaleLowerCase()
  return useMemo(
    () =>
      normalizedQuery
        ? references.filter(reference =>
            [reference.title, reference.description, ...(reference.searchAliases ?? [])].some(
              value => value?.toLocaleLowerCase().includes(normalizedQuery)
            )
          )
        : references,
    [references, normalizedQuery]
  )
}
