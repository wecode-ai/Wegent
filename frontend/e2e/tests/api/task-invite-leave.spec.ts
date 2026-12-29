import { execFile } from 'node:child_process'
import { expect } from '@playwright/test'
import { checked, test } from '../../fixtures/recent-team-history'
import { type ApiClient } from '../../utils/api-client'

async function leaveDuringRemoval(api: ApiClient, taskId: number, memberId: number) {
  const result = await new Promise<Awaited<ReturnType<ApiClient['post']>>>((resolve, reject) => {
    let request: ReturnType<ApiClient['post']> | undefined
    const fixture = execFile(
      'uv',
      [
        'run',
        '--project',
        '../backend',
        'python',
        'e2e/utils/remove_membership_during_leave.py',
        String(taskId),
        String(memberId),
      ],
      { timeout: 15000 },
      error => {
        if (error) reject(error)
        else if (!request)
          reject(new Error('Concurrent removal did not acquire the membership lock'))
        else resolve(request)
      }
    )
    fixture.stdout!.once('data', () => {
      request = api.post(`/api/tasks/${taskId}/leave`)
      request.catch(reject)
    })
  })
  expect(result.status).toBe(404)
}

test('group invitations grant access and leaving revokes membership', async ({
  history,
  createHistoryAccount,
}) => {
  const owner = history.api
  const { api: member } = await createHistoryAccount()
  const { id: memberId } = checked(await member.get<{ id: number }>('/api/users/me'))
  const team = await history.teamWithModes('invite', ['code'], 'solo')
  const { task_id: id } = checked(await owner.post<{ task_id: number }>('/api/tasks'))
  const path = `/api/tasks/${id}`
  const invite = path + '/invite-link'
  const leave = path + '/leave'
  const count = async () => checked(await owner.get<{ member_count: number }>(path)).member_count
  const created = await owner.post(path, {
    prompt: 'Task invitation lifecycle',
    team_id: team.id,
    type: 'offline',
    task_type: 'code',
    source: 'web',
  })
  expect(created.status).toBe(201)
  try {
    expect((await owner.post(invite)).status).toBe(400)
    expect((await owner.post(path + '/convert-to-group-chat')).status).toBe(200)
    expect((await member.post(invite)).status).toBe(403)
    expect((await member.post(leave)).status).toBe(403)
    expect((await owner.post(leave)).status).toBe(403)
    for (const hours of ['-1', '721', 'invalid']) {
      expect((await owner.post(`${invite}?expires_hours=${hours}`)).status).toBe(422)
    }
    const link = checked(
      await owner.post<{ invite_token: string; invite_url: string; expires_hours: number }>(
        invite + '?expires_hours=720'
      )
    )
    expect(link.expires_hours).toBe(720)
    expect(new URL(link.invite_url, 'http://localhost').searchParams.get('invite')).toBe(
      link.invite_token
    )
    const join = async () => {
      const joined = checked(
        await member.post(`/api/tasks/invite/join?token=${encodeURIComponent(link.invite_token)}`)
      )
      expect(joined).toMatchObject({ task_id: id, already_member: false })
      expect((await member.get(path)).status).toBe(200)
      expect(await count()).toBe(1)
    }
    await join()
    expect(checked(await member.post(invite))).toMatchObject({ expires_hours: 0 })
    expect(checked(await member.post(leave))).toEqual({
      message: 'Successfully left the group chat',
      user_id: memberId,
    })
    expect((await member.get(path)).status).toBe(404)
    expect(await count()).toBe(0)
    await join()
    await leaveDuringRemoval(member, id, memberId)
    expect(await count()).toBe(0)
  } finally {
    checked(await owner.delete(path))
  }
})
