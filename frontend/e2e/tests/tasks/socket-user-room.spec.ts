// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect, type Page } from '@playwright/test'
import { createAuthenticatedSocketClient } from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'
import { checked, expectSelected, test } from '../../fixtures/recent-team-history'

// The default chromium project runs this spec in e2e-tests.yml's existing shards.
// Only the model is mocked; authentication, Redis, persistence and sockets are real.
const MODEL_URL = process.env.MOCK_MODEL_SERVER_URL || 'http://localhost:9999'

test('group chat stores a plain message and starts an assistant only on mention', async ({
  history,
  page,
}) => {
  const team = await history.teamWithModes('group-mention', ['chat'])
  const client = createAuthenticatedSocketClient({
    socketBaseUrl: () => process.env.E2E_API_URL || 'http://localhost:8000',
    getToken: () => history.token,
    namespace: '/chat',
  })
  try {
    await client.ensureConnected()
    const socket = client.getRawSocket()!
    const first = (await socket.timeout(10_000).emitWithAck('chat:send', {
      team_id: team.id,
      task_type: 'chat',
      is_group_chat: true,
      message: 'A group message without a mention',
    })) as { task_id: number; subtask_id: number; assistant_scheduled: boolean; error?: string }
    expect(first.error).toBeUndefined()
    expect(first.assistant_scheduled).toBe(false)
    expect(first.subtask_id).toEqual(expect.any(Number))
    const subtasks = async () =>
      checked(
        await history.api.get<{ subtasks: Array<{ id: number; role: string }> }>(
          `/api/tasks/${first.task_id}`
        )
      ).subtasks
    expect(await subtasks()).toEqual([
      expect.objectContaining({ id: first.subtask_id, role: 'USER' }),
    ])
    expect(
      checked(
        await history.api.get<{ task_status: string }>(`/api/tasks/${first.task_id}/runtime-check`)
      ).task_status
    ).toBe('COMPLETED')

    const second = (await socket.timeout(10_000).emitWithAck('chat:send', {
      task_id: first.task_id,
      team_id: team.id,
      message: `@${team.name} Reply to the group`,
    })) as { subtask_id: number; assistant_scheduled: boolean; error?: string }
    expect(second.error).toBeUndefined()
    expect(second.assistant_scheduled).toBe(true)
    expect(second.subtask_id).toEqual(expect.any(Number))
    expect((await subtasks()).map(row => row.role)).toEqual(['USER', 'USER', 'ASSISTANT'])
    await expect
      .poll(
        async () =>
          checked(
            await history.api.get<{ task_status: string }>(
              `/api/tasks/${first.task_id}/runtime-check`
            )
          ).task_status,
        { timeout: 45_000 }
      )
      .toBe('COMPLETED')

    await test.step('Send consecutive plain group messages through the composer', async () => {
      await page.goto(`/chat?taskId=${first.task_id}`, { waitUntil: 'domcontentloaded' })
      await expectSelected(page, team)
      const input = page.getByTestId('message-input')
      const send = page.getByTestId('send-button')
      const messages = ['First browser message', 'Second browser message']
      for (const [index, message] of messages.entries()) {
        await input.fill(message)
        await expect(send).toBeEnabled({ timeout: 8_000 })
        await send.click()
        await expect
          .poll(async () => (await subtasks()).map(row => row.role), {
            message: `Ordinary group message ${index + 1} reaches the server without an AI turn`,
            timeout: 8_000,
          })
          .toEqual(['USER', 'USER', 'ASSISTANT', ...Array<string>(index + 1).fill('USER')])
      }
    })
  } finally {
    client.dispose()
  }
})

