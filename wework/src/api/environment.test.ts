import { describe, expect, test, vi } from 'vitest'
import { BackgroundQueueTimeoutError } from './dsh/backgroundRequests'
import { environmentErrorMessage } from '@/lib/environment-read-error'
import i18n from '@/i18n'
import { loadProjectEnvironment, parseGitRemote, type DeviceCommandApi } from './environment'

test.each([
  'github.com:owner/repo.git',
  'git@github.com:owner/repo.git',
  'custom@github.com:owner/repo.git',
  'https://github.com/owner/repo.git',
])('parses Git hosting remote %s', url => {
  expect(parseGitRemote(url)).toEqual({ host: 'github.com', repoPath: 'owner/repo' })
})

test.each(['/tmp/local/repo', 'C:/local/repo', 'file:///tmp/local/repo'])(
  'rejects local repository path %s',
  url => expect(parseGitRemote(url)).toBeNull()
)

describe('workspace diff summary', () => {
  const target = { deviceId: 'device-1', path: '/workspace/project', taskId: 'task-42' }

  test('saturation never probes Git again or reports zero changes, and a refresh recovers', async () => {
    const error = new BackgroundQueueTimeoutError(
      new DOMException('signal timed out', 'TimeoutError')
    )
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>().mockRejectedValue(error)
    const api = { executeCommand }
    const info = await loadProjectEnvironment(api, null, target)
    expect(info).toMatchObject({
      workspacePath: target.path,
      error: { operation: 'git', reason: 'queue_timeout' },
      additions: '',
      deletions: '',
    })
    expect(executeCommand).toHaveBeenCalledTimes(3)
    for (const [lang, expected] of [
      ['zh-CN', '排队超时'],
      ['en', 'before it could start'],
    ]) {
      const message = environmentErrorMessage(info.error!, [], i18n.getFixedT(lang, 'common'))
      expect(message).toContain('Git')
      expect(message).toContain(expected)
      expect(message).not.toContain('signal timed out')
    }

    executeCommand.mockImplementation(async (_, request) => ({
      success: true,
      stdout: request.command_key === 'git_branch' ? 'main' : '',
      stderr: '',
    }))
    const recovered = await loadProjectEnvironment(api, null, target, { force: true })
    expect(recovered.error).toBeUndefined()
    expect(recovered).toMatchObject({ branchName: 'main', additions: '+0', deletions: '-0' })
  })

  test('a failed diff read preserves the branch even when the branch arrives last', async () => {
    const failed = Promise.withResolvers<void>()
    const executeCommand: DeviceCommandApi['executeCommand'] = async (_, request) => {
      if (request.command_key === 'git_branch_diff_shortstat') {
        failed.resolve()
        throw new DOMException('untranslated message', 'TimeoutError')
      }
      if (request.command_key === 'git_branch') await failed.promise
      return {
        success: true,
        stdout: request.command_key === 'git_branch' ? 'main' : '',
        stderr: '',
      }
    }
    const pending = loadProjectEnvironment({ executeCommand }, null, target)
    await expect(pending).resolves.toMatchObject({
      error: { operation: 'changes', reason: 'timeout' },
      branchName: 'main',
      additions: '',
      deletions: '',
    })
  })

  test('shares a pending refresh and publishes change counts before optional remote links', async () => {
    const remote = Promise.withResolvers<string>()
    const ready = Promise.withResolvers<void>()
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>(async (_, request) => ({
      success: true,
      stdout:
        request.command_key === 'git_remote_url'
          ? await remote.promise
          : request.command_key === 'git_branch'
            ? 'feature'
            : '2 insertions(+)',
      stderr: '',
    }))
    const api = { executeCommand }
    const pending = loadProjectEnvironment(api, null, target, {
      onPartialInfo: info => {
        if (info.branchName === 'feature' && info.additions === '+2') ready.resolve()
      },
    })
    await ready.promise
    const retry = loadProjectEnvironment(api, null, target, { force: true, shareInflight: true })
    remote.resolve('git@github.com:owner/repo.git')
    const info = await pending
    expect(info.createPullRequestUrl).toBe('https://github.com/owner/repo/compare/feature?expand=1')
    await expect(retry).resolves.toEqual(info)
    expect(executeCommand).toHaveBeenCalledTimes(3)
  })

  test.each([
    { shortStat: '1 file changed, 4 insertions(+), 2 deletions(-)', counts: ['+4', '-2'] },
    { shortStat: '', counts: ['+0', '-0'] },
    { shortStat: null, counts: ['+2', '-0'] },
  ])('uses Git status only when the branch diff is unavailable ($shortStat)', async fixture => {
    const executeCommand = vi.fn<DeviceCommandApi['executeCommand']>(async (_, request) => {
      const outputs: Record<string, string | null> = {
        git_branch: 'feature/example',
        git_branch_diff_shortstat: fixture.shortStat,
        git_remote_url: '',
        git_status_porcelain: '?? new.txt\n?? another.txt',
      }
      const output = outputs[request.command_key]
      if (output === undefined) throw new Error(`Unexpected command: ${request.command_key}`)
      return { success: output !== null, stdout: output ?? '', stderr: '' }
    })

    const info = await loadProjectEnvironment({ executeCommand }, null, target)

    expect([info.additions, info.deletions]).toEqual(fixture.counts)
    expect(executeCommand.mock.calls.every(([, request]) => request.task_id === 'task-42')).toBe(
      true
    )
    expect(
      executeCommand.mock.calls.filter(
        ([, request]) => request.command_key === 'git_status_porcelain'
      )
    ).toHaveLength(fixture.shortStat === null ? 1 : 0)
  })
})
