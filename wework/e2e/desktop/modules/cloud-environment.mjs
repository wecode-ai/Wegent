import { captureOwnedProcessSnapshot, readNativeProcessIdentity } from '../process-identity.mjs'
import { crashOwnedProcessTree } from '../process-lifecycle.mjs'
import { parseRedisUsage } from '../resource-usage.mjs'
import { writeCodexConfig, setMatrixUpstreamProtocol } from './desktop-build-flows.mjs'
import { remoteDeviceE2EExtension } from '../remote-device-extension.mjs'
import { createPreparationObserver } from './preparation-progress.mjs'
import { waitForBoardValue } from './collaboration-board-flows.mjs'

import { randomBytes } from 'node:crypto'
import { LocalPluginObjectStorage } from './local-plugin-object-storage.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'

import {
  CLOUD_DEVICE_ID,
  REMOTE_DOCKER_DEVICE_ID,
  CLOUD_MODEL_CASES,
  CLOUD_MULTIMODAL_VISION_CASE,
  CLOUD_PUBLIC_MODEL_NAME,
  CLOUD_PUBLIC_MODEL_OPTIONS,
  CLOUD_VISION_SIDECAR_CASE,
  DEFAULT_STEP_TIMEOUT_MS,
  MODEL_API_KEY,
  PLUGIN_CREATOR_PROMPT,
  SELECTED_DESKTOP_SEGMENT,
  WORKBENCH_READY_TIMEOUT_MS,
  appendFile,
  appendProcessOutput,
  assert,
  commandOutput,
  commandOutputAsync,
  dirname,
  fetchJson,
  join,
  mkdir,
  pathExists,
  readFile,
  redisCliBinary,
  repoDir,
  reservePort,
  resultDir,
  runChecked,
  spawn,
  stopProcess,
  stopProcessGroup,
  waitForLogPattern,
  weworkDir,
  writeFile,
} from './shared.mjs'

const BACKEND_START_ATTEMPTS = 5
const BACKEND_PORT_CONFLICT_PATTERN = /Address already in use|AddrInUse/
const REDIS_START_ATTEMPTS = 5
const REDIS_READY_PATTERN = /Ready to accept connections/
const REDIS_PORT_CONFLICT_PATTERN = /Address already in use|Failed listening on port/
export const CLOUD_DEVICE_LIFECYCLE_THRESHOLD = '998.0.0'
const CLOUD_DEVICE_LIFECYCLE_SIBLING_VERSION = '998.0.2'
export const MANAGED_CLOUD_SANDBOX_ID = 'wework-e2e-managed-cloud-sandbox'
const MYSQL_READY_TIMEOUT_MS = 60_000
const MYSQL_HELPER = join(repoDir, 'wework', 'e2e', 'desktop', 'support', 'mysql-helper.py')
const backendUvRunArgs =
  process.env.WEWORK_E2E_BACKEND_DEPENDENCIES_READY === 'true' ? ['run', '--no-sync'] : ['run']

async function mysqlRequest(request) {
  const output = await commandOutputAsync('uv', [...backendUvRunArgs, 'python', MYSQL_HELPER], {
    cwd: join(repoDir, 'backend'),
    env: {
      ...process.env,
      WEWORK_E2E_MYSQL_REQUEST: JSON.stringify(request),
    },
  })
  return JSON.parse(output)
}

async function waitForMysqlReady(connectionOptions, mysqlProcess, logPath) {
  const startedAt = Date.now()
  let lastError = null
  while (Date.now() - startedAt < MYSQL_READY_TIMEOUT_MS) {
    if (mysqlProcess.exitCode !== null || mysqlProcess.signalCode !== null) {
      const output = await readFile(logPath, 'utf8').catch(() => '')
      throw new Error(`MySQL exited before becoming ready: ${output.trim() || 'no process output'}`)
    }
    try {
      await mysqlRequest({ ...connectionOptions, operation: 'ping' })
      return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  throw new Error(`Timed out waiting for MySQL readiness: ${String(lastError)}`)
}

async function waitForProcessUrl(url, child, message) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `${message}; process exited with ${child.exitCode ?? child.signalCode ?? 'unknown status'}`
      )
    }
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // The real service is still starting.
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  throw new Error(message)
}

async function startMysqlServer(logPath) {
  const mysqlBinary = process.env.WEWORK_E2E_MYSQLD_BIN?.trim() || 'mysqld'
  const dataDirectory = join(resultDir, `cloud-mysql-${process.pid}`)
  await rm(dataDirectory, { recursive: true, force: true })
  await mkdir(dataDirectory, { recursive: true })

  const initializeArgs = ['--no-defaults', '--initialize-insecure', `--datadir=${dataDirectory}`]
  if (process.platform !== 'win32') initializeArgs.push('--user=root')
  await runChecked(mysqlBinary, initializeArgs)

  const port = await reservePort()
  const socketPath = join(tmpdir(), `wework-mysql-${process.pid}.sock`)
  await rm(socketPath, { force: true })
  const serverArgs = [
    '--no-defaults',
    `--datadir=${dataDirectory}`,
    '--bind-address=127.0.0.1',
    `--port=${port}`,
    '--mysqlx=0',
    '--performance-schema=ON',
    // Keep clause data for wide ORM queries in the resource-budget archive.
    '--max-digest-length=4096',
    '--performance-schema-max-digest-length=4096',
    '--skip-log-bin',
    '--max-connections=64',
    '--innodb-buffer-pool-size=64M',
    '--sql-mode=STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION',
  ]
  if (process.platform !== 'win32') {
    serverArgs.push('--user=root', `--socket=${socketPath}`)
  } else {
    serverArgs.push('--console')
  }
  const server = spawn(mysqlBinary, serverArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  await Promise.all([
    appendProcessOutput(server.stdout, logPath, server),
    appendProcessOutput(server.stderr, logPath, server),
  ])
  const connectionOptions = {
    host: '127.0.0.1',
    port,
  }
  try {
    await waitForMysqlReady(connectionOptions, server, logPath)
  } catch (error) {
    await stopProcessGroup(server)
    throw error
  }

  const databaseName = `wework_e2e_${process.pid}_${randomBytes(4).toString('hex')}`
  try {
    await mysqlRequest({
      ...connectionOptions,
      operation: 'execute',
      sql: `CREATE DATABASE \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    })
  } catch (error) {
    await stopProcessGroup(server)
    throw error
  }
  return {
    databaseName,
    databaseUrl: `mysql+pymysql://root@127.0.0.1:${port}/${databaseName}`,
    connectionOptions,
    server,
  }
}

async function resolveBackendRsBinary() {
  const configured = process.env.WEWORK_E2E_BACKEND_RS_BIN?.trim()
  if (configured) {
    assert.ok(
      await pathExists(configured),
      `Configured backend-rs binary does not exist: ${configured}`
    )
    return configured
  }
  const manifestPath = join(repoDir, 'backend-rs', 'Cargo.toml')
  const metadata = JSON.parse(
    await commandOutputAsync(
      'cargo',
      ['metadata', '--manifest-path', manifestPath, '--no-deps', '--format-version', '1'],
      { cwd: repoDir }
    )
  )
  const binary = join(
    metadata.target_directory,
    'debug',
    process.platform === 'win32' ? 'wegent-backend-rs.exe' : 'wegent-backend-rs'
  )
  await runChecked(
    'cargo',
    ['build', '--manifest-path', manifestPath, '--bin', 'wegent-backend-rs'],
    { cwd: repoDir }
  )
  return binary
}
async function waitForRedisReady(redis, logPath, fromOffset) {
  let spawnError = null
  let lastOutput = ''
  let logReadError = null
  const captureSpawnError = error => {
    spawnError = error
  }
  redis.once('error', captureSpawnError)
  const startedAt = Date.now()
  try {
    while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
      logReadError = null
      const content = await readFile(logPath, 'utf8').catch(error => {
        logReadError = error.code ?? error.message
        return ''
      })
      const attemptOutput = content.slice(fromOffset)
      lastOutput = attemptOutput.slice(-8192)
      if (REDIS_READY_PATTERN.test(attemptOutput)) return attemptOutput
      if (spawnError) throw spawnError
      if (redis.exitCode !== null || redis.signalCode !== null) {
        throw new Error(
          `Redis exited before becoming ready: ${attemptOutput.trim() || 'no process output'}`
        )
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    }
  } finally {
    redis.off('error', captureSpawnError)
  }
  throw new Error(
    `Timed out waiting for Redis readiness in ${logPath}: ` +
      JSON.stringify({
        pid: redis.pid,
        exitCode: redis.exitCode,
        signalCode: redis.signalCode,
        logReadError,
        output: lastOutput,
      })
  )
}

async function startRedisServer(
  logPath,
  { reserveRedisPort = reservePort, spawnRedis = spawn } = {}
) {
  const redisServerBinary = process.env.WEWORK_E2E_REDIS_SERVER_BIN?.trim() || 'redis-server'
  for (let attempt = 1; attempt <= REDIS_START_ATTEMPTS; attempt += 1) {
    const port = await reserveRedisPort()
    const existingLog = await readFile(logPath, 'utf8').catch(() => '')
    const fromOffset = existingLog.length
    await appendFile(logPath, `Redis start attempt ${attempt} on port ${port}\n`)
    const redis = spawnRedis(
      redisServerBinary,
      ['--port', String(port), '--save', '', '--appendonly', 'no'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    await Promise.all([
      appendProcessOutput(redis.stdout, logPath, redis),
      appendProcessOutput(redis.stderr, logPath, redis),
    ])
    try {
      await waitForRedisReady(redis, logPath, fromOffset)
      return { port, redis }
    } catch (error) {
      await stopProcess(redis)
      const attemptOutput = (await readFile(logPath, 'utf8').catch(() => '')).slice(fromOffset)
      if (attempt < REDIS_START_ATTEMPTS && REDIS_PORT_CONFLICT_PATTERN.test(attemptOutput)) {
        continue
      }
      throw error
    }
  }
  throw new Error(`Redis did not start after ${REDIS_START_ATTEMPTS} attempts`)
}

class LocalNevisSandboxService {
  constructor(onRestart) {
    this.onRestart = onRestart
    this.restartRequests = []
  }

  async start() {
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(error => {
        if (response.headersSent) {
          response.destroy(error instanceof Error ? error : undefined)
          return
        }
        response.writeHead(500)
        response.end()
      })
    })
    await new Promise((resolvePromise, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolvePromise)
    })
    this.port = this.server.address().port
    this.endpoint = `http://127.0.0.1:${this.port}`
  }

  sendJson(response, body) {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  }

  async handle(request, response) {
    const url = new URL(request.url ?? '/', this.endpoint)
    const nevisRestart = url.pathname.match(
      /^\/apis\/sandboxes\/v1\/managers\/([^/]+)\/sandboxes\/([^/]+)\/restart$/
    )
    const publicRestart = url.pathname.match(/^\/e2e\/sandboxes\/([^/]+)\/restart$/)
    const match = nevisRestart ?? publicRestart
    if (request.method === 'POST' && match) {
      request.resume()
      const sandboxId = decodeURIComponent(nevisRestart ? nevisRestart[2] : match[1])
      if (this.onRestart) {
        this.onRestart(sandboxId)
      } else if (publicRestart) {
        response.writeHead(404)
        response.end()
        return
      }
      this.restartRequests.push({
        managerId: nevisRestart ? decodeURIComponent(nevisRestart[1]) : null,
        sandboxId,
      })
      this.sendJson(response, { id: sandboxId, status: 'restarting' })
      return
    }
    if (request.method === 'POST' && url.pathname.endsWith('/metrics/raw_query')) {
      request.resume()
      this.sendJson(response, { data: { data: { result: [] } } })
      return
    }
    response.writeHead(404)
    response.end()
  }

  async waitForRestartRequest(afterCount) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
      if (this.restartRequests.length > afterCount) {
        return this.restartRequests[afterCount]
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50))
    }
    throw new Error('The local Nevis service did not receive a restart request')
  }

  async stop() {
    if (!this.server) return
    await new Promise(resolvePromise => {
      this.server.close(resolvePromise)
      this.server.closeAllConnections?.()
    })
  }
}

