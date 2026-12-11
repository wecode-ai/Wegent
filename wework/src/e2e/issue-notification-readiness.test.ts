// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest'
import { readProjectChatMessages } from '../../e2e/desktop/modules/project-chat-snapshot.mjs'
import { createDesktopScenario } from '../../e2e/desktop/scenarios/issue-notification-read.scenario.mjs'
import { createBarrier } from '../test/async-barrier'

const active = '[data-workspace-tab-content][aria-hidden="false"]'
const close = `${active} [data-testid="cloud-todo-detail-close"]`
const detail = `${active} [data-testid="collaboration-issue-detail"]`
const badge = '[data-testid="wework-notifications-unread"]'

vi.mock('../../e2e/desktop/modules/project-chat-snapshot.mjs', () => ({
  readProjectChatMessages: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

async function fixture(closeError?: Error) {
  const notices: { id: string; item_id: string; read_at: string | null }[] = []
  const items = new Map<
    string,
    {
      id: string
      is_unread: boolean
      activity_read_sequence: number
      version: number
      assignee_user_id: number | null
    }
  >()
  let issueCount = 0
  let commentCount = 0
  let currentIssue = ''
  let replyDraft = ''
  let projectAccessRevoked = false
  let progressIssueId = ''
  let progressExpanded = false
  const progressMessages: { messageId: string; sequenceNumber: number }[] = []
  const commentSequences: number[] = []
  const unfoldedComments = new Set<string>()
  const closed: string[] = []
  const entered = [createBarrier(), createBarrier()]
  const ready = [createBarrier(), createBarrier()]
  const unread = () => notices.filter(item => !item.read_at).length
  const executeDatabase = async (_statement: string, parameters: string[]) => {
    const [messageId, , , issueId] = parameters
    progressIssueId = issueId
    const entry = items.get(issueId)!
    entry.is_unread = true
    progressMessages.push({ messageId, sequenceNumber: commentCount + progressMessages.length + 1 })
  }
  vi.mocked(readProjectChatMessages).mockImplementation(async (_, issueId) => {
    expect(issueId).toBe(progressIssueId)
    return progressMessages
  })

  const readIssue = (id: string) => {
    currentIssue = id
    notices.filter(item => item.item_id === id).forEach(item => (item.read_at = 'read'))
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, options?: RequestInit) => {
      const path = new URL(input).pathname
      const method = options?.method ?? 'GET'
      if (method === 'DELETE' && path.endsWith('/members/1')) {
        projectAccessRevoked = true
        return new Response(null, { status: 204 })
      }
      let value: unknown
      if (path === '/api/v1/wework-notifications') {
        if (method === 'POST') {
          const body = JSON.parse(String(options?.body))
          const notice = { id: `notice-${notices.length}`, item_id: body.item_id, read_at: null }
          notices.push(notice)
          value = { ...body, ...notice }
        } else value = { items: notices, unread_count: unread() }
      } else if (path === '/api/users/me') {
        value = { id: 1, user_name: 'owner' }
      } else if (path === '/api/admin/users') {
        value = { id: 2, user_name: 'member' }
      } else if (path === '/api/auth/login') {
        value = { access_token: 'member-token' }
      } else if (path.endsWith('/members') && method === 'POST') {
        projectAccessRevoked = false
        value = { user_id: 1, role: 'Developer' }
      } else if (path.endsWith('/activity-comments')) {
        const issueId = path.split('/').at(-2)!
        const seq = ++commentCount
        commentSequences.push(seq)
        const entry = items.get(issueId)
        if (entry) entry.is_unread = true
        value = { id: `comment-${seq}`, sequence_number: seq }
      } else if (path.endsWith('/loop-items')) {
        const id = `issue-${++issueCount}`
        const record = {
          id,
          is_unread: false,
          activity_read_sequence: 0,
          version: 1,
          assignee_user_id: 1,
        }
        items.set(id, record)
        value = record
      } else if (path.startsWith('/api/v1/loop-items/')) {
        const id = path.split('/').at(-1)!
        if (method === 'PATCH') {
          const entry = items.get(id)!
          const body = JSON.parse(String(options?.body))
          expect(body.version).toBe(entry.version)
          entry.assignee_user_id = body.assignee_user_id
          entry.version++
        }
        if (projectAccessRevoked) {
          return Response.json({ detail: 'Issue not found' }, { status: 404 })
        }
        value = items.get(id) ?? { id, is_unread: false, activity_read_sequence: 0 }
      } else value = { id: path.endsWith('/projects') ? 'project' : 'workspace' }
      return Response.json(value)
    })
  )
  const command = vi.fn(
    async (
      action: string,
      selector: string,
      options?: { text?: string; visible?: boolean; value?: string }
    ) => {
      if (action === 'getStartupSplashSnapshot') return JSON.stringify({ state: 'closed' })
      if (action === 'getText') return replyDraft
      if (
        action === 'getAttribute' &&
        options?.value === 'data-activity-collapsed-first-sequence'
      ) {
        expect(selector).toContain('issue-collapsed-activity')
        return String(commentSequences[2])
      }
      if (action === 'fill' && selector.includes('cloud-task-activity-composer')) {
        replyDraft = options?.value ?? ''
        return undefined
      }
      if (action === 'getElementCount') {
        if (selector.includes('data-activity-sequence=')) return progressExpanded ? 1 : 0
        const messageMatch = selector.match(/cloud-task-activity-message-([^"]+)/)
        if (messageMatch) return unfoldedComments.has(messageMatch[1]) ? 1 : 0
        if (selector.includes('issue-discussion-mark-read')) {
          const issueMatch = selector.match(/cloud-task-activity-([^"]+)/)
          const entry = issueMatch ? items.get(issueMatch[1]) : undefined
          return entry?.is_unread ? 1 : 0
        }
        return 0
      }
      if (action === 'activateSystemNotification' || action === 'openWeworkScheme') {
        const url = options!.value!
        const parts = url.split('/')
        const commentsIndex = parts.indexOf('comments')
        if (commentsIndex > 0) {
          const issueId = parts[commentsIndex - 1]
          const commentId = parts[commentsIndex + 1]
          unfoldedComments.add(commentId)
          readIssue(issueId)
        } else {
          readIssue(parts.at(-1)!)
        }
      } else if (action === 'clickWhenEnabled' && selector.includes('issue-discussion-mark-read')) {
        const issueMatch = selector.match(/cloud-task-activity-([^"]+)/)
        const entry = issueMatch ? items.get(issueMatch[1]) : undefined
        // The same discussion must stay unread until project access is restored.
        if (entry && !projectAccessRevoked) {
          entry.is_unread = false
          entry.activity_read_sequence = commentCount
        }
      } else if (
        action === 'clickWhenEnabled' &&
        selector.includes('issue-agent-progress-trigger')
      ) {
        progressExpanded = true
      } else if (action === 'scrollIntoViewAsUser' && progressExpanded) {
        const entry = items.get(progressIssueId)!
        entry.is_unread = false
        entry.activity_read_sequence = progressMessages.at(-1)!.sequenceNumber
      } else if (selector === close) {
        // The badge has updated while the refreshed drawer control is still absent.
        if (action === 'click') throw new Error('The close control is not mounted yet')
        expect(action).toBe('clickWhenEnabled')
        if (closeError) throw closeError
        const index = closed.length
        entered[index].release()
        await ready[index].promise
        closed.push(currentIssue)
      } else if (action === 'waitFor' && selector === detail && options?.visible === false) {
        expect(closed).toContain(currentIssue)
      } else if (
        action === 'click' &&
        selector.endsWith(`[data-testid="cloud-todo-card-${notices[2].item_id}"]`)
      ) {
        readIssue(notices[2].item_id)
      } else if (action === 'waitFor' && selector === badge) {
        expect(unread()).toBe(options?.visible === false ? 0 : Number(options?.text))
      }
      return undefined
    }
  )
  const control = {
    command,
    readyCount: 0,
    awaitReadyAfter: async () => undefined,
  }
  const scenario = createDesktopScenario({ uiTimeoutMs: 1000 })
  await scenario.prepareCloud({
    backendUrl: 'http://fixture.test',
    authToken: 'fixture-token',
    executeDatabase,
  })
  return { command, control, scenario, notices, closed, entered, ready }
}

test('both notification entry points wait for the refreshed drawer before closing it', async () => {
  const state = await fixture()
  const verification = state.scenario.verify(state.control)
  try {
    for (let index = 0; index < 2; index += 1) {
      await Promise.race([state.entered[index].promise, verification])
      expect(state.closed).toHaveLength(index)
      expect(state.notices[2].read_at).toBeNull()
      expect(
        state.command.mock.calls.filter(
          ([action, selector]) => action === 'waitFor' && selector === detail
        )
      ).toHaveLength(index)
      state.ready[index].release()
    }
    await verification
    expect(state.closed).toEqual([state.notices[0].item_id, state.notices[1].item_id])
    expect(state.notices).toHaveLength(5)
    expect(state.notices.every(item => item.read_at === 'read')).toBe(true)
  } finally {
    state.ready.forEach(barrier => barrier.release())
  }
})

test('an unavailable owned close control fails without retrying or advancing to the next Issue', async () => {
  const error = new Error('Owned drawer close control stayed unavailable')
  const state = await fixture(error)
  await expect(state.scenario.verify(state.control)).rejects.toBe(error)
  expect(state.closed).toEqual([])
  expect(state.notices[1].read_at).toBeNull()
  expect(state.command.mock.calls.filter(([, selector]) => selector === close)).toHaveLength(1)
  expect(
    state.command.mock.calls.some(
      ([action, selector]) => action === 'waitFor' && selector === detail
    )
  ).toBe(false)
})
