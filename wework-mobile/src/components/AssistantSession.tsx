import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import type { MobileAssistant } from '@/domain/mobileAssistant'
import type { AssistantDirectory } from '@/services/mobileAssistant'
import type { ConversationItem } from '@/types/runtime'
import { createAssistantDraft } from '@/hooks/useComposerDraft'

export function createAssistantChat(
  entry: string,
  assistant: MobileAssistant,
  item?: ConversationItem
) {
  return { entry, assistant, item, draft: createAssistantDraft(assistantKey(assistant)) }
}

export type AssistantChat = ReturnType<typeof createAssistantChat>

export function assistantKey(assistant: Pick<MobileAssistant, 'id' | 'ownerId' | 'deviceId'>) {
  return JSON.stringify([assistant.ownerId, assistant.deviceId, assistant.id])
}

export function avatarScope(accountScope: string, ownerId: number, deviceId: string) {
  return JSON.stringify([accountScope, ownerId ? null : deviceId])
}

interface Session {
  scope: string
  directory: AssistantDirectory
  avatars: Record<string, number>
  revision: number
  chat?: AssistantChat
}

function emptySession(scope: string): Session {
  return {
    scope,
    directory: {
      account: null,
      assistants: [],
      conversations: [],
      latest: new Map(),
      failures: [],
    },
    avatars: {},
    revision: 0,
  }
}

function useSession(scope: string, directoryVisible: boolean) {
  const [session, setSession] = useState(() => emptySession(scope))
  if (scope !== session.scope) setSession(emptySession(scope))
  const update = useCallback(
    (change: (previous: Session) => Session) => {
      setSession(previous => (previous.scope === scope ? change(previous) : previous))
    },
    [scope]
  )
  const retry = useCallback(() => update(old => ({ ...old, revision: old.revision + 1 })), [update])
  const avatarOf = useCallback(
    (assistant: MobileAssistant) => session.avatars[assistantKey(assistant)] ?? 1,
    [session.avatars]
  )
  const byKey = useMemo(
    () =>
      new Map(session.directory.assistants.map(assistant => [assistantKey(assistant), assistant])),
    [session.directory.assistants]
  )
  return useMemo(
    () => ({
      ...session,
      directoryVisible,
      update,
      retry,
      avatarOf,
      byKey,
    }),
    [session, directoryVisible, update, avatarOf, byKey, retry]
  )
}

const Context = createContext<ReturnType<typeof useSession> | null>(null)

// Keep the list and its pushed conversation on one directory. Neither assistant
// settings nor callbacks belong in serializable navigation state.
export function AssistantSessionProvider({
  scope,
  directoryVisible,
  children,
}: {
  scope: string
  directoryVisible: boolean
  children: ReactNode
}) {
  const session = useSession(scope, directoryVisible)
  return <Context.Provider value={session}>{children}</Context.Provider>
}

export function useAssistantSession() {
  return useContext(Context)!
}
