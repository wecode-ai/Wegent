import type { WebContents } from 'electron'
import { withDebuggerSession } from './debugger-session.js'
import { publicPageUrl } from './browser-tab-directory.js'
import { browserCommand } from './browser-debugger-command.js'

const LOG_LIMIT = 200
const LEVELS = ['debug', 'info', 'warning', 'error']

interface ConsoleEntry {
  level: string
  message: string
  source: string
  line: number
  time: number
}

function redact(message: string) {
  return message
    .slice(0, 2048)
    .replace(/https?:\/\/[^\s"'<>]+/gi, publicPageUrl)
    .replace(/\b(?:bearer|basic)\s+\S+|\b(?:eyJ|sk-|ghp_)[\w.+/=-]{10,}/gi, '[redacted]')
    .replace(
      /((?:authorization|set-cookie|cookie|credential|secret|password|passcode|api[-_ ]?key|[\w-]*token|session(?:id)?)["']?\s*[:=]\s*).*/gi,
      '$1[redacted]'
    )
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
}

export class TabConsole {
  private readonly entries: ConsoleEntry[] = []
  private next = 0
  private silent = false

  constructor(page: WebContents) {
    page.on('console-message', details => {
      if (this.silent || !details || !LEVELS.includes(details.level)) return
      this.entries[this.next] = {
        time: Date.now(),
        level: details.level,
        message: redact(details.message),
        line: details.lineNumber,
        source: publicPageUrl(details.sourceId),
      }
      this.next = (this.next + 1) % LOG_LIMIT
    })
    page.on('did-start-navigation', (_event, _url, inPage, main) => {
      if (!main || inPage) return
      this.entries.length = this.next = 0
    })
  }

  setPrivate(value: boolean) {
    this.silent = value
    this.entries.length = this.next = 0
  }

  read(options: Record<string, unknown>) {
    const limit = Math.max(1, Math.min(100, Math.floor(Number(options.limit)) || 25))
    const levels = Array.isArray(options.levels) ? new Set(options.levels) : null
    const pattern = String(options.contains ?? '')
      .slice(0, 128)
      .toLowerCase()
    const entries = []
    for (let i = 1; i <= this.entries.length && entries.length < limit; i++) {
      const entry = this.entries[(this.next - i + LOG_LIMIT) % LOG_LIMIT]
      if (levels && !levels.has(entry.level)) continue
      if (pattern && !entry.message.toLowerCase().includes(pattern)) continue
      entries.push(entry)
    }
    return { ok: true, kind: 'browser.console', entries: entries.reverse() }
  }
}

interface AxNode {
  nodeId: string
  parentId?: string
  ignored: boolean
  role?: { value?: string }
  name?: { value?: string }
}

/** Never expose AX values, including form values, or platform-wide accessibility data. */
export async function accessibilityTree(
  page: WebContents,
  options: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 10_000
) {
  const limit = Math.min(1000, Math.max(1, Math.floor(Number(options.maxNodes)) || 100))
  try {
    return await withDebuggerSession(page, async session => {
      const { nodes } = (await browserCommand(
        session,
        'Accessibility.getFullAXTree',
        { depth: 12 },
        signal,
        Math.max(1, Math.min(30_000, timeoutMs))
      )) as { nodes: AxNode[] }
      const tree = []
      for (const node of nodes) {
        if (node.ignored) continue
        if (tree.length >= limit) break
        tree.push({
          id: node.nodeId,
          parent: node.parentId,
          role: node.role?.value,
          name: redact(String(node.name?.value ?? '').slice(0, 160)),
        })
      }
      return {
        ok: true,
        kind: 'browser.ax',
        backend: 'chromium',
        nodes: tree,
        truncated: tree.length >= limit,
      }
    })
  } catch {
    return {
      ok: false,
      kind: 'browser.ax',
      error: {
        code: 'accessibility_unavailable',
        message: 'The current web view does not expose a Chromium accessibility tree.',
      },
    }
  }
}
