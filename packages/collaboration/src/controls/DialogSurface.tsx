import { AlertDialog, AlertDialogContent } from '@ui-sdk/react/alert-dialog'
import {
  Dialog,
  DialogContent,
  type DialogFinalFocus,
  type DialogInitialFocus,
  type DialogOpenChangeDetails,
  type DialogProps,
} from '@ui-sdk/react/dialog'
import {
  cloneElement,
  createContext,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createBodyFlagRef } from '../domFlagRefs'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { isModalPopoverDismissal } from './Popover'

const markModalDialogOpen = createBodyFlagRef('data-collaboration-modal-open')
const DialogOpener = createContext<HTMLElement | null>(null)

function focusedElement() {
  return typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null
}

/** A loading surface and its replacement belong to the same dialog launch. */
export function DialogLaunch({
  children,
  active = true,
}: {
  children: ReactNode
  active?: boolean
}) {
  const [opener] = useState(focusedElement)
  return <DialogOpener.Provider value={active ? opener : null}>{children}</DialogOpener.Provider>
}

export function useDialogOpener() {
  const launch = useContext(DialogOpener)
  const [opener] = useState(focusedElement)
  // A sibling dialog still owns its live trigger. Only a removed surface needs the launch target.
  return () => {
    if (opener?.isConnected && opener !== document.body) return opener
    return launch?.isConnected && launch !== document.body ? launch : null
  }
}

export interface DialogSurfaceProps {
  children: ReactNode
  render: ReactElement<{ children?: ReactNode; className?: string }>
  onClose?(): void
  onOutsidePress?(): void
  active?: boolean
  /** Keep the content mounted while relinquishing the overlay and its focus ownership. */
  suspended?: boolean
  persistentElements?: DialogProps['persistentElements']
  modal?: boolean
  inline?: boolean
  kind?: 'dialog' | 'alertdialog'
  initialFocus?: DialogInitialFocus
  finalFocus?: DialogFinalFocus
}

export function DialogSurface({
  children,
  render,
  onClose,
  onOutsidePress,
  active = true,
  suspended,
  persistentElements,
  modal = true,
  inline = true,
  kind = 'dialog',
  initialFocus,
  finalFocus,
}: DialogSurfaceProps) {
  const getOpener = useDialogOpener()
  // Embedded panels keep their parent layer's focus ownership.
  if (!active) return cloneElement(render, {}, children)
  const Content = kind === 'alertdialog' ? AlertDialogContent : DialogContent
  const onOpenChange = (
    open: boolean,
    details: Pick<DialogOpenChangeDetails, 'cancel' | 'reason' | 'event'>
  ) => {
    if (!open && !suspended) {
      details.cancel()
      if (details.reason === 'outside-press') {
        if (!isModalPopoverDismissal(details.event)) onOutsidePress?.()
      } else onClose?.()
    }
  }
  const tracksModalFlag = !suspended && (kind === 'alertdialog' || modal)
  const content = (
    <Content
      ref={tracksModalFlag ? markModalDialogOpen : undefined}
      inline={inline}
      keepMounted={suspended !== undefined}
      render={
        inline
          ? render
          : cloneElement(render, {
              className: cn(
                'fixed inset-0 m-auto h-fit max-h-[calc(100dvh-2rem)]',
                render.props.className
              ),
            })
      }
      initialFocus={initialFocus}
      finalFocus={suspended ? 'none' : (finalFocus ?? getOpener)}
    >
      <DialogOpener.Provider value={null}>{children}</DialogOpener.Provider>
    </Content>
  )
  return kind === 'alertdialog' ? (
    <AlertDialog open={!suspended} dismissible={Boolean(onClose)} onOpenChange={onOpenChange}>
      {content}
    </AlertDialog>
  ) : (
    <Dialog
      open={!suspended}
      dismissible={Boolean(onClose || onOutsidePress)}
      modal={modal}
      persistentElements={persistentElements}
      closeOnOutsidePress={Boolean(onOutsidePress)}
      onOpenChange={onOpenChange}
    >
      {content}
    </Dialog>
  )
}
