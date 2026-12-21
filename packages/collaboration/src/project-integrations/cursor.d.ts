import type { WorkbenchParams } from '../project-workbench/client'

export type Observations = Map<string, { revision: number; time: number }>
export type Position = { collection: string; key: string }
export type DataCall = (method: string, params: WorkbenchParams) => Promise<unknown>
export function revisionConflict(error: unknown): boolean
export function projectCursor(
  call: DataCall,
  point: Position,
  observations: Observations,
  writable?: boolean,
  foreground?: boolean
): {
  result?: 'processed' | 'occupied' | 'exists' | 'available' | 'acquired'
  occupied: boolean
  acquired: boolean
  has(signature: string, output: Position): Promise<boolean>
  finish(
    signature?: string,
    write?: DataCall,
    outcome?: 'written' | 'empty' | 'failed'
  ): Promise<void>
}
