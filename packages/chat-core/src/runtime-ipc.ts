import { createSocketClient, type AuthenticatedSocketClient, type SocketAccount } from "./socket";
import {
  decodeBrowserGzipJson,
  readRuntimeTaskList,
  readRuntimeTranscript,
  TRANSCRIPT_ACK_TIMEOUT_MS,
  TRANSCRIPT_FRAME_MS,
  TRANSCRIPT_TIMEOUT_MS,
} from './runtime-transcript-transport'
import { subscribeToRequest } from './request-cache'

export interface RuntimeEvent {
  event: string;
  payload: Record<string, unknown>;
  sequence?: number;
}

const WEWORK_RUNTIME_NAMESPACE = "/wework-runtime";
const REQUEST_EVENT = "runtime:request";
const RUNTIME_EVENT = "runtime:event";
const ACK_TIMEOUT_MS = 75_000;
const TRANSCRIPT_SEARCH_TIMEOUT_MS = 120_000;
export const RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS = TRANSCRIPT_ACK_TIMEOUT_MS
const RUNTIME_RPC_COMPRESSED_ENCODING = "gzip+base64+json";
const RPC_ACK_GRACE_MS = 10_000;
const MAX_COMMAND_TIMEOUT_SECONDS = 600;

export interface RuntimeIpcClientOptions {
  socketBaseUrl: string | (() => string | Promise<string>);
  socketPath: string;
  getToken: () => string | null;
  account?: SocketAccount;
  clientOrigin?: "web" | "wework";
}

interface RuntimeIpcAck<T> {
  id?: string;
  ok?: boolean;
  result?: T;
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    details?: Record<string, unknown>;
  };
}

export interface CloudRuntimeIpcClient {
  request: <T>(
    method: string,
    params?: Record<string, unknown>,
    deviceId?: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ) => Promise<T>;
  subscribe: (handler: (event: RuntimeEvent) => void) => Promise<() => void>;
  reconnect: () => Promise<void>;
  dispose: () => void;
}

export function createCloudRuntimeIpcClient(
  options: RuntimeIpcClientOptions,
): CloudRuntimeIpcClient {
  const client = createSocketClient({
    socketBaseUrl:
      typeof options.socketBaseUrl === "function"
        ? options.socketBaseUrl
        : () => options.socketBaseUrl as string,
    path: options.socketPath,
    namespace: WEWORK_RUNTIME_NAMESPACE,
    getToken: options.getToken,
    account: options.account,
    auth: { client_origin: options.clientOrigin ?? "wework" },
    logger: console,
  });

  const lifetime = new AbortController()
  const session = options.account
    ? AbortSignal.any([lifetime.signal, options.account.signal])
    : lifetime.signal
  return {
    request<T>(
      method: string,
      params: Record<string, unknown> = {},
      deviceId?: string,
      timeoutMs = method === "runtime.tasks.transcript.search"
        ? TRANSCRIPT_SEARCH_TIMEOUT_MS
        : method === 'runtime.tasks.transcript' ? TRANSCRIPT_ACK_TIMEOUT_MS : ACK_TIMEOUT_MS,
      signal?: AbortSignal,
    ): Promise<T> {
      const requestSignal = signal ? AbortSignal.any([session, signal]) : session
      if (method === 'runtime.tasks.list') {
        const release = (page: unknown) => {
          const transfer = (page as {
            transfer?: { snapshotId?: unknown; nextOffset?: unknown }
          })?.transfer
          const snapshotId = transfer?.snapshotId
          if (
            !client.socket.connected ||
            typeof snapshotId !== 'string' ||
            !/^[a-f0-9]{32}$/.test(snapshotId) ||
            transfer?.nextOffset == null
          ) return
          // Best effort: never reconnect or delay the next refresh for cleanup.
          void emitRuntimeRequest(client, method, {
            ...params,
            taskListProtocolVersion: 1,
            taskListTransfer: { snapshotId, release: true },
          }, deviceId, timeoutMs, session).catch(() => undefined)
        }
        return readRuntimeTaskList<T>(
          params,
          query => emitRuntimeRequest(client, method, query, deviceId, timeoutMs, requestSignal,
            query.taskListTransfer ? undefined : release),
          requestSignal,
          release
        )
      }
      if (
        method === "runtime.tasks.transcript" &&
        params.transcriptProtocolVersion === undefined
      ) {
        return readRuntimeTranscript<T>(
          params,
          (query, chunkSignal, concurrent) => {
            // Either reply may be queued behind its sibling on the same connection.
            const budget = timeoutMs + (concurrent ? TRANSCRIPT_FRAME_MS : 0)
            return emitRuntimeRequest(client, method, query, deviceId, budget, chunkSignal)
          },
          { signal: requestSignal }
        )
      }
      return emitRuntimeRequest<T>(client, method, params, deviceId, timeoutMs, requestSignal)
    },
    async subscribe(
      handler: (event: RuntimeEvent) => void,
    ): Promise<() => void> {
      options.account?.signal.throwIfAborted();
      const runtimeHandler = (event: RuntimeEvent) => {
        handler(event);
      };
      // The facade retains listeners across reconnects; registration must not
      // depend on the first handshake finishing within the RPC timeout.
      client.socket.on(RUNTIME_EVENT, runtimeHandler);
      const unsubscribeReconnect = client.onReconnect(() => {
        // The relay has no replay cursor: a new connection invalidates continuity.
        handler({
          event: "executor.event_lagged",
          payload: { skipped: 0, reason: "transport_reconnected" },
        });
      });
      const cleanup = () => {
        client.socket.off(RUNTIME_EVENT, runtimeHandler);
        unsubscribeReconnect();
      };
      try {
        await client.connect();
        options.account?.signal.throwIfAborted();
        return cleanup;
      } catch (error) {
        cleanup();
        throw error;
      }
    },
    async reconnect() {
      client.disconnect();
      await client.connect(undefined, true);
      await client.ensureConnected();
    },
    dispose() {
      lifetime.abort()
      client.dispose();
    },
  };
}

