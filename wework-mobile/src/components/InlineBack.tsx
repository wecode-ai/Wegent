import type { ReactNode } from 'react'

export type InlineBackProps = {
  children: ReactNode
  onBack?: () => void
}

// Android uses the host screen's hardware back handler.
export function InlineBack({ children }: InlineBackProps) {
  return <>{children}</>
}
