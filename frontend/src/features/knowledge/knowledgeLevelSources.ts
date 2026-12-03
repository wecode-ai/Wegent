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
  /** Publication scopes whose binding rules allow this level. */
  allowedBy: KnowledgeScopeKey[]
}

let levelSources: KnowledgeLevelSource[] | null = null

export function registerKnowledgeLevelSources(sources: KnowledgeLevelSource[]): void {
  levelSources = sources
}

export function getKnowledgeLevelSources(): KnowledgeLevelSource[] | null {
  return levelSources?.length ? levelSources : null
}

/** The level that stands for company-wide libraries, when a deployment defines one. */
export function getCompanyLevelSource(): KnowledgeLevelSource | undefined {
  return (
    levelSources?.find(
      source => source.allowedBy.length === 1 && source.allowedBy[0] === 'organization'
    ) ?? undefined
  )
}
