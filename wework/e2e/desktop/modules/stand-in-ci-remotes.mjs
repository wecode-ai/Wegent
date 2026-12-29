import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readPersistedRuntimeWorkTask } from './runtime-task-evidence.mjs'

// Use real repository config, including a repeated section that resets the URL list.
export async function configureCiRemotes(workspace) {
  await appendFile(
    join(workspace, '.git', 'config'),
    `
[remote "upstream"]
    url = https://github.com/Example/Source.git
    url = https://github.com/example/second.git
    pushurl = https://github.com/example/push.git
[remote "publish"]
    pushurl = https://github.com/example/publish-only.git
[remote "removed"]
    url = https://github.com/example/cleared.git
    url =
[remote "mirror"]
    url = https://git.example/team/old.git
[remote "mirror"]
    url =
    url = git@git.example:team/current.git
    url = https://git.example/team/later.git
`
  )
}

function repositoryKey(instance, name) {
  return createHash('sha256').update(`${instance}\0${name}`).digest('hex')
}

export function assertCiSnapshot(executorHome, taskId, threadId) {
  // These grants are private to the Executor and deliberately omitted from IPC.
  const task = readPersistedRuntimeWorkTask(executorHome, taskId)
  if (threadId) assert.equal(task.thread_id, threadId, 'Read the retried native session')
  assert.deepEqual(
    task.runtime_handle.delegatedCiRepositories,
    {
      [repositoryKey('https://github.com', 'example/source')]: true,
      [repositoryKey('https://git.example', 'team/current')]: true,
    },
    `${taskId} must retain only the original first fetch URL of each active remote`
  )
}