test('invited group members can send and recover messages until their membership is removed', async ({
  history,
  createHistoryAccount,
}) => {
  const member = await createHistoryAccount()
  const { id: memberId } = checked(await member.api.get<{ id: number }>('/api/users/me'))
  // The group invitation grants task access. Pipeline execution has its own Team grant.
  const team = await history.teamWithModes('group-member', ['chat'], 'solo')
  const task = await history.seed(team)
  const taskPath = `/api/tasks/${task.id}`
  const taskPayload = { task_id: task.id, team_id: team.id }
  const makeClient = (token: string) =>
    createAuthenticatedSocketClient({
      socketBaseUrl: () => process.env.E2E_API_URL || 'http://localhost:8000',
      getToken: () => token,
      namespace: '/chat',
    })
  const ownerClient = makeClient(history.token)
  const memberClient = makeClient(member.token)
  const reconnectingClient = makeClient(member.token)
  type Sent = { subtask_id: number; message_id: number; error?: string }
  type Stored = { id: number; message_id: number; role: string; sender_user_id?: number }
  const stored = async () =>
    checked(await history.api.get<{ subtasks: Stored[] }>(taskPath)).subtasks

  try {
    checked(await history.api.post(`${taskPath}/convert-to-group-chat`))
    await Promise.all([ownerClient.ensureConnected(), memberClient.ensureConnected()])
    const ownerSocket = ownerClient.getRawSocket()!
    const memberSocket = memberClient.getRawSocket()!
    const initial = await stored()
    const cursor = Math.max(...initial.map(row => row.message_id))
    const send = async (socket: typeof ownerSocket, message: string, model?: string) =>
      (await socket.timeout(8_000).emitWithAck('chat:send', {
        ...taskPayload,
        message,
        ...(model && {
          force_override_bot_model: model,
          force_override_bot_model_type: 'user',
        }),
      })) as Sent
    const join = async (socket: typeof ownerSocket) =>
      socket.timeout(8_000).emitWithAck('task:join', { task_id: task.id, after_message_id: cursor })

    await test.step('Deny a nonmember, then accept the real group invitation', async () => {
      expect(await send(memberSocket, 'Message before joining')).toMatchObject({
        error: expect.any(String),
      })
      const { invite_token: token } = checked(
        await history.api.post<{ invite_token: string }>(`${taskPath}/invite-link`)
      )
      const joined = checked(
        await member.api.post<{ task_id: number }>(
          `/api/tasks/invite/join?token=${encodeURIComponent(token)}`
        )
      )
      expect(joined.task_id).toBe(task.id)
      expect(await join(ownerSocket)).toMatchObject({ subtasks: [] })
    })

    const sent = await test.step('Deliver and persist the real member as the author', async () => {
      const message = `${member.prefix} plain group message`
      const received: unknown[] = []
      ownerSocket.on('chat:message', (event: { task_id: number }) => {
        if (event.task_id === task.id) received.push(event)
      })
      const ack = await send(memberSocket, message)
      expect(ack.error).toBeUndefined()
      expect(ack.message_id).toBeGreaterThan(cursor)
      await expect
        .poll(() => received, { timeout: 8_000, message: 'Owner receives the member message' })
        .toContainEqual(
          expect.objectContaining({
            subtask_id: ack.subtask_id,
            content: message,
            sender: expect.objectContaining({ user_id: memberId }),
          })
        )
      await expect
        .poll(stored, { timeout: 8_000, message: 'Persisted message keeps the member as author' })
        .toEqual([
          ...initial,
          expect.objectContaining({ id: ack.subtask_id, role: 'USER', sender_user_id: memberId }),
        ])
      return ack
    })

    await test.step('Recover the persisted message on a new connection', async () => {
      memberClient.dispose()
      await reconnectingClient.ensureConnected()
      const socket = reconnectingClient.getRawSocket()!
      expect(await join(socket)).toMatchObject({
        subtasks: [
          { id: sent.subtask_id, message_id: sent.message_id, sender: { user_id: memberId } },
        ],
      })
      expect(
        await socket.timeout(8_000).emitWithAck('history:sync', {
          task_id: task.id,
          after_message_id: cursor,
        })
      ).toMatchObject({
        messages: [{ subtask_id: sent.subtask_id, message_id: sent.message_id }],
      })

      const concurrent = await Promise.all([
        send(ownerSocket, 'Concurrent owner message'),
        send(socket, 'Concurrent member message'),
      ])
      for (const ack of concurrent) {
        expect(ack.error).toBeUndefined()
      }
      expect(concurrent.map(ack => ack.message_id).sort((a, b) => a - b)).toEqual([
        sent.message_id + 1,
        sent.message_id + 2,
      ])
    })

    await test.step('Keep the mention flow and deny new sends after removal', async () => {
      const socket = reconnectingClient.getRawSocket()!
      // The owner's private model is outside the invited member's model scope.
      const mention = await send(
        socket,
        `@${team.name} Reply to the invited member`,
        member.modelName
      )
      expect(mention.error).toBeUndefined()
      await expect
        .poll(
          async () =>
            checked(await history.api.get<{ task_status: string }>(`${taskPath}/runtime-check`))
              .task_status,
          { timeout: 30_000, message: 'The member mention completes an assistant turn' }
        )
        .toBe('COMPLETED')
      const beforeRemoval = await stored()
      expect(beforeRemoval.slice(-2).map(row => row.role)).toEqual(['USER', 'ASSISTANT'])

      checked(await history.api.delete(`${taskPath}/members/${memberId}`))
      expect(await send(socket, 'Message after removal')).toMatchObject({
        error: expect.any(String),
      })
      expect(await join(socket)).toMatchObject({ error: 'Access denied' })
      expect(
        await socket.timeout(8_000).emitWithAck('history:sync', {
          task_id: task.id,
          after_message_id: cursor,
        })
      ).toMatchObject({ error: 'Access denied' })
      expect(await stored()).toEqual(beforeRemoval)
    })
  } finally {
    reconnectingClient.dispose()
    memberClient.dispose()
    ownerClient.dispose()
    checked(await history.api.delete(taskPath))
  }
})

