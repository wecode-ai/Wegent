import { toolArgumentError } from './tool-arguments.js'

export const feedbackProjectId = /^[0-9]{1,20}$/

const feedbackIdentity = {
  projectId: {
    type: 'string',
    pattern: feedbackProjectId.source,
    description: 'Copy project_id from the configured get_feedback_destination result.',
  },
  destinationId: {
    type: 'string',
    pattern: '^(bundle|text)\\.[a-f0-9]{64}$',
    description: 'Copy destination_id from the same get_feedback_destination result.',
  },
  reportId: {
    type: 'string',
    pattern: '^[A-Za-z0-9._-]{1,64}$',
    description:
      'Generate one ID per reviewed report. Reuse it for receipt checks and any authorized retry.',
  },
} as const

const processTarget = { enum: ['main', 'renderer', 'executor'] } as const
const definitions = [
  {
    name: 'inspect_conversation',
    request: { action: 'inspect-conversation' },
    description:
      'Read live in-memory state for a conversation on this device, including its queue, active turn, observed approvals and native Codex activity.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Use the local task ID on this device.',
        },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_instance',
    request: { action: 'status' },
    description:
      'Identify the running Wework instance and process IDs bound to this local diagnostic session.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_feedback_destination',
    request: { action: 'feedback-destination' },
    description:
      'Resolve the manual feedback board. Only state=configured supplies project_id and destination_id for projectId and destinationId. Stop on unconfigured or failed.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_feedback_receipt',
    request: { action: 'feedback-receipt' },
    description:
      'Check a previous feedback submission without submitting it again. Use the original projectId, destinationId and reportId. Unknown does not mean failure.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: feedbackIdentity,
      required: Object.keys(feedbackIdentity),
      additionalProperties: false,
    },
  },
  {
    name: 'submit_feedback_report',
    request: { action: 'submit-feedback-report' },
    description:
      'Submit a reviewed report using get_feedback_destination.project_id as projectId and destination_id as destinationId. The desktop asks for confirmation and includes redacted diagnostics only when accepts_bundle is true. For state=unknown, check get_feedback_receipt with the same IDs. Stop on cancellation.',
    annotations: { readOnlyHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        ...feedbackIdentity,
        title: {
          type: 'string',
          minLength: 1,
          maxLength: 255,
          pattern: '\\S',
          description: 'Provide non-blank text.',
        },
        description: {
          type: 'string',
          minLength: 1,
          maxLength: 20000,
          pattern: '\\S',
          description: 'Provide non-blank text.',
        },
      },
      required: [...Object.keys(feedbackIdentity), 'title', 'description'],
      additionalProperties: false,
    },
  },
  {
    name: 'read_trace_logs',
    request: { action: 'logs' },
    annotations: { readOnlyHint: true },
    description:
      'Pass {} to list log sources for this instance. Pass one exact name from sources as source to read its redacted tail. Check truncated and logPath for the full local excerpt.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string' } },
      additionalProperties: false,
    },
  },
  {
    name: 'sample_process_stacks',
    request: { action: 'sample' },
    description:
      'Collect a five-second native CPU and thread stack sample for a Wework component. Supported on macOS.',
    inputSchema: {
      type: 'object',
      properties: { target: processTarget },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_native_memory',
    request: { action: 'native-memory' },
    description:
      'Export a macOS virtual memory region summary for the selected Wework process, including the native Executor.',
    inputSchema: {
      type: 'object',
      properties: { target: processTarget },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'record_main_cpu',
    request: { action: 'record', target: 'main' },
    description:
      'Record a ten-second Electron main-process V8 CPU profile and export it on this device.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'export_main_heap',
    request: { action: 'heap', target: 'main' },
    description:
      'Export a local Electron main-process JavaScript heap snapshot. This may pause the current app. The snapshot can contain private application data.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'record_renderer',
    request: { action: 'record', target: 'renderer' },
    description:
      'Record the current Wework workbench renderer while the user reproduces a problem. Returns local CPU profile, Chromium trace, and bounded console and exception stack files.',
    inputSchema: {
      type: 'object',
      properties: {
        durationMs: { type: 'integer', minimum: 1_000, maximum: 30_000, default: 10_000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'export_renderer_heap',
    request: { action: 'heap', target: 'renderer' },
    description:
      'Export a local JavaScript heap snapshot of the current Wework workbench renderer. May briefly pause rendering. The snapshot can contain private application data.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const

const routes = new Map<string, Pick<(typeof definitions)[number], 'request' | 'inputSchema'>>()
const tools = definitions.map(({ request, ...tool }) => {
  routes.set(tool.name, { request, inputSchema: tool.inputSchema })
  return tool
})

export async function dispatchDiagnosticsMcp(
  message: Record<string, unknown>,
  collect: (request: Record<string, unknown>) => Promise<unknown>
): Promise<Record<string, unknown> | null> {
  const { method, id } = message
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }
  }
  if (id === undefined) return null

  const respond = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  const params = message.params as Record<string, unknown> | undefined
  if (method === 'initialize') {
    return respond({
      protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(
        String(params?.protocolVersion)
      )
        ? params?.protocolVersion
        : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'wework_diagnostics', version: '1.0.0' },
    })
  }
  if (method === 'ping') return respond({})
  if (method === 'tools/list') return respond({ tools })
  if (method !== 'tools/call') {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown MCP method' } }
  }

  try {
    const name = params?.name
    const route = typeof name === 'string' && routes.get(name)
    if (!route) throw new Error('Unknown diagnostics tool. Choose a name from tools/list.')
    const args = readArguments(params?.arguments)
    const error = toolArgumentError(route.inputSchema, args)
    if (error) throw new Error(`${name}: ${error}`)
    const data = await collect({ ...args, ...route.request })
    return respond({ content: [{ type: 'text', text: JSON.stringify(data) }] })
  } catch (error) {
    return respond({
      content: [
        { type: 'text', text: error instanceof Error ? error.message : 'Collection failed' },
      ],
      isError: true,
    })
  }
}

function readArguments(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Tool arguments must be an object')
  }
  return value as Record<string, unknown>
}