function emitWithRuntimeAck<T>(
  client: AuthenticatedSocketClient,
  request: { method: string; [key: string]: unknown },
  timeoutMs: number,
  acknowledge: (ack: RuntimeIpcAck<T> | undefined) => void
) {
  if (request.method !== 'runtime.tasks.list') {
    client.socket.emit(REQUEST_EVENT, request, acknowledge)
    return
  }
  // Bound Socket.IO's own ACK registry even when the caller has stopped waiting.
  // The application timeout and disconnect handlers own the rejection reason.
  client.getRawSocket()?.timeout(timeoutMs).emit(
    REQUEST_EVENT,
    request,
    (error: Error | null, ack: RuntimeIpcAck<T>) => {
      if (!error) acknowledge(ack)
    }
  )
}

async function emitRuntimeRequest<T>(
  client: AuthenticatedSocketClient,
  method: string,
  params: Record<string, unknown>,
  deviceId?: string,
  timeoutMs = ACK_TIMEOUT_MS,
  signal?: AbortSignal,
  onLateResult?: (result: unknown) => void,
): Promise<T> {
  signal?.throwIfAborted()
  const requestId = `cloud-runtime-${globalThis.crypto.randomUUID()}`;
  const startedAt = Date.now();
  const targetDeviceId = deviceId ?? deviceIdFromParams(params);
  if (!targetDeviceId) {
    throw new Error(`Cloud runtime request ${method} missing deviceId`);
  }
  console.debug("[Wework] Cloud runtime RPC request started", {
    request_id: requestId,
    method,
    device_id: targetDeviceId,
  });
  try {
    await subscribeToRequest(client.ensureConnected(), signal)
  } catch (error) {
    signal?.throwIfAborted()
    console.warn("[Wework] Cloud runtime RPC connection failed", {
      request_id: requestId,
      method,
      device_id: targetDeviceId,
      elapsed_ms: Date.now() - startedAt,
    });
    throw error;
  }
  signal?.throwIfAborted()
  const relayTimeoutSeconds = resolveRelayTimeoutSeconds(
    method,
    params,
    timeoutMs,
  );
  const acknowledgementTimeoutMs =
    method === "device.execute_command" ||
    method === "runtime.tasks.transcript.search"
      ? relayTimeoutSeconds * 1000 + RPC_ACK_GRACE_MS
      : timeoutMs;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      globalThis.clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort)
      client.socket.off("disconnect", onDisconnect);
    };
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal?.reason)
    }
    const onDisconnect = (reason: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      console.warn("[Wework] Cloud runtime RPC connection closed", {
        request_id: requestId,
        method,
        device_id: targetDeviceId,
        elapsed_ms: Date.now() - startedAt,
        reason,
      });
      reject(new Error(`${method} connection closed`));
    };
    const timeout = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      console.warn("[Wework] Cloud runtime RPC request timed out", {
        request_id: requestId,
        method,
        device_id: targetDeviceId,
        elapsed_ms: Date.now() - startedAt,
      });
      reject(new Error(`${method} timed out`));
    }, acknowledgementTimeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true })
    client.socket.on("disconnect", onDisconnect);
    if (!client.socket.connected) {
      onDisconnect("connection closed before request");
      return;
    }
    emitWithRuntimeAck<T>(
      client,
      {
        type: "request",
        id: requestId,
        method,
        params,
        device_id: targetDeviceId,
        timeout_seconds: relayTimeoutSeconds,
      },
      acknowledgementTimeoutMs,
      (ack: RuntimeIpcAck<T> | undefined) => {
        if (settled) {
          onLateResult?.(ack?.result)
          if (signal?.aborted) return
          console.warn(
            "[Wework] Cloud runtime RPC acknowledgement arrived after settlement",
            {
              request_id: requestId,
              method,
              device_id: targetDeviceId,
              elapsed_ms: Date.now() - startedAt,
            },
          );
          return;
        }
        settled = true;
        cleanup();
        if (!ack) {
          console.warn(
            "[Wework] Cloud runtime RPC returned an empty acknowledgement",
            {
              request_id: requestId,
              method,
              device_id: targetDeviceId,
              elapsed_ms: Date.now() - startedAt,
            },
          );
          reject(new Error(`${method} returned an empty acknowledgement`));
          return;
        }
        if (ack.ok === false || ack.error) {
          const receipt = readRejectedTaskReceipt(method, ack);
          if (receipt) {
            resolve(receipt as T);
            return;
          }
          console.warn(
            "[Wework] Cloud runtime RPC request failed",
            JSON.stringify({
              request_id: requestId,
              method,
              device_id: targetDeviceId,
              elapsed_ms: Date.now() - startedAt,
              code: ack.error?.code,
              retryable: ack.error?.retryable,
              acknowledgement_matches_request: ack.id === requestId,
              ...(method === "runtime.tasks.transcript" && {
                transcript_limit:
                  typeof params.limit === "number" ? params.limit : undefined,
                transcript_transfer: params.transcriptTransfer !== undefined,
                transcript_project_session: params.projectSession != null,
              }),
            }),
          );
          reject(
            Object.assign(new Error(formatRuntimeIpcError(ack)), {
              code: ack.error?.code,
              retryable: ack.error?.retryable,
              details: ack.error?.details,
            }),
          );
          return;
        }
        void decodeRuntimeIpcResult<T>(ack.result ?? null, signal).then(
          (result) => {
            if (signal?.aborted) {
              onLateResult?.(result)
              reject(signal.reason)
              return
            }
            console.debug("[Wework] Cloud runtime RPC request finished", {
              request_id: requestId,
              method,
              device_id: targetDeviceId,
              elapsed_ms: Date.now() - startedAt,
            });
            resolve(result);
          },
          (error) => {
            console.warn(
              "[Wework] Cloud runtime RPC response decoding failed",
              {
                request_id: requestId,
                method,
                device_id: targetDeviceId,
                elapsed_ms: Date.now() - startedAt,
              },
            );
            reject(error);
          },
        );
      },
    );
  });
}

