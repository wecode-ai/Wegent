/* Deployment-registered native level sources for knowledge pickers.
 *
 * The open-source pickers classify native libraries by space (personal, group,
 * organization). A deployment with another level model registers its levels here;
 * pickers then send the level to the catalog and show the registered labels. */

export type KnowledgeScopeKey = 'personal' | 'group' | 'organization'

export interface KnowledgeLevelSource {
  /** Catalog `level` value and the source key used by pickers. */
  key: string
  /** i18n key resolved with the global translation function. */
  labelKey: string
  /** Optional list icon; pickers fall back to their default. */
  icon?: LucideIcon
  /** Publication scopes whose binding rules allow this level. */
  allowedBy: KnowledgeScopeKey[]
}

let levelSources: KnowledgeLevelSource[] | null = null
let allLabelKey: string | undefined

export function registerKnowledgeLevelSources(
  sources: KnowledgeLevelSource[],
  options: { allLabelKey?: string } = {}
): void {
  levelSources = sources
  allLabelKey = options.allLabelKey
}

export function getKnowledgeLevelSources(): KnowledgeLevelSource[] | null {
  return levelSources?.length ? levelSources : null
}

/** Label for the unfiltered entry when a deployment registers level sources. */
export function getLevelAllLabelKey(): string | undefined {
  return levelSources?.length ? allLabelKey : undefined
}

/** The level that stands for company-wide libraries, when a deployment defines one. */
export function getCompanyLevelSource(): KnowledgeLevelSource | undefined {
  return (
    levelSources?.find(
      source => source.allowedBy.length === 1 && source.allowedBy[0] === 'organization'
    ) ?? undefined
  )
}
import type { LucideIcon } from 'lucide-react'
