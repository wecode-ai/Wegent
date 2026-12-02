import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const rexWorkspaceSessionPromises = new Map<string, Promise<RexWorkspaceSession>>()

interface RexWorkspaceSession {
  sessionId: string
  windowId?: string
}

interface RexWorkspaceLauncherDependencies {
  launchApplication: (applicationPath: string, workspacePath?: string) => Promise<void>
  pathExists: (path: string) => Promise<boolean>
}

export async function launchMacRexWorkspace(
  applicationPath: string,
  workspacePath: string,
  dependencies: RexWorkspaceLauncherDependencies
): Promise<void> {
  const rexCli = await resolveRexCli(dependencies)
  if (!rexCli) {
    await dependencies.launchApplication(applicationPath, workspacePath)
    throw new Error('Rex CLI was not found; workspace session activation is unavailable')
  }

  const server = await resolveRexServer(rexCli)
  await dependencies.launchApplication(applicationPath)
  const resolvedWorkspacePath = resolve(workspacePath)
  const label = rexWorkspaceSessionLabel(resolvedWorkspacePath)
  const session = await resolveRexWorkspaceSession(rexCli, server, resolvedWorkspacePath, label)
  await selectRexWorkspaceSession(rexCli, server, session)
}

function rexWorkspaceSessionLabel(workspacePath: string): string {
  const resolvedWorkspacePath = resolve(workspacePath)
  const projectName =
    basename(resolvedWorkspacePath)
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'workspace'
  const pathHash = createHash('sha256').update(resolvedWorkspacePath).digest('hex').slice(0, 6)
  return `[Wework]${projectName} (${pathHash})`
}

async function resolveRexWorkspaceSession(
  rexCli: string,
  server: string,
  workspacePath: string,
  label: string
): Promise<RexWorkspaceSession> {
  const sessionKey = `${server}\0${label}`
  const existing = rexWorkspaceSessionPromises.get(sessionKey)
  if (existing) return existing
  const pending = (async () => {
    const sessions = await listRexSessions(rexCli, server)
    const session = sessions.find(candidate => candidate.label === label)
    if (session) return { sessionId: session.sessionId }
    return createRexWorkspaceSession(rexCli, server, workspacePath, label)
  })()
  rexWorkspaceSessionPromises.set(sessionKey, pending)
  try {
    return await pending
  } finally {
    rexWorkspaceSessionPromises.delete(sessionKey)
  }
}

async function createRexWorkspaceSession(
  rexCli: string,
  server: string,
  workspacePath: string,
  label: string
): Promise<RexWorkspaceSession> {
  const { stdout } = await rexExec(
    rexCli,
    server,
    ['new', label, '--cwd', workspacePath, '--json'],
    10_000
  )
  const parsed: unknown = JSON.parse(stdout)
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Rex returned an invalid session response')
  }
  const sessionId = 'session_id' in parsed ? parsed.session_id : undefined
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('Rex did not return a session ID')
  }
  const initialWindows = 'initial_windows' in parsed ? parsed.initial_windows : undefined
  const windowId =
    Array.isArray(initialWindows) && initialWindows[0] && typeof initialWindows[0] === 'object'
      ? initialWindows[0].window_id
      : undefined
  return {
    sessionId,
    windowId: typeof windowId === 'string' && windowId ? windowId : undefined,
  }
}

async function listRexSessions(
  rexCli: string,
  server: string
): Promise<Array<{ sessionId: string; label: string }>> {
  const { stdout } = await rexExec(rexCli, server, ['ls', '--json'], 5_000)
  const parsed: unknown = JSON.parse(stdout)
  const sessions =
    parsed && typeof parsed === 'object' && 'sessions' in parsed ? parsed.sessions : undefined
  if (!Array.isArray(sessions)) {
    throw new Error('Rex session listing did not include sessions')
  }
  return sessions.flatMap(session => {
    if (!session || typeof session !== 'object') return []
    const sessionId = 'session_id' in session ? session.session_id : undefined
    const label = 'label' in session ? session.label : undefined
    return typeof sessionId === 'string' && typeof label === 'string' ? [{ sessionId, label }] : []
  })
}