class RealCloudEnvironment {
  constructor({
    backendEnv = {},
    claudeBinary,
    codexBinary,
    validateExecutorLaunch,
    executorTraceEnvironment = {},
    initialExecutorLatestVersion,
    managedCloudIdentity = false,
    managedConnectionPackages = false,
    modelServerUrl,
    modelCatalogOverrides = [],
    remoteExecutorType = 'cloud',
    scenarioConfigToml = '',
    workspacePath,
  }) {
    this.scenarioBackendEnv = backendEnv
    this.claudeBinary = claudeBinary
    this.codexBinary = codexBinary
    this.validateExecutorLaunch = validateExecutorLaunch
    this.executorTraceEnvironment = executorTraceEnvironment
    this.initialExecutorLatestVersion = initialExecutorLatestVersion
    this.managedCloudIdentity = managedCloudIdentity
    this.managedConnectionPackages = managedConnectionPackages
    this.managedConnectionPackagesDir = null
    this.managedConnectionPackagesCatalog = null
    this.cloudLifecycle = SELECTED_DESKTOP_SEGMENT === 'cloud-device-lifecycle'
    this.usePublicSandboxController =
      this.cloudLifecycle && !remoteDeviceE2EExtension.supportsStatusRecovery
    this.modelServerUrl = modelServerUrl
    this.modelCatalogOverrides = modelCatalogOverrides
    assert.ok(
      ['cloud', 'app'].includes(remoteExecutorType),
      'Unsupported remote Executor fixture type'
    )
    this.remoteExecutorType = remoteExecutorType
    this.scenarioConfigToml = scenarioConfigToml
    this.workspacePath = workspacePath
    this.generatedRemoteExecutors = []
    this.pluginAutoUpdateFixtures = []
    this.observePreparation = createPreparationObserver({ checkpoint: SELECTED_DESKTOP_SEGMENT })
  }

  async reserveBackendPorts() {
    this.backendPort = await reservePort()
    do {
      this.pythonBackendPort = await reservePort()
    } while (this.pythonBackendPort === this.backendPort)
    this.backendUrl = `http://127.0.0.1:${this.backendPort}`
    this.socketUrl = `http://localhost:${this.backendPort}`
  }

  updateBackendEndpointEnv() {
    this.backendEnv = {
      ...this.backendEnv,
      BACKEND_INTERNAL_URL: this.backendUrl,
      WEGENT_BACKEND_PUBLIC_URL: this.backendUrl,
      WEGENT_SOCKET_URL: this.socketUrl,
      CONNECTOR_OAUTH_REDIRECT_URI: `${this.backendUrl}/api/connector-apps/oauth/callback`,
    }
  }

