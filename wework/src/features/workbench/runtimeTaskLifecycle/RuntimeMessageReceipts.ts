export interface ReceivedAssistantMessage {
  id: string
  createdAt: number
  text: string
  notificationTurnId?: string | null
}

interface Receipt {
  readAt: number
  baselineAt: number
  messages: Record<string, { at: number; unread: boolean; notificationTurnId?: string }>
}

const READ_HISTORY_LIMIT = 2000

// Every writer already knows the new count. Only enumerate IDs when pruning is necessary.
function trimReadHistory(messages: Receipt['messages'], readCount: number) {
  if (readCount <= READ_HISTORY_LIMIT) return
  const read = Object.entries(messages).filter(([, value]) => !value.unread)
  read.sort((a, b) => b[1].at - a[1].at)
  for (const [id] of read.slice(READ_HISTORY_LIMIT)) delete messages[id]
}

/** Persist identities and read markers only, never private message text. */
export class RuntimeMessageReceipts {
  private records: Record<string, Receipt> = Object.create(null)
  private readonly unread = new Map<string, number>()
  private readonly storageKey: string
  private listeners = new Set<(keys: readonly string[]) => void>()
  private revision = 0
  private readonly startedAt = Date.now()
  private readonly viewed = new Map<string, Set<string>>()

  constructor(storageKey: string) {
    this.storageKey = storageKey
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (
            !value ||
            typeof value !== 'object' ||
            !Number.isFinite(value.readAt) ||
            !value.messages ||
            typeof value.messages !== 'object'
          )
            continue
          const messages: Receipt['messages'] = Object.create(null)
          let count = 0
          for (const [id, message] of Object.entries(value.messages)) {
            if (
              message &&
              typeof message === 'object' &&
              'at' in message &&
              typeof message.at === 'number' &&
              Number.isFinite(message.at) &&
              'unread' in message &&
              typeof message.unread === 'boolean'
            ) {
              if (message.unread) count++
              messages[id] = {
                at: message.at,
                unread: message.unread,
                notificationTurnId:
                  'notificationTurnId' in message && typeof message.notificationTurnId === 'string'
                    ? message.notificationTurnId
                    : undefined,
              }
            }
          }
          if (count) this.unread.set(key, count)
          this.records[key] = {
            readAt: value.readAt,
            baselineAt: Number.isFinite(value.baselineAt) ? value.baselineAt : 0,
            messages,
          }
        }
      }
    } catch {
      /* Unavailable storage must not block conversation delivery. */
    }
  }

  subscribe = (listener: (keys: readonly string[]) => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  getSnapshot = () => this.revision
  unreadCount(key: string): number {
    return this.unread.get(key) ?? 0
  }

  observe(
    key: string,
    messages: ReceivedAssistantMessage[],
    previouslyUnread: boolean
  ): ReceivedAssistantMessage[] {
    if (!messages.length) return []
    const initial = !this.records[key]
    const record = (this.records[key] ??= {
      readAt: 0,
      baselineAt: this.startedAt,
      messages: Object.create(null),
    })
    const newest = messages.reduce((latest, message) =>
      message.createdAt >= latest.createdAt ? message : latest
    )
    const incoming: ReceivedAssistantMessage[] = []
    const existing = Object.values(record.messages)
    const notifiedTurns = new Set(existing.map(receipt => receipt.notificationTurnId))
    let messageCount = existing.length
    let changed = initial
    for (const message of messages) {
      const live = message.createdAt > this.startedAt
      let receipt = record.messages[message.id]
      if (!receipt) {
        const unread =
          !this.viewed.has(key) &&
          (initial
            ? live || (previouslyUnread && message.id === newest.id)
            : message.createdAt > Math.max(record.readAt, record.baselineAt))
        if (unread) this.unread.set(key, this.unreadCount(key) + 1)
        receipt = { at: message.createdAt, unread }
        record.messages[message.id] = receipt
        messageCount++
        changed = true
      }
      if (message.notificationTurnId === null) continue
      const turnId = message.notificationTurnId ?? message.id
      if (notifiedTurns.has(turnId)) continue
      notifiedTurns.add(turnId)
      receipt.notificationTurnId = turnId
      if (receipt.unread && live) incoming.push(message)
      changed = true
    }
    if (this.viewed.has(key)) record.readAt = Math.max(record.readAt, Date.now(), newest.createdAt)
    if (changed) {
      trimReadHistory(record.messages, messageCount - this.unreadCount(key))
      this.publish([key])
    }
    return incoming
  }

  markRead(key: string): void {
    this.markManyRead([key])
  }

  markManyRead(keys: Iterable<string>): void {
    const changed: string[] = []
    const now = Date.now()
    let touched = false
    for (const key of keys) {
      const record = this.records[key]
      if (!record) continue
      touched = true
      record.readAt = Math.max(record.readAt, now)
      const messages = Object.values(record.messages)
      for (const message of messages) {
        record.readAt = Math.max(record.readAt, message.at)
        message.unread = false
      }
      trimReadHistory(record.messages, messages.length)
      if (this.unread.delete(key)) changed.push(key)
    }
    if (changed.length) this.publish(changed)
    else if (touched) this.persist()
  }

  setViewed(key: string, viewed: boolean, viewId = 'default'): void {
    if (viewed) {
      const views = this.viewed.get(key) ?? new Set<string>()
      views.add(viewId)
      this.viewed.set(key, views)
      this.markRead(key)
    } else {
      const views = this.viewed.get(key)
      views?.delete(viewId)
      if (!views?.size) this.viewed.delete(key)
    }
  }

  merge(previousKey: string, key: string): void {
    const previous = this.records[previousKey]
    if (!previous || previousKey === key) return
    const current = this.records[key]
    const readAt = Math.max(previous.readAt, current?.readAt ?? 0)
    const messages = { ...previous.messages, ...current?.messages }
    for (const [id, receipt] of Object.entries(previous.messages)) {
      messages[id].notificationTurnId ??= receipt.notificationTurnId
    }
    let count = 0
    const merged = Object.values(messages)
    for (const message of merged) {
      if (message.at <= readAt) message.unread = false
      if (message.unread) count++
    }
    trimReadHistory(messages, merged.length - count)
    this.unread.delete(previousKey)
    if (count) this.unread.set(key, count)
    else this.unread.delete(key)
    this.records[key] = {
      readAt,
      baselineAt: Math.max(previous.baselineAt, current?.baselineAt ?? 0),
      messages,
    }
    delete this.records[previousKey]
    const views = this.viewed.get(previousKey)
    if (views) {
      this.viewed.set(key, new Set([...(this.viewed.get(key) ?? []), ...views]))
      this.viewed.delete(previousKey)
    }
    this.publish([previousKey, key])
  }

  private publish(keys: readonly string[]) {
    this.persist()
    this.revision += 1
    this.listeners.forEach(listener => listener(keys))
  }

  private persist() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.records))
    } catch {
      /* Keep live state. */
    }
  }
}