type ChatEvent = [string, { task_id?: number; status?: string; title?: string }]

function observeChatSocket(page: Page) {
  const sessions: string[] = []
  const received: ChatEvent[] = []
  const sent: ChatEvent[] = []
  page.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.includes('/socket.io')) return
    socket.on('framereceived', ({ payload }) => {
      const frame = payload.toString()
      if (frame.startsWith('40/chat,')) {
        sessions.push((JSON.parse(frame.slice('40/chat,'.length)) as { sid: string }).sid)
      }
      if (/^42\/chat,\d*\[/.test(frame)) {
        received.push(JSON.parse(frame.slice(frame.indexOf('['))) as ChatEvent)
      }
    })
    socket.on('framesent', ({ payload }) => {
      const frame = payload.toString()
      if (/^42\/chat,\d*\[/.test(frame)) {
        sent.push(JSON.parse(frame.slice(frame.indexOf('['))) as ChatEvent)
      }
    })
  })
  return { sessions, received, sent }
}

for (const reloadObserver of [false, true]) {
  test(`user-room completion reaches another tab ${reloadObserver ? 'after reload' : 'on first connection'}`, async ({
    page,
    context,
    history,
    request,
  }) => {
    test.setTimeout(60_000)
    const team = await history.team('socket-room')
    const prompt = `${history.prefix}-user-room-${reloadObserver ? 'reload' : 'initial'}`
    const marker = `${prompt}-completed`
    const observer = await context.newPage()
    const observerTraffic = observeChatSocket(observer)
    const activeTraffic = observeChatSocket(page)

    const configured = await request.post(`${MODEL_URL}/stream-rules`, {
      data: { matchText: prompt, responseContent: marker, chunkDelayMs: 20 },
    })
    expect(configured.status()).toBe(200)
    try {
      await test.step('Authenticate the observer without joining a task room', async () => {
        await observer.addInitScript(() => {
          localStorage.setItem('user_onboarding_completed', 'true')
        })
        await observer.goto(`/chat?teamId=${team.id}`, { waitUntil: 'domcontentloaded' })
        await expectSelected(observer, team)
        await expect.poll(() => observerTraffic.sessions.length, { timeout: 15_000 }).toBe(1)
        if (reloadObserver) {
          await observer.reload({ waitUntil: 'domcontentloaded' })
          await expectSelected(observer, team)
          await expect.poll(() => observerTraffic.sessions.length, { timeout: 15_000 }).toBe(2)
          expect(observerTraffic.sessions[1]).not.toBe(observerTraffic.sessions[0])
        }
      })

      await test.step('Send a real task from the active tab', async () => {
        await page.goto(`/chat?teamId=${team.id}`, { waitUntil: 'domcontentloaded' })
        await expectSelected(page, team)
        await expect.poll(() => activeTraffic.sessions.length, { timeout: 15_000 }).toBe(1)
        await page.getByTestId('message-input').fill(prompt)
        await expect(page.getByTestId('send-button')).toBeEnabled()
        await page.getByTestId('send-button').click()
        await expect(page).toHaveURL(/[?&]taskId=\d+/)
        await expect(page.getByTestId('messages-container')).toContainText(marker, {
          timeout: 30_000,
        })
      })

      const taskId = Number(new URL(page.url()).searchParams.get('taskId'))
      await test.step('Receive completion in both the task room and user room', async () => {
        await expect
          .poll(
            () =>
              activeTraffic.received.some(
                ([event, data]) => event === 'chat:done' && data.task_id === taskId
              ),
            { timeout: 30_000 }
          )
          .toBe(true)
        await expect
          .poll(
            () =>
              observerTraffic.received.some(
                ([event, data]) =>
                  event === 'task:status' && data.task_id === taskId && data.status === 'COMPLETED'
              ),
            { timeout: 15_000 }
          )
          .toBe(true)

        const created = observerTraffic.received.find(
          ([event, data]) => event === 'task:created' && data.task_id === taskId
        )
        expect(
          created,
          'The observer must receive task creation through its user room'
        ).toBeDefined()
        expect(created![1].title).toBeTruthy()
        const observerTask = observer.getByTestId('task-sidebar').getByText(created![1].title!, {
          exact: true,
        })
        await expect(observerTask).toBeVisible()
        await expect(observerTask.locator('..').locator('.animate-spin')).toHaveCount(0)

        await expect
          .poll(
            async () =>
              checked(
                await history.api.get<{ task_status: string }>(`/api/tasks/${taskId}/runtime-check`)
              ).task_status,
            { timeout: 15_000 }
          )
          .toBe('COMPLETED')
        expect(new URL(observer.url()).searchParams.has('taskId')).toBe(false)
        expect(
          observerTraffic.sent.filter(([event]) => event === 'task:join' || event === 'chat:send')
        ).toEqual([])
        expect(
          observerTraffic.received.filter(
            ([event, data]) => event === 'chat:done' && data.task_id === taskId
          )
        ).toEqual([])
      })
    } finally {
      await test.info().attach('user-room-socket-events', {
        body: JSON.stringify({ active: activeTraffic, observer: observerTraffic }, null, 2),
        contentType: 'application/json',
      })
      await observer.close()
      const removed = await request.delete(
        `${MODEL_URL}/stream-rules?matchText=${encodeURIComponent(prompt)}`
      )
      expect(removed.status()).toBe(200)
    }
  })
}

