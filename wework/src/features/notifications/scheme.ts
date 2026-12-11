import { parseCollaborationExpDeepLink } from '../../../dsh/ui-collaboration-exp/routing'

export { weworkIssueScheme } from '@wegent/collaboration/weworkLinks'

export type WeworkDestination =
  | { kind: 'collaboration-exp'; contentRoute: string }
  | { kind: 'boards' }
  | {
      kind: 'assistant-message'
      userId: number
      deviceId: string
      roleId: string
      scope: 'personal' | 'collaboration'
      clientMessageId: string
    }
  | { kind: 'personal-issue'; issueId: string }
  | {
      kind: 'board'
      projectId: string
      projectStore?: 'local' | 'backend'
      itemId?: string
      commentId?: string
    }
  | { kind: 'platform-task'; apiBaseUrl: string; userId: number; taskId: number }
  | { kind: 'task'; deviceId: string; taskId: string }
  | { kind: 'interaction'; deviceId: string; taskId: string; requestKey: string }
  | { kind: 'app'; appId: string }
  | { kind: 'smart-app'; smartAppId: number }

export function weworkInteractionScheme(
  address: { deviceId: string; taskId: string },
  requestKey: string
): string {
  return `wework://interactions/${encodeURIComponent(address.deviceId)}/${encodeURIComponent(address.taskId)}/${encodeURIComponent(requestKey)}`
}

export function weworkTaskScheme(address: { deviceId: string; taskId: string }): string {
  return `wework://tasks/${encodeURIComponent(address.deviceId)}/${encodeURIComponent(address.taskId)}`
}

export function weworkAssistantMessageScheme(
  target: Omit<Extract<WeworkDestination, { kind: 'assistant-message' }>, 'kind'>
): string {
  return (
    'wework://assistant-messages/' +
    [
      String(target.userId),
      target.deviceId,
      target.roleId,
      target.scope,
      `message-${target.clientMessageId}`,
    ]
      .map(encodeURIComponent)
      .join('/')
  )
}

export function weworkPersonalIssueScheme(issueId: string): string {
  return `wework://personal-issues/${encodeURIComponent(issueId)}`
}

export function weworkAppScheme(appId: string): string {
  return `wework://apps/${encodeURIComponent(appId)}`
}

export function weworkSmartAppScheme(smartAppId: number): string {
  if (!Number.isSafeInteger(smartAppId) || smartAppId <= 0) {
    throw new Error('Smart app id must be a positive safe integer')
  }
  return `wework://smart-apps/${smartAppId}`
}

function segment(value: string, limit = 128): string | null {
  const decoded = decodeURIComponent(value)
  return decoded &&
    decoded.length <= limit &&
    !Array.from(decoded).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? decoded
    : null
}

