export interface Edition {
  version: 1
  start: string
  end: string
  signature: string
  origin: 'live' | 'snapshot' | 'replay'
  model?: string
  omitted?: number
  popular?: { id: string; score: number; count: number; author: string; excerpt: string }
  stories: unknown[]
}
export const signalStore: { scope: 'project'; collection: 'hot_desk_state_v1' }
export const editionStore: { scope: 'project'; collection: 'hot_desk_v1' }
export function editionKey(value: Pick<Edition, 'end' | 'origin' | 'signature'>): string
export function readEdition(input: unknown, shared?: boolean): Edition