async function selectRexWorkspaceSession(
  rexCli: string,
  server: string,
  session: RexWorkspaceSession
): Promise<void> {
  const clientId = await waitForRexAppClient(rexCli, server)
  try {
    await rexExec(
      rexCli,
      server,
      [
        '-C',
        clientId,
        'do',
        'session.select',
        `session_id=${session.sessionId}`,
        ...(session.windowId ? [`window_id=${session.windowId}`] : []),
      ],
      8_000
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Rex session activation failed: ${detail}`, { cause: error })
  }
}

async function waitForRexAppClient(rexCli: string, server: string): Promise<string> {
  const deadline = Date.now() + 5_000
  let discoveryError: unknown
  let listedClients = false
  let ambiguity: string | undefined
  while (Date.now() < deadline) {
    try {
      const { stdout } = await rexExec(rexCli, server, ['client', 'ls', '--json'], 3_000)
      const parsed: unknown = JSON.parse(stdout)
      const clients =
        parsed && typeof parsed === 'object' && 'clients' in parsed ? parsed.clients : undefined
      if (!Array.isArray(clients)) {
        throw new Error('Rex client listing did not include clients')
      }
      listedClients = true
      const appClients = clients.filter(
        client =>
          client &&
          typeof client === 'object' &&
          (!('connection_state' in client) || client.connection_state !== 'lost') &&
          'info' in client &&
          client.info &&
          typeof client.info === 'object' &&
          'kind' in client.info &&
          client.info.kind === 'app' &&
          'platform' in client.info &&
          client.info.platform === 'macos' &&
          'client_id' in client &&
          typeof client.client_id === 'string'
      )
      const localAppClient = appClients.find(isLocalRexClient)
      const clientsWithPrincipal = appClients.filter(
        client => client && typeof client === 'object' && 'principal' in client
      )
      let appClient = localAppClient
      ambiguity = undefined
      if (!appClient) {
        if (clientsWithPrincipal.length > 0) {
          ambiguity = 'no Rex app client matches this Mac'
        } else if (appClients.length > 1) {
          ambiguity = 'multiple Rex app clients are connected without device identity'
        } else {
          appClient = appClients[0]
        }
      }
      if (appClient && typeof appClient === 'object' && 'client_id' in appClient) {
        return String(appClient.client_id)
      }
    } catch (error) {
      discoveryError = error
      // The app may still be starting while the selected server accepts clients.
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  if (ambiguity) {
    throw new Error(`Rex app client is ambiguous: ${ambiguity}`)
  }
  if (discoveryError && !listedClients) {
    const detail = discoveryError instanceof Error ? discoveryError.message : String(discoveryError)
    throw new Error(`Rex app client discovery failed: ${detail}`, { cause: discoveryError })
  }
  throw new Error('Rex app client is not connected')
}

function isLocalRexClient(client: unknown): boolean {
  if (!client || typeof client !== 'object' || !('principal' in client)) return false
  const principal = client.principal
  if (!principal || typeof principal !== 'object') return false
  if ('transport' in principal && principal.transport !== 'unix') return false
  if ('uid' in principal) {
    const uid = process.getuid?.()
    if (typeof uid === 'number' && typeof principal.uid === 'number' && principal.uid !== uid) {
      return false
    }
  }
  return true
}

async function resolveRexServer(rexCli: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(rexCli, ['whoami', '--json'], {
      timeout: 5_000,
      env: rexProcessEnvironment(),
    })
    const parsed: unknown = JSON.parse(stdout)
    const endpoint =
      parsed && typeof parsed === 'object' && 'endpoint' in parsed ? parsed.endpoint : undefined
    if (typeof endpoint === 'string' && endpoint) return endpoint
    throw new Error('Rex whoami did not return a server endpoint')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Rex server is not available: ${detail}`, { cause: error })
  }
}

async function resolveRexCli(
  dependencies: RexWorkspaceLauncherDependencies
): Promise<string | null> {
  const configured = process.env.REX_BIN_DIR?.trim()
  if (configured) {
    const candidate = join(configured, 'rex')
    if (await dependencies.pathExists(candidate)) return candidate
  }

  const applicationSupportCli = join(
    homedir(),
    'Library',
    'Application Support',
    'com.superlogical.rex',
    'RexServer',
    'Versions',
    'Current',
    'Rex Server.app',
    'Contents',
    'MacOS',
    'rex'
  )
  if (await dependencies.pathExists(applicationSupportCli)) return applicationSupportCli

  try {
    const { stdout } = await execFileAsync('/usr/bin/which', ['rex'])
    const resolved = stdout.trim()
    if (resolved && (await dependencies.pathExists(resolved))) return resolved
  } catch {
    // Fall back to opening the app when its CLI is unavailable.
  }

  return null
}

async function rexExec(
  rexCli: string,
  server: string,
  args: string[],
  timeout: number
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(rexCli, ['-S', server, ...args], {
    timeout,
    env: rexProcessEnvironment(),
  })
}

function rexProcessEnvironment(): NodeJS.ProcessEnv {
  const environment = { ...process.env }
  delete environment.REX_SERVER
  return environment
}
