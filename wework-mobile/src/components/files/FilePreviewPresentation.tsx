import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

interface Sheet {
  id: string
  previous?: Sheet
  next?: Sheet
}

const PresentationContext = createContext<{
  attach: (id: string) => () => void
  host: string | null
  preview: ReactNode
} | null>(null)

// iOS presents a Modal from its nearest native controller. Keep the same file
// store and navigation stack, but present inside the foremost open sheet.
export function FilePreviewPresentation({
  children,
  preview,
  onDismiss,
}: {
  children: ReactNode
  preview: ReactNode
  onDismiss: () => void
}) {
  const top = useRef<Sheet | undefined>(undefined)
  const [host, setHost] = useState<string | null>(null)
  const attach = useCallback(
    (id: string) => {
      const sheet: Sheet = { id, previous: top.current }
      if (sheet.previous) sheet.previous.next = sheet
      top.current = sheet
      setHost(id)
      return () => {
        if (sheet.previous) sheet.previous.next = sheet.next
        if (sheet.next) sheet.next.previous = sheet.previous
        if (top.current !== sheet) return
        top.current = sheet.previous
        onDismiss()
        setHost(top.current?.id ?? null)
      }
    },
    [onDismiss]
  )
  return (
    <PresentationContext.Provider value={{ attach, host, preview }}>
      {children}
      {host === null ? preview : null}
    </PresentationContext.Provider>
  )
}

export function SheetFilePreview() {
  const id = useId()
  const context = useContext(PresentationContext)
  const attach = context?.attach
  useLayoutEffect(() => attach?.(id), [attach, id])
  return context?.host === id ? context.preview : null
}
