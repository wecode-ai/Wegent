import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface LocalWorkspaceOpenerAvailability {
  id: string
  category: string
  available: boolean
  label?: string
  iconDataUrl?: string
  shortcutError?: string
}

export type LocalWorkspaceOpenerIconLoader = (path: string) => Promise<string | null>

interface MacWorkspaceOpener {
  id: string
  label: string
  category: 'general' | 'terminal' | 'macOnly'
  bundleIds: string[]
  applicationNames: string[]
}

interface WindowsWorkspaceOpener {
  id: string
  label: string
  category: 'general' | 'terminal' | 'winOnly'
  environmentVariables: string[]
  commands: string[]
  commonDirectories: string[]
  executableNames: string[]
}

const MAC_OPENERS: MacWorkspaceOpener[] = [
  {
    id: 'vscode',
    label: 'VS Code',
    category: 'general',
    bundleIds: ['com.microsoft.VSCode'],
    applicationNames: ['Visual Studio Code'],
  },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    category: 'general',
    bundleIds: ['com.microsoft.VSCodeInsiders'],
    applicationNames: ['Visual Studio Code - Insiders'],
  },
  {
    id: 'vscodium',
    label: 'VSCodium',
    category: 'general',
    bundleIds: ['com.vscodium'],
    applicationNames: ['VSCodium'],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    category: 'general',
    bundleIds: ['com.todesktop.230313mzl4w4u92'],
    applicationNames: ['Cursor'],
  },
  {
    id: 'zed',
    label: 'Zed',
    category: 'general',
    bundleIds: ['dev.zed.Zed'],
    applicationNames: ['Zed'],
  },
  {
    id: 'neovide',
    label: 'Neovide',
    category: 'general',
    bundleIds: ['com.neovide.neovide'],
    applicationNames: ['Neovide'],
  },
  {
    id: 'emacs',
    label: 'Emacs',
    category: 'general',
    bundleIds: ['org.gnu.Emacs'],
    applicationNames: ['Emacs'],
  },
  {
    id: 'macvim',
    label: 'MacVim',
    category: 'general',
    bundleIds: ['org.vim.MacVim'],
    applicationNames: ['MacVim'],
  },
  {
    id: 'sublime-text',
    label: 'Sublime Text',
    category: 'general',
    bundleIds: ['com.sublimetext.4', 'com.sublimetext.3'],
    applicationNames: ['Sublime Text'],
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    category: 'general',
    bundleIds: ['com.exafunction.windsurf'],
    applicationNames: ['Windsurf'],
  },
  {
    id: 'intellij-idea',
    label: 'IntelliJ IDEA',
    category: 'general',
    bundleIds: ['com.jetbrains.intellij', 'com.jetbrains.intellij.ce'],
    applicationNames: ['IntelliJ IDEA', 'IntelliJ IDEA CE'],
  },
  {
    id: 'pycharm',
    label: 'PyCharm',
    category: 'general',
    bundleIds: ['com.jetbrains.pycharm', 'com.jetbrains.pycharm.ce'],
    applicationNames: ['PyCharm', 'PyCharm CE'],
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    category: 'general',
    bundleIds: ['com.jetbrains.WebStorm'],
    applicationNames: ['WebStorm'],
  },
  {
    id: 'goland',
    label: 'GoLand',
    category: 'general',
    bundleIds: ['com.jetbrains.goland'],
    applicationNames: ['GoLand'],
  },
  {
    id: 'clion',
    label: 'CLion',
    category: 'general',
    bundleIds: ['com.jetbrains.CLion'],
    applicationNames: ['CLion'],
  },
  {
    id: 'rider',
    label: 'Rider',
    category: 'general',
    bundleIds: ['com.jetbrains.rider'],
    applicationNames: ['Rider'],
  },
  {
    id: 'phpstorm',
    label: 'PhpStorm',
    category: 'general',
    bundleIds: ['com.jetbrains.PhpStorm'],
    applicationNames: ['PhpStorm'],
  },
  {
    id: 'android-studio',
    label: 'Android Studio',
    category: 'general',
    bundleIds: ['com.google.android.studio'],
    applicationNames: ['Android Studio'],
  },
  {
    id: 'bbedit',
    label: 'BBEdit',
    category: 'general',
    bundleIds: ['com.barebones.bbedit'],
    applicationNames: ['BBEdit'],
  },
  {
    id: 'nova',
    label: 'Nova',
    category: 'general',
    bundleIds: ['com.panic.Nova'],
    applicationNames: ['Nova'],
  },
  {
    id: 'rex',
    label: 'Rex',
    category: 'terminal',
    bundleIds: ['com.superlogical.rex'],
    applicationNames: ['Rex'],
  },
  {
    id: 'terminal',
    label: 'Terminal',
    category: 'terminal',
    bundleIds: ['com.apple.Terminal'],
    applicationNames: ['Terminal'],
  },
  {
    id: 'xcode',
    label: 'Xcode',
    category: 'macOnly',
    bundleIds: ['com.apple.dt.Xcode'],
    applicationNames: ['Xcode'],
  },
  {
    id: 'iterm2',
    label: 'iTerm2',
    category: 'macOnly',
    bundleIds: ['com.googlecode.iterm2'],
    applicationNames: ['iTerm'],
  },
  {
    id: 'ghostty',
    label: 'Ghostty',
    category: 'macOnly',
    bundleIds: ['com.mitchellh.ghostty'],
    applicationNames: ['Ghostty'],
  },
  {
    id: 'warp',
    label: 'Warp',
    category: 'macOnly',
    bundleIds: ['dev.warp.Warp-Stable'],
    applicationNames: ['Warp'],
  },
]

