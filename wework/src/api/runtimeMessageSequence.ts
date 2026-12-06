import type {
  RuntimeMessageSequenceBatch,
  RuntimeMessageSequenceStep,
} from '@wegent/chat-core/runtime-task-api-types'
import type { RuntimeTaskAddress } from '@/types/api'
export type {
  RuntimeMessageSequenceBatch,
  RuntimeMessageSequenceStep,
} from '@wegent/chat-core/runtime-task-api-types'

export interface RuntimeMessageSequenceSnapshot {
  taskId: string
  revision: number
  steps: RuntimeMessageSequenceStep[]
  started: boolean
  headAttempt?: string | null
  headDelivered?: boolean
  stopReason: string | null
}

export type RuntimeMessageSequenceChange =
  | { action: 'edit'; step: RuntimeMessageSequenceStep }
  | { action: 'remove'; id: string }
  | { action: 'move'; id: string; direction: 'up' | 'down' }
  | { action: 'retry' | 'resume' }

export type RuntimeMessageSequenceRequest = { address: RuntimeTaskAddress } & (
  | { action: 'get' }
  | { action: 'append'; batch: RuntimeMessageSequenceBatch }
  | { action: 'change'; revision: number; change: RuntimeMessageSequenceChange }
)

export type RuntimeMessageSequenceResult =
  | RuntimeMessageSequenceSnapshot
  | { accepted: boolean; code?: string; revision: number; taskId: string }
