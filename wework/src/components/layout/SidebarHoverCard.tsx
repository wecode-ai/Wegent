import type { ReactNode } from 'react'
import { HoverCard } from '@/components/ui/hover-card'
import { cn } from '@/lib/utils'

interface SidebarHoverCardProps {
  children: ReactNode
  content: ReactNode
  testId: string
  interactive?: boolean
  openOnFocus?: boolean
  disabled?: boolean
  cardClassName?: string
}

export function SidebarHoverCard({
  children,
  content,
  testId,
  interactive = false,
  openOnFocus,
  disabled = false,
  cardClassName,
}: SidebarHoverCardProps) {
  return (
    <HoverCard
      testId={testId}
      interactive={interactive}
      openOnFocus={openOnFocus}
      disabled={disabled}
      content={content}
      cardClassName={cn('w-[310px]', cardClassName)}
      estimatedWidth={cardClassName?.includes('w-[320px]') ? 320 : 310}
    >
      {children}
    </HoverCard>
  )
}
