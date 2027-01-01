import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  ManagedExecutorRuntime,
  executorRequestTimeoutMs,
  managedExecutorLogPath,
  prepareManagedExecutorEnvironment,
  requestExecutor,
  waitForEndpointAuthentication,
} from './managed-executor-runtime.js'
import { temporaryDirectory } from './test-helpers.js'
import type { RuntimeSupervisor } from './runtime-supervisor.js'

describe('managed executor runtime', () => {
  test.each([false, true])(
    'does not import or remove credentials when consent is unknown: %s',
    async existing => {
      const directory = await temporaryDirectory('managed-auth-unknown-')
      try {
        const native = join(directory.path, 'native')
        const managed = join(directory.path, 'managed')
        await mkdir(native)
        await mkdir(managed)
        await writeFile(join(native, 'auth.json'), 'synthetic-native-account')
        if (existing) {
          await writeFile(join(managed, 'auth.json'), 'synthetic-managed-account')
          await writeFile(join(managed, '.wework-managed-auth'), '')
        }
        prepareManagedExecutorEnvironment({
          dataDirectory: directory.path,
          environment: {
            VITE_WEWORK_E2E: 'true',
            WEWORK_E2E_NATIVE_CODEX_HOME: native,
            WEGENT_CODEX_HOME: managed,
            WEWORK_CODEX_SUBSCRIPTION_ENABLED: 'unavailable',
          },
        })
        expect(await readFile(join(native, 'auth.json'), 'utf8')).toBe('synthetic-native-account')
        if (existing) {
          expect(await readFile(join(managed, 'auth.json'), 'utf8')).toBe(
            'synthetic-managed-account'
          )
          expect(await readFile(join(managed, '.wework-managed-auth'), 'utf8')).toBe('')
        } else
          await expect(readFile(join(managed, 'auth.json'))).rejects.toMatchObject({
            code: 'ENOENT',
          })
      } finally {
        await directory.remove()
      }
    }
  )
  test('allows Python provisioning before auth operations without extending ordinary requests', () => {
    for (const method of [
      'executor.plugin_auth.migrate',
      'executor.plugin_auth.run',
      'runtime.connections.cli',
      'runtime.local_connector_auth.start',
      'runtime.local_connector_auth.health',
    ]) {
      expect(executorRequestTimeoutMs(method)).toBe(21 * 60_000 + 5_000)
    }
    expect(executorRequestTimeoutMs('executor.plugins.local_sync')).toBe(305_000)
    expect(executorRequestTimeoutMs('executor.health')).toBe(75_000)
  })

  test('reuses the existing executor home by default', () => {
    const environment = prepareManagedExecutorEnvironment({
      dataDirectory: '/unused-electron-data',
      environment: {
        VITE_WEWORK_E2E: 'true',
      },
    })

    expect(environment.WEGENT_EXECUTOR_HOME).toBe(join(homedir(), '.wework'))
    expect(environment.WEGENT_CODEX_HOME).toBe(join(homedir(), '.wework', 'codex'))
    expect(environment.CODEX_HOME).toBe(join(homedir(), '.wework', 'codex'))
    expect(environment.WEGENT_PLUGIN_RUNTIME_TARGET).toBe('codex')
  })

  test('limits managed plugins to Codex without changing Claude execution homes', () => {
    const environment = prepareManagedExecutorEnvironment({
      dataDirectory: '/unused-electron-data',
      environment: {
        VITE_WEWORK_E2E: 'true',
        WEGENT_PLUGIN_RUNTIME_TARGET: 'claude',
        WEGENT_CLAUDE_HOME: '/configured/claude',
        CLAUDE_CONFIG_DIR: '/native/claude',
      },
    })

    expect(environment.WEGENT_PLUGIN_RUNTIME_TARGET).toBe('codex')
    expect(environment.WEGENT_CLAUDE_HOME).toBe('/configured/claude')
    expect(environment.CLAUDE_CONFIG_DIR).toBe('/native/claude')
  })

  test('preserves the executor log path contract for supervisor-owned logs', () => {
    expect(
      managedExecutorLogPath({
        environment: {},
        logDirectory: '/application/logs',
      })
    ).toBe(join('/application/logs', 'executor.log'))
    expect(
      managedExecutorLogPath({
        environment: {
          WEGENT_EXECUTOR_LOG_DIR: '/configured/logs',
          WEGENT_EXECUTOR_LOG_FILE: 'custom.log',
        },
        logDirectory: '/application/logs',
      })
    ).toBe(join('/configured/logs', 'custom.log'))
    expect(
      managedExecutorLogPath({
        environment: {
          WEGENT_EXECUTOR_LOG_DIR: '/configured/logs',
          WEGENT_EXECUTOR_LOG_FILE: '/absolute/executor.log',
        },
        logDirectory: '/application/logs',
      })
    ).toBe('/absolute/executor.log')
  })

  test('isolates Codex home without importing native auth', async () => {
    const directory = await temporaryDirectory('managed-executor-environment-')
    const nativeCodexHome = join(directory.path, 'native-codex')
    const managedCodexHome = join(directory.path, 'managed-codex')
    await mkdir(nativeCodexHome, { recursive: true })
    await writeFile(join(nativeCodexHome, 'auth.json'), '{"auth":"native"}\n')

    const environment = prepareManagedExecutorEnvironment({
      dataDirectory: join(directory.path, 'data'),
      environment: {
        CODEX_HOME: '/must-not-leak',
        VITE_WEWORK_E2E: 'true',
        WEWORK_E2E_NATIVE_CODEX_HOME: nativeCodexHome,
        WEGENT_CODEX_HOME: managedCodexHome,
        WEGENT_EXECUTOR_HOME: join(directory.path, 'executor'),
      },
    })

    expect(environment.CODEX_HOME).toBe(managedCodexHome)
    expect(environment.WEGENT_CODEX_HOME).toBe(managedCodexHome)
    expect(environment.WEGENT_NATIVE_CODEX_HOME).toBe(nativeCodexHome)
    await expect(readFile(join(managedCodexHome, 'auth.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await directory.remove()
  })

  test('does not leak the launching Codex auth into an isolated E2E home', async () => {
    const directory = await temporaryDirectory('managed-executor-blank-auth-')
    const launchingCodexHome = join(directory.path, 'launching-codex')
    const managedCodexHome = join(directory.path, 'managed-codex')
    await mkdir(launchingCodexHome, { recursive: true })
    await writeFile(join(launchingCodexHome, 'auth.json'), '{"auth":"launching"}\n')

    const environment = prepareManagedExecutorEnvironment({
      dataDirectory: join(directory.path, 'data'),
      environment: {
        CODEX_HOME: launchingCodexHome,
        WEGENT_NATIVE_CODEX_HOME: launchingCodexHome,
        VITE_WEWORK_E2E: 'true',
        WEGENT_CODEX_HOME: managedCodexHome,
      },
    })

    expect(environment.CODEX_HOME).toBe(managedCodexHome)
    expect(environment.WEGENT_NATIVE_CODEX_HOME).toBeUndefined()
    await expect(readFile(join(managedCodexHome, 'auth.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await directory.remove()
  })

  test('retains the custom native auth source when preparing an existing managed environment', async () => {
    const directory = await temporaryDirectory('managed-executor-native-source-')
    const nativeCodexHome = join(directory.path, 'custom-native')
    const managedCodexHome = join(directory.path, 'managed')
    const options = {
      dataDirectory: join(directory.path, 'data'),
      environment: {
        CODEX_HOME: nativeCodexHome,
        WEGENT_CODEX_HOME: managedCodexHome,
      },
    }

    const environment = prepareManagedExecutorEnvironment(options)
    expect(environment.CODEX_HOME).toBe(managedCodexHome)
    expect(environment.WEGENT_NATIVE_CODEX_HOME).toBe(nativeCodexHome)
    expect(
      prepareManagedExecutorEnvironment({ ...options, environment }).WEGENT_NATIVE_CODEX_HOME
    ).toBe(nativeCodexHome)
    await directory.remove()
  })

  test('preserves a real Codex auth file when the subscription is off', async () => {
    const directory = await temporaryDirectory('managed-executor-real-file-')
    const nativeCodexHome = join(directory.path, 'native-codex')
    const managedCodexHome = join(directory.path, 'managed-codex')
    await mkdir(nativeCodexHome, { recursive: true })
    await mkdir(managedCodexHome, { recursive: true })
    // A user-managed auth file with no wework marker must be left untouched.
    await writeFile(join(managedCodexHome, 'auth.json'), '{"auth":"user-uploaded"}\n')

    prepareManagedExecutorEnvironment({
      dataDirectory: join(directory.path, 'data'),
      environment: {
        VITE_WEWORK_E2E: 'true',
        WEWORK_E2E_NATIVE_CODEX_HOME: nativeCodexHome,
        WEGENT_CODEX_HOME: managedCodexHome,
        WEGENT_EXECUTOR_HOME: join(directory.path, 'executor'),
        WEWORK_CODEX_SUBSCRIPTION_ENABLED: 'false',
      },
    })

    expect(await readFile(join(managedCodexHome, 'auth.json'), 'utf8')).toBe(
      '{"auth":"user-uploaded"}\n'
    )
    await directory.remove()
  })

  test('waits for a credentialed local endpoint handshake', async () => {
    const directory = await temporaryDirectory('managed-executor-')
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\managed-executor-${process.pid}-${Date.now()}`
        : `${directory.path}/executor.sock`
    const token = '0123456789abcdef0123456789abcdef'
    const server = createServer(socket => {
      createInterface({ input: socket }).once('line', line => {
        const message = JSON.parse(line) as {
          type: string
          protocol_version: number
          token: string
        }
        socket.write(
          `${JSON.stringify({
            type: 'authenticated',
            ok:
              message.type === 'authenticate' &&
              message.protocol_version === 1 &&
              message.token === token,
            protocol_version: 1,
          })}\n`
        )
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, resolve)
    })
    try {
      await expect(
        waitForEndpointAuthentication(endpoint, token, AbortSignal.timeout(1_000))
      ).resolves.toBeUndefined()
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await directory.remove()
    }
  })

  test('retries a readiness probe whose connection never acknowledges authentication', async () => {
    const directory = await temporaryDirectory('managed-endpoint-silent-')
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\managed-silent-${process.pid}-${Date.now()}`
        : join(directory.path, 'executor.sock')
    const sockets = new Set<Socket>()
    let connections = 0
    let firstProbeClosed = false
    const server = createServer(socket => {
      const attempt = ++connections
      sockets.add(socket)
      socket.once('close', () => {
        sockets.delete(socket)
        if (attempt === 1) firstProbeClosed = true
      })
      socket.once('data', () => {
        if (attempt === 1) return
        socket.end('{"type":"authenticated","ok":true,"protocol_version":1}\n')
      })
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(endpoint, resolve)
      })
      await expect(
        waitForEndpointAuthentication(endpoint, 'test-token', AbortSignal.timeout(6_000))
      ).resolves.toBeUndefined()
      expect(connections).toBe(2)
      await expect.poll(() => firstProbeClosed).toBe(true)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await directory.remove()
    }
  }, 10_000)

  test('reports the last endpoint error when readiness times out', async () => {
    const directory = await temporaryDirectory('managed-endpoint-timeout-')
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\managed-endpoint-${process.pid}-${Date.now()}`
        : join(directory.path, 'missing.sock')
    try {
      await expect(
        waitForEndpointAuthentication(endpoint, 'test-token', AbortSignal.timeout(100))
      ).rejects.toThrow(/did not become ready:.*(?:ENOENT|ECONNREFUSED|no such file)/i)
    } finally {
      await directory.remove()
    }
  })

  test('retries an early authentication close without outliving its deadline', async () => {
    const directory = await temporaryDirectory('exec-closed-')
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\executor-closed-${process.pid}-${Date.now()}`
        : `${directory.path}/executor.sock`
    let connections = 0
    const server = createServer(socket => {
      const attempt = ++connections
      socket.once('data', () => {
        if (attempt === 1) socket.end()
        else socket.end('{"type":"authenticated","ok":true,"protocol_version":1}\n')
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, resolve)
    })
    let deadline: ReturnType<typeof setTimeout> | undefined
    try {
      await expect(
        Promise.race([
          waitForEndpointAuthentication(endpoint, 'test-token', AbortSignal.timeout(1_000)),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(
              () => reject(new Error('Authentication promise stayed pending')),
              2_000
            )
          }),
        ])
      ).resolves.toBeUndefined()
      expect(connections).toBe(2)
    } finally {
      clearTimeout(deadline)
      await new Promise<void>(resolve => server.close(() => resolve()))
      await directory.remove()
    }
  })

  describe('owner stream recovery', () => {
    let directory: Awaited<ReturnType<typeof temporaryDirectory>>
    let ownerConnectionsPath: string
    let identityPath: string
    let pauseOwnerPath: string
    let away = false
    let runtime: ManagedExecutorRuntime
    let expectsUnconfirmedExit: boolean
    let restartedCount = 0

    beforeEach(async () => {
      expectsUnconfirmedExit = false
      restartedCount = 0
      away = false
      directory = await temporaryDirectory('managed-executor-restart-')
      ownerConnectionsPath = join(directory.path, 'owner-connections')
      identityPath = join(directory.path, 'executor-identity.json')
      pauseOwnerPath = join(directory.path, 'pause-owner')
      runtime = new ManagedExecutorRuntime({
        command: process.execPath,
        args: [
          '-e',
          `
          const net = require('node:net')
          const fs = require('node:fs')
          const path = require('node:path')
          const endpoint = process.env.WEGENT_APP_IPC_ENDPOINT
          const ownerConnectionsPath = process.argv[1]
          const identityPath = process.argv[2]
          const pauseOwnerPath = process.argv[3]
          fs.writeFileSync(identityPath, JSON.stringify({
            deviceId: process.env.WEGENT_APP_IPC_DEVICE_ID,
            registrationDeviceId: process.env.DEVICE_ID,
            runtimeInstanceId: process.env.WEGENT_RUNTIME_INSTANCE_ID,
            deviceName: process.env.DEVICE_NAME,
          }))
          if (process.platform !== 'win32') {
            fs.mkdirSync(path.dirname(endpoint), { recursive: true })
            fs.rmSync(endpoint, { force: true })
          }
          net.createServer(socket => {
            socket.setEncoding('utf8')
            let buffer = ''
            let owner = null
            const held = []
            const reply = request => socket.write(JSON.stringify({
              type: 'response',
              id: request.id,
              ok: owner,
              result: { method: request.method, params: request.params },
            }) + '\\n')
            socket.on('data', chunk => {
              buffer += chunk
              for (;;) {
                const newline = buffer.indexOf('\\n')
                if (newline === -1) return
                const line = buffer.slice(0, newline)
                buffer = buffer.slice(newline + 1)
                const message = JSON.parse(line)
                if (owner !== null) {
                  if (message.method === 'runtime.tasks.sync_account_scope' && owner) {
                    socket.write(JSON.stringify({
                      type: 'response',
                      id: message.id,
                      ok: false,
                      error: { code: 'unavailable', message: 'Scope could not be cleared' },
                    }) + '\\n')
                    continue
                  }
                  if (message.method !== 'runtime.tasks.create_personal_scoped') {
                    reply(message)
                    continue
                  }
                  if (message.params.createParams.ineligible) {
                    socket.write(JSON.stringify({
                      type: 'response',
                      id: message.id,
                      ok: false,
                      error: { code: 'invalid_sync_admission', message: 'Not a personal task' },
                    }) + '\\n')
                    continue
                  }
                  if (message.params.createParams.disconnect) {
                    socket.destroy()
                    return
                  }
                  held.push(message)
                  if (held.length === 2) {
                    for (const request of held.splice(0).reverse()) reply(request)
                  }
                  continue
                }
                owner = message.token === process.env.WEGENT_APP_IPC_OWNER_TOKEN
                if (owner) {
                  fs.appendFileSync(ownerConnectionsPath, message.away_mode ? 'away\\n' : 'connected\\n')
                  if (fs.existsSync(pauseOwnerPath)) return
                  socket.once('close', () => process.exit(0))
                }
                socket.write(JSON.stringify({
                  type: 'authenticated',
                  ok: owner || message.token === process.env.WEGENT_APP_IPC_TOKEN,
                  protocol_version: 1,
                }) + '\\n')
              }
            })
          }).listen(endpoint)
        `,
          ownerConnectionsPath,
          identityPath,
          pauseOwnerPath,
        ],
        environment: {
          ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
          VITE_WEWORK_E2E: 'true',
          WEGENT_EXECUTOR_HOME: join(directory.path, 'executor-home'),
          DEVICE_ID: 'stale-launcher-device',
          WEGENT_RUNTIME_INSTANCE_ID: 'stale-launcher-runtime',
        },
        dataDirectory: join(directory.path, 'data'),
        logDirectory: join(directory.path, 'logs'),
        deviceId: 'test-device',
        deviceName: 'Test Device',
        isAway: () => away,
        onRestarted: () => {
          restartedCount += 1
        },
      })

      await runtime.start()
    })

    afterEach(async () => {
      // Cleanup must run even when startup or the recovery assertion times out.
      try {
        if (expectsUnconfirmedExit) {
          await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
        } else await runtime?.stop()
      } finally {
        await directory?.remove()
      }
    })

    test('reconnects the owner stream after the executor restarts', async () => {
      await expect
        .poll(async () => JSON.parse(await readFile(identityPath, 'utf8')))
        .toEqual({
          deviceId: 'test-device',
          registrationDeviceId: 'device-test-device',
          runtimeInstanceId: 'runtime-test-device',
          deviceName: 'Test Device',
        })

      const firstPid = runtime.pid()
      expect(firstPid).not.toBeNull()
      expect(restartedCount).toBe(0)
      away = true
      expectsUnconfirmedExit = process.platform === 'win32'
      process.kill(firstPid!, 'SIGKILL')

      await expect
        .poll(
          async () =>
            (await readFile(ownerConnectionsPath, 'utf8')).split('\n').filter(Boolean).length,
          { timeout: 5_000 }
        )
        .toBe(2)
      await expect.poll(() => restartedCount, { timeout: 5_000 }).toBe(1)
      expect(await readFile(ownerConnectionsPath, 'utf8')).toBe('connected\naway\n')
    })

    test('stops a restarted executor while owner authentication is still pending', async () => {
      await writeFile(pauseOwnerPath, '')
      expectsUnconfirmedExit = process.platform === 'win32'
      process.kill(runtime.pid()!, 'SIGKILL')
      await expect
        .poll(
          async () =>
            (await readFile(ownerConnectionsPath, 'utf8')).split('\n').filter(Boolean).length,
          { timeout: 5_000 }
        )
        .toBe(2)

      if (expectsUnconfirmedExit) {
        await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
      } else await expect(runtime.stop()).resolves.toBeUndefined()
      expect(runtime.pid()).toBeNull()
    })

    test('starts a fresh Executor if the Owner cannot clear account scope', async () => {
      const firstPid = runtime.pid()
      expect(firstPid).not.toBeNull()
      await runtime.invalidatePortableAccount()
      const accountScope = 'a'.repeat(64)
      const sendParams = { taskId: 'first', message: 'Continue' }
      await expect(
        runtime.sendScopedPersonalMessage(accountScope, sendParams)
      ).rejects.toMatchObject({
        code: 'sync_account_unavailable',
      })

      await expect
        .poll(async () => readFile(ownerConnectionsPath, 'utf8'), { timeout: 5_000 })
        .toBe('connected\nconnected\n')
      expect(runtime.pid()).not.toBe(firstPid)
      await expect(runtime.sendScopedPersonalMessage(accountScope, sendParams)).resolves.toEqual({
        method: 'runtime.tasks.send_personal_scoped',
        params: { accountScope, sendParams },
      })
    })

    test('only task inputs use the authenticated Owner stream for ordinary desktop requests', async () => {
      const params = { executionRequest: { runtime_project_key: 'code' } }
      for (const method of [
        'runtime.tasks.create',
        'runtime.tasks.send',
        'runtime.tasks.rollback',
        'runtime.tasks.interrupt_and_send',
      ]) {
        await expect(runtime.request(method, params)).resolves.toEqual({ method, params })
      }
      // This fixture rejects every request authenticated as a regular client.
      await expect(runtime.request('runtime.tasks.list')).rejects.toThrow('Executor request failed')
      await expect(runtime.request('runtime.tasks.sync_account_scope')).rejects.toThrow(
        'Executor request failed'
      )
      expect(await readFile(ownerConnectionsPath, 'utf8')).toBe('connected\n')
    })

    test('correlates reversed replies on one Owner connection and rejects disconnected requests', async () => {
      const accountScope = 'a'.repeat(64)
      const first = { taskId: 'first' }
      const second = { taskId: 'second' }
      await expect(
        Promise.all([
          runtime.createScopedPersonalTask(accountScope, first),
          runtime.createScopedPersonalTask(accountScope, second),
        ])
      ).resolves.toEqual(
        [first, second].map(createParams => ({
          method: 'runtime.tasks.create_personal_scoped',
          params: { accountScope, createParams },
        }))
      )
      expect(await readFile(ownerConnectionsPath, 'utf8')).toBe('connected\n')
      const approval = { taskId: 'first', requestUserInputResponse: { requestId: 'permission' } }
      await expect(
        runtime.respondToScopedPersonalApproval(accountScope, approval)
      ).resolves.toEqual({
        method: 'runtime.tasks.respond_personal_scoped',
        params: { ...approval, accountScope },
      })
      const sendParams = { taskId: 'first', message: 'Continue' }
      await expect(runtime.sendScopedPersonalMessage(accountScope, sendParams)).resolves.toEqual({
        method: 'runtime.tasks.send_personal_scoped',
        params: { accountScope, sendParams },
      })
      await expect(runtime.readScopedPortableFeed(accountScope, { cursor: null })).resolves.toEqual(
        {
          method: 'runtime.tasks.transcript.portable_feed',
          params: { accountScope, cursor: null },
        }
      )
      await expect(
        runtime.createScopedPersonalTask(accountScope, { ineligible: true })
      ).rejects.toMatchObject({ code: 'invalid_sync_admission' })

      const ownerPid = runtime.pid()
      expect(ownerPid).not.toBeNull()
      const held = runtime.createScopedPersonalTask(accountScope, { taskId: 'held' })
      const disconnect = runtime.createScopedPersonalTask(accountScope, { disconnect: true })
      await expect(Promise.allSettled([held, disconnect])).resolves.toEqual([
        expect.objectContaining({ status: 'rejected' }),
        expect.objectContaining({ status: 'rejected' }),
      ])
      expect(await readFile(ownerConnectionsPath, 'utf8')).toBe('connected\n')
      // The fixture exits on socket close. Let the supervisor observe that exit before teardown.
      await expect.poll(() => runtime.pid(), { timeout: 5_000 }).not.toBe(ownerPid)
    })

    test.each([false, true])(
      'retains an abnormal owned Windows exit as unconfirmed after the socket is cleared, restarted: %s',
      async restarted => {
        const supervisor = (runtime as unknown as { process: RuntimeSupervisor }).process
        const exited = once(supervisor, 'exit')
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        Object.defineProperty(process, 'platform', { value: 'win32' })
        try {
          process.kill(runtime.pid()!, 'SIGKILL')
          await exited
          expect(runtime.pid()).toBeNull()
          expectsUnconfirmedExit = true
          if (restarted) {
            await expect
              .poll(
                async () =>
                  (await readFile(ownerConnectionsPath, 'utf8')).split('\n').filter(Boolean).length,
                { timeout: 5_000 }
              )
              .toBe(2)
            await expect
              .poll(() => supervisor.state(), {
                timeout: 2_000,
                message: 'The replacement executor must finish its owner handshake',
              })
              .toBe('ready')
          }

          await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
          await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
        } finally {
          Object.defineProperty(process, 'platform', platform)
        }
      }
    )

    test('accepts a confirmed zero Windows exit after the owner stream closes', async () => {
      const managed = runtime as unknown as {
        process: RuntimeSupervisor
        ownerConnection: { close: () => void }
      }
      const exited = once(managed.process, 'exit')
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { value: 'win32' })
      try {
        managed.ownerConnection.close()
        const [code, signal] = await exited
        expect([code, signal]).toEqual([0, null])
        await expect(runtime.stop()).resolves.toBeUndefined()
      } finally {
        Object.defineProperty(process, 'platform', platform)
      }
    })

    test('recovers a timed-out stop only after the exact graceful child exits zero', async () => {
      const managed = runtime as unknown as {
        process: RuntimeSupervisor
        ownerConnection: { close: () => void }
      }
      const exactChild = managed.process.current()!
      const owner = managed.ownerConnection
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      const stop = vi
        .spyOn(managed.process, 'stop')
        .mockRejectedValueOnce(new Error('synthetic shutdown timeout'))
      Object.defineProperty(process, 'platform', { value: 'win32' })
      try {
        await expect(runtime.stop()).rejects.toThrow('synthetic shutdown timeout')
        expect(exactChild.exitCode).toBeNull()
        await expect(runtime.stop()).rejects.toThrow('synthetic shutdown timeout')
        stop.mockRestore()
        await managed.process.stop({ request: () => owner.close(), timeoutMs: 2_000 })
        expect(exactChild.exitCode).toBe(0)

        await expect(runtime.stop()).resolves.toBeUndefined()
      } finally {
        stop.mockRestore()
        Object.defineProperty(process, 'platform', platform)
        if (managed.process.current()) {
          await managed.process
            .stop({ request: () => owner.close(), timeoutMs: 2_000 })
            .catch(() => {})
        }
      }
    })
  })

  test('rejects shutdown after an actual Windows root exits before owner authentication', async () => {
    const directory = await temporaryDirectory('managed-before-owner-')
    const writerFile = join(directory.path, 'writer.data')
    const writer = `
      const fs = require('node:fs')
      const held = fs.openSync(process.argv[1], 'w')
      fs.writeFileSync(held, String(process.pid))
      process.stdout.write('W')
      setInterval(() => fs.fsyncSync(held), 1000)
    `
    const runtime = new ManagedExecutorRuntime({
      command: process.execPath,
      args: [
        '-e',
        `
        const { spawn } = require('node:child_process')
        process.stdin.once('data', () => {
          spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], {
            stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true
          })
        })
        process.stdout.write('R')
        `,
        writer,
        writerFile,
      ],
      environment: {
        ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
        VITE_WEWORK_E2E: 'true',
        WEGENT_EXECUTOR_HOME: join(directory.path, 'executor-home'),
      },
      dataDirectory: join(directory.path, 'data'),
      logDirectory: join(directory.path, 'logs'),
      deviceId: 'early-writer-test',
      deviceName: 'Early Writer Test',
    })
    const supervisor = (runtime as unknown as { process: RuntimeSupervisor }).process
    const waitForReady = async (name: string, marker: string) => {
      const [signal] = await once(supervisor, 'stdout', {
        signal: AbortSignal.timeout(3_000),
      }).catch(cause => {
        throw new Error(`${name} did not signal readiness within 3s`, { cause })
      })
      expect(signal).toBe(marker)
    }
    const rootReady = waitForReady('Managed root', 'R')
    const startup = runtime.start().then(
      () => undefined,
      (error: unknown) => error
    )
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    let writerPid: number | undefined
    let primaryFailure: { error: unknown } | undefined
    const cleanupErrors: unknown[] = []
    try {
      await rootReady
      const writerReady = waitForReady('Native writer', 'W')
      supervisor.current()!.stdin.end('start')
      await writerReady
      writerPid = Number(await readFile(writerFile, 'utf8'))
      expect(writerPid).toBeGreaterThan(0)
      const exited = once(supervisor, 'exit', { signal: AbortSignal.timeout(2_000) })
      Object.defineProperty(process, 'platform', { value: 'win32' })

      process.kill(runtime.pid()!, 'SIGKILL')
      await exited.catch(() => {
        throw new Error('The managed root did not exit before owner authentication within 2s')
      })
      expect(await startup).toBeInstanceOf(Error)
      expect(process.kill(writerPid!, 0)).toBe(true)

      await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
      await expect(runtime.stop()).rejects.toThrow('shutdown was not confirmed')
    } catch (error) {
      primaryFailure = { error }
    } finally {
      Object.defineProperty(process, 'platform', platform)
      await runtime.stop().catch(() => {})
      if (writerPid) {
        try {
          process.kill(writerPid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupErrors.push(error)
        }
      }
    }
    if (writerPid) {
      await expect
        .poll(
          () => {
            try {
              process.kill(writerPid!, 0)
              return true
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
              return false
            }
          },
          { timeout: 2_000, message: 'The native writer must exit during fixture cleanup' }
        )
        .toBe(false)
        .catch(error => {
          cleanupErrors.push(error)
        })
    }
    await directory.remove().catch(error => {
      cleanupErrors.push(error)
    })
    if (primaryFailure) throw primaryFailure.error
    expect(cleanupErrors).toEqual([])
  })

  test('allows shutdown when the Windows executable never spawned', async () => {
    const directory = await temporaryDirectory('managed-no-process-')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    const runtime = new ManagedExecutorRuntime({
      command: join(directory.path, 'missing-executor'),
      args: [],
      environment: { VITE_WEWORK_E2E: 'true' },
      dataDirectory: directory.path,
      logDirectory: directory.path,
      deviceId: 'missing-process-test',
      deviceName: 'Missing Process Test',
    })
    try {
      await expect(runtime.start()).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(runtime.stop()).resolves.toBeUndefined()
    } finally {
      Object.defineProperty(process, 'platform', platform)
      await runtime.stop()
      await directory.remove()
    }
  })

  test('sends authenticated executor requests without a renderer transport', async () => {
    const directory = await temporaryDirectory('managed-executor-request-')
    const endpoint =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\managed-executor-request-${process.pid}-${Date.now()}`
        : `${directory.path}/executor.sock`
    const token = '0123456789abcdef0123456789abcdef'
    const server = createServer(socket => {
      let authenticated = false
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) return
          const message = JSON.parse(buffer.slice(0, newline)) as {
            type: string
            id?: string
            method?: string
            params?: Record<string, unknown>
          }
          buffer = buffer.slice(newline + 1)
          if (!authenticated) {
            authenticated = true
            socket.write(
              `${JSON.stringify({
                type: 'authenticated',
                ok: true,
                protocol_version: 1,
              })}\n`
            )
            continue
          }
          socket.write(
            `${JSON.stringify({
              type: 'response',
              id: message.id,
              ok: true,
              result: { method: message.method, params: message.params },
            })}\n`
          )
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, resolve)
    })
    try {
      await expect(
        requestExecutor(
          endpoint,
          token,
          'runtime.tasks.list',
          { includeArchived: false },
          AbortSignal.timeout(1_000)
        )
      ).resolves.toEqual({
        method: 'runtime.tasks.list',
        params: { includeArchived: false },
      })
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await directory.remove()
    }
  })
})
