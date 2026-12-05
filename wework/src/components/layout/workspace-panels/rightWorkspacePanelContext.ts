import { createContext } from 'react'

export interface RightWorkspacePanelMotionState {
  open: boolean
  slideOpen: boolean
}

export const RightWorkspacePanelOpenContext = createContext<RightWorkspacePanelMotionState>({
  open: true,
  slideOpen: true,
})