const WINDOWS_OPENERS: WindowsWorkspaceOpener[] = [
  {
    id: 'vscode',
    label: 'VS Code',
    category: 'general',
    environmentVariables: ['WEGENT_VSCODE_PATH'],
    commands: ['code'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/Microsoft VS Code'],
    executableNames: ['Code.exe'],
  },
  {
    id: 'vscode-insiders',
    label: 'VS Code Insiders',
    category: 'general',
    environmentVariables: ['WEGENT_VSCODE_INSIDERS_PATH'],
    commands: ['code-insiders'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/Microsoft VS Code Insiders'],
    executableNames: ['Code - Insiders.exe'],
  },
  {
    id: 'vscodium',
    label: 'VSCodium',
    category: 'general',
    environmentVariables: ['WEGENT_VSCODIUM_PATH'],
    commands: ['codium'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/VSCodium', '%ProgramFiles%/VSCodium'],
    executableNames: ['VSCodium.exe'],
  },
  {
    id: 'cursor',
    label: 'Cursor',
    category: 'general',
    environmentVariables: ['WEGENT_CURSOR_PATH'],
    commands: ['cursor'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/cursor'],
    executableNames: ['Cursor.exe'],
  },
  {
    id: 'zed',
    label: 'Zed',
    category: 'general',
    environmentVariables: ['WEGENT_ZED_PATH'],
    commands: ['zed'],
    commonDirectories: [
      '%LOCALAPPDATA%/Programs/Zed',
      '%LOCALAPPDATA%/Zed',
      '%ProgramFiles%/Zed',
      '%USERPROFILE%/scoop/apps/zed/current',
    ],
    executableNames: ['zed.exe', 'Zed.exe'],
  },
  {
    id: 'neovide',
    label: 'Neovide',
    category: 'general',
    environmentVariables: ['WEGENT_NEOVIDE_PATH'],
    commands: ['neovide'],
    commonDirectories: [
      '%LOCALAPPDATA%/Programs/Neovide',
      '%ProgramFiles%/Neovide',
      '%USERPROFILE%/scoop/apps/neovide/current',
    ],
    executableNames: ['neovide.exe', 'Neovide.exe'],
  },
  {
    id: 'emacs',
    label: 'Emacs',
    category: 'general',
    environmentVariables: ['WEGENT_EMACS_PATH'],
    commands: ['runemacs', 'emacs'],
    commonDirectories: [
      '%ProgramFiles%/Emacs/bin',
      '%ProgramFiles(x86)%/Emacs/bin',
      '%LOCALAPPDATA%/Programs/Emacs/bin',
      '%USERPROFILE%/scoop/apps/emacs/current/bin',
      '%USERPROFILE%/scoop/apps/emacs/current',
    ],
    executableNames: ['runemacs.exe', 'emacs.exe'],
  },
  {
    id: 'sublime-text',
    label: 'Sublime Text',
    category: 'general',
    environmentVariables: ['WEGENT_SUBLIME_TEXT_PATH'],
    commands: ['subl'],
    commonDirectories: ['%ProgramFiles%/Sublime Text', '%ProgramFiles(x86)%/Sublime Text'],
    executableNames: ['sublime_text.exe'],
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    category: 'general',
    environmentVariables: ['WEGENT_WINDSURF_PATH'],
    commands: ['windsurf'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/Windsurf'],
    executableNames: ['Windsurf.exe'],
  },
  {
    id: 'intellij-idea',
    label: 'IntelliJ IDEA',
    category: 'general',
    environmentVariables: ['WEGENT_INTELLIJ_IDEA_PATH'],
    commands: ['idea64', 'idea'],
    commonDirectories: [
      '%LOCALAPPDATA%/Programs/IntelliJ IDEA/bin',
      '%LOCALAPPDATA%/Programs/IntelliJ IDEA Community Edition/bin',
    ],
    executableNames: ['idea64.exe', 'idea.exe'],
  },
  {
    id: 'pycharm',
    label: 'PyCharm',
    category: 'general',
    environmentVariables: ['WEGENT_PYCHARM_PATH'],
    commands: ['pycharm'],
    commonDirectories: [
      '%LOCALAPPDATA%/Programs/PyCharm/bin',
      '%LOCALAPPDATA%/Programs/PyCharm Community Edition/bin',
    ],
    executableNames: ['pycharm64.exe', 'pycharm.exe'],
  },
  {
    id: 'webstorm',
    label: 'WebStorm',
    category: 'general',
    environmentVariables: ['WEGENT_WEBSTORM_PATH'],
    commands: ['webstorm'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/WebStorm/bin'],
    executableNames: ['webstorm64.exe', 'webstorm.exe'],
  },
  {
    id: 'goland',
    label: 'GoLand',
    category: 'general',
    environmentVariables: ['WEGENT_GOLAND_PATH'],
    commands: ['goland'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/GoLand/bin'],
    executableNames: ['goland64.exe', 'goland.exe'],
  },
  {
    id: 'clion',
    label: 'CLion',
    category: 'general',
    environmentVariables: ['WEGENT_CLION_PATH'],
    commands: ['clion'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/CLion/bin'],
    executableNames: ['clion64.exe', 'clion.exe'],
  },
  {
    id: 'rider',
    label: 'Rider',
    category: 'general',
    environmentVariables: ['WEGENT_RIDER_PATH'],
    commands: ['rider'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/Rider/bin'],
    executableNames: ['rider64.exe', 'rider.exe'],
  },
  {
    id: 'phpstorm',
    label: 'PhpStorm',
    category: 'general',
    environmentVariables: ['WEGENT_PHPSTORM_PATH'],
    commands: ['phpstorm'],
    commonDirectories: ['%LOCALAPPDATA%/Programs/PhpStorm/bin'],
    executableNames: ['phpstorm64.exe', 'phpstorm.exe'],
  },
  {
    id: 'android-studio',
    label: 'Android Studio',
    category: 'general',
    environmentVariables: ['WEGENT_ANDROID_STUDIO_PATH'],
    commands: [],
    commonDirectories: ['%ProgramFiles%/Android/Android Studio/bin'],
    executableNames: ['studio64.exe', 'studio.exe'],
  },
  {
    id: 'visual-studio',
    label: 'Visual Studio 2022',
    category: 'general',
    environmentVariables: ['WEGENT_VISUAL_STUDIO_PATH'],
    commands: ['devenv'],
    commonDirectories: [
      '%ProgramFiles%/Microsoft Visual Studio/2022/Community/Common7/IDE',
      '%ProgramFiles%/Microsoft Visual Studio/2022/Professional/Common7/IDE',
      '%ProgramFiles%/Microsoft Visual Studio/2022/Enterprise/Common7/IDE',
      '%ProgramFiles%/Microsoft Visual Studio/2022/Preview/Common7/IDE',
    ],
    executableNames: ['devenv.exe'],
  },
  {
    id: 'editplus',
    label: 'EditPlus',
    category: 'general',
    environmentVariables: ['WEGENT_EDITPLUS_PATH'],
    commands: ['editplus'],
    commonDirectories: ['%ProgramFiles%/EditPlus', '%ProgramFiles(x86)%/EditPlus'],
    executableNames: ['editplus.exe'],
  },
  {
    id: 'terminal',
    label: 'Terminal',
    category: 'terminal',
    environmentVariables: ['WEGENT_TERMINAL_PATH'],
    commands: ['wt'],
    commonDirectories: ['%LOCALAPPDATA%/Microsoft/WindowsApps'],
    executableNames: ['wt.exe'],
  },
  {
    id: 'cmd',
    label: 'CMD',
    category: 'winOnly',
    environmentVariables: ['WEGENT_CMD_PATH'],
    commands: ['cmd'],
    commonDirectories: ['%WINDIR%/System32'],
    executableNames: ['cmd.exe'],
  },
  {
    id: 'powershell',
    label: 'PowerShell',
    category: 'winOnly',
    environmentVariables: ['WEGENT_POWERSHELL_PATH'],
    commands: ['pwsh'],
    commonDirectories: ['%ProgramFiles%/PowerShell/7'],
    executableNames: ['pwsh.exe'],
  },
  {
    id: 'custom',
    label: 'Custom',
    category: 'winOnly',
    environmentVariables: [],
    commands: [],
    commonDirectories: [],
    executableNames: [],
  },
]

const WORKSPACE_OPENER_STORE = 'local-workspace-openers.json'

let windowsShortcutTargets: Promise<Map<string, string>> | null = null
let windowsShortcutRefresh: Promise<Map<string, string>> | null = null
const rexWorkspaceSessionPromises = new Map<string, Promise<RexWorkspaceSession>>()

export async function listLocalWorkspaceOpeners(
  dataDirectory?: string,
  loadIcon?: LocalWorkspaceOpenerIconLoader,
  options: { refreshWindowsShortcuts?: boolean } = {}
): Promise<LocalWorkspaceOpenerAvailability[]> {
  const executables = dataDirectory ? await readWindowsExecutableOverrides(dataDirectory) : {}

  if (process.platform === 'darwin') {
    const availability = await Promise.all(
      MAC_OPENERS.map(async opener => {
        const applicationPath = await resolveMacApplication(opener)
        const iconDataUrl = applicationPath
          ? await loadWorkspaceOpenerIcon(applicationPath, loadIcon)
          : undefined
        return {
          id: opener.id,
          category: opener.category,
          available: Boolean(applicationPath),
          label: opener.label,
          ...(iconDataUrl ? { iconDataUrl } : {}),
        }
      })
    )
    return withFileManager(availability, await fileManagerAvailability(loadIcon))
  }

  if (process.platform === 'win32') {
    let shortcutDiscovery: Promise<{
      targets: Map<string, string>
      error?: unknown
    }> | null = null
    const discoverShortcuts = () => {
      shortcutDiscovery ??= resolveWindowsShortcutDiscovery(
        options.refreshWindowsShortcuts ?? false
      )
      return shortcutDiscovery
    }
    const availability = await Promise.all(
      WINDOWS_OPENERS.map(async opener => {
        const builtInTerminal = opener.id === 'cmd' || opener.id === 'powershell'
        const executable = await resolveWindowsExecutable(
          opener,
          executables,
          builtInTerminal
            ? () => Promise.resolve(new Map())
            : async () => {
                const result = await discoverShortcuts()
                return result.targets
              }
        )
        const iconDataUrl = executable
          ? await loadWorkspaceOpenerIcon(executable, loadIcon)
          : undefined
        return {
          id: opener.id,
          category: opener.category,
          available: builtInTerminal || Boolean(executable),
          label: opener.id === 'custom' && executable ? executableLabel(executable) : opener.label,
          ...(iconDataUrl ? { iconDataUrl } : {}),
        }
      })
    )
    const discovery = shortcutDiscovery ? await shortcutDiscovery : null
    if (discovery?.error) {
      console.warn('[WorkspaceOpeners] Windows shortcut discovery failed', discovery.error)
    }
    const catalog = discovery?.error
      ? availability.map(opener => ({
          ...opener,
          shortcutError: errorMessage(discovery.error),
        }))
      : availability
    return withFileManager(catalog, await fileManagerAvailability(loadIcon))
  }

  return [await fileManagerAvailability(loadIcon)]
}

export async function openLocalWorkspace(
  openerId: string,
  workspacePath: string,
  dataDirectory?: string
): Promise<void> {
  if (process.platform === 'darwin') {
    const opener = MAC_OPENERS.find(candidate => candidate.id === openerId)
    const applicationPath = opener ? await resolveMacApplication(opener) : null
    if (!applicationPath) {
      throw new Error(`Workspace opener ${openerId} is not installed`)
    }
    if (openerId === 'rex') {
      await launchMacRexWorkspace(applicationPath, workspacePath)
      return
    }
    await launchDetached('/usr/bin/open', ['-a', applicationPath, workspacePath])
    return
  }

  if (process.platform === 'win32') {
    const opener = WINDOWS_OPENERS.find(candidate => candidate.id === openerId)
    const executables = dataDirectory ? await readWindowsExecutableOverrides(dataDirectory) : {}
    const builtInTerminal = openerId === 'cmd' || openerId === 'powershell'
    let shortcutDiscovery: Promise<{
      targets: Map<string, string>
      error?: unknown
    }> | null = null
    const detectedCommand = opener
      ? await resolveWindowsExecutable(
          opener,
          executables,
          builtInTerminal
            ? () => Promise.resolve(new Map())
            : async () => {
                shortcutDiscovery ??= resolveWindowsShortcutDiscovery(false)
                const result = await shortcutDiscovery
                return result.targets
              }
        )
      : null
    const command =
      detectedCommand ??
      (openerId === 'cmd' ? 'cmd.exe' : openerId === 'powershell' ? 'pwsh.exe' : null)
    if (!command) {
      if (shortcutDiscovery) {
        const discovery = await shortcutDiscovery
        if (discovery.error) {
          throw new Error(`Windows shortcut discovery failed: ${errorMessage(discovery.error)}`, {
            cause: discovery.error,
          })
        }
      }
      throw new Error(`Workspace opener ${openerId} is not installed`)
    }
    await launchWindowsOpener(openerId, command, workspacePath)
    return
  }

  throw new Error(`Workspace opener ${openerId} is not supported on ${process.platform}`)
}

export async function openFileInWorkspaceApp(
  opener: string,
  path: string,
  services: {
    open: (opener: string, path: string) => Promise<void>
    reveal: (path: string) => void
  }
): Promise<void> {
  let fileStat
  try {
    fileStat = await stat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Workspace target not found: ${path}`, { cause: error })
    }
    throw error
  }
  if (!fileStat.isFile() && !fileStat.isDirectory()) {
    throw new Error('Path is not a regular file or directory')
  }
  if (opener === 'file-manager') {
    services.reveal(path)
    return
  }
  const terminal = ['rex', 'terminal', 'iterm2', 'ghostty', 'warp', 'cmd', 'powershell'].includes(
    opener
  )
  await services.open(opener, terminal && fileStat.isFile() ? dirname(path) : path)
}

export async function saveCustomWorkspaceOpener(
  dataDirectory: string,
  executablePath: string
): Promise<void> {
  const entries = await readWindowsExecutableOverrides(dataDirectory)
  entries.custom = executablePath
  const storePath = join(dataDirectory, WORKSPACE_OPENER_STORE)
  const temporaryPath = `${storePath}.tmp`
  await mkdir(dataDirectory, { recursive: true })
  await writeFile(temporaryPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  await rename(temporaryPath, storePath)
}

async function fileManagerAvailability(
  loadIcon?: LocalWorkspaceOpenerIconLoader
): Promise<LocalWorkspaceOpenerAvailability> {
  const iconPath =
    process.platform === 'darwin'
      ? '/System/Library/CoreServices/Finder.app'
      : process.platform === 'win32'
        ? `${process.env.WINDIR ?? 'C:\\Windows'}\\explorer.exe`
        : undefined
  const iconDataUrl = iconPath ? await loadWorkspaceOpenerIcon(iconPath, loadIcon) : undefined
  return {
    id: 'file-manager',
    category: 'fileManager',
    available: true,
    ...(iconDataUrl ? { iconDataUrl } : {}),
  }
}

async function loadWorkspaceOpenerIcon(
  path: string,
  loadIcon?: LocalWorkspaceOpenerIconLoader
): Promise<string | undefined> {
  if (!loadIcon) return undefined
  try {
    return (await loadIcon(path)) ?? undefined
  } catch {
    return undefined
  }
}

async function launchMacRexWorkspace(
  applicationPath: string,
  workspacePath: string
): Promise<void> {
  const rexCli = await resolveRexCli()
  if (rexCli) {
    await launchDetached('/usr/bin/open', ['-a', applicationPath])
    const resolvedWorkspacePath = resolve(workspacePath)
    const label = rexWorkspaceSessionLabel(resolvedWorkspacePath)
    const session = await resolveRexWorkspaceSession(rexCli, resolvedWorkspacePath, label)
    await selectRexWorkspaceSession(rexCli, session)
    return
  }
  await launchDetached('/usr/bin/open', ['-a', applicationPath, workspacePath])
}

interface RexWorkspaceSession {
  sessionId: string
  windowId?: string
}

async function createRexWorkspaceSession(
  rexCli: string,
  workspacePath: string,
  label: string
): Promise<RexWorkspaceSession> {
  const { stdout } = await execFileAsync(rexCli, ['new', label, '--cwd', workspacePath, '--json'], {
    timeout: 10_000,
  })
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
  workspacePath: string,
  label: string
): Promise<RexWorkspaceSession> {
  const existing = rexWorkspaceSessionPromises.get(label)
  if (existing) return existing
  const pending = (async () => {
    const sessions = await listRexSessions(rexCli)
    const session = sessions.find(candidate => candidate.label === label)
    if (session) return { sessionId: session.sessionId }
    return createRexWorkspaceSession(rexCli, workspacePath, label)
  })()
  rexWorkspaceSessionPromises.set(label, pending)
  try {
    return await pending
  } finally {
    rexWorkspaceSessionPromises.delete(label)
  }
}

async function listRexSessions(
  rexCli: string
): Promise<Array<{ sessionId: string; label: string }>> {
  const { stdout } = await execFileAsync(rexCli, ['ls', '--json'], { timeout: 5_000 })
  const parsed: unknown = JSON.parse(stdout)
  const sessions =
    parsed && typeof parsed === 'object' && 'sessions' in parsed ? parsed.sessions : undefined
  if (!Array.isArray(sessions)) return []
  return sessions.flatMap(session => {
    if (!session || typeof session !== 'object') return []
    const sessionId = 'session_id' in session ? session.session_id : undefined
    const label = 'label' in session ? session.label : undefined
    return typeof sessionId === 'string' && typeof label === 'string' ? [{ sessionId, label }] : []
  })
}

async function selectRexWorkspaceSession(
  rexCli: string,
  session: RexWorkspaceSession
): Promise<void> {
  const clientId = await waitForRexAppClient(rexCli)
  const args = [
    '-C',
    clientId,
    'do',
    'session.select',
    `session_id=${session.sessionId}`,
    ...(session.windowId ? [`window_id=${session.windowId}`] : []),
  ]
  try {
    await execFileAsync(rexCli, args, { timeout: 8_000 })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Rex session activation failed: ${detail}`, { cause: error })
  }
}

async function waitForRexAppClient(rexCli: string): Promise<string> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(rexCli, ['client', 'ls', '--json'], {
        timeout: 3_000,
      })
      const parsed: unknown = JSON.parse(stdout)
      const clients =
        parsed && typeof parsed === 'object' && 'clients' in parsed ? parsed.clients : undefined
      const appClient = Array.isArray(clients)
        ? clients.find(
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
        : undefined
      if (appClient && typeof appClient === 'object' && 'client_id' in appClient) {
        return String(appClient.client_id)
      }
    } catch {
      // The app may still be starting while the local server accepts clients.
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('Rex app client is not connected')
}

async function resolveRexCli(): Promise<string | null> {
  const configured = process.env.REX_BIN_DIR?.trim()
  if (configured) {
    const candidate = join(configured, 'rex')
    if (await pathExists(candidate)) return candidate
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
  if (await pathExists(applicationSupportCli)) return applicationSupportCli

  try {
    const { stdout } = await execFileAsync('/usr/bin/which', ['rex'])
    const resolved = stdout.trim()
    if (resolved && (await pathExists(resolved))) return resolved
  } catch {
    // Fall back to opening the app when its CLI is unavailable.
  }

  return null
}

function withFileManager(
  availability: LocalWorkspaceOpenerAvailability[],
  fileManager: LocalWorkspaceOpenerAvailability
): LocalWorkspaceOpenerAvailability[] {
  const insertionIndex = availability.findIndex(opener => opener.id === 'terminal')
  if (insertionIndex < 0) return [...availability, fileManager]
  return [
    ...availability.slice(0, insertionIndex),
    fileManager,
    ...availability.slice(insertionIndex),
  ]
}

async function resolveMacApplication(opener: MacWorkspaceOpener): Promise<string | null> {
  for (const bundleId of opener.bundleIds) {
    const applicationPath = await findMacApplicationByBundleId(bundleId)
    if (applicationPath) return applicationPath
  }

  for (const applicationName of opener.applicationNames) {
    for (const applicationsRoot of [
      '/Applications',
      join(homedir(), 'Applications'),
      '/System/Applications',
      '/System/Applications/Utilities',
    ]) {
      const applicationPath = join(applicationsRoot, `${applicationName}.app`)
      if (await pathExists(applicationPath)) return applicationPath
    }
  }
  return null
}

async function findMacApplicationByBundleId(bundleId: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('/usr/bin/mdfind', [
      `kMDItemCFBundleIdentifier == '${bundleId}'`,
    ])
    return (
      stdout
        .split(/\r?\n/)
        .map(path => path.trim())
        .find(path => path.endsWith('.app')) ?? null
    )
  } catch {
    return null
  }
}

async function resolveWindowsExecutable(
  opener: WindowsWorkspaceOpener,
  executables: Record<string, string>,
  getShortcuts: () => Promise<Map<string, string>>
): Promise<string | null> {
  const saved = executables[opener.id]?.trim()
  if (saved && (await pathExists(saved))) return saved

  for (const variable of opener.environmentVariables) {
    const configured = process.env[variable]?.trim()
    if (!configured || !(await pathExists(configured))) continue
    if (!(await isDirectory(configured))) return configured
    const executable = await findExecutableInDirectory(configured, opener.executableNames)
    if (executable) return executable
  }

  for (const directory of opener.commonDirectories) {
    const executable = await findExecutableInDirectory(
      expandWindowsDirectory(directory),
      opener.executableNames
    )
    if (executable) return executable
  }

  for (const command of opener.commands) {
    try {
      const { stdout } = await execFileAsync('where.exe', [command])
      const resolved = stdout
        .split(/\r?\n/)
        .map(path => path.trim())
        .find(Boolean)
      if (resolved) return resolved
    } catch {
      continue
    }
  }

  const shortcuts = await getShortcuts()
  for (const executableName of opener.executableNames) {
    const target = shortcuts.get(executableName.toLowerCase())
    if (target) return target
  }
  return null
}

async function launchWindowsOpener(
  openerId: string,
  command: string,
  workspacePath: string
): Promise<void> {
  if (openerId === 'cmd') {
    await launchDetached('cmd.exe', ['/C', 'start', '', command, '/K', `cd /d "${workspacePath}"`])
    return
  }
  if (openerId === 'powershell') {
    const escapedPath = workspacePath.replaceAll("'", "''")
    await launchDetached('cmd.exe', [
      '/C',
      'start',
      '',
      command,
      '-NoExit',
      '-Command',
      `Set-Location -LiteralPath '${escapedPath}'`,
    ])
    return
  }
  if (openerId === 'terminal') {
    await launchDetached(command, ['-d', workspacePath])
    return
  }
  if (['.cmd', '.bat'].includes(extname(command).toLowerCase())) {
    await launchDetached('cmd.exe', ['/C', command, workspacePath])
    return
  }
  await launchDetached(command, [workspacePath])
}

export async function launchDetached(command: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

async function pathExists(path: string): Promise<boolean> {
  return access(path)
    .then(() => true)
    .catch(() => false)
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path)
    .then(metadata => metadata.isDirectory())
    .catch(() => false)
}

async function findExecutableInDirectory(
  directory: string,
  executableNames: string[]
): Promise<string | null> {
  for (const executableName of executableNames) {
    const candidate = join(directory, executableName)
    if (await pathExists(candidate)) return candidate
  }
  return null
}

function expandWindowsDirectory(template: string): string {
  const variables: Record<string, string | undefined> = {
    '%LOCALAPPDATA%': process.env.LOCALAPPDATA,
    '%ProgramFiles(x86)%': process.env['ProgramFiles(x86)'],
    '%ProgramFiles%': process.env.ProgramFiles,
    '%WINDIR%': process.env.WINDIR,
    '%USERPROFILE%': process.env.USERPROFILE,
  }
  return Object.entries(variables).reduce(
    (path, [token, value]) => (value ? path.replace(token, value) : path),
    template
  )
}

async function getWindowsShortcutTargets(
  refreshWindowsShortcuts = false
): Promise<Map<string, string>> {
  if (refreshWindowsShortcuts) return refreshWindowsShortcutTargets()
  windowsShortcutTargets ??= loadWindowsShortcutTargets()
  return windowsShortcutTargets
}

async function resolveWindowsShortcutDiscovery(refresh: boolean): Promise<{
  targets: Map<string, string>
  error?: unknown
}> {
  try {
    return { targets: await getWindowsShortcutTargets(refresh) }
  } catch (error) {
    const previous = windowsShortcutTargets ? await windowsShortcutTargets.catch(() => null) : null
    return { targets: previous ?? new Map(), error }
  }
}

function loadWindowsShortcutTargets(): Promise<Map<string, string>> {
  const request = scanWindowsShortcutTargets().then(targets => {
    if (windowsShortcutTargets === request) windowsShortcutTargets = Promise.resolve(targets)
    return targets
  })
  windowsShortcutTargets = request
  return request
}

function refreshWindowsShortcutTargets(): Promise<Map<string, string>> {
  if (windowsShortcutRefresh) return windowsShortcutRefresh
  const request = scanWindowsShortcutTargets()
    .then(targets => {
      windowsShortcutTargets = Promise.resolve(targets)
      return targets
    })
    .finally(() => {
      if (windowsShortcutRefresh === request) windowsShortcutRefresh = null
    })
  windowsShortcutRefresh = request
  return request
}

async function scanWindowsShortcutTargets(): Promise<Map<string, string>> {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
$seen = @{}
$folders = @(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  [Environment]::GetFolderPath('CommonPrograms')
)
foreach ($dir in $folders) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { continue }
  Get-ChildItem -LiteralPath $dir -Filter *.lnk -File -Recurse -ErrorAction Stop | ForEach-Object {
    try {
      $shortcut = $shell.CreateShortcut($_.FullName)
      $target = $shortcut.TargetPath
      if ($target -and (Test-Path -LiteralPath $target) -and -not $seen.ContainsKey($target.ToLower())) {
        $seen[$target.ToLower()] = $true
        Write-Output ([System.IO.Path]::GetFileName($target) + "\`t" + $target)
      }
    } catch {}
  }
}
`
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    script,
  ])
  return new Map(
    stdout.split(/\r?\n/).flatMap(line => {
      const separator = line.indexOf('\t')
      if (separator < 1) return []
      const name = line.slice(0, separator).trim().toLowerCase()
      const path = line.slice(separator + 1).trim()
      return name && path ? [[name, path] as const] : []
    })
  )
}

async function readWindowsExecutableOverrides(
  dataDirectory: string
): Promise<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(dataDirectory, WORKSPACE_OPENER_STORE), 'utf8')
    )
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    )
  } catch {
    return {}
  }
}

function executableLabel(executablePath: string): string {
  const normalizedPath = executablePath.replaceAll('\\', '/')
  return basename(normalizedPath, extname(normalizedPath))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
