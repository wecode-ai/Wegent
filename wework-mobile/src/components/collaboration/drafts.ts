import type { IssueParticipant } from '../../../../packages/collaboration/src/platform/issueParticipants'
import { createContext, useContext, useMemo, useState } from 'react'
import type { Reply } from './Discussion'

type IssueFields = { title: string; description: string; assignee?: IssueParticipant }
type IssueDraft = IssueFields & { requestId: string; submitted?: boolean }
export class IssueDrafts extends Map<string, IssueDraft> {
  remember(key: string, fields: IssueFields, newId: () => string) {
    const old = this.get(key)
    if (
      old &&
      old.assignee?.key === fields.assignee?.key &&
      old.title.trim() === fields.title.trim() &&
      old.description.trim() === fields.description.trim()
    ) {
      Object.assign(old, fields)
      return old
    }
    const requestId = old && !old.submitted ? old.requestId : newId()
    const next = { ...fields, requestId }
    this.set(key, next)
    return next
  }

  receipt(key: string) {
    const submitted = this.get(key)
    if (submitted) submitted.submitted = true
    return () => {
      if (submitted && this.get(key) === submitted) this.delete(key)
    }
  }
}
export function createDrafts() {
  return {
    comments: new Map<string, CommentDraft>(),
    issues: new IssueDrafts(),
  }
}
export const DraftContext = createContext<{
  drafts: ReturnType<typeof createDrafts>
  backend: string
  phone?: string
} | null>(null)

export function useDraftScope(local: boolean) {
  const context = useContext(DraftContext)
  const [fallback] = useState(createDrafts)
  const drafts = context?.drafts ?? fallback
  const scope = local ? context?.phone : context?.backend
  return useMemo(() => ({ drafts, owner: JSON.stringify([local, scope]) }), [drafts, local, scope])
}

// Only a receipt for this exact edit may clear the current text and recipient.
export class CommentDraft {
  private snapshot: { text: string; reply?: Reply; clientId?: string; sending?: symbol } = {
    text: '',
  }
  private listeners = new Set<() => void>()
  constructor(
    private bank: Map<string, CommentDraft>,
    private key: string
  ) {}
  read = () => this.snapshot
  reply = () => this.snapshot.reply
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  setReply = (reply?: Reply) => this.update(this.snapshot.text, reply)
  setText = (text: string) => this.update(text, this.snapshot.reply)
  private update(text: string, reply?: Reply) {
    const previous = this.snapshot.reply
    const sameRecipient =
      previous?.id === reply?.id &&
      previous?.externalAgent?.type === reply?.externalAgent?.type &&
      previous?.externalAgent?.id === reply?.externalAgent?.id
    if (sameRecipient && this.snapshot.text === text) return
    this.snapshot =
      sameRecipient && this.snapshot.clientId && this.snapshot.text.trim() === text.trim()
        ? { ...this.snapshot, text }
        : { text, reply }
    if (text || reply) this.bank.set(this.key, this)
    else if (this.bank.get(this.key) === this) this.bank.delete(this.key)
    for (const listener of this.listeners) listener()
  }
  beginSend(newId: () => string) {
    const body = this.snapshot.text.trim()
    if (this.snapshot.sending || !body) return
    const clientId = this.snapshot.clientId ?? newId()
    const sending = Symbol()
    this.snapshot = { ...this.snapshot, clientId, sending }
    for (const listener of this.listeners) listener()
    return {
      clientId,
      body,
      reply: this.snapshot.reply,
      acknowledge: () => {
        if (this.snapshot.sending === sending) this.update('')
      },
      finish: () => {
        if (this.snapshot.sending !== sending) return
        this.snapshot = { ...this.snapshot, sending: undefined }
        for (const listener of this.listeners) listener()
      },
    }
  }
}
