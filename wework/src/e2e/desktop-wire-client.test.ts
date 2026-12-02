// @vitest-environment node

import { execFile } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const execute = promisify(execFile)
const outputByteLength = (output: unknown) =>
  typeof output === 'string'
    ? Buffer.byteLength(output)
    : Buffer.isBuffer(output)
      ? output.byteLength
      : undefined

test('prebuilt desktop wire client runs without workspace dependencies', async ({
  onTestFailed,
}) => {
  const startedAt = performance.now()
  let stage = 'create temporary checkout'
  let cleaningUp = false
  const pendingPreparation = new Set<string>()
  const preparationResults: {
    name: string
    status: 'fulfilled' | 'rejected'
    elapsedMs: number
    code?: string | number
    signal?: string
    stdoutBytes?: number
    stderrBytes?: number
  }[] = []
  const copyProgress = {
    visitedEntries: 0,
    lastRelativePath: '',
    lastElapsedMs: 0,
  }
  onTestFailed(() => {
    console.error('Desktop wire client test failed', {
      stage,
      cleaningUp,
      pendingPreparation: [...pendingPreparation],
      preparationResults,
      copyProgress,
      elapsedMs: Math.round(performance.now() - startedAt),
    })
  })
  const weworkDir = resolve(import.meta.dirname, '../..')
  const directory = await mkdtemp(join(tmpdir(), 'wework-e2e-client-'))
  try {
    const bundleDir = join(directory, 'e2e-client')
    const desktopRuntime = join(weworkDir, 'e2e/desktop')
    stage = 'prepare isolated runtime'
    const preparationStartedAt = performance.now()
    // Preparation writes independent destinations; settle every write before cleanup.
    const preparation = [
      {
        name: 'bundle desktop clients',
        startedAt: performance.now(),
        operation: execute(process.execPath, [
          join(weworkDir, 'scripts/build-desktop-e2e-client.mjs'),
          bundleDir,
        ]),
      },
      {
        name: 'copy desktop runtime',
        startedAt: performance.now(),
        operation: cp(desktopRuntime, join(directory, 'wework/e2e/desktop'), {
          recursive: true,
          filter: source => {
            copyProgress.visitedEntries += 1
            copyProgress.lastRelativePath = relative(desktopRuntime, source) || '.'
            copyProgress.lastElapsedMs = Math.round(performance.now() - startedAt)
            return true
          },
        }),
      },
      ...[
        '.github/scripts/node-async-resource-diagnostics.mjs',
        'wework/electron/src/runtime/release-preparation-progress.mjs',
        'wework/scripts/ai-verify-devtools.mjs',
        'wework/scripts/desktop-control-queue.mjs',
        'wework/scripts/lib/extract-runtime-archive.mjs',
        'wework/scripts/lib/windows-native-runtime.mjs',
        'packages/chat-core/package.json',
        'packages/chat-core/src/runtime-user-message.js',
        'packages/chat-core/test-fixtures/conversation-search-contract.json',
      ].map(runtimePath => ({
        name: `copy ${runtimePath}`,
        startedAt: performance.now(),
        operation: cp(resolve(weworkDir, '..', runtimePath), join(directory, runtimePath)),
      })),
    ]
    for (const { name } of preparation) pendingPreparation.add(name)
    const prepared = await Promise.allSettled(
      preparation.map(({ name, operation, startedAt: operationStartedAt }) =>
        operation
          .then(
            result => {
              preparationResults.push({
                name,
                status: 'fulfilled',
                elapsedMs: Math.round(performance.now() - operationStartedAt),
                stdoutBytes: result ? outputByteLength(result.stdout) : undefined,
                stderrBytes: result ? outputByteLength(result.stderr) : undefined,
              })
            },
            (reason: unknown) => {
              const failure = (reason && typeof reason === 'object' ? reason : {}) as {
                code?: unknown
                signal?: unknown
                stdout?: unknown
                stderr?: unknown
              }
              preparationResults.push({
                name,
                status: 'rejected',
                elapsedMs: Math.round(performance.now() - operationStartedAt),
                code:
                  typeof failure.code === 'number' ||
                  (typeof failure.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(failure.code))
                    ? failure.code
                    : undefined,
                signal:
                  typeof failure.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(failure.signal)
                    ? failure.signal
                    : undefined,
                stdoutBytes: outputByteLength(failure.stdout),
                stderrBytes: outputByteLength(failure.stderr),
              })
              throw reason
            }
          )
          .finally(() => pendingPreparation.delete(name))
      )
    )
    const failed = prepared.find(result => result.status === 'rejected')
    if (failed?.status === 'rejected') throw failed.reason
    const preparedAt = performance.now()
    stage = 'run isolated WebSocket handshake'
    const { stdout } = await execute(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `
          import assert from 'node:assert/strict'
          import { once } from 'node:events'
          import { createServer } from 'node:http'
          import { createRequire } from 'node:module'
          import { main } from './wework/e2e/desktop/modules/task-flow-main.mjs'
          import { verifyTerminalWireCompatibility } from './wework/e2e/desktop/modules/terminal-compatibility-flows.mjs'

          const require = createRequire(import.meta.url)
          assert.throws(() => require.resolve('socket.io-client'), { code: 'MODULE_NOT_FOUND' })
          assert.equal(typeof main, 'function')
          assert.equal(typeof verifyTerminalWireCompatibility, 'function')
          const { io } = require(process.env.WEWORK_E2E_SOCKET_IO_CLIENT)
          process.env.WEWORK_E2E_SOCKET_IO_CLIENT += '.missing'
          await assert.rejects(verifyTerminalWireCompatibility({}, {}), { code: 'MODULE_NOT_FOUND' })
          const server = createServer((_request, response) => response.writeHead(400).end())
          server.listen(0, '127.0.0.1')
          await once(server, 'listening')
          const socket = io('http://127.0.0.1:' + server.address().port + '/terminal', {
            transports: ['websocket'], autoConnect: false, reconnection: false,
          })
          try {
            const failed = once(socket, 'connect_error')
            socket.connect()
            const [error] = await failed
            assert.equal(error.message, 'websocket error')
            assert.equal(error.description.message, 'Unexpected server response: 400')
            console.log('isolated-client-passed')
          } finally {
            socket.disconnect()
            server.closeAllConnections()
            await new Promise(resolve => server.close(resolve))
          }
        `,
      ],
      {
        cwd: directory,
        timeout: 10_000,
        env: {
          ...process.env,
          NODE_PATH: '',
          WEWORK_E2E_SOCKET_IO_CLIENT: join(bundleDir, 'socket.io-client.cjs'),
        },
      }
    )
    expect(stdout).toContain('isolated-client-passed')
    console.log('Desktop wire client test passed', {
      preparationMs: Math.round(preparedAt - preparationStartedAt),
      handshakeMs: Math.round(performance.now() - preparedAt),
      visitedEntries: copyProgress.visitedEntries,
      elapsedMs: Math.round(performance.now() - startedAt),
    })
  } finally {
    cleaningUp = true
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)