test('a direct group invitation reaches the added user before they join the task room', async ({
  history,
  createHistoryAccount,
}) => {
  const member = await createHistoryAccount()
  const { id } = checked(await member.api.get<{ id: number }>('/api/users/me'))
  const team = await history.teamWithModes('invite-event', ['chat'], 'solo')
  const task = await history.seed(team)
  const path = '/api/tasks/' + task.id
  const client = createAuthenticatedSocketClient({
    socketBaseUrl: () => process.env.E2E_API_URL || 'http://localhost:8000',
    getToken: () => member.token,
    namespace: '/chat',
  })
  try {
    checked(await history.api.post(path + '/convert-to-group-chat'))
    await client.ensureConnected()
    const events: unknown[] = []
    client.getRawSocket()!.on('task:invited', (event: { task_id: number }) => {
      if (event.task_id === task.id) events.push(event)
    })
    checked(await history.api.post(path + '/members', { user_id: id }))
    await expect
      .poll(() => events, {
        timeout: 8_000,
        message: 'The invited user receives the committed group membership in their personal room',
      })
      .toContainEqual(
        expect.objectContaining({
          task_id: task.id,
          team_id: team.id,
          invited_by: expect.objectContaining({ user_name: history.prefix }),
          is_group_chat: true,
        })
      )
  } finally {
    client.dispose()
    checked(await history.api.delete(path))
  }
})
