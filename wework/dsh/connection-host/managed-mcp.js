const READ_TIMEOUT_MS = 45_000
const CLOSE_TIMEOUT_MS = 2_000

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

function denied() {
  return failure('connection_tool_denied', 'Tool is not a unique read-only tool of this dependency')
}

function transportFor(config, sdk, signal) {
  const environment = config.environmentValues ?? {}
  if (config.type === 'stdio') {
    const env = Object.fromEntries(
      (config.envVars ?? []).flatMap(name =>
        Object.hasOwn(environment, name) ? [[name, environment[name]]] : []
      )
    )
    return new sdk.StdioClientTransport({
      command: config.command,
      args: config.args,
      cwd: config.cwd,
      env: { ...env, ...config.env },
      stderr: 'ignore',
    })
  }
  if (config.type === 'streamable-http') {
    const url = new URL(config.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw failure('connection_mcp_failed', 'Invalid MCP service URL')
    }
    const headers = new Headers(config.headers)
    for (const [header, name] of Object.entries(config.envHeaders ?? {})) {
      if (Object.hasOwn(environment, name)) headers.set(header, environment[name])
    }
    const bearer = Object.hasOwn(environment, config.bearerTokenEnvVar)
      ? environment[config.bearerTokenEnvVar]
      : undefined
    if (bearer) headers.set('authorization', `Bearer ${bearer}`)
    return new sdk.StreamableHTTPClientTransport(url, {
      requestInit: { headers },
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 30_000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 0,
      },
      fetch: (input, init) => {
        const deadline = init?.method === 'DELETE' ? AbortSignal.timeout(CLOSE_TIMEOUT_MS) : signal
        return fetch(input, {
          ...init,
          redirect: 'error',
          signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
        })
      },
    })
  }
  throw failure('connection_mcp_failed', 'Unsupported MCP service transport')
}

function readFilter(config, declared) {
  const enabled = config.enabledTools && new Set(config.enabledTools)
  const disabled = new Set(config.disabledTools)
  const approvals = config.toolApprovalModes ?? {}
  return tool => {
    const mode = Object.hasOwn(approvals, tool.name) ? approvals[tool.name] : config.approvalMode
    return readable(tool, enabled, disabled, declared) && approvalAllowsRead(tool.annotations, mode)
  }
}

function approvalAllowsRead(annotations, mode) {
  if (mode === undefined || mode === 'approve') return true
  if (mode === 'writes') return annotations?.readOnlyHint === true
  if (mode === 'auto')
    return (
      annotations?.readOnlyHint === true ||
      (annotations?.destructiveHint === false && annotations?.openWorldHint === false)
    )
  return false
}

function readable(tool, enabled, disabled, declared) {
  const name = tool.name
  return (
    Boolean(name) &&
    (!enabled || enabled.has(name)) &&
    !disabled.has(name) &&
    tool.annotations?.readOnlyHint !== false &&
    tool.annotations?.destructiveHint !== true &&
    (tool.annotations?.readOnlyHint === true || declared.has(name))
  )
}

async function mcpRequest(operation, sdk, signal, catalog = false) {
  try {
    return await operation()
  } catch (error) {
    signal.throwIfAborted()
    if (
      (sdk.UnauthorizedError && error instanceof sdk.UnauthorizedError) ||
      error?.status === 401
    ) {
      throw failure('connection_auth_required', 'The MCP service requires authorization')
    }
    if (catalog) throw failure('connection_mcp_catalog_failed', 'MCP tool discovery failed')
    throw failure('connection_mcp_failed', 'The MCP request failed')
  }
}

async function withServer(config, sdk, signal, action) {
  signal.throwIfAborted()
  const transport = transportFor(config, sdk, signal)
  const client = new sdk.Client(
    { name: 'Wework connection host', version: '1.0.0' },
    { listMaxPages: 100 }
  )
  try {
    await mcpRequest(() => client.connect(transport, { signal }), sdk, signal, true)
    if (!client.getServerCapabilities()?.tools) return await action(client, [])
    // The SDK follows pagination and bounds the number of pages.
    const { tools } = await mcpRequest(
      () => client.listTools(undefined, { signal, cacheMode: 'refresh' }),
      sdk,
      signal,
      true
    )
    return await action(client, tools)
  } finally {
    // Cleanup failures must not obscure an authorization failure or a tool outcome.
    try {
      if (transport.sessionId) await transport.terminateSession()
    } catch {
      // Closing the transport below still aborts the remaining local requests.
    } finally {
      await client.close().catch(() => {})
    }
  }
}

export async function readManagedMcp(request, { signal, revalidate, clientSdk }) {
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS)
  const readSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const { servers, operation, server, tool, arguments: args, readTools } = request
  const declared = new Map()
  for (const grant of readTools ?? []) {
    if (!declared.has(grant.server)) declared.set(grant.server, new Set())
    declared.get(grant.server).add(grant.tool)
  }
  const empty = new Set()
  try {
    readSignal.throwIfAborted()
    if (operation === 'listTools') {
      const catalog = []
      for (const [name, config] of Object.entries(servers)) {
        const canRead = readFilter(config, declared.get(name) ?? empty)
        await withServer(config, clientSdk, readSignal, (_, tools) => {
          for (const entry of tools) {
            if (!canRead(entry)) continue
            const { name: toolName, description, inputSchema, annotations } = entry
            catalog.push({
              server: name,
              name: toolName,
              description: description ?? null,
              inputSchema,
              annotations: annotations ?? null,
            })
          }
        })
      }
      return { tools: catalog }
    }
    if (operation !== 'callTool' || !Object.hasOwn(servers, server)) throw denied()
    const config = servers[server]
    const canRead = readFilter(config, declared.get(server) ?? empty)
    return await withServer(config, clientSdk, readSignal, async (client, tools) => {
      const matches = tools.filter(entry => entry.name === tool)
      if (matches.length !== 1 || !canRead(matches[0])) throw denied()
      await revalidate(readSignal)
      readSignal.throwIfAborted()
      return mcpRequest(
        () =>
          client.callTool(
            { name: tool, arguments: args },
            { signal: readSignal, toolDefinition: matches[0] }
          ),
        clientSdk,
        readSignal
      )
    })
  } catch (error) {
    if (signal?.aborted) throw failure('request_cancelled', 'Connection read cancelled')
    if (deadline.aborted)
      throw failure('connection_mcp_timeout', 'Background MCP request timed out')
    throw error
  }
}