export function parseWeworkScheme(input: string): WeworkDestination | null {
  if (input.startsWith('wework://collaboration-exp')) {
    const contentRoute = parseCollaborationExpDeepLink(input)
    return contentRoute ? { kind: 'collaboration-exp', contentRoute } : null
  }
  try {
    if (
      !input.startsWith('wework://') ||
      input !== input.trim() ||
      input.includes('?') ||
      input.includes('#') ||
      Array.from(input).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      input.split('/').some(part => ['.', '..'].includes(decodeURIComponent(part)))
    )
      return null
    const url = new URL(input)
    if (
      url.protocol !== 'wework:' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    )
      return null
    if (url.hostname === 'boards' && ['', '/'].includes(url.pathname)) return { kind: 'boards' }
    const parts = url.pathname.split('/').slice(1)
    if (url.hostname === 'personal-issues' && parts.length === 1) {
      const issueId = segment(parts[0])
      return issueId && /^[a-zA-Z0-9-]+$/.test(issueId) ? { kind: 'personal-issue', issueId } : null
    }
    if (url.hostname === 'interactions' && parts.length === 3) {
      const deviceId = segment(parts[0])
      const taskId = segment(parts[1], 256)
      const requestKey = segment(parts[2], 2048)
      return deviceId && taskId && requestKey
        ? { kind: 'interaction', deviceId, taskId, requestKey }
        : null
    }
    if (url.hostname === 'assistant-messages' && parts.length === 5) {
      const [owner, deviceId, roleId, scope, messageSegment] = parts.map(value =>
        segment(value, 256)
      )
      const clientMessageId = messageSegment?.startsWith('message-')
        ? messageSegment.slice(8)
        : null
      const userId = Number(owner)
      return owner &&
        /^[1-9]\d*$/.test(owner) &&
        Number.isSafeInteger(userId) &&
        deviceId &&
        roleId &&
        (scope === 'personal' || scope === 'collaboration') &&
        clientMessageId &&
        /^[a-zA-Z0-9_:.-]{1,160}$/.test(clientMessageId)
        ? { kind: 'assistant-message', userId, deviceId, roleId, scope, clientMessageId }
        : null
    }
    const localBoard = url.hostname === 'boards' && parts[0] === 'local'
    if (localBoard) parts.shift()
    const store = localBoard ? { projectStore: 'local' as const } : {}
    if (
      url.hostname === 'boards' &&
      (parts.length === 1 || parts.length === 3 || parts.length === 5)
    ) {
      const projectId = segment(parts[0])
      if (!projectId || (!localBoard && !/^[1-9]\d*$/.test(projectId))) return null
      if (parts.length === 1) return { kind: 'board', projectId, ...store }
      const itemId = segment(parts[2])
      if (parts[1] !== 'issues' || !itemId) return null
      if (parts.length === 3) return { kind: 'board', projectId, itemId, ...store }
      const commentId = segment(parts[4])
      return parts[3] === 'comments' && commentId
        ? { kind: 'board', projectId, itemId, commentId, ...store }
        : null
    }
    if (url.hostname === 'platform-tasks' && parts.length === 3) {
      const api = new URL(decodeURIComponent(parts[0]))
      const userId = Number(parts[1])
      const taskId = Number(parts[2])
      return ['http:', 'https:'].includes(api.protocol) &&
        !api.username &&
        !api.password &&
        !api.search &&
        !api.hash &&
        parts.slice(1).every(id => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
        ? { kind: 'platform-task', apiBaseUrl: api.href.replace(/\/+$/, ''), userId, taskId }
        : null
    }
    if (url.hostname === 'tasks' && parts.length === 2) {
      const deviceId = segment(parts[0])
      const taskId = segment(parts[1], 256)
      return deviceId && taskId ? { kind: 'task', deviceId, taskId } : null
    }
    if (url.hostname === 'apps' && parts.length === 1) {
      const appId = segment(parts[0])
      return appId ? { kind: 'app', appId } : null
    }
    if (url.hostname === 'smart-apps' && parts.length === 1) {
      const smartAppSegment = segment(parts[0])
      if (!smartAppSegment || !/^[1-9]\d{0,15}$/.test(smartAppSegment)) return null
      const smartAppId = Number(smartAppSegment)
      return Number.isSafeInteger(smartAppId) ? { kind: 'smart-app', smartAppId } : null
    }
    return null
  } catch {
    return null
  }
}

export function weworkDestinationRoute(
  destination: Exclude<WeworkDestination, { kind: 'platform-task' }>,
  focusRequest?: string
): string {
  if (destination.kind === 'collaboration-exp') return destination.contentRoute
  if (destination.kind === 'assistant-message') {
    return (
      '/stand-in?' +
      new URLSearchParams({
        userId: String(destination.userId),
        deviceId: destination.deviceId,
        profileId: destination.roleId,
        assistantMessageId: destination.clientMessageId,
        assistantMessageScope: destination.scope,
        focusRequest: focusRequest ?? destination.clientMessageId,
      })
    )
  }
  if (destination.kind === 'boards') return '/todo'
  if (destination.kind === 'personal-issue') {
    const params = new URLSearchParams({ personalIssueId: destination.issueId })
    if (focusRequest) params.set('focusRequest', focusRequest)
    return `/todo?${params}`
  }
  if (destination.kind === 'interaction') {
    return `/pending-interactions?${new URLSearchParams({ interaction: JSON.stringify([destination.deviceId, destination.taskId, destination.requestKey]) })}`
  }
  if (destination.kind === 'task') {
    return `/runtime-tasks?${new URLSearchParams({ deviceId: destination.deviceId, taskId: destination.taskId })}`
  }
  if (destination.kind === 'smart-app') {
    return `/sites?${new URLSearchParams({
      app_type: 'smart_app',
      smartAppId: String(destination.smartAppId),
    })}`
  }
  if (destination.kind === 'app') {
    return `/app/${encodeURIComponent(destination.appId)}`
  }
  const params = new URLSearchParams({
    projectStore: destination.projectStore ?? 'backend',
    projectId: destination.projectId,
  })
  if (destination.itemId) params.set('itemId', destination.itemId)
  if (destination.commentId) {
    params.set('commentId', destination.commentId)
  }
  if (destination.itemId && focusRequest) params.set('focusRequest', focusRequest)
  return `/todo?${params}`
}