  async startBackend({ seedCloudModels = true } = {}) {
    const backendDirectory = join(repoDir, 'backend')
    this.backendLogPath = join(resultDir, 'cloud-backend.log')
    this.redisLogPath = join(resultDir, 'cloud-redis.log')
    this.mysqlLogPath = join(resultDir, 'cloud-mysql.log')
    this.remoteExecutorLogPath = join(resultDir, 'cloud-executor.log')
    this.remoteDockerExecutorLogPath = join(resultDir, 'remote-docker-executor.log')
    this.remoteExecutorRuntimeLogPath = join(resultDir, 'cloud-executor-runtime.log')
    this.remoteDockerExecutorRuntimeLogPath = join(resultDir, 'remote-docker-executor-runtime.log')
    this.pluginObjectStorage = new LocalPluginObjectStorage()
    await this.pluginObjectStorage.start()
    this.nevisSandboxService = new LocalNevisSandboxService(
      this.cloudLifecycle ? sandboxId => this.acceptSandboxRestart(sandboxId) : null
    )
    await this.nevisSandboxService.start()

    const redisServer = await this.observePreparation('redis-start', () =>
      startRedisServer(this.redisLogPath)
    )
    this.redisPort = redisServer.port
    this.redis = redisServer.redis
    const mysqlServer = await this.observePreparation('mysql-start', () =>
      startMysqlServer(this.mysqlLogPath)
    )
    this.mysql = mysqlServer.server
    this.mysqlConnectionOptions = mysqlServer.connectionOptions
    this.databaseName = mysqlServer.databaseName
    this.databaseUrl = mysqlServer.databaseUrl

    await this.reserveBackendPorts()

    if (
      this.managedConnectionPackages &&
      !this.scenarioBackendEnv?.WEGENT_MANAGED_CONNECTION_PACKAGES_DIR
    ) {
      this.managedConnectionPackagesDir = join(resultDir, 'managed-connection-packages')
      const { stageManagedConnectionPackages } =
        await import('../../../../scripts/stage-managed-connection-packages.mjs')
      const staged = await this.observePreparation('managed-connection-packages', () =>
        stageManagedConnectionPackages({
          sources: [join(repoDir, 'wework', 'dsh')],
          outDir: this.managedConnectionPackagesDir,
        })
      )
      this.managedConnectionPackagesCatalog = staged.catalog
    }

    // Both processes use the same private auth socket across gateway restarts.
    this.ipcDirectory = await mkdtemp(join(tmpdir(), 'wegent-ipc-'))
    const backendEnv = {
      ...process.env,
      WEGENT_IPC_SOCKET: join(this.ipcDirectory, 'backend.sock'),
      DATABASE_URL: this.databaseUrl,
      CLOUD_DEVICE_RESTART_BASE_URL: '',
      CLOUD_DEVICE_RESTART_TOKEN: '',
      REDIS_URL: `redis://127.0.0.1:${this.redisPort}/0`,
      CELERY_BROKER_URL: `redis://127.0.0.1:${this.redisPort}/0`,
      CELERY_RESULT_BACKEND: `redis://127.0.0.1:${this.redisPort}/0`,
      SECRET_KEY: `wework-desktop-e2e-${process.pid}`,
      WEWORK_PLUGIN_CREDENTIAL_ACTIVE_KEY_ID: 'desktop-e2e',
      WEWORK_PLUGIN_CREDENTIAL_KEYS: JSON.stringify({
        'desktop-e2e': randomBytes(32).toString('base64'),
      }),
      INTERNAL_SERVICE_TOKEN: `wework-desktop-e2e-internal-${process.pid}`,
      BACKEND_INTERNAL_URL: this.backendUrl,
      WEGENT_BACKEND_PUBLIC_URL: this.backendUrl,
      // Connector consent must redirect back to the gateway this run started.
      CONNECTOR_OAUTH_REDIRECT_URI: `${this.backendUrl}/api/connector-apps/oauth/callback`,
      GIT_TOKEN_AES_KEY: '12345678901234567890123456789012',
      GIT_TOKEN_AES_IV: '1234567890123456',
      FRONTEND_URL: this.modelServerUrl,
      CHAT_SHELL_URL: this.modelServerUrl,
      CHAT_SHELL_MODE: 'package',
      CHAT_SHELL_TOKEN: MODEL_API_KEY,
      WEGENT_SOCKET_URL: this.socketUrl,
      FLOW_SCHEDULER_INTERVAL_SECONDS: '5',
      ...remoteDeviceE2EExtension.backendEnv,
      TERMINAL_PROTOCOL_V2_ENABLED: 'true',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      WEWORK_E2E_SOCKET_ACK_DIAGNOSTICS: 'true',
      DB_INITIALIZATION_OWNER: 'rust',
      DB_AUTO_MIGRATE: 'false',
      INIT_DATA_ENABLED: 'true',
      INIT_DATA_DIR: join(repoDir, 'backend-rs', 'init_data'),
      BUILTIN_PLUGINS_DIR: join(repoDir, 'backend-rs', 'init_data', 'plugins'),
      ATTACHMENT_S3_ENDPOINT: this.pluginObjectStorage.endpoint,
      ATTACHMENT_S3_ACCESS_KEY: 'desktop-e2e-access-key',
      ATTACHMENT_S3_SECRET_KEY: 'desktop-e2e-secret-key',
      ATTACHMENT_S3_USE_SSL: 'false',
      NEVIS_BASE_URL: this.nevisSandboxService.endpoint,
      NEVIS_MANAGER_ID: 'wework-e2e-manager',
      NEVIS_IMAGE_ID: 'wework-e2e-image',
      NEVIS_SIGNATURE: 'wework-e2e-signature',
      ...(this.managedConnectionPackagesDir
        ? { WEGENT_MANAGED_CONNECTION_PACKAGES_DIR: this.managedConnectionPackagesDir }
        : {}),
      ...this.scenarioBackendEnv,
    }
    this.backendEnv = backendEnv
    // Seed before device requests can start a remote refresh that races fixture updates.
    await this.observePreparation('executor-version-seeding', () =>
      this.setExecutorLatestVersion('1.0.0')
    )
    this.backendRsBinary ??= await resolveBackendRsBinary()
    await this.observePreparation('database-migrate', () =>
      runChecked(this.backendRsBinary, ['db', 'upgrade'], {
        cwd: backendDirectory,
        env: backendEnv,
      })
    )
    // Seed before any device request can start a remote cold-cache refresh.
    if (this.initialExecutorLatestVersion !== undefined) {
      await this.setExecutorLatestVersion(this.initialExecutorLatestVersion)
    }
    await this.launchBackend({ retryPortConflicts: true })

    const password = `wework-desktop-e2e-${process.pid}`
    const setup = await this.observePreparation('admin-auth-setup', () =>
      fetchJson(`${this.backendUrl}/api/auth/admin-password/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    )
    this.authToken = setup.access_token
    assert.ok(this.authToken, 'Real cloud backend did not return an authentication token')
    if (seedCloudModels) {
      await this.observePreparation('model-seeding', async () => {
        await this.seedCloudProtocolModels()
        await this.seedCloudVisionSidecarModels()
      })
    }
  }

  async launchBackend({ retryPortConflicts = false } = {}) {
    const rustLogDirectory = join(resultDir, 'backend-rs-logs')
    this.backendApiLogPath = join(rustLogDirectory, 'api.log')
    await mkdir(rustLogDirectory, { recursive: true })
    const attempts = retryPortConflicts ? BACKEND_START_ATTEMPTS : 1
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const existingLog = await readFile(this.backendLogPath, 'utf8').catch(() => '')
      const fromOffset = existingLog.length
      if (attempt > 1) {
        await this.reserveBackendPorts()
        this.updateBackendEndpointEnv()
        await appendFile(
          this.backendLogPath,
          `Backend start attempt ${attempt} on gateway ${this.backendPort} and Python ${this.pythonBackendPort}\n`
        )
      }
      try {
        await this.launchBackendAttempt(rustLogDirectory)
        return
      } catch (error) {
        await this.stopBackend()
        const attemptOutput = (await readFile(this.backendLogPath, 'utf8').catch(() => '')).slice(
          fromOffset
        )
        if (attempt < attempts && BACKEND_PORT_CONFLICT_PATTERN.test(attemptOutput)) {
          continue
        }
        throw error
      }
    }
    throw new Error(`Cloud backend did not start after ${attempts} attempts`)
  }

  async startLegacyBackend() {
    const port = await reservePort()
    const name = `wegent-legacy-${process.pid}-${port}`
    await runChecked(
      'bash',
      [join(repoDir, '.github/scripts/start-e2e-legacy.sh'), name, String(port)],
      {
        cwd: repoDir,
        env: this.backendEnv,
      }
    )
    this.legacyContainer = name
    // Plugin coordination checks read the delivery and retry events across both processes.
    const logs = spawn('docker', ['logs', '--follow', name], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    appendProcessOutput(logs.stdout, this.backendLogPath, logs)
    appendProcessOutput(logs.stderr, this.backendLogPath, logs)
    this.backendEnv.LEGACY_BACKEND_URL = `http://127.0.0.1:${port}`
  }

  async launchBackendAttempt(rustLogDirectory) {
    // The pinned image and host networking require a Linux runner.
    if (process.platform === 'linux') await this.startLegacyBackend()
    this.pythonBackend = spawn(
      'uv',
      [
        ...backendUvRunArgs,
        'python',
        '-u',
        '-m',
        'uvicorn',
        'app.main:app',
        '--host',
        '127.0.0.1',
        '--port',
        String(this.pythonBackendPort),
        // Match start-hybrid-backend.sh: the gateway must not reuse expired upstream sockets.
        '--timeout-keep-alive',
        '2400',
      ],
      {
        cwd: join(repoDir, 'backend'),
        env: this.backendEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      }
    )
    await Promise.all([
      appendProcessOutput(this.pythonBackend.stdout, this.backendLogPath, this.pythonBackend),
      appendProcessOutput(this.pythonBackend.stderr, this.backendLogPath, this.pythonBackend),
    ])
    await this.observePreparation('python-backend-ready', () =>
      waitForProcessUrl(
        `http://127.0.0.1:${this.pythonBackendPort}/api/docs`,
        this.pythonBackend,
        `Real cloud Python backend did not start; see ${this.backendLogPath}`
      )
    )

    await this.startRustGateway(rustLogDirectory)
  }

  async startRustGateway(rustLogDirectory = join(resultDir, 'backend-rs-logs')) {
    await mkdir(rustLogDirectory, { recursive: true })
    const backendRsBinary = (this.backendRsBinary ??= await resolveBackendRsBinary())
    this.rustBackend = spawn(backendRsBinary, [], {
      cwd: join(repoDir, 'backend-rs'),
      env: {
        ...this.backendEnv,
        RS_DATABASE_URL_COLLATION: 'utf8mb4_0900_ai_ci',
        WEGENT_RS_LISTEN_HOST: '127.0.0.1',
        WEGENT_RS_LISTEN_PORT: String(this.backendPort),
        WEGENT_WORKBENCH_API_ORIGIN: this.backendUrl,
        WEGENT_PYTHON_UPSTREAM_URL: `http://127.0.0.1:${this.pythonBackendPort}`,
        WEGENT_RS_ROUTES_FILE: join(repoDir, 'backend-rs', 'config', 'routes.toml'),
        WEGENT_BACKEND_RS_ENV_FILE: join(repoDir, 'backend', '.env.example'),
        ...(this.cloudLifecycle
          ? {
              CLOUD_DEVICE_UPGRADE_THRESHOLD: CLOUD_DEVICE_LIFECYCLE_THRESHOLD,
            }
          : {}),
        BREEZE_LOG_DIR: rustLogDirectory,
        RUST_LOG: `${this.backendEnv.RUST_LOG ?? 'info'},brz_http_gateway::proxy=debug,hyper::proto::h1::conn=debug,wegent_backend_rs::socketio::terminal_attach=info`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    await Promise.all([
      appendProcessOutput(this.rustBackend.stdout, this.backendLogPath, this.rustBackend),
      appendProcessOutput(this.rustBackend.stderr, this.backendLogPath, this.rustBackend),
    ])
    await this.observePreparation('rust-gateway-ready', () =>
      waitForProcessUrl(
        `${this.backendUrl}/api/startup`,
        this.rustBackend,
        `Real cloud Rust gateway did not start; see ${this.backendLogPath}`
      )
    )
  }

  async stopRustGateway() {
    await stopProcessGroup(this.rustBackend)
    this.rustBackend = null
  }

  async configurePublicSandboxRestart() {
    assert.ok(this.usePublicSandboxController)
    // Exercise the unconfigured deployment first, then enable its HTTP provider.
    await this.stopRustGateway()
    const executors = [
      [CLOUD_DEVICE_ID, this.remoteExecutorLogPath],
      [REMOTE_DOCKER_DEVICE_ID, this.remoteDockerExecutorLogPath],
    ]
    const offsets = await Promise.all(
      executors.map(async ([, path]) => (await readFile(path, 'utf8')).length)
    )
    this.backendEnv.CLOUD_DEVICE_RESTART_BASE_URL = `${this.nevisSandboxService.endpoint}/e2e`
    await this.startRustGateway()
    await Promise.all(
      executors.map(async ([id, path], index) => {
        await waitForLogPattern(
          path,
          new RegExp(`local backend registered [^\\r\\n]*device_id=${id}(?:\\r?\\n|$)`),
          {
            fromOffset: offsets[index],
            timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
          }
        )
        await this.waitForDevice(id, path)
      })
    )
  }

  async stopBackend() {
    await this.stopRustGateway()
    await stopProcessGroup(this.pythonBackend)
    this.pythonBackend = null
    if (this.legacyContainer) {
      await runChecked('docker', ['rm', '-f', this.legacyContainer], { cwd: repoDir })
      this.legacyContainer = null
    }
  }

  resourceSamples = 0

  async snapshotResourceUsage() {
    const [rows, info] = await Promise.all([
      mysqlRequest({
        ...this.mysqlConnectionOptions,
        operation: 'query',
        // MySQL bug 35239372 exposes discarded digest slots through this index.
        sql: `SELECT DIGEST AS digest, DIGEST_TEXT AS statementPattern, COUNT_STAR AS statements,
                     SUM_ROWS_EXAMINED AS rowsExamined, SUM_SELECT_SCAN AS firstTableFullScans,
                     FIRST_SEEN AS firstSeen, LAST_SEEN AS lastSeen, NULL AS serverVersion
              FROM performance_schema.events_statements_summary_by_digest IGNORE INDEX (SCHEMA_NAME)
              WHERE SCHEMA_NAME = %s AND DIGEST IS NOT NULL
              UNION ALL
              SELECT NULL, NULL, VARIABLE_VALUE, 0, 0, NULL, NULL, VERSION()
              FROM performance_schema.global_status
              WHERE VARIABLE_NAME = 'Performance_schema_digest_lost'
                AND EXISTS (SELECT 1 FROM performance_schema.setup_consumers
                            WHERE NAME = 'statements_digest' AND ENABLED = 'YES')`,
        params: [this.databaseName],
      }),
      commandOutputAsync(redisCliBinary(), [
        '-h',
        '127.0.0.1',
        '-p',
        String(this.redisPort),
        'INFO',
        'all',
      ]),
    ])
    const status = rows.find(row => row.digest === null)
    if (!status || this.mysql.exitCode !== null || this.mysql.signalCode !== null) {
      throw new Error('MySQL statement digest instrumentation is unavailable')
    }
    return {
      mysql: {
        processId: this.mysql.pid,
        serverVersion: status.serverVersion,
        lost: Number(status.statements),
        digests: rows
          .filter(row => row.digest !== null)
          .map(row => ({
            digest: row.digest,
            statementPattern: row.statementPattern,
            firstSeen: row.firstSeen,
            lastSeen: row.lastSeen,
            statements: Number(row.statements),
            rowsExamined: Number(row.rowsExamined),
            firstTableFullScans: Number(row.firstTableFullScans),
          })),
      },
      redis: parseRedisUsage(info, ++this.resourceSamples),
    }
  }

  async queryDatabase(sql, params = []) {
    return mysqlRequest({
      ...this.mysqlConnectionOptions,
      database: this.databaseName,
      operation: 'query',
      sql,
      params,
    })
  }

  async executeDatabase(sql, params = []) {
    return mysqlRequest({
      ...this.mysqlConnectionOptions,
      database: this.databaseName,
      operation: 'execute',
      sql,
      params,
    })
  }

  async executeDatabaseTransaction(statements) {
    return mysqlRequest({
      ...this.mysqlConnectionOptions,
      database: this.databaseName,
      operation: 'transaction',
      statements,
    })
  }

  async restartBackendWithTerminalProtocolV2(enabled) {
    assert.equal(typeof enabled, 'boolean')
    assert.ok(this.backendEnv, 'The cloud backend environment is not initialized')
    await this.stopBackend()
    const fromOffset = (await readFile(this.remoteExecutorLogPath, 'utf8')).length
    this.backendEnv = {
      ...this.backendEnv,
      TERMINAL_PROTOCOL_V2_ENABLED: String(enabled),
    }
    await this.launchBackend()
    await waitForLogPattern(
      this.remoteExecutorLogPath,
      new RegExp(`local backend registered [^\\r\\n]*device_id=${CLOUD_DEVICE_ID}(?:\\r?\\n|$)`),
      { fromOffset, timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
    )
    await this.waitForDevice(CLOUD_DEVICE_ID, this.remoteExecutorLogPath)
  }

  async restartBackendWithFrontendUrl(frontendUrl) {
    assert.ok(frontendUrl, 'The cloud frontend URL is required')
    assert.ok(this.backendEnv, 'The cloud backend environment is not initialized')
    await this.stopBackend()
    this.backendEnv = {
      ...this.backendEnv,
      FRONTEND_URL: frontendUrl,
    }
    await this.launchBackend()
  }

  async waitForAuthorizationPolling(sessionId) {
    assert.match(sessionId, /^[a-f0-9-]{36}$/)
    // A cold system browser can outlive an ordinary UI step. Observe the real
    // poll after its launch returns before the fixture acts as the approving user.
    await this.observePreparation('authorization-browser-ready', () =>
      waitForLogPattern(
        this.backendApiLogPath,
        new RegExp(`\\[API\\] GET /api/auth/wework/sessions/${sessionId}/poll\\?\\S+ 200(?:\\s|$)`),
        { timeoutMs: WORKBENCH_READY_TIMEOUT_MS }
      )
    )
  }

  async legacyFixtureRoot() {
    assert.ok(this.legacyContainer, 'Legacy fixtures require a running Linux Legacy container')
    // Keep white-box helpers and their ORM from the same pinned image. Run it on
    // the test host so package paths and local object storage remain usable.
    if (!this.fixtureRoot) {
      const root = await mkdtemp(join(this.ipcDirectory, 'publisher-'))
      for (const dir of ['app', 'scripts']) {
        await runChecked('docker', ['cp', `${this.legacyContainer}:/app/${dir}`, root], {
          cwd: repoDir,
        })
      }
      this.fixtureRoot = root
    }
    return this.fixtureRoot
  }

  async publisherScript(name) {
    return join(await this.legacyFixtureRoot(), 'scripts', name)
  }

  async publishOfficialSmartApp(sourcePath) {
    assert.ok(this.backendEnv, 'Cloud backend environment is not initialized')
    await runChecked(
      'uv',
      [
        ...backendUvRunArgs,
        'python',
        await this.publisherScript('publish_official_smart_app.py'),
        sourcePath,
      ],
      {
        cwd: join(repoDir, 'backend'),
        env: this.backendEnv,
      }
    )
  }

  async seedPluginAutoUpdateFixtures(count = 6) {
    if (this.pluginAutoUpdateFixturesSeeded) return
    const headers = {
      Authorization: `Bearer ${this.authToken}`,
      'Content-Type': 'application/json',
    }
    for (let index = 1; index <= count; index += 1) {
      const slug = `desktop-e2e-auto-update-${index}`
      const first = await this.publishPluginRelease({ slug, version: '1.0.0' })
      await fetchJson(
        `${this.backendUrl}/api/plugins/marketplace/${first.pluginId}/install?device_id=${CLOUD_DEVICE_ID}`,
        { method: 'POST', headers }
      )
      await this.publishPluginRelease({ slug, version: '2.0.0' })
      this.pluginAutoUpdateFixtures.push({ pluginId: first.pluginId, slug })
    }
    this.pluginAutoUpdateFixturesSeeded = true
  }

  async syncPluginAutoUpdatesToCloudDevice() {
    const headers = { Authorization: `Bearer ${this.authToken}` }
    for (const fixture of this.pluginAutoUpdateFixtures) {
      await fetchJson(
        `${this.backendUrl}/api/plugins/marketplace/${fixture.pluginId}/install?device_id=${CLOUD_DEVICE_ID}`,
        { method: 'POST', headers }
      )
    }
  }

  async publishPluginRelease({
    slug,
    version,
    packageRoot: providedRoot,
    prebuilt,
    skills = {},
    visibility = 'workspace',
  }) {
    const packageRoot =
      providedRoot ?? join(resultDir, 'plugin-auto-update-fixtures', `${slug}-${version}`)
    if (!providedRoot && !prebuilt) {
      const manifestDir = join(packageRoot, '.codex-plugin')
      await mkdir(manifestDir, { recursive: true })
      await writeFile(
        join(manifestDir, 'plugin.json'),
        `${JSON.stringify(
          {
            name: slug,
            version,
            description: `Desktop E2E ${slug}`,
            ...(Object.keys(skills).length ? { skills: './skills/' } : {}),
          },
          null,
          2
        )}\n`,
        'utf8'
      )
      for (const [name, description] of Object.entries(skills)) {
        const skillDir = join(packageRoot, 'skills', name)
        await mkdir(skillDir, { recursive: true })
        await writeFile(
          join(skillDir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: ${description}\n---\n\n${description}\n`,
          'utf8'
        )
      }
    }
    const published = await this.publishPluginSources(
      [prebuilt?.path ?? packageRoot],
      [
        ...(prebuilt ? ['--prebuilt', '--sha256', prebuilt.sha256] : []),
        '--slug',
        slug,
        '--visibility',
        visibility,
      ]
    )
    assert.ok(published.pluginId, 'Plugin E2E publisher did not return a plugin ID')
    assert.ok(published.releaseId, 'Plugin E2E publisher did not return a release ID')
    return published
  }

  async publishPluginSources(packageRoots, options) {
    const output = await commandOutputAsync(
      'uv',
      [
        ...backendUvRunArgs,
        'python',
        await this.publisherScript('publish_official_plugin.py'),
        ...packageRoots,
        ...options,
        '--created-by-user-id',
        '1',
        '--publisher',
        'desktop-e2e',
      ],
      { cwd: join(repoDir, 'backend'), env: this.backendEnv }
    )
    return JSON.parse(output)
  }

  async assertPluginAutoUpdateComplete(codexHome, expectedCount = 6) {
    const installed = await fetchJson(`${this.backendUrl}/api/plugins/installed`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    const fixtures = installed.items.filter(item =>
      item.spec?.source?.pluginKey?.startsWith('desktop-e2e-auto-update-')
    )
    assert.equal(fixtures.length, expectedCount, 'Auto-update fixture install count changed')
    assert.ok(
      fixtures.every(item => item.spec.version === '2.0.0'),
      'Not every desktop E2E plugin advanced to version 2.0.0'
    )
    for (let index = 1; index <= expectedCount; index += 1) {
      const slug = `desktop-e2e-auto-update-${index}`
      const currentManifest = join(
        codexHome,
        'plugins',
        'cache',
        'wegent',
        slug,
        '2.0.0',
        '.codex-plugin',
        'plugin.json'
      )
      assert.equal(
        await pathExists(currentManifest),
        true,
        `Plugin ${slug} did not commit its updated package to the local runtime`
      )
      assert.equal(
        JSON.parse(await readFile(currentManifest, 'utf8')).version,
        '2.0.0',
        `Plugin ${slug} kept stale local runtime metadata after update`
      )
      const capabilities = JSON.parse(
        await readFile(join(dirname(codexHome), 'capabilities/manifest-v2.json'), 'utf8')
      )
      assert.equal(
        capabilities.plugins[`${slug}@wegent`].runtime.codex_link,
        dirname(dirname(currentManifest)),
        `Plugin ${slug} did not activate its updated native cache`
      )
    }
  }

  async restartCloudExecutorWithoutCodexPluginRpc() {
    assert.ok(this.remoteExecutorEnv, 'The cloud Executor environment is not initialized')
    const unavailableCodexBinary = join(resultDir, 'unavailable-codex-for-plugin-sync')
    await rm(unavailableCodexBinary, { force: true })
    this.remoteExecutorEnv.CODEX_BIN = unavailableCodexBinary
    await this.restartCloudExecutor()
  }

  executorEnv({
    deviceId,
    deviceName,
    deviceType,
    home,
    codexHome,
    logFile,
    authToken = this.authToken,
  }) {
    const environment = {
      ...process.env,
      ...this.executorTraceEnvironment,
      ...(this.claudeBinary ? { CLAUDE_BINARY_PATH: this.claudeBinary } : {}),
      ...(this.validateExecutorLaunch ? { WEGENT_INHERIT_PROCESS_ENVIRONMENT: '1' } : {}),
      CODEX_BIN: this.codexBinary,
      CODEX_HOME: codexHome,
      HOME: home,
      USERPROFILE: home,
      WEGENT_CODEX_HOME: codexHome,
      WEGENT_EXECUTOR_HOME: home,
      WEGENT_EXECUTOR_LOG_DIR: resultDir,
      WEGENT_EXECUTOR_LOG_FILE: logFile,
      WEGENT_EXECUTOR_DISABLE_FILE_LOG: 'false',
      EXECUTOR_MODE: 'local',
      WEGENT_BACKEND_URL: this.backendUrl,
      WEGENT_SOCKET_URL: this.socketUrl,
      WEGENT_AUTH_TOKEN: authToken,
      DEVICE_ID: deviceId,
      DEVICE_NAME: deviceName,
      DEVICE_TYPE: deviceType,
      BIND_SHELL: 'claudecode',
      LOCAL_WORKSPACE_ROOT: dirname(this.workspacePath),
      WEGENT_WORKSPACE_ROOTS: this.workspacePath,
      WEWORK_E2E_MODEL_API_KEY: MODEL_API_KEY,
      DEVICE_SESSION_GATEWAY_HOST: '127.0.0.1',
      DEVICE_SESSION_GATEWAY_PORT: '0',
    }
    for (const key of [
      'WORKSPACE_ROOT',
      'WEGENT_WORKSPACE_ROOT',
      'WEGENT_WORKTREE_PERSISTENT_STORAGE_VERIFIED',
      'WEGENT_WORKBENCH_HOME',
      'WEGENT_CAPABILITIES_HOME',
      'WEGENT_CLAUDE_HOME',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_SECURESTORAGE_CONFIG_DIR',
      'CODEX_SQLITE_HOME',
      'WEWORK_E2E_NATIVE_CODEX_HOME',
      'WEGENT_APP_IPC_DEVICE_ID',
      'WEGENT_APP_IPC_ENDPOINT',
      'WEGENT_APP_IPC_OWNER_TOKEN',
      'WEGENT_APP_IPC_TOKEN',
      'WEGENT_APP_LIFECYCLE_FD',
      'WEGENT_RUNTIME_INSTANCE_ID',
    ]) {
      delete environment[key]
    }
    return environment
  }

  async startRemoteExecutor(executorBinary, prepareEnvironment) {
    this.executorBinary = executorBinary
    const remoteHome = join(resultDir, 'cloud-executor-home')
    const remoteDockerHome = join(resultDir, 'remote-docker-executor-home')
    this.remoteCodexHome = join(remoteHome, 'codex')
    this.remoteDockerCodexHome = join(remoteDockerHome, 'codex')
    await writeCodexConfig(this.remoteCodexHome, this.modelServerUrl, this.scenarioConfigToml)
    await writeCodexConfig(this.remoteDockerCodexHome, this.modelServerUrl)
    if (this.modelCatalogOverrides.length) {
      await Promise.all(
        [remoteHome, remoteDockerHome].map(async home => {
          const capabilities = join(home, 'capabilities')
          await mkdir(capabilities, { recursive: true })
          await writeFile(
            join(capabilities, 'model-catalog-overrides.json'),
            JSON.stringify(this.modelCatalogOverrides)
          )
        })
      )
    }
    this.remoteExecutorEnv = this.executorEnv({
      deviceId: CLOUD_DEVICE_ID,
      deviceName:
        this.remoteExecutorType === 'app'
          ? 'Wework E2E Peer App Device'
          : 'Wework E2E Cloud Device',
      deviceType: this.remoteExecutorType,
      home: remoteHome,
      codexHome: this.remoteCodexHome,
      logFile: 'cloud-executor-runtime.log',
    })
    if (this.remoteExecutorType === 'app') {
      this.remoteExecutorEnv.WEGENT_APP_IPC_DEVICE_ID = `wework-e2e-peer-app-${process.pid}`
      this.remoteExecutorEnv.WEGENT_RUNTIME_INSTANCE_ID = `wework-e2e-peer-runtime-${process.pid}`
      // Seed consent only in this isolated peer installation, before its first registration.
      await writeFile(
        join(remoteHome, 'remote-task-access.json'),
        JSON.stringify({ enabled: true })
      )
    }
    this.remoteDockerExecutorEnv = this.executorEnv({
      deviceId: REMOTE_DOCKER_DEVICE_ID,
      deviceName: this.cloudLifecycle
        ? 'Wework E2E Cloud Sandbox Sibling'
        : 'Wework E2E Remote Docker Device',
      deviceType: this.cloudLifecycle ? 'cloud' : 'remote',
      home: remoteDockerHome,
      codexHome: this.remoteDockerCodexHome,
      logFile: 'remote-docker-executor-runtime.log',
    })
    if (this.cloudLifecycle) {
      this.remoteExecutorEnv.WEGENT_EXECUTOR_VERSION = CLOUD_DEVICE_LIFECYCLE_THRESHOLD
      this.remoteDockerExecutorEnv.WEGENT_EXECUTOR_VERSION = CLOUD_DEVICE_LIFECYCLE_SIBLING_VERSION
      await this.provisionLifecycleSandbox()
    }
    await prepareEnvironment?.({
      modelServerUrl: this.modelServerUrl,
      codexHome: this.remoteCodexHome,
      appEnvironment: this.remoteExecutorEnv,
      dockerEnvironment: this.remoteDockerExecutorEnv,
    })
    this.remoteExecutor = await this.spawnExecutor(
      this.remoteExecutorEnv,
      this.remoteExecutorLogPath
    )
    this.remoteDockerExecutor = await this.spawnExecutor(
      this.remoteDockerExecutorEnv,
      this.remoteDockerExecutorLogPath
    )
    await Promise.all([
      this.waitForDevice(CLOUD_DEVICE_ID, this.remoteExecutorLogPath),
      this.waitForDevice(REMOTE_DOCKER_DEVICE_ID, this.remoteDockerExecutorLogPath),
    ])
    if (this.managedCloudIdentity && !this.cloudLifecycle) {
      await this.configureManagedCloudIdentity()
    }
  }

  async provisionLifecycleSandbox() {
    const owner = await fetchJson(`${this.backendUrl}/api/users/me`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    // Provision both routes before connecting; legacy unconfigured cloud records are
    // matched before the registration upsert and can bind the wrong installation.
    for (const env of [this.remoteExecutorEnv, this.remoteDockerExecutorEnv]) {
      const deviceId = env.DEVICE_ID
      const record = {
        apiVersion: 'agent.wecode.io/v1',
        kind: 'Device',
        metadata: { name: deviceId, namespace: 'default' },
        spec: {
          deviceId,
          deviceType: 'cloud',
          displayName: env.DEVICE_NAME,
          isDefault: false,
          bindShell: env.BIND_SHELL,
          cloudConfig: { deviceId, sandboxId: MANAGED_CLOUD_SANDBOX_ID },
        },
      }
      const result = await this.executeDatabase(
        `INSERT INTO kinds (user_id, kind, namespace, name, json, is_active, created_at, updated_at)
         VALUES (%s, 'Device', 'default', %s, %s, 1, NOW(), NOW())`,
        [owner.id, deviceId, JSON.stringify(record)]
      )
      assert.equal(result.affected, 1, `Cloud sandbox did not provision ${deviceId}`)
    }
  }

  async configureManagedCloudIdentity() {
    const owner = await fetchJson(`${this.backendUrl}/api/users/me`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    await this.executeDatabase(
      `UPDATE kinds
       SET json = JSON_SET(
         json,
         '$.spec.cloudConfig', JSON_OBJECT('sandboxId', %s, 'deviceId', name)
       )
       WHERE kind = 'Device' AND namespace = 'default' AND user_id = %s
         AND name = %s`,
      [MANAGED_CLOUD_SANDBOX_ID, owner.id, CLOUD_DEVICE_ID]
    )

    const configured = await this.device(CLOUD_DEVICE_ID)
    if (configured?.cloud_config?.sandboxId !== MANAGED_CLOUD_SANDBOX_ID) {
      const stored = await this.queryDatabase(
        `SELECT id, name, JSON_EXTRACT(json, '$.spec.cloudConfig') AS cloud_config,
                JSON_EXTRACT(json, '$.spec.deviceType') AS device_type,
                JSON_EXTRACT(json, '$.spec.isDefault') AS is_default,
                JSON_TYPE(JSON_EXTRACT(json, '$.spec.isDefault')) AS is_default_type
         FROM kinds WHERE kind = 'Device' AND namespace = 'default'
         AND user_id = %s AND name = %s`,
        [owner.id, CLOUD_DEVICE_ID]
      )
      console.error(
        '[managed-cloud-identity]',
        JSON.stringify({
          stored,
          listed: configured && {
            id: configured.id,
            device_type: configured.device_type,
            cloud_config: configured.cloud_config,
            is_default: configured.is_default,
          },
        })
      )
    }
    assert.equal(
      configured?.cloud_config?.sandboxId,
      MANAGED_CLOUD_SANDBOX_ID,
      'The cloud E2E fixture did not create a distinct managed Sandbox identity'
    )
    assert.equal(
      configured?.cloud_config?.deviceId,
      CLOUD_DEVICE_ID,
      'The cloud E2E fixture changed the Executor route identity'
    )
    await this.restartCloudExecutor()
  }

  async describePluginWorkspace(pluginRoot, taskWorkspace, taskId) {
    assert.ok(this.executorBinary, 'Cloud Executor binary is not ready')
    assert.ok(this.remoteExecutorEnv, 'Cloud Executor environment is not initialized')
    const output = commandOutput(
      this.executorBinary,
      ['plugin-workspace', 'describe', '--plugin-root', pluginRoot, '--listing-type', 'plugin'],
      {
        cwd: pluginRoot,
        env: {
          ...this.remoteExecutorEnv,
          AUTH_TOKEN: this.authToken,
          WEGENT_TASK_ID: String(taskId),
          WEGENT_TASK_WORKSPACE: taskWorkspace,
        },
      }
    )
    const marker = output.split(/\r?\n/).find(line => line.startsWith('[WEGENT_PLUGIN_RESULT]'))
    assert.ok(marker, 'Cloud Plugin Creator did not emit a Task workspace result')
    return JSON.parse(marker.slice('[WEGENT_PLUGIN_RESULT]'.length))
  }

  async publishPluginWorkspace(pluginRoot, taskWorkspace, taskId, request) {
    assert.ok(this.executorBinary, 'Cloud Executor binary is not ready')
    assert.ok(this.remoteExecutorEnv, 'Cloud Executor environment is not initialized')
    const output = commandOutput(
      this.executorBinary,
      [
        'plugin-workspace',
        'publish',
        '--plugin-root',
        pluginRoot,
        '--listing-type',
        'plugin',
        '--request-base64',
        Buffer.from(JSON.stringify(request), 'utf8').toString('base64'),
      ],
      {
        cwd: pluginRoot,
        env: {
          ...this.remoteExecutorEnv,
          AUTH_TOKEN: this.authToken,
          WEGENT_TASK_ID: String(taskId),
          WEGENT_TASK_WORKSPACE: taskWorkspace,
        },
      }
    )
    const marker = output.split(/\r?\n/).find(line => line.startsWith('[WEGENT_PLUGIN_RESULT]'))
    assert.ok(marker, 'Cloud Plugin Creator publication did not emit a result')
    return JSON.parse(marker.slice('[WEGENT_PLUGIN_RESULT]'.length))
  }

  async createPluginWorkspaceTask({
    message = PLUGIN_CREATOR_PROMPT,
    title = 'Cloud Plugin Creator E2E',
    workspacePath: providedWorkspace,
  } = {}) {
    const teams = await fetchJson(`${this.backendUrl}/api/teams?page=1&limit=100`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    const team = teams.items?.[0]
    assert.ok(team?.id, 'Cloud Plugin Creator E2E requires a Team fixture')
    assert.ok(this.remoteCodexHome, 'Cloud Executor Codex home is not initialized')
    const workspacePath =
      providedWorkspace ??
      join(
        dirname(this.remoteCodexHome),
        'Documents',
        'Codex',
        'plugin-workspace-publication',
        `${process.pid}-${Date.now()}`
      )
    await mkdir(workspacePath, { recursive: true })
    const task = await fetchJson(`${this.backendUrl}/api/runtime-work/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deviceId: CLOUD_DEVICE_ID,
        workspacePath,
        teamId: team.id,
        runtime: 'codex',
        message,
        title,
        additionalSkills: [{ name: 'wework-plugin-creator', namespace: 'codex', is_public: false }],
        modelId: CLOUD_PUBLIC_MODEL_NAME,
        modelType: 'public',
        modelOptions: CLOUD_PUBLIC_MODEL_OPTIONS,
        modelSelection: {
          modelName: CLOUD_PUBLIC_MODEL_NAME,
          modelType: 'public',
          options: CLOUD_PUBLIC_MODEL_OPTIONS,
        },
      }),
    })
    assert.equal(task.accepted, true, `Cloud Plugin Creator task was rejected: ${task.error}`)
    assert.ok(task.taskId, 'Cloud Plugin Creator task did not return a runtime task ID')
    assert.equal(task.workspacePath, workspacePath)
    const address = {
      deviceId: task.deviceId,
      taskId: task.taskId,
      workspacePath: task.workspacePath,
    }
    await this.waitForRuntimeTask(address)
    return address
  }

  async waitForRuntimeTask(address) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
      const task = await this.runtimeTask(address.taskId)
      if (
        task?.workspacePath === address.workspacePath &&
        ['failed', 'cancelled'].includes(task.status)
      ) {
        throw new Error(`Cloud runtime task ${address.taskId} settled as ${task.status}`)
      }
      const active =
        task?.running === true || ['creating', 'queued', 'running'].includes(task?.status)
      if (task?.workspacePath === address.workspacePath && !active) return task
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    }
    const device = await this.device(CLOUD_DEVICE_ID).catch(() => null)
    throw new Error(
      `Cloud runtime task ${address.taskId} did not expose its workspace ` +
        `(device_status=${device?.status ?? 'unknown'})`
    )
  }

  async spawnExecutor(env, logPath) {
    if (this.validateExecutorLaunch) await this.validateExecutorLaunch(this.executorBinary, env)
    const executor = spawn(this.executorBinary, [], {
      cwd: weworkDir,
      env,
      // App mode keeps the owner IPC connection alive until fixture cleanup.
      stdio: [env.DEVICE_TYPE === 'app' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    executor.once('exit', (code, signal) => {
      void appendFile(logPath, `Executor exited: code=${code}, signal=${signal}\n`)
    })
    await Promise.all([
      appendProcessOutput(executor.stdout, logPath, executor),
      appendProcessOutput(executor.stderr, logPath, executor),
    ])
    return executor
  }

  async device(deviceId) {
    const devices = await this.devices()
    return devices.find(device => device.device_id === deviceId) ?? null
  }

  async setExecutorLatestVersion(version) {
    await runChecked(
      redisCliBinary(),
      [
        '-h',
        '127.0.0.1',
        '-p',
        String(this.redisPort),
        'SET',
        'executor:latest_version',
        JSON.stringify(version),
      ],
      { env: this.backendEnv }
    )
  }

  async devices() {
    // Exercise the public hybrid endpoint so Cloud E2E covers Rust routing and shared MySQL state.
    const devices = await fetchJson(`${this.backendUrl}/api/devices`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    return devices.items ?? []
  }

  async waitForConnectedAppDevice() {
    const startedAt = Date.now()
    while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
      const devices = await this.devices()
      const device = devices.find(
        candidate =>
          candidate.device_type === 'app' &&
          candidate.status === 'online' &&
          (this.remoteExecutorType !== 'app' ||
            candidate.app_device_id !== this.remoteExecutorEnv.WEGENT_APP_IPC_DEVICE_ID)
      )
      if (device) return device
      await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
    }
    throw new Error('The desktop local executor did not register as an app device')
  }

  async startDuplicateAppDeviceIdentity({ configureCodex = true } = {}) {
    const appDevice = await this.waitForConnectedAppDevice()
    assert.ok(appDevice.app_device_id, 'The real App registration must expose its IPC address')
    const contender = await this.startAppDeviceContender(
      appDevice.device_id,
      'duplicate-app-executor',
      {
        appDeviceId: appDevice.app_device_id,
        configureCodex,
      }
    )
    const { logPath } = contender
    this.duplicateAppContender = contender
    const startedAt = Date.now()
    let matching = []
    while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
      matching = (await this.devices()).filter(
        device =>
          device.device_type === 'app' &&
          device.app_device_id === appDevice.app_device_id &&
          device.status === 'online'
      )
      if (matching.length === 2) break
      await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
    }
    assert.equal(
      matching.length,
      2,
      `The second real App Executor did not register; see ${logPath}`
    )
    assert.equal(
      new Set(matching.map(device => device.execution_target_id)).size,
      2,
      'The real app Executors did not receive independent record-scoped routes'
    )
    assert.equal(new Set(matching.map(device => device.runtime_instance_id)).size, 2)
    assert.ok(matching.some(device => device.device_id === appDevice.device_id))
    assert.ok(
      matching.some(device => device.device_id.startsWith(`${appDevice.device_id}-`)),
      'The second installation must receive a derived Kind name'
    )
    return appDevice
  }

  async startAppDeviceContender(
    deviceId,
    label,
    { appDeviceId, runtimeInstanceId, configureCodex = true }
  ) {
    assert.ok(this.executorBinary, 'The real Executor binary is not ready')
    const name = `${label}-${process.pid}`
    const home = join(resultDir, `${name}-home`)
    const codexHome = join(home, 'codex')
    const logPath = join(resultDir, `${name}.log`)
    if (configureCodex) {
      await writeCodexConfig(codexHome, this.modelServerUrl)
    } else {
      await mkdir(codexHome, { recursive: true })
    }
    const env = this.executorEnv({
      deviceId,
      deviceName: 'Wework E2E Duplicate App Device',
      deviceType: 'app',
      home,
      codexHome,
      logFile: `${name}-runtime.log`,
    })
    if (!configureCodex) {
      const claudeHome = join(home, 'claude')
      await mkdir(claudeHome, { recursive: true })
      env.WEGENT_CLAUDE_HOME = claudeHome
      delete env.OPENAI_API_KEY
      delete env.WEWORK_E2E_MODEL_API_KEY
    }
    env.WEGENT_APP_IPC_DEVICE_ID = appDeviceId
    if (runtimeInstanceId) env.WEGENT_RUNTIME_INSTANCE_ID = runtimeInstanceId
    if (this.validateExecutorLaunch) await this.validateExecutorLaunch(this.executorBinary, env)
    const executor = spawn(this.executorBinary, [], {
      cwd: weworkDir,
      env,
      // App mode owns a real IPC stdio connection and exits when its input closes.
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    this.generatedRemoteExecutors.push(executor)
    await Promise.all([
      appendProcessOutput(executor.stdout, logPath, executor),
      appendProcessOutput(executor.stderr, logPath, executor),
    ])
    return { executor, home, logPath }
  }

  async waitForDeviceType(deviceId, expectedType) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
      const devices = await this.devices()
      const matching = devices.filter(device => device.device_id === deviceId)
      if (
        matching.length === 1 &&
        matching[0].device_type === expectedType &&
        matching[0].status === 'online'
      ) {
        return matching[0]
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
    }
    throw new Error(`Device ${deviceId} did not become an online ${expectedType} device`)
  }

  async worktreeCapabilities(deviceId = CLOUD_DEVICE_ID) {
    return fetchJson(`${this.backendUrl}/api/runtime-work/worktrees/capabilities`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ deviceId }),
    })
  }

  async worktreePreflight(sourcePath, ref = null, deviceId = CLOUD_DEVICE_ID) {
    return fetchJson(`${this.backendUrl}/api/runtime-work/worktrees/preflight`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        deviceId,
        sourcePath,
        ...(ref ? { ref } : {}),
      }),
    })
  }

  async runtimeWork() {
    return fetchJson(`${this.backendUrl}/api/runtime-work`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
  }

  get runtimeWorkspaceRoot() {
    const root = this.remoteExecutorEnv?.LOCAL_WORKSPACE_ROOT
    assert.ok(root, 'The cloud Executor workspace root is not configured')
    return root
  }

  async runtimeTask(taskId) {
    const work = await this.runtimeWork()
    const workspaces = [
      ...(work.projects ?? []).flatMap(project => project.deviceWorkspaces ?? []),
      ...(work.chats ?? []),
    ]
    return workspaces
      .flatMap(workspace => workspace.tasks ?? [])
      .find(task => task.taskId === taskId)
  }

  async updateRuntimeSettings(settings, deviceId = CLOUD_DEVICE_ID) {
    return fetchJson(
      `${this.backendUrl}/api/devices/${encodeURIComponent(deviceId)}/runtime-settings`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${this.authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(settings),
      }
    )
  }

  async runtimeSettings(deviceId = CLOUD_DEVICE_ID) {
    return fetchJson(
      `${this.backendUrl}/api/devices/${encodeURIComponent(deviceId)}/runtime-settings`,
      {
        headers: { Authorization: `Bearer ${this.authToken}` },
      }
    )
  }

  terminalSessionRecords() {
    const keys = commandOutput(redisCliBinary(), [
      '-p',
      String(this.redisPort),
      '--raw',
      '--scan',
      '--pattern',
      'terminal_session:*',
    ])
      .split(/\r?\n/u)
      .map(value => value.trim())
      .filter(Boolean)
    return keys.map(key => {
      const serialized = commandOutput(redisCliBinary(), [
        '-p',
        String(this.redisPort),
        '--raw',
        'GET',
        key,
      ])
      return JSON.parse(serialized)
    })
  }

  async revokeTerminalSession(sessionId) {
    assert.match(
      sessionId,
      /^[A-Za-z0-9:_-]+$/u,
      'The terminal session ID is not safe for the Redis fixture'
    )
    const subscriberCount = Number(
      commandOutput(redisCliBinary(), [
        '-p',
        String(this.redisPort),
        '--raw',
        'EVAL',
        "redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]); return redis.call('PUBLISH', ARGV[3], ARGV[4])",
        '1',
        `terminal_session:${sessionId}`,
        '{"revoked":true}',
        '3600',
        'terminal_session:invalidations',
        `revoke|${sessionId}`,
      ])
    )
    assert.ok(
      Number.isInteger(subscriberCount) && subscriberCount >= 1,
      'No Backend was subscribed to terminal-session revocations'
    )
    await waitForLogPattern(
      join(resultDir, 'backend-rs-logs', 'info.log'),
      new RegExp(`terminal session revocation applied session_id="${sessionId}"`)
    )
  }

  async restartCloudExecutor({ beforeSpawn, version, shutdown } = {}) {
    assert.ok(this.remoteExecutorEnv, 'The cloud Executor environment is not initialized')
    const previousDevice = await this.device(CLOUD_DEVICE_ID)
    assert.ok(previousDevice, 'The cloud Executor is not registered')
    const previousInstanceId = previousDevice.runtime_instance_id
    const previousLog = await readFile(this.remoteExecutorLogPath, 'utf8').catch(() => '')
    if (shutdown === 'forced') {
      // Codex owns a separate process group. Freeze its stdin reader before
      // killing the Executor so it cannot settle the turn while the pipe closes.
      const identity = readNativeProcessIdentity(this.remoteExecutor.pid)
      assert.ok(identity, 'The cloud Executor exited before the injected crash')
      const snapshot = captureOwnedProcessSnapshot(identity)
      await crashOwnedProcessTree(this.remoteExecutor, snapshot)
    } else {
      if (shutdown === 'graceful') {
        await stopProcess(this.remoteExecutor, { gracefulOnly: true })
        assert.equal(
          this.remoteExecutor.exitCode,
          0,
          'The cloud Executor did not shut down cleanly'
        )
      }
      await stopProcessGroup(this.remoteExecutor)
    }
    await this.waitForDeviceStatus(CLOUD_DEVICE_ID, 'offline', this.remoteExecutorLogPath)
    await beforeSpawn?.()
    this.remoteExecutor = await this.spawnExecutor(
      version
        ? { ...this.remoteExecutorEnv, WEGENT_EXECUTOR_VERSION: version }
        : this.remoteExecutorEnv,
      this.remoteExecutorLogPath
    )
    const device = await this.waitForDeviceStatus(
      CLOUD_DEVICE_ID,
      'online',
      this.remoteExecutorLogPath
    )
    assert.equal(
      device.runtime_instance_id,
      previousInstanceId,
      'Restarting the same cloud Executor home changed its stable runtime identity'
    )
    return {
      previousInstanceId,
      runtimeInstanceId: device.runtime_instance_id,
      logOffset: previousLog.length,
    }
  }

  armSandboxRestart() {
    const start = Promise.withResolvers()
    const proceed = Promise.withResolvers()
    const pending = {
      start,
      proceed,
      complete: null,
    }
    this.pendingSandboxRestart = pending
    return {
      allowShutdown: start.resolve,
      allowStartup: proceed.resolve,
      async finish() {
        start.resolve()
        proceed.resolve()
        return pending.complete
      },
    }
  }

  acceptSandboxRestart(sandboxId) {
    assert.equal(sandboxId, MANAGED_CLOUD_SANDBOX_ID, 'The request did not target the sandbox')
    const pending = this.pendingSandboxRestart
    assert.ok(pending && !pending.complete, 'Unexpected or duplicate sandbox restart request')
    pending.complete = this.cycleSandboxExecutors(pending)
    // The flow awaits the process transition after observing the UI.
    void pending.complete.catch(() => {})
  }

  async cycleSandboxExecutors({ start, proceed }) {
    await start.promise
    const [primary, sibling] = await Promise.all([
      this.restartCloudExecutor({
        beforeSpawn: () => proceed.promise,
      }),
      (async () => {
        await this.stopRemoteDockerExecutorAndWaitOffline()
        await proceed.promise
        return this.resumeRemoteDockerExecutor()
      })(),
    ])
    return { primary, sibling }
  }

  sandboxRestartRequestCount() {
    return this.nevisSandboxService.restartRequests.length
  }

  async waitForSandboxRestartRequest(afterCount = 0) {
    return this.nevisSandboxService.waitForRestartRequest(afterCount)
  }

  async startGeneratedRemoteDevice({
    deviceId,
    deviceName,
    authToken,
    deviceType = 'remote',
    interactiveSessions = null,
  }) {
    assert.ok(this.executorBinary, 'Remote executor binary is not ready')
    const home = join(resultDir, `generated-remote-device-${deviceId}`)
    const codexHome = join(home, 'codex')
    const logPath = join(resultDir, `generated-remote-device-${deviceId}.log`)
    await writeCodexConfig(codexHome, this.modelServerUrl)
    const env = this.executorEnv({
      deviceId,
      deviceName,
      deviceType,
      home,
      codexHome,
      logFile: `generated-remote-device-${deviceId}-runtime.log`,
      authToken,
    })
    if (interactiveSessions) {
      env.DEVICE_CODE_SERVER_ENABLED = String(interactiveSessions.codeServer)
      env.DEVICE_TERMINAL_ENABLED = String(interactiveSessions.terminal)
    }
    delete env.WEGENT_APP_IPC_DEVICE_ID
    if (this.validateExecutorLaunch) await this.validateExecutorLaunch(this.executorBinary, env)
    const executor = spawn(this.executorBinary, [], {
      cwd: weworkDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    this.generatedRemoteExecutors.push(executor)
    await Promise.all([
      appendProcessOutput(executor.stdout, logPath, executor),
      appendProcessOutput(executor.stderr, logPath, executor),
    ])
    await this.waitForDevice(deviceId, logPath)
    return { home, logPath, executor }
  }

  async createOfflineLocalSidebarAlias() {
    const app = await this.waitForConnectedAppDevice()
    assert.ok(app.app_device_id, 'The local App must expose its IPC address')
    assert.notEqual(
      app.app_device_id,
      app.device_id,
      'The IPC address must differ from the App registration id'
    )
    const { logPath, executor } = await this.startGeneratedRemoteDevice({
      deviceId: app.app_device_id,
      deviceName: 'Wework E2E historical local alias',
      authToken: this.authToken,
    })
    const waitForAliasStatus = async (status, runtimeInstanceId) => {
      const startedAt = Date.now()
      while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
        const matching = (await this.devices()).filter(
          device =>
            device.device_type === 'remote' &&
            device.device_id === app.app_device_id &&
            (!runtimeInstanceId || device.runtime_instance_id === runtimeInstanceId)
        )
        if (matching.length === 1 && matching[0].status === status) return matching[0]
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      throw new Error(`The real sidebar alias fixture did not become ${status}; see ${logPath}`)
    }
    const historical = await waitForAliasStatus('online')
    assert.ok(historical?.runtime_instance_id, 'The historical alias must own a real runtime')
    assert.notEqual(historical.runtime_instance_id, app.runtime_instance_id)
    const assertOriginalAppRegistration = async () => {
      const current = (await this.devices()).find(device => device.id === app.id)
      assert.ok(current, 'The original App registration must remain present')
      assert.equal(current.device_id, app.device_id)
      assert.equal(current.app_device_id, app.app_device_id)
      assert.equal(current.runtime_instance_id, app.runtime_instance_id)
      assert.equal(current.status, 'online')
    }
    await assertOriginalAppRegistration()
    await stopProcessGroup(executor)
    await waitForAliasStatus('offline', historical.runtime_instance_id)
    await assertOriginalAppRegistration()
    return historical
  }

  async waitForRunnerCatalog(deviceRecordId) {
    // Registration precedes model discovery; preserve a real catalog before disconnecting.
    await waitForBoardValue(
      async () => {
        const environments = await fetchJson(
          `${this.backendUrl}/api/v1/resources/execution-environments`,
          {
            headers: { Authorization: `Bearer ${this.authToken}` },
            signal: AbortSignal.timeout(DEFAULT_STEP_TIMEOUT_MS),
          }
        )
        const catalog = environments.find(device => device.id === String(deviceRecordId))
        return catalog?.models.some(model => model.runtime === 'codex' && model.is_default) === true
      },
      true,
      `Executor ${deviceRecordId} must publish its default Codex model before disconnecting`,
      WORKBENCH_READY_TIMEOUT_MS
    )
  }

  async seedCloudProtocolModels() {
    const items = [
      ...CLOUD_MODEL_CASES.map(model => ({
        name: model.optionIds[0],
        env: {
          model: model.protocol === 'anthropic' ? 'claude' : 'openai',
          model_id: model.modelId,
          base_url: `${this.modelServerUrl}/v1`,
          api_key: MODEL_API_KEY,
          ...(model.reasoning ? { thinking_config: { reasoning: model.reasoning } } : {}),
        },
        is_active: true,
        wework_available: true,
        protocol:
          model.protocol === 'responses'
            ? 'openai-responses'
            : model.protocol === 'chat'
              ? 'openai'
              : 'anthropic-messages',
        ...(model.protocol === 'responses'
          ? { api_format: 'responses' }
          : model.protocol === 'chat'
            ? { api_format: 'chat/completions' }
            : {}),
      })),
      {
        name: CLOUD_PUBLIC_MODEL_NAME,
        env: {
          model: 'openai',
          model_id: 'desktop-e2e-public-upstream-model',
          base_url: `${this.modelServerUrl}/v1`,
          api_key: MODEL_API_KEY,
        },
        is_active: true,
        wework_available: true,
        protocol: 'openai-responses',
        api_format: 'responses',
      },
    ]
    const seeded = await fetchJson(`${this.backendUrl}/api/models/batch`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(items),
    })
    const savedModels = [...seeded.created, ...seeded.updated]
    for (const model of CLOUD_MODEL_CASES.filter(candidate => candidate.requestMode)) {
      const saved = savedModels.find(candidate => candidate.name === model.optionIds[0])
      assert.ok(saved?.id, `The public cloud model ${model.optionIds[0]} was not seeded`)
      const url = `${this.backendUrl}/api/models/${saved.id}`
      const headers = {
        Authorization: `Bearer ${this.authToken}`,
        'Content-Type': 'application/json',
      }
      await fetchJson(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          config: {
            ...saved.config,
            codex_request_mode: model.requestMode,
            max_output_tokens: 4321,
          },
        }),
      })
    }
  }

