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

/** Persist identities and read markers only, never private message text. */
export class RuntimeMessageReceipts {
  private records: Record<string, Receipt> = Object.create(null)
  private readonly unread = new Map<string, number>()
  private readonly storageKey: string
  private listeners = new Set<(key: string, previousKey?: string) => void>()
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

  subscribe = (listener: (key: string, previousKey?: string) => void) => {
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
    const notifiedTurns = new Set(
      Object.values(record.messages).map(receipt => receipt.notificationTurnId)
    )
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
    if (changed) this.publish(key)
    return incoming
  }

  markRead(key: string): void {
    const record = this.records[key]
    if (!record) return
    const changed = this.unread.delete(key)
    record.readAt = Object.values(record.messages).reduce(
      (latest, message) => Math.max(latest, message.at),
      Math.max(Date.now(), record.readAt)
    )
    for (const message of Object.values(record.messages)) message.unread = false
    if (changed) this.publish(key)
    else this.persist()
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
    for (const message of Object.values(messages)) {
      if (message.at <= readAt) message.unread = false
      if (message.unread) count++
    }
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
    this.publish(key, previousKey)
  }

  private publish(key: string, previousKey?: string) {
    // Retain all unread messages; bound acknowledged history per conversation.
    const messages = this.records[key].messages
    const read = Object.entries(messages).filter(([, value]) => !value.unread)
    if (read.length > 2000) {
      read.sort((a, b) => b[1].at - a[1].at)
      for (const [id] of read.slice(2000)) delete messages[id]
    }
    this.persist()
    this.revision += 1
    this.listeners.forEach(listener => listener(key, previousKey))
  }

  private persist() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.records))
    } catch {
      /* Keep live state. */
    }
  }
}
