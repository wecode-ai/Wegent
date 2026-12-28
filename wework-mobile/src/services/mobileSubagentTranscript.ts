import type { RuntimeTranscriptResponse as CoreTranscript } from '../../../packages/chat-core/src/runtime'
import {
  TRANSCRIPT_ACK_TIMEOUT_MS,
  TRANSCRIPT_TIMEOUT_MS,
} from '../../../packages/chat-core/src/runtime-transcript-transport'
import { projectMobileRuntimeTranscript } from '../domain/runtimeTranscript'
import type { RuntimeTaskAddress, RuntimeTranscriptResponse } from '../types/runtime'
import type { LocalRuntime } from './localRuntime'
import { throwIfAborted } from './mobileAbort'
import type { RuntimeStream } from './runtimeStream'

type Transcript = CoreTranscript & { taskId: string }
type PacketRequest = (query: Record<string, unknown>) => Promise<unknown>

interface ThreadReader {
  device?: Pick<RuntimeStream, 'request'>
  local?: LocalRuntime
  read: (
    params: Record<string, unknown>,
    request: PacketRequest,
    guard?: () => void
  ) => Promise<Transcript>
  post: PacketRequest
}

/** Keep the parent's address immutable and scope every packet to the selected child. */
export async function readMobileSubagentTranscript(
  address: RuntimeTaskAddress,
  threadId: string,
  reader: ThreadReader,
  signal?: AbortSignal
): Promise<RuntimeTranscriptResponse> {
  if (!threadId.trim()) throw new Error('A thread view requires an explicit thread identity')
  throwIfAborted(signal)
  const params = { ...address, threadId, includeFullContent: true }
  const { device, local, read } = reader
  let response: Transcript
  if (local?.ownsDevice(params.deviceId)) {
    response = await read(
      params,
      query => local.request('runtime.tasks.transcript', query, undefined, signal),
      local.createRequestGuard(params.deviceId, signal)
    )
  } else if (address.projectSession != null) {
    // The server owns project bindings. A caller-supplied view cannot override them.
    response = await read(params, reader.post)
  } else if (device) {
    response = await read(params, query =>
      device.request(
        'runtime.tasks.transcript',
        query,
        params.deviceId,
        TRANSCRIPT_ACK_TIMEOUT_MS,
        {
          signal,
          relayTimeoutSeconds: TRANSCRIPT_TIMEOUT_MS / 1000,
        }
      )
    )
  } else {
    response = await read(params, query => reader.post({ ...query, threadViewId: threadId }))
  }
  throwIfAborted(signal)
  if (response.threadId !== threadId)
    throw new Error('Runtime returned a different thread for the requested view')
  if (response.taskId !== params.taskId)
    throw new Error('Runtime returned a different task for the requested view')
  return projectMobileRuntimeTranscript(response)
}
