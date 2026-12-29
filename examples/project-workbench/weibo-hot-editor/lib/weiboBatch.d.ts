import type { WorkbenchParams } from '../../../../packages/collaboration/src/project-workbench/client'

export type Observations = Map<string, { revision: number; time: number }>
export function projectBatch(
  call: (method: string, params: WorkbenchParams) => Promise<unknown>,
  origin: 'live' | 'snapshot',
  observations: Observations,
  writable?: boolean
): {
  occupied: boolean
  acquired: boolean
  has(signature: string, end: string): Promise<boolean>
  finish(
    signature?: string,
    write?: (method: string, params: WorkbenchParams) => Promise<unknown>
  ): Promise<void>
}
