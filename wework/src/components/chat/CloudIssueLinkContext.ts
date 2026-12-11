import { createContext } from 'react'
import type { CloudIssueAddress } from '@wegent/collaboration/weworkLinks'

export const CloudIssueLinkContext = createContext<
  ((issue: CloudIssueAddress) => void) | undefined
>(undefined)
