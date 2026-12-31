// User-authorized external GitHub protocol simulation; gh and Wework stay real.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext, TLSSocket } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const GITHUB_PROTOCOL_SYNC_TOKEN = 'wegent-e2e-synced-protocol-token'
const NATIVE_TOKEN = 'wegent-e2e-native-protocol-token'
const PULLS_PATH = '/repos/wecode-ai/Wegent/pulls'
export const GITHUB_BRANCH_FIXTURE = {
  repository: 'wework-e2e-fork/branch-observation',
  upstream: 'wework-e2e-upstream/branch-observation',
  branch: 'fix/pr-status',
  number: 47,
  title: 'Upstream branch observation',
}
const BRANCH_REPOSITORY_PATH = `/repos/${GITHUB_BRANCH_FIXTURE.repository}`
const BRANCH_UPSTREAM_PATH = `/repos/${GITHUB_BRANCH_FIXTURE.upstream}`
const quote = value => `'${value.replaceAll("'", "'\\''")}'`

export async function createGithubAuthProtocol({ resultDir }, repositoryApi) {
  const { stdout } = await run('which', ['gh'])
  const gh = stdout.trim()
  const directory = join(resultDir, 'github-protocol')
  await mkdir(directory, { recursive: true })
  const state = {
    deviceMode: 'normal',
    approved: false,
    apiFailure: false,
    syncedValid: true,
    requests: [],
    branchPhase: null,
    branchRequests: [],
    branchHistoryRequests: [],
  }
  const sockets = new Set()
  const json = (response, status, body) => {
    response.writeHead(status, {
      'content-type': 'application/json',
      'x-oauth-scopes': 'repo, read:org, gist',
    })
    response.end(JSON.stringify(body))
  }
  const branchPullRequest = () => ({
    number: GITHUB_BRANCH_FIXTURE.number,
    title: GITHUB_BRANCH_FIXTURE.title,
    state: state.branchPhase === 'merged' ? 'MERGED' : 'OPEN',
    isDraft: false,
    url: `https://github.com/${GITHUB_BRANCH_FIXTURE.upstream}/pull/${GITHUB_BRANCH_FIXTURE.number}`,
    headRefName: GITHUB_BRANCH_FIXTURE.branch,
    headRefOid: 'a'.repeat(40),
    headRepository: { databaseId: 42, nameWithOwner: GITHUB_BRANCH_FIXTURE.repository },
    repository: { databaseId: 84, nameWithOwner: GITHUB_BRANCH_FIXTURE.upstream },
  })
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'https://github.com').pathname
    const token = (request.headers.authorization ?? '').replace(/^(token|bearer) /i, '')
    const account =
      token === NATIVE_TOKEN
        ? 'native'
        : token === GITHUB_PROTOCOL_SYNC_TOKEN && state.syncedValid
          ? 'synced'
          : null
    state.requests.push({ method: request.method, path, account })
    if ((state.branchPhase || repositoryApi) && path === '/graphql' && request.method === 'POST') {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        let input
        try {
          input = JSON.parse(Buffer.concat(chunks).toString())
        } catch {
          return json(response, 400, { message: 'Invalid GraphQL input' })
        }
        if (repositoryApi) {
          if (account !== 'native') return json(response, 401, { message: 'Bad credentials' })
          const pullRequest = repositoryApi.pullRequest(input)
          if (!pullRequest) return json(response, 400, { message: 'Unexpected PR query' })
          return json(response, 200, {
            data: {
              viewer: { databaseId: 701 },
              repository: { databaseId: repositoryApi.id, pullRequest },
            },
          })
        }
        const { variables } = input
        const viewer = { databaseId: account === 'native' ? 701 : 702 }
        if (
          state.branchPhase === 'merged' &&
          variables?.owner === 'wework-e2e-upstream' &&
          variables.repository === 'branch-observation'
        ) {
          if (!account) return json(response, 401, { message: 'Bad credentials' })
          if (variables.number !== GITHUB_BRANCH_FIXTURE.number)
            return json(response, 400, { message: 'Expected the exact historical PR' })
          return json(response, 200, {
            data: { viewer, repository: { databaseId: 84, pullRequest: branchPullRequest() } },
          })
        }
        if (
          variables?.owner === 'wework-e2e-fork' &&
          variables.repository === 'branch-observation'
        ) {
          const fixture = GITHUB_BRANCH_FIXTURE
          const phase = state.branchPhase
          state.branchRequests.push({ phase, ref: variables.ref, account })
          if (
            variables.ref !== `refs/heads/${fixture.branch}` ||
            !input.query.includes('associatedPullRequests')
          )
            return json(response, 400, { message: 'Expected the exact source-branch query' })
          if (!account) return json(response, 401, { message: 'Bad credentials' })
          if (phase === 'failed') return json(response, 503, { message: 'Branch read unavailable' })
          if (phase === 'account_changed')
            return json(response, 200, {
              data: { viewer: { databaseId: viewer.databaseId + 100 }, repository: null },
              errors: [
                {
                  type: 'NOT_FOUND',
                  path: ['repository'],
                  message: 'Repository unavailable to the new account',
                },
              ],
            })
          return json(response, 200, {
            data: {
              viewer,
              repository: {
                databaseId: 42,
                nameWithOwner: fixture.repository,
                parent:
                  phase === 'found' ? null : { databaseId: 84, nameWithOwner: fixture.upstream },
                ref:
                  phase === 'merged'
                    ? null
                    : {
                        name: fixture.branch,
                        prefix: 'refs/heads/',
                        open: { nodes: phase === 'found' ? [branchPullRequest()] : [] },
                        closed: { nodes: [] },
                      },
              },
            },
            ...(phase === 'found'
              ? {
                  errors: [
                    {
                      type: 'FORBIDDEN',
                      path: ['repository', 'parent'],
                      message: 'Parent metadata unavailable',
                    },
                  ],
                }
              : {}),
          })
        }
        if (state.apiFailure) return json(response, 503, { message: 'Protocol transport failure' })
        if (!account) return json(response, 401, { message: 'Bad credentials' })
        return json(response, 200, { data: { viewer: { login: `wegent-e2e-${account}` } } })
      })
      return
    }
    request.resume()
    if (repositoryApi?.routes.has(path)) {
      if (account !== 'native') return json(response, 401, { message: 'Bad credentials' })
      if (request.method !== 'GET') return json(response, 405, { message: 'Read only' })
      return json(response, 200, repositoryApi.routes.get(path))
    }
    if (path === '/login/device/code') {
      if (state.deviceMode === 'timeout') return
      return json(response, 200, {
        device_code: 'wegent-device',
        user_code: state.deviceMode === 'missing-code' ? '' : 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 1,
      })
    }
    if (path === '/login/oauth/access_token') {
      return json(
        response,
        200,
        state.approved
          ? { access_token: NATIVE_TOKEN, token_type: 'bearer', scope: 'repo,read:org,gist' }
          : { error: 'authorization_pending' }
      )
    }
    if (path === PULLS_PATH)
      return json(response, account ? 200 : 401, account ? [] : { message: 'Bad credentials' })
    if (state.branchPhase && path === BRANCH_REPOSITORY_PATH)
      return json(
        response,
        account ? 200 : 401,
        account
          ? { id: 42, full_name: GITHUB_BRANCH_FIXTURE.repository }
          : { message: 'Bad credentials' }
      )
    if (
      state.branchPhase === 'merged' &&
      [BRANCH_REPOSITORY_PATH, BRANCH_UPSTREAM_PATH].some(base => path === `${base}/pulls`)
    ) {
      if (!account) return json(response, 401, { message: 'Bad credentials' })
      const params = new URL(request.url, 'https://github.com').searchParams
      const head = params.get('head')
      const page = params.get('page')
      const perPage = params.get('per_page')
      const selection = params.get('state')
      state.branchHistoryRequests.push({ path, head, page, perPage, selection, account })
      if (head !== `wework-e2e-fork:${GITHUB_BRANCH_FIXTURE.branch}`)
        return json(response, 400, { message: 'Expected the exact historical head' })
      if (page !== '1') return json(response, 400, { message: 'History reads must be bounded' })
      if (selection === 'open' && perPage === '1') return json(response, 200, [])
      if (selection !== 'all' || perPage !== '30')
        return json(response, 400, { message: 'Expected a bounded first page' })
      return json(
        response,
        200,
        path === `${BRANCH_UPSTREAM_PATH}/pulls`
          ? Array.from({ length: 30 }, (_, index) => ({
              number: GITHUB_BRANCH_FIXTURE.number - index,
              state: 'closed',
              created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, 30 - index)).toISOString(),
              head: { ref: GITHUB_BRANCH_FIXTURE.branch, repo: { id: 42 } },
              base: { repo: { id: 84 } },
            }))
          : []
      )
    }
    if (path === '/user' || path === '/graphql' || path === '/') {
      const send = () => {
        if (state.apiFailure) return json(response, 503, { message: 'Protocol transport failure' })
        if (!account) return json(response, 401, { message: 'Bad credentials' })
        const user = { login: `wegent-e2e-${account}`, id: account === 'native' ? 701 : 702 }
        return json(
          response,
          200,
          path === '/graphql' ? { data: { viewer: { login: user.login } } } : user
        )
      }
      if (path === '/user' && state.userGate?.account === account) {
        const gate = state.userGate
        delete state.userGate
        gate.entered = true
        gate.release = send
        return
      }
      return send()
    }
    return json(response, 404, { message: `Unexpected GitHub protocol path: ${path}` })
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const log = join(directory, 'processes.jsonl')
  await writeFile(log, '')
  const processModule = fileURLToPath(new URL('./github-auth-process.mjs', import.meta.url))
  const wrap = async (name, kind, binary) => {
    const wrapper = join(directory, name)
    const args = [process.execPath, processModule, kind, binary, log]
    await writeFile(wrapper, `#!/bin/sh\nexec ${args.map(quote).join(' ')} "$@"\n`, { mode: 0o755 })
    return wrapper
  }
  await wrap('gh', 'gh', gh)
  // macOS uses gh's Unix transport; Linux also covers the older distro gh
  // through a process-scoped TLS proxy. Neither changes the system trust store.
  const socketDirectory = await mkdtemp(join(tmpdir(), 'gh-auth-'))
  const socketPath = join(socketDirectory, 'http.sock')
  const transportEnvironment = {}

  async function dispose() {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(socketDirectory, { recursive: true, force: true })
  }
  try {
    await startTransport(server, socketDirectory, socketPath, transportEnvironment, state)
  } catch (error) {
    await dispose()
    throw error
  }
  return {
    state,
    directory,
    log,
    socketPath,
    transportEnvironment,
    gatePath: join(directory, 'command-gate.json'),
    holdNextUser(account) {
      const gate = { account, entered: false }
      state.userGate = gate
      return gate
    },
    async prepareApp({ appEnvironment }) {
      if (repositoryApi) {
        // The PR scenario uses a disposable account, independent of the host's gh login.
        Object.assign(appEnvironment, {
          GH_CONFIG_DIR: socketDirectory,
          GH_TOKEN: NATIVE_TOKEN,
          GITHUB_TOKEN: '',
        })
      }
      const native = appEnvironment.GH_CONFIG_DIR
      if (transportEnvironment.WEWORK_E2E_GITHUB_SOCKET)
        await writeFile(
          join(native, 'config.yml'),
          `http_unix_socket: ${JSON.stringify(socketPath)}\n`
        )
      Object.assign(appEnvironment, transportEnvironment)
      appEnvironment.WEWORK_E2E_GITHUB_GATE = this.gatePath
      // Install only gh alongside the isolated profile's Node launcher. Switching
      // the whole app to the test runner's Node also changes the DSH runtime.
      const runtimeBin = join(appEnvironment.WEWORK_USER_DATA_DIR, 'runtime', 'bin')
      await mkdir(runtimeBin, { recursive: true, mode: 0o700 })
      const appGh = join(runtimeBin, 'gh')
      await link(join(directory, 'gh'), appGh)
      if (!repositoryApi) {
        const codex = await wrap('codex-observed', 'codex', appEnvironment.CODEX_BINARY_PATH)
        appEnvironment.CODEX_BINARY_PATH = codex
        appEnvironment.CODEX_BIN = codex
      }
      // Fail before launching desktop if the installed gh bypasses the fixture.
      // The probe never needs a stored credential.
      const probe = await run(
        appGh,
        ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
        { env: { ...appEnvironment, GH_TOKEN: NATIVE_TOKEN }, timeout: 10_000 }
      )
      assert.equal(probe.stdout.trim(), 'wegent-e2e-native')
    },
    async processes() {
      return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(JSON.parse)
    },
    async cleanup() {
      // The runner stops the desktop before tearing down the protocol fixture.
      state.branchPhase = null
      await dispose()
      await writeFile(
        join(resultDir, 'github-auth-protocol-diagnostics.json'),
        JSON.stringify(
          {
            protocolIntegration: true,
            processes: await this.processes(),
            requests: state.requests,
          },
          null,
          2
        )
      )
      assert.ok(
        state.requests.every(
          request =>
            [
              '/user',
              '/graphql',
              '/',
              '/login/device/code',
              '/login/oauth/access_token',
              PULLS_PATH,
              BRANCH_REPOSITORY_PATH,
              `${BRANCH_REPOSITORY_PATH}/pulls`,
              `${BRANCH_UPSTREAM_PATH}/pulls`,
            ].includes(request.path) || repositoryApi?.routes.has(request.path)
        ),
        'Unexpected GitHub protocol request'
      )
    },
  }
}

