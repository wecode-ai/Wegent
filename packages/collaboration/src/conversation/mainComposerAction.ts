import { createContext } from 'react'

export const MainComposerActionContext = createContext<{
  label: string
  append: (text: string) => void
} | null>(null)
