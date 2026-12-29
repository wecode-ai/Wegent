import { createContext, useContext } from 'react'

export const ProgramAccount = createContext<AbortSignal | undefined>(undefined)

export function useProgramAccount() {
  return useContext(ProgramAccount)
}
