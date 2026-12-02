import { useState, type ReactNode } from 'react'
import {
  ComposerPredictionContext,
  ComposerPredictionPendingContext,
  type ComposerPrediction,
} from '@wegent/collaboration/composer'
import { PredictionContribution } from './PredictionContribution'
import type { RuntimeTaskAddress } from '@/types/api'

export interface ComposerSuggestionState {
  prediction: ComposerPrediction | null
  pending: string | null
}

export function ReplyPredictionProvider({
  address,
  blocked = false,
  children,
}: {
  address?: RuntimeTaskAddress | null
  blocked?: boolean
  children: ReactNode
}) {
  const [suggestion, publish] = useState<ComposerSuggestionState | null>(null)
  return (
    <>
      <PredictionContribution props={{ scope: 'composer', address, blocked, publish }} />
      <ComposerPredictionContext.Provider value={suggestion?.prediction ?? null}>
        <ComposerPredictionPendingContext.Provider value={suggestion?.pending ?? null}>
          {children}
        </ComposerPredictionPendingContext.Provider>
      </ComposerPredictionContext.Provider>
    </>
  )
}
