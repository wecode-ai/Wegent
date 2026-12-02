import { createContext } from 'react'
import type { MobileAnalyticsEventMap } from './events'

export type RecordOutputCopy = (
  kind: MobileAnalyticsEventMap['mobile_ai_output_copied']['output_kind']
) => void
export const OutputCopyContext = createContext<RecordOutputCopy | undefined>(undefined)
