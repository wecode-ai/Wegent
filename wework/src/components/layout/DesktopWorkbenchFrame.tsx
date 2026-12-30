import type { ReactNode } from 'react'
import {
  defaultAppearance,
  getWorkbenchBackground,
  useOptionalAppearance,
} from '@/features/appearance'
import { cn } from '@/lib/utils'

export function DesktopWorkbenchFrame({
  children,
  elevated = true,
  transparent = false,
  frameless = false,
  testId = 'desktop-workbench-frame',
}: {
  children: ReactNode
  elevated?: boolean
  transparent?: boolean
  frameless?: boolean
  testId?: string
}) {
  const appearance = useOptionalAppearance()
  const background = getWorkbenchBackground(
    appearance?.appearance ?? defaultAppearance,
    appearance?.resolvedMode ?? 'light'
  )

  return (
    <div
      data-testid={testId}
      className={
        frameless
          ? 'contents'
          : cn(
              'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
              elevated && 'desktop-workbench-frame',
              transparent || (background.imagePath && (background.inMain || background.inTopBar))
                ? 'bg-transparent'
                : 'bg-background'
            )
      }
    >
      {children}
    </div>
  )
}
