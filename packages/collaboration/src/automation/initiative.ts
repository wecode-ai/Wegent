export type InitiativeMode = 'reactive' | 'suggest' | 'autonomous'

export interface InitiativePolicy {
  mode: InitiativeMode
  reviewIntervalMinutes: number
  maxConcurrentWork: number
  allowCreateIssue: boolean
  includeExistingIssues: boolean
}

/** Only use the autonomous default when presenting a new, explicit activation. */
export function defaultInitiativePolicy(mode: InitiativeMode = 'autonomous'): InitiativePolicy {
  return {
    mode,
    reviewIntervalMinutes: 240,
    maxConcurrentWork: 3,
    allowCreateIssue: false,
    includeExistingIssues: mode !== 'reactive',
  }
}