async function decodeRuntimeIpcResult<T>(result: unknown, signal?: AbortSignal): Promise<T> {
  if (!isCompressedRuntimeIpcResult(result)) {
    return result as T;
  }

  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Runtime RPC gzip decompression is not supported')
  }
  return decodeBrowserGzipJson(result.payload, signal) as Promise<T>
}

function isCompressedRuntimeIpcResult(
  result: unknown,
): result is { __runtimeRpcEncoding: string; payload: string } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  const value = result as Record<string, unknown>;
  return (
    value.__runtimeRpcEncoding === RUNTIME_RPC_COMPRESSED_ENCODING &&
    typeof value.payload === "string"
  );
}

function resolveRelayTimeoutSeconds(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
): number {
  if (method === 'runtime.tasks.transcript') {
    return Math.ceil(Math.min(timeoutMs, TRANSCRIPT_TIMEOUT_MS) / 1000)
  }
  if (method !== "device.execute_command") {
    return Math.ceil(timeoutMs / 1000);
  }
  const requested = params.timeout_seconds;
  if (
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    requested <= 0
  ) {
    return Math.ceil(ACK_TIMEOUT_MS / 1000);
  }
  return Math.min(Math.ceil(requested), MAX_COMMAND_TIMEOUT_SECONDS);
}

function readRejectedTaskReceipt(
  method: string,
  ack: RuntimeIpcAck<unknown>,
): object | undefined {
  if (ack.ok !== false || !ack.error) return undefined;
  const { code, message, details } = ack.error;
  const receipt =
    method === "runtime.tasks.guidance" && code === "no_active_turn"
      ? details?.guidanceReceipt
      : method === "runtime.tasks.rollback" || method === "runtime.tasks.compact"
        ? details?.taskReceipt
        : undefined;
  if (
    !receipt ||
    typeof receipt !== "object" ||
    !("accepted" in receipt) ||
    receipt.accepted !== false ||
    !("success" in receipt) ||
    receipt.success !== false ||
    !("taskId" in receipt) ||
    typeof receipt.taskId !== "string" ||
    !receipt.taskId ||
    !("error" in receipt) ||
    typeof receipt.error !== "string" ||
    receipt.error.trim() !== message ||
    ("code" in receipt ? receipt.code : "runtime_rpc_failed") !== code
  ) {
    return undefined;
  }
  return receipt;
}

function formatRuntimeIpcError(ack: RuntimeIpcAck<unknown>): string {
  const code = ack.error?.code?.trim();
  const message = ack.error?.message?.trim() || "Cloud runtime request failed";
  return code ? `${code}: ${message}` : message;
}

function deviceIdFromParams(
  params: Record<string, unknown>,
): string | undefined {
  const direct =
    stringField(params, "deviceId") ?? stringField(params, "device_id");
  if (direct) return direct;
  const address = recordField(params, "address");
  return stringField(address, "deviceId") ?? stringField(address, "device_id");
}

function recordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = record[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