  async seedCloudVisionSidecarModels() {
    const headers = {
      Authorization: `Bearer ${this.authToken}`,
      'Content-Type': 'application/json',
    }
    const createModel = model =>
      fetchJson(`${this.backendUrl}/api/v1/namespaces/default/models`, {
        method: 'POST',
        headers,
        body: JSON.stringify(model),
      })

    await createModel({
      apiVersion: 'agent.wecode.io/v1',
      kind: 'Model',
      metadata: {
        name: 'desktop-e2e-cloud-vision-sidecar',
        namespace: 'default',
        displayName: 'Desktop E2E Cloud Vision Sidecar',
      },
      spec: {
        modelConfig: {
          env: {
            model: 'openai',
            model_id: CLOUD_VISION_SIDECAR_CASE.sidecarModelId,
            base_url: `${this.modelServerUrl}/v1`,
            api_key: MODEL_API_KEY,
          },
        },
        protocol: 'openai',
        apiFormat: 'chat/completions',
        modelType: 'llm',
        isWeworkAvailable: true,
        modelCapabilities: {
          supportsImage: true,
        },
      },
    })

    const unifiedModels = await fetchJson(
      `${this.backendUrl}/api/models/unified?include_config=true&scope=all&model_category_type=llm&client_origin=wework`,
      { headers }
    )
    const sidecar = unifiedModels.data?.find(
      model => model.name === 'desktop-e2e-cloud-vision-sidecar' && model.type === 'user'
    )
    assert.ok(sidecar, 'The cloud vision sidecar fixture was not returned by model aggregation')
    assert.equal(
      typeof sidecar.resourceUserId,
      'number',
      'The cloud vision sidecar fixture did not expose its resource owner'
    )

    await createModel({
      apiVersion: 'agent.wecode.io/v1',
      kind: 'Model',
      metadata: {
        name: CLOUD_VISION_SIDECAR_CASE.mainOptionId,
        namespace: 'default',
        displayName: CLOUD_VISION_SIDECAR_CASE.mainLabel,
      },
      spec: {
        modelConfig: {
          env: {
            model: 'openai',
            model_id: CLOUD_VISION_SIDECAR_CASE.mainModelId,
            base_url: `${this.modelServerUrl}/v1`,
            api_key: MODEL_API_KEY,
          },
          visionSidecarModel: {
            modelName: sidecar.name,
            modelType: sidecar.type,
            namespace: sidecar.namespace,
            resourceUserId: sidecar.resourceUserId,
            apiFormat: 'openai-chat-completions',
          },
        },
        protocol: 'openai-responses',
        apiFormat: 'responses',
        modelType: 'llm',
        isWeworkAvailable: true,
      },
    })

    await createModel({
      apiVersion: 'agent.wecode.io/v1',
      kind: 'Model',
      metadata: {
        name: CLOUD_MULTIMODAL_VISION_CASE.mainOptionId,
        namespace: 'default',
        displayName: CLOUD_MULTIMODAL_VISION_CASE.mainLabel,
      },
      spec: {
        modelConfig: {
          env: {
            model: 'openai',
            model_id: CLOUD_MULTIMODAL_VISION_CASE.mainModelId,
            base_url: `${this.modelServerUrl}/v1`,
            api_key: MODEL_API_KEY,
          },
        },
        protocol: 'openai-responses',
        apiFormat: 'responses',
        modelType: 'llm',
        isWeworkAvailable: true,
        modelCapabilities: {
          supportsImage: true,
        },
      },
    })
  }

