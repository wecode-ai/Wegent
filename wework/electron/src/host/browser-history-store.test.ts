import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { BrowserHistoryStore } from './browser-history-store.js'

test('normalizes invalid persisted history actors and rewrites the file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-history-'))
  try {
    const path = join(directory, 'browser-history.json')
    await writeFile(
      path,
      JSON.stringify([
        {
          id: 'valid',
          url: 'https://valid.example.test/',
          title: 'Valid',
          visitTimeMs: 1,
          actor: 'user',
        },
        {
          id: 'future',
          url: 'https://future.example.test/',
          title: 'Future',
          visitTimeMs: 2,
          actor: 'future-actor',
        },
        {
          id: 'missing',
          url: 'https://missing.example.test/',
          title: 'Missing',
          visitTimeMs: 3,
        },
      ]),
      'utf8'
    )

    const store = new BrowserHistoryStore(path)
    const entries = await store.search({
      text: '',
      endTimeMs: null,
      offset: 0,
      maxResults: 10,
    })

    expect(entries.map(entry => [entry.id, entry.actor])).toEqual([
      ['missing', undefined],
      ['future', undefined],
      ['valid', 'user'],
    ])
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([
      {
        id: 'valid',
        url: 'https://valid.example.test/',
        title: 'Valid',
        visitTimeMs: 1,
        actor: 'user',
      },
      {
        id: 'future',
        url: 'https://future.example.test/',
        title: 'Future',
        visitTimeMs: 2,
      },
      {
        id: 'missing',
        url: 'https://missing.example.test/',
        title: 'Missing',
        visitTimeMs: 3,
      },
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
