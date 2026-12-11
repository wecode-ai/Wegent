// @vitest-environment node

import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { readStoryTaskEvidence } from '../../e2e/desktop/modules/stand-in-private-story-evidence.mjs'

test('private fixture evidence retains exact completion scope without exposing execution profiles', async () => {
  const home = await mkdtemp(join(tmpdir(), 'stand-in-story-evidence-'))
  const source = { providerId: 'third-party', profile: 'account', kind: 'inbox', id: 'selected' }
  try {
    await mkdir(join(home, 'data'))
    const database = new DatabaseSync(join(home, 'data', 'tasks.sqlite'))
    try {
      database.exec(`CREATE TABLE runtime_work_import (
        version INTEGER PRIMARY KEY,
        collection_metadata BLOB NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      INSERT INTO runtime_work_import (version, collection_metadata) VALUES (1, X'7B7D');
      CREATE TABLE runtime_work_tasks (
        task_id TEXT PRIMARY KEY,
        metadata BLOB NOT NULL,
        has_messages INTEGER NOT NULL DEFAULT 0
      ) STRICT, WITHOUT ROWID`)
      const insert = database.prepare(
        'INSERT INTO runtime_work_tasks (task_id, metadata) VALUES (?, ?)'
      )
      for (const task of [
        {
          local_task_id: 'child',
          thread_id: 'thread',
          workspace_path: 'PRIVATE_CANARY',
          runtime_handle: {
            lastTurnId: 'turn',
            standInResultReceipt: 'exact-receipt',
            standInResult: {
              status: 'done',
              turnId: 'turn',
              private: 'PRIVATE_CANARY',
              generation: {
                reportTo: { userId: 9, taskId: 'parent', private: 'PRIVATE_CANARY' },
                delegation: { sourceTaskId: 'parent', private: 'PRIVATE_CANARY' },
              },
            },
            executionRequest: {
              model_config: { secret: 'PRIVATE_CANARY' },
              standInDelegation: {
                private: 'PRIVATE_CANARY',
                readSources: [{ ...source, token: 'PRIVATE_CANARY' }],
              },
            },
          },
        },
        { local_task_id: 'other', runtime_handle: { standInResultReceipt: 'foreign' } },
      ]) {
        insert.run(task.local_task_id, Buffer.from(JSON.stringify(task)))
      }
    } finally {
      database.close()
    }
    const evidence = await readStoryTaskEvidence(home, 'child')
    expect(evidence).toEqual({
      taskId: 'child',
      threadId: 'thread',
      lastTurnId: 'turn',
      receipt: 'exact-receipt',
      completion: {
        status: 'done',
        turnId: 'turn',
        generation: {
          reportTo: { userId: 9, taskId: 'parent' },
          delegation: { sourceTaskId: 'parent' },
        },
      },
      delegation: { readSources: [source] },
    })
    expect(JSON.stringify(evidence)).not.toContain('PRIVATE_CANARY')
    expect(await readStoryTaskEvidence(home, 'missing')).toBeNull()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
