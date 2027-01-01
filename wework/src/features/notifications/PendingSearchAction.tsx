import { useState } from 'react'
import { SidebarSearchButton } from '@/components/layout/SidebarSearchButton'
import { WorkbenchSearchDialog } from '@/components/layout/WorkbenchSearchDialog'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { weworkTaskScheme } from './scheme'
import { openWeworkScheme } from './schemeEvents'
function PendingSearchDialog({ onClose }: { onClose: () => void }) {
  const { searchRuntimeWork } = useWorkbenchPaneContext()
  return (
    <WorkbenchSearchDialog
      open
      onClose={onClose}
      onSearchRuntimeWork={searchRuntimeWork}
      onOpenRuntimeTask={address => {
        openWeworkScheme(weworkTaskScheme(address))
      }}
    />
  )
}

export function PendingSearchAction() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <SidebarSearchButton testId="pending-search-button" onClick={() => setOpen(true)} />
      {open && <PendingSearchDialog onClose={() => setOpen(false)} />}
    </>
  )
}