  async setCodexUpstreamProtocol(protocol) {
    await setMatrixUpstreamProtocol(this.remoteCodexHome, protocol)
    await this.restartCloudExecutor()
  }

  async waitForDevice(deviceId, logPath) {
    await this.waitForDeviceStatus(deviceId, 'online', logPath)
  }

  async waitForDeviceStatus(deviceId, expectedStatus, logPath) {
    const deadline = Date.now() + WORKBENCH_READY_TIMEOUT_MS
    let interval = 250
    let lastStatus
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${this.backendUrl}/api/devices`, {
          headers: { Authorization: `Bearer ${this.authToken}` },
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        })
        if (response.ok) {
          const devices = await response.json()
          const device = devices.items?.find(item => item.device_id === deviceId)
          lastStatus = device?.status
          if (lastStatus === expectedStatus) return device
        }
      } catch {
        // The backend may briefly reset a readiness connection while executors register.
      }
      const remaining = deadline - Date.now()
      if (remaining > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(interval, remaining)))
        interval = Math.min(interval * 2, 2000)
      }
    }
    throw new Error(
      `Real ${deviceId} executor did not reach ${expectedStatus} (last status: ${lastStatus ?? 'unavailable'}); see ${logPath}`
    )
  }

  async stopRemoteDockerExecutorAndWaitOffline() {
    assert.ok(this.remoteDockerExecutor, 'Remote Docker executor is not running')
    const remoteDockerExecutor = this.remoteDockerExecutor
    this.remoteDockerExecutor = null
    await stopProcessGroup(remoteDockerExecutor)
    await this.waitForDeviceStatus(
      REMOTE_DOCKER_DEVICE_ID,
      'offline',
      this.remoteDockerExecutorLogPath
    )
  }

  async resumeRemoteDockerExecutor() {
    assert.equal(this.remoteDockerExecutor, null, 'The remote executor must be offline')
    const previous = await this.device(REMOTE_DOCKER_DEVICE_ID)
    assert.ok(previous?.runtime_instance_id, 'The remote executor must retain its installation')
    this.remoteDockerExecutor = await this.spawnExecutor(
      this.remoteDockerExecutorEnv,
      this.remoteDockerExecutorLogPath
    )
    const current = await this.waitForDeviceStatus(
      REMOTE_DOCKER_DEVICE_ID,
      'online',
      this.remoteDockerExecutorLogPath
    )
    assert.equal(current.runtime_instance_id, previous.runtime_instance_id)
    assert.equal(current.id, previous.id)
    return current
  }

  async waitForWorkspaceRemoved(workspacePath) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < DEFAULT_STEP_TIMEOUT_MS) {
      const response = await fetch(`${this.backendUrl}/api/runtime-work`, {
        headers: { Authorization: `Bearer ${this.authToken}` },
      })
      if (response.ok) {
        const work = await response.json()
        const stillPresent = work.workspaces?.some(
          workspace => workspace.workspacePath === workspacePath
        )
        if (!stillPresent) return
      }
      await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
    }
    throw new Error('The real cloud backend still returned the removed project')
  }

  async cancelRunningTasks() {
    if (!this.backendUrl || !this.authToken) return
    const cleanupStartedAt = Date.now()
    console.log('[desktop-e2e-cloud-cleanup]', { stage: 'list-running-tasks', status: 'started' })
    const work = await fetchJson(`${this.backendUrl}/api/runtime-work`, {
      headers: { Authorization: `Bearer ${this.authToken}` },
    })
    console.log('[desktop-e2e-cloud-cleanup]', {
      stage: 'list-running-tasks',
      status: 'completed',
      elapsedMs: Date.now() - cleanupStartedAt,
    })
    const workspaces = [
      ...(work.projects ?? []).flatMap(project => project.deviceWorkspaces ?? []),
      ...(work.chats ?? []),
    ]
    const runningTasks = workspaces.flatMap(workspace =>
      (workspace.tasks ?? [])
        .filter(task => task.running)
        .map(task => ({
          deviceId: workspace.deviceId,
          taskId: task.taskId,
          workspacePath: task.workspacePath,
        }))
    )
    const cancelStartedAt = Date.now()
    console.log('[desktop-e2e-cloud-cleanup]', {
      stage: 'cancel-running-tasks',
      status: 'started',
      count: runningTasks.length,
    })
    await Promise.all(
      runningTasks.map(address =>
        fetchJson(`${this.backendUrl}/api/runtime-work/cancel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(address),
        })
      )
    )
    console.log('[desktop-e2e-cloud-cleanup]', {
      stage: 'cancel-running-tasks',
      status: 'completed',
      elapsedMs: Date.now() - cancelStartedAt,
    })
  }

  async stop() {
    try {
      await this.cancelRunningTasks()
    } catch (error) {
      await appendFile(
        this.remoteExecutorLogPath,
        `Cloud E2E cleanup could not cancel running tasks: ${String(error)}\n`
      )
    }
    await stopProcessGroup(this.remoteExecutor)
    await stopProcessGroup(this.remoteDockerExecutor)
    await Promise.all(this.generatedRemoteExecutors.map(executor => stopProcessGroup(executor)))
    await this.stopBackend()
    if (this.ipcDirectory) {
      await rm(this.ipcDirectory, { recursive: true, force: true })
      this.ipcDirectory = null
      this.fixtureRoot = null
    }
    await this.pluginObjectStorage?.stop()
    await this.nevisSandboxService?.stop()
    await stopProcess(this.redis)
    await stopProcessGroup(this.mysql)
  }
}

async function verifyLocalExecutorUsesCloudSocketUrl(control, cloudEnvironment) {
  assert.notEqual(
    cloudEnvironment.socketUrl,
    cloudEnvironment.backendUrl,
    'Cloud E2E must use distinct backend and socket URLs'
  )
  const startedAt = Date.now()
  let executorLog = null
  while (Date.now() - startedAt < WORKBENCH_READY_TIMEOUT_MS) {
    executorLog = JSON.parse(await control.command('getLocalExecutorLog', 'body'))
    if (
      executorLog.backendUrl === cloudEnvironment.backendUrl &&
      executorLog.socketUrl === cloudEnvironment.socketUrl
    ) {
      return
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  assert.deepEqual(
    {
      backendUrl: executorLog?.backendUrl ?? null,
      socketUrl: executorLog?.socketUrl ?? null,
    },
    {
      backendUrl: cloudEnvironment.backendUrl,
      socketUrl: cloudEnvironment.socketUrl,
    },
    'Local executor did not apply the server-downlinked socket URL'
  )
}

export {
  LocalNevisSandboxService,
  RealCloudEnvironment,
  startRedisServer,
  startMysqlServer,
  verifyLocalExecutorUsesCloudSocketUrl,
}
