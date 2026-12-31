import { RotatingLog } from '../runtime/rotating-log.js'
// @vitest-environment node

import { FeedbackChannel } from './feedback-channel.js'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import { FeedbackBundleManager, redact } from './feedback-bundle-manager.js'
import { redactFeedbackText } from '../runtime/log-redaction.js'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'wework-feedback-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function previewFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'feedback-logs-'))
  const captureScreenshot = vi.fn<() => Promise<Buffer | null>>()
  const preview = (logDirectories: string[], includeScreenshot = false) =>
    new FeedbackBundleManager({
      channel: new FeedbackChannel(),
      captureScreenshot,
      logDirectories,
      appVersion: () => '1',
      cacheDirectory: dir,
      downloadsDirectory: () => dir,
    }).preview({
      note: 'issue',
      includeRuntimeLogs: true,
      includeSystemInfo: false,
      includeScreenshot,
      includeTaskInfo: false,
      taskContext: null,
      composerDiagnostics: null,
      attachments: [],
    })
  return { dir, preview, captureScreenshot }
}

test('feedback only captures an opted-in screenshot and can preview without it on failure', async () => {
  const { dir, preview, captureScreenshot } = await previewFixture()
  try {
    await preview([])
    expect(captureScreenshot).not.toHaveBeenCalled()
    captureScreenshot.mockRejectedValueOnce(new Error('Window closed'))
    expect((await preview([], true)).skipped).toContain('screenshot')
    captureScreenshot.mockResolvedValueOnce(Buffer.from('page'))
    const result = await preview([], true)
    expect(result.entries).toContainEqual(
      expect.objectContaining({ archivePath: 'screenshot.png', sizeBytes: 4, content: null })
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('feedback includes buffered runtime output before the batch timer fires', async () => {
  const { dir, preview } = await previewFixture()
  try {
    const log = new RotatingLog({ path: join(dir, 'executor.log'), flushIntervalMs: 60_000 })
    log.writeBackground('stderr', 'latest runtime error')
    const result = await preview([dir])
    expect(result.entries).toContainEqual(
      expect.objectContaining({ content: expect.stringContaining('latest runtime error') })
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('missing log roots are optional, while read failures give one path-free warning', async () => {
  const { dir, preview } = await previewFixture()
  try {
    const missing = join(dir, 'optional')
    const log = join(dir, 'app.log')
    await writeFile(log, 'application started')
    expect(await preview([missing])).toMatchObject({ skipped: ['runtimeLogs'], warnings: [] })
    const partial = await preview([missing, dir])
    expect(partial.warnings).toEqual([])
    expect(partial.skipped).toEqual([])
    expect(partial.entries).toContainEqual(
      expect.objectContaining({ archivePath: 'logs/app/app.log', content: 'application started' })
    )
    // A regular file in place of a log directory fails even under privileged test users.
    expect((await preview([log, join(log, 'nested'), dir])).warnings).toEqual(['logs_unreadable'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('FeedbackBundleManager', () => {
  it('tails oversized log files and budgets rotated families newest-first without failing export', async () => {
    const root = await createTempDir()
    const logDir = join(root, 'logs')
    await mkdir(logDir, { recursive: true })

    const oldPrefix = `FIRST_START_LINE_OMITTED\n${'OLD_PREFIX_LINE\n'.repeat(120)}`
    const recentTail = 'RECENT_TAIL_LINE_OK\n'
    await writeFile(join(logDir, 'executor.log'), `${oldPrefix}${recentTail}`, 'utf8')
    await writeFile(join(logDir, 'executor.log.1'), 'ROTATED_1_LINE\n'.repeat(40), 'utf8')
    await writeFile(join(logDir, 'executor.log.2'), 'ROTATED_2_SHOULD_BE_OMITTED\n', 'utf8')

    // Also verify a symlink in logs/ is ignored safely.
    const secretOutside = join(root, 'secret.log')
    await writeFile(secretOutside, 'OUTSIDE_SECRET_CONTENT\n', 'utf8')
    await symlink(secretOutside, join(logDir, 'linked.log'))

    const manager = new FeedbackBundleManager({
      appVersion: () => '1.0.0-test',
      cacheDirectory: join(root, 'cache'),
      downloadsDirectory: () => join(root, 'downloads'),
      logDirectories: [logDir],
      captureScreenshot: async () => null,
      channel: new FeedbackChannel(),
      maxLogFamilyBytes: 512,
    })

    const preview = await manager.preview({
      includeRuntimeLogs: true,
      includeTaskInfo: false,
      includeScreenshot: false,
      includeSystemInfo: true,
      note: 'Oversized log family test',
      taskContext: null,
      composerDiagnostics: null,
      attachments: [],
    })

    const executorEntry = preview.entries.find(e => e.archivePath === 'logs/executor/executor.log')
    expect(executorEntry).toBeDefined()
    expect(executorEntry?.sizeBytes).toBeLessThanOrEqual(512)
    expect(executorEntry?.content).toContain('[truncated: omitted ')
    expect(executorEntry?.content).toContain('RECENT_TAIL_LINE_OK')
    expect(executorEntry?.content).not.toContain('FIRST_START_LINE_OMITTED')
    expect(preview.entries.some(e => e.archivePath.includes('executor.log.1'))).toBe(false)
    expect(preview.entries.some(e => e.archivePath.includes('executor.log.2'))).toBe(false)
    expect(preview.entries.some(e => e.archivePath.includes('linked.log'))).toBe(false)
    expect(preview.warnings.some(w => w.includes('truncated to the latest'))).toBe(true)
    expect(preview.warnings.some(w => w.includes('Skipped') && w.includes('older rotated'))).toBe(
      true
    )
    await manager.discard(preview.stagingId)
  })

  it('collects diagnostics subdirectories, subprocess logs, remote logs, and truncates oversized webview diagnostics', async () => {
    const root = await createTempDir()
    const logDir = join(root, 'logs')
    const diagDir = join(root, 'diagnostics', 'process-snapshot')
    const codexLogDir = join(root, 'codex', 'log')
    await mkdir(logDir, { recursive: true })
    await mkdir(diagDir, { recursive: true })
    await mkdir(codexLogDir, { recursive: true })

    const currentHome = homedir()
    const expectedSep = currentHome.includes('\\') ? '\\' : '/'
    await writeFile(join(diagDir, 'summary.json'), '{"status":"ok","user":"alice@example.com"}\n')
    await writeFile(
      join(codexLogDir, 'codex.log'),
      `Authorization: Bearer secret-codex-token\npath=${join(currentHome, 'work')}\n`
    )

    const manyEvents = Array.from({ length: 1800 }, (_, index) => ({
      sequence: index + 1,
      kind: 'http_error',
      path: `/api/items/${index}`,
      message: 'x'.repeat(180),
    }))

    const manager = new FeedbackBundleManager({
      appVersion: () => '1.0.0-test',
      cacheDirectory: join(root, 'cache'),
      downloadsDirectory: () => join(root, 'downloads'),
      logDirectories: [logDir],
      captureScreenshot: async () => null,
      channel: new FeedbackChannel(),
      diagnosticsDirectories: [join(root, 'diagnostics')],
      childLogDirectories: [{ prefix: 'codex', directory: codexLogDir }],
    })

    const preview = await manager.preview({
      includeRuntimeLogs: true,
      includeTaskInfo: false,
      includeScreenshot: false,
      includeSystemInfo: false,
      note: 'Diagnostics, subprocesses, and remote logs',
      taskContext: null,
      composerDiagnostics: null,
      networkDiagnostics: {
        schemaVersion: 1,
        capturedAtUnixMs: Date.now(),
        droppedEventCount: 0,
        events: manyEvents,
      },
      runtimeErrorDiagnostics: {
        schemaVersion: 1,
        capturedAtUnixMs: Date.now(),
        droppedEventCount: 0,
        events: [
          {
            sequence: 1,
            source: 'window.error',
            message: `boom at ${join(currentHome, 'app.ts')}`,
          },
        ],
      },
      remoteDeviceLogs: [
        {
          deviceId: 'cloud-dev-1',
          deviceName: 'Cloud Runner',
          executorVersion: '0.8.0',
          os: 'linux',
          arch: 'x86_64',
          logs: [
            {
              name: '../executor.log',
              content: `token=raw-remote-secret email=bob@example.com path=${join(currentHome, 'work', 'project')}\n`,
              truncated: true,
              sourceBytes: 12345,
            },
          ],
          warning: 'partial logs for bob@example.com',
        },
      ],
      attachments: [],
    })

    const diagEntry = preview.entries.find(
      e => e.archivePath === 'logs/diagnostics/process-snapshot/summary.json'
    )
    expect(diagEntry?.content).toContain('[REDACTED_EMAIL]')
    expect(diagEntry?.content).not.toContain('alice@example.com')

    const codexEntry = preview.entries.find(
      e => e.archivePath === 'logs/subprocesses/codex/codex.log'
    )
    expect(codexEntry?.content).toContain('[REDACTED]')
    expect(codexEntry?.content).toContain(`~${expectedSep}work`)
    expect(codexEntry?.content).not.toContain('secret-codex-token')

    const remoteEntry = preview.entries.find(
      e => e.archivePath === 'logs/remote/cloud-dev-1/executor.log'
    )
    expect(remoteEntry?.content).toContain(
      '# remote-device deviceName=Cloud Runner executorVersion=0.8.0'
    )
    expect(remoteEntry?.content).toContain('[truncated: remote log tail]')
    expect(remoteEntry?.content).not.toContain('raw-remote-secret')
    expect(remoteEntry?.content).not.toContain('bob@example.com')
    expect(remoteEntry?.content).toContain(`~${expectedSep}work${expectedSep}project`)
    expect(
      preview.warnings.some(
        w => w.includes('Remote device cloud-dev-1:') && w.includes('[REDACTED_EMAIL]')
      )
    ).toBe(true)

    const netEntry = preview.entries.find(
      e => e.archivePath === 'logs/webview/network-diagnostics.json'
    )
    expect(netEntry).toBeDefined()
    expect(netEntry?.sizeBytes).toBeLessThanOrEqual(256 * 1024)
    expect(netEntry?.content).toContain('"truncated": true')
    expect(
      preview.warnings.some(w =>
        w.includes('Network diagnostics exceeded 256 KB and were truncated')
      )
    ).toBe(true)

    const runtimeErrEntry = preview.entries.find(
      e => e.archivePath === 'logs/webview/runtime-errors.json'
    )
    expect(JSON.parse(runtimeErrEntry!.content).events[0].message).toBe(
      `boom at ~${expectedSep}app.ts`
    )
    await manager.discard(preview.stagingId)
  })

  it('redacts tokens, cookies, quoted secrets, JWTs, prefixed keys, sensitive query params, emails, and home paths', () => {
    const sample = [
      'Authorization: Bearer abc.def.ghi',
      'Cookie: theme=dark; session=opaque-cookie-secret',
      '{"cookie":"theme=dark; session=quoted-cookie-secret","token":"quoted secret \\"value\\""}',
      'error="token=\\"escaped log secret\\" {\\"password\\":\\"escaped json pass\\"}"',
      'x-acs-dingtalk-access-token: ding-secret-123',
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturePayload1234',
      'openai=sk-1234567890abcdefghijklmnop github=ghp_1234567890abcdefghijklmnop',
      'GET /callback?code=opaque-code-123&page=2',
      'url=https://api.example.com/hook?access_token=secret123&page=2',
      'proxy=https://alice:first@second@internal/path',
      'proxy_colon=https://alice:first:second@internal/path',
      'proxy_email=https://alice@corp.example:email-pass@internal/path',
      'remote=https://opaque-token-123@git.internal/org/repo.git',
      "proxy2=https://o'brien:pa'ss@internal/path",
      "proxy3=https://alice:a'b@c@internal/path",
      'db=postgres://dbadmin:pg:s3cr3t@db.internal:5432/app',
      'cache=redis://:redis-secret@127.0.0.1:6379/0',
      'sql=mysql://root:my-secret@127.0.0.1:3306/wegent',
      'safe=http://example.com:8080/public@tag',
      'safe2=http://example.com/public@tag',
      'error="{\\"Authorization\\":\\"Basic ZGV2OnBhc3M=\\"}"',
      'error="{\\"Authorization\\":\\"Digest username=\\\\\\"bob\\\\\\", response=\\\\\\"dig-secret\\\\\\"\\"}"',
      'error="{\\"x-api-key\\":\\"escaped-x-api-key-999\\"}"',
      '{"access_token":"unclosed-trailing-secret',
      'contact=dev@example.org',
    ].join('\n')

    const sanitized = redact(sample)
    expect(sanitized).not.toContain('abc.def.ghi')
    expect(sanitized).not.toContain('opaque-cookie-secret')
    expect(sanitized).not.toContain('quoted-cookie-secret')
    expect(sanitized).not.toContain('quoted secret')
    expect(sanitized).not.toContain('escaped log secret')
    expect(sanitized).not.toContain('escaped json pass')
    expect(sanitized).not.toContain('ding-secret-123')
    expect(sanitized).not.toContain('signaturePayload1234')
    expect(sanitized).not.toContain('sk-1234567890abcdefghijklmnop')
    expect(sanitized).not.toContain('ghp_1234567890abcdefghijklmnop')
    expect(sanitized).not.toContain('opaque-code-123')
    expect(sanitized).not.toContain('secret123')
    expect(sanitized).not.toContain('first@second')
    expect(sanitized).not.toContain('first:second')
    expect(sanitized).not.toContain('alice:first:')
    expect(sanitized).not.toContain('email-pass')
    expect(sanitized).not.toContain('alice@corp.example')
    expect(sanitized).not.toContain('opaque-token-123')
    expect(sanitized).not.toContain("pa'ss")
    expect(sanitized).not.toContain("a'b@c")
    expect(sanitized).not.toContain('pg:s3cr3t')
    expect(sanitized).not.toContain('dbadmin:pg:')
    expect(sanitized).not.toContain('redis-secret')
    expect(sanitized).not.toContain('my-secret')
    expect(sanitized).not.toContain('ZGV2OnBhc3M=')
    expect(sanitized).not.toContain('dig-secret')
    expect(sanitized).not.toContain('escaped-x-api-key-999')
    expect(sanitized).not.toContain('unclosed-trailing-secret')
    expect(sanitized).toContain('proxy=https://alice:[REDACTED]@internal/path')
    expect(sanitized).toContain('proxy_colon=https://alice:[REDACTED]@internal/path')
    expect(sanitized).toContain(
      'proxy_email=https://[REDACTED]@corp.example:[REDACTED]@internal/path'
    )
    expect(sanitized).toContain('remote=https://[REDACTED]@git.internal/org/repo.git')
    expect(sanitized).toContain("https://o'brien:[REDACTED]@internal/path")
    expect(sanitized).toContain('postgres://dbadmin:[REDACTED]@db.internal:5432/app')
    expect(sanitized).toContain('redis://:[REDACTED]@127.0.0.1:6379/0')
    expect(sanitized).toContain('mysql://root:[REDACTED]@127.0.0.1:3306/wegent')
    expect(sanitized).toContain('http://example.com:8080/public@tag')
    expect(sanitized).toContain('http://example.com/public@tag')
    expect(sanitized).toContain('page=2')
    expect(sanitized).not.toContain('dev@example.org')

    // Exact current-user home redaction across punctuation, spaces, apostrophes, and JSON escaping.
    const winRedacted = redactFeedbackText(
      [
        'err=C:\\Users\\Alice Smith: denied',
        'PATH=C:\\Users\\Alice Smith;C:\\Windows',
        'fwd=C:\\Users\\Alice Smith/repo',
        'paren=(C:\\Users\\Alice Smith), next',
        'case=c:\\users\\alice smith\\repo',
        '{"cwd":"C:\\\\Users\\\\Alice Smith\\\\repo","nested":"C:\\\\\\\\Users\\\\\\\\Alice Smith\\\\\\\\repo","deep":"C:\\\\\\\\\\\\\\\\Users\\\\\\\\\\\\\\\\Alice Smith\\\\\\\\\\\\\\\\repo"}',
      ].join('\n'),
      'C:\\Users\\Alice Smith\\'
    )
    expect(winRedacted).not.toContain('Alice Smith')
    expect(winRedacted).not.toContain('alice smith')
    expect(winRedacted).toContain('err=~: denied')
    expect(winRedacted).toContain('PATH=~;C:\\Windows')
    expect(winRedacted).toContain('fwd=~/repo')
    expect(winRedacted).toContain('paren=(~), next')
    expect(winRedacted).toContain('case=~\\repo')
    expect(winRedacted).toContain(
      '{"cwd":"~\\\\repo","nested":"~\\\\\\\\repo","deep":"~\\\\\\\\\\\\\\\\repo"}'
    )

    expect(redactFeedbackText('C:\\Users\\Alice  Smith\\repo', 'C:\\Users\\Alice  Smith')).toBe(
      '~\\repo'
    )
    expect(
      redactFeedbackText(
        "C:\\Users\\O'Brien: denied C:\\Users\\O'Brien\\repo",
        "C:\\Users\\O'Brien"
      )
    ).toBe('~: denied ~\\repo')
    expect(
      redactFeedbackText(
        '/opt/My Home/alice: denied (/opt/My Home/alice), next /opt/My Home/alice\\repo',
        '/opt/My Home/alice/'
      )
    ).toBe('~: denied (~), next ~\\repo')

    // Sentence-ending periods and ellipses redact cleanly while sibling/Unicode names and prose stay intact.
    expect(
      redactFeedbackText(
        'failed at /home/alice. failed at /home/alice... next {"msg":"at /home/alice."} (/home/alice.) /home/alice/home/alice',
        '/home/alice'
      )
    ).toBe('failed at ~. failed at ~... next {"msg":"at ~."} (~.) ~/home/alice')
    expect(
      redactFeedbackText(
        '{"msg":"open /home/alice failed"} workspace /home/alice opened successfully /home/alice.local /home/alice..cache /home/alice2 /home/alice_other/repo /home/alice用户 /home/alice\\u7528\\u6237',
        '/home/alice'
      )
    ).toBe(
      '{"msg":"open ~ failed"} workspace ~ opened successfully /home/alice.local /home/alice..cache /home/alice2 /home/alice_other/repo /home/alice用户 /home/alice\\u7528\\u6237'
    )
    expect(
      redactFeedbackText(
        'failed in C:\\Users\\alice. failed in C:\\Users\\alice... open C:\\Users\\alice failed to load C:\\Users\\alice.local C:\\Users\\alice..cache C:\\Users\\alice_other\\repo',
        'C:\\Users\\alice'
      )
    ).toBe(
      'failed in ~. failed in ~... open ~ failed to load C:\\Users\\alice.local C:\\Users\\alice..cache C:\\Users\\alice_other\\repo'
    )

    // Non-ASCII usernames in raw UTF-8 and JSON \uXXXX escapes (BMP + surrogate pairs).
    expect(
      redactFeedbackText(
        '{"raw":"/home/张三/repo","lower":"/home/\\u5f20\\u4e09/repo","upper":"/home/\\u5F20\\u4E09/repo"}',
        '/home/张三'
      )
    ).toBe('{"raw":"~/repo","lower":"~/repo","upper":"~/repo"}')
    expect(
      redactFeedbackText(
        '{"raw":"C:\\\\Users\\\\张三\\\\repo","escaped":"C:\\\\Users\\\\\\u5f20\\u4e09\\\\repo","upper":"C:\\\\Users\\\\\\u5F20\\u4E09\\\\repo","double":"C:\\\\\\\\Users\\\\\\\\\\\\u5f20\\\\u4e09\\\\\\\\repo"}',
        'C:\\Users\\张三'
      )
    ).toBe('{"raw":"~\\\\repo","escaped":"~\\\\repo","upper":"~\\\\repo","double":"~\\\\\\\\repo"}')
    expect(
      redactFeedbackText(
        '{"raw":"/home/𠀀/repo","surrogate":"/home/\\ud840\\udc00/repo"}',
        '/home/𠀀'
      )
    ).toBe('{"raw":"~/repo","surrogate":"~/repo"}')
    expect(
      redactFeedbackText('{"escaped":"/\\u7528\\u6237/\\u5f20\\u4e09/repo"}', '/用户/张三')
    ).toBe('{"escaped":"~/repo"}')

    // Linear-time behavior on pathological Unix & 5 MiB Windows inputs.
    const pathological = `/Users/${'a '.repeat(2_500_000)}`
    const backslashNearMiss = `${'\\'.repeat(65_536)}homeX`
    const winMixedJson = '{"key":"AbCdEfGhIjKlMnOpQrStUvWxYz","val":12345}\n'.repeat(110_000)
    const winRepeatC = 'C:'.repeat(2_600_000)
    const winAltAa = 'Aa'.repeat(2_600_000)
    const winRepeatHome = 'C:\\Users\\Alice Smith\\repo\n'.repeat(200_000)
    const winBackslashNearMiss = `C:${'\\'.repeat(65_536)}UsersX`
    const started = performance.now()
    const perfResult = redactFeedbackText(pathological, '/Users/Alice Smith')
    const nearMissResult = redactFeedbackText(backslashNearMiss, '/home/ubuntu')
    const winMixedOut = redactFeedbackText(winMixedJson, 'C:\\Users\\Alice Smith')
    const winRepeatCOut = redactFeedbackText(winRepeatC, 'C:\\Users\\Alice Smith')
    const winAltAaOut = redactFeedbackText(winAltAa, 'C:\\Users\\Alice Smith')
    const winRepeatHomeOut = redactFeedbackText(winRepeatHome, 'C:\\Users\\Alice Smith')
    const winNearMissOut = redactFeedbackText(winBackslashNearMiss, 'C:\\Users\\Alice Smith')
    const elapsedMs = performance.now() - started
    expect(perfResult.length).toBe(pathological.length)
    expect(nearMissResult.length).toBe(backslashNearMiss.length)
    expect(winMixedOut.length).toBe(winMixedJson.length)
    expect(winRepeatCOut.length).toBe(winRepeatC.length)
    expect(winAltAaOut.length).toBe(winAltAa.length)
    expect(winRepeatHomeOut.startsWith('~\\repo\n')).toBe(true)
    expect(winNearMissOut.length).toBe(winBackslashNearMiss.length)
    expect(elapsedMs).toBeLessThan(400)
  })

  it('discards incomplete leading credential lines when tail truncation splits a line', async () => {
    const root = await createTempDir()
    const logDirectory = join(root, 'logs')
    await mkdir(logDirectory, { recursive: true })
    await writeFile(join(logDirectory, 'executor.log'), 'recent-ok\n')
    await writeFile(join(logDirectory, 'executor.log.1'), 'password=opaque-split-secret-value\n')

    const manager = new FeedbackBundleManager({
      appVersion: () => '1.0.0',
      downloadsDirectory: () => join(root, 'downloads'),
      channel: new FeedbackChannel(),
      captureScreenshot: async () => null,
      logDirectories: [logDirectory],
      cacheDirectory: join(root, 'cache'),
      maxLogFamilyBytes: 32,
    })

    const preview = await manager.preview({
      includeRuntimeLogs: true,
      includeTaskInfo: true,
      includeScreenshot: false,
      includeSystemInfo: false,
      note: 'Split credential line check',
      taskContext: {
        token: 'bare-token-secret',
        secret: 'bare-secret-value',
        'x-api-key': 'header-key-secret',
        'x-auth-token': 'header-auth-secret',
        'x-acs-dingtalk-access-token': 'header-dt-secret',
      },
      composerDiagnostics: null,
      attachments: [],
    })

    const rotatedEntry = preview.entries.find(
      entry => entry.archivePath === 'logs/executor/executor.log.1'
    )
    expect(rotatedEntry).toBeDefined()
    expect(rotatedEntry?.content).toContain('[truncated: omitted')
    expect(rotatedEntry?.content).not.toContain('opaque-split-secret-value')
    expect(rotatedEntry?.content).not.toContain('ue-split-secret-value')
    const [, bodyAfterMarker = ''] = (rotatedEntry?.content ?? '').split('\n', 2)
    expect(bodyAfterMarker).toBe('')
    const taskEntry = preview.entries.find(entry => entry.archivePath === 'context/task.json')
    for (const leaked of [
      'bare-token-secret',
      'bare-secret-value',
      'header-key-secret',
      'header-auth-secret',
      'header-dt-secret',
    ]) {
      expect(taskEntry?.content).not.toContain(leaked)
    }
    await manager.discard(preview.stagingId)
  })
})
