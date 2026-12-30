import { Button } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'

export function WorkspaceTabCloseButton({
  active,
  label,
  testId,
  onClose,
}: {
  active: boolean
  label: string
  testId?: string
  onClose(): void
}) {
  return (
    <Button
      variant="unstyled"
      type="button"
      data-testid={testId}
      tabIndex={active ? 0 : -1}
      aria-label={label}
      onClick={event => {
        event.stopPropagation()
        onClose()
      }}
      className="flex size-11 shrink-0 items-center justify-center self-center rounded text-text-secondary outline-none transition-[background-color,color,opacity] hover:bg-muted keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus md:mr-1 md:size-6 wework:hover:bg-black/[0.06] wework:dark:hover:bg-white/[0.08] [@media(pointer:coarse)]:size-11 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/tab:opacity-100 group-focus-visible/tab:opacity-100 group-has-[:focus-visible]/tab:opacity-100"
    >
      <X aria-hidden="true" className="h-3 w-3" />
    </Button>
  )
}
