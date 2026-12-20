import type { Edition } from './weiboEdition.js'
import type {
  WorkbenchParams,
  WorkbenchSession,
} from '../../../../packages/collaboration/src/project-workbench/client'

export interface Ranking {
  version: 1
  start: string
  end: string
  topics: { topic: string; trail: ([number, number] | null)[] }[]
}
export type ModelRequest = { instruction: string; input: WorkbenchParams }
export type SourceContext = Pick<WorkbenchSession['context'], 'settings' | 'capabilities'>
export function fingerprint(value: unknown): string
export function connection(context: SourceContext): string | null
export function analyze(
  app: {
    context: SourceContext
    connectors: { invoke(params: WorkbenchParams): Promise<unknown> }
    agents: { invoke(input: ModelRequest): Promise<{ text: string }> }
  },
  seen: { has(digest: string, end: string): boolean | Promise<boolean> },
  now?: number,
  onReadFailure?: (operation: string) => void,
  active?: () => boolean,
  capture?: ReturnType<typeof snapshotSource>
): Promise<{
  board?: Ranking
  signature?: string
  edition?: Edition | null
  notice: string
  incomplete?: 'model' | 'read'
}>
export function snapshotSource(raw: unknown): {
  end: number
  read(params: WorkbenchParams): Promise<unknown>
}