async function startTransport(server, socketDirectory, socketPath, transportEnvironment, state) {
  if (process.platform === 'linux') {
    const cert = join(socketDirectory, 'github.crt')
    const key = join(socketDirectory, 'github.key')
    await run('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=github.com',
      '-addext',
      'subjectAltName=DNS:github.com,DNS:api.github.com',
      '-keyout',
      key,
      '-out',
      cert,
    ])
    const secureContext = createSecureContext({
      key: await readFile(key),
      cert: await readFile(cert),
    })
    server.on('connect', (request, socket, head) => {
      socket.on('error', () => socket.destroy())
      if (!['github.com:443', 'api.github.com:443'].includes(request.url)) {
        state.requests.push({ method: 'CONNECT', path: request.url, account: null })
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        return
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) socket.unshift(head)
      const secured = new TLSSocket(socket, { isServer: true, secureContext })
      secured.on('error', () => secured.destroy())
      server.emit('connection', secured)
    })
    transportEnvironment.WEWORK_E2E_GITHUB_CA = cert
  } else {
    transportEnvironment.WEWORK_E2E_GITHUB_SOCKET = socketPath
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    if (process.platform === 'linux') server.listen(0, '127.0.0.1', resolve)
    else server.listen(socketPath, resolve)
  })
  if (process.platform === 'linux')
    transportEnvironment.WEWORK_E2E_GITHUB_PROXY = `http://127.0.0.1:${server.address().port}`
}
