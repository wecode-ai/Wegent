import { createSocketClient, type AuthenticatedSocketClient } from "./socket";
import { readRuntimeTranscript } from "./runtime-transcript-transport";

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
export const RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS = 15_000;
const RUNTIME_RPC_COMPRESSED_ENCODING = "gzip+base64+json";
const RPC_ACK_GRACE_MS = 10_000;
const MAX_COMMAND_TIMEOUT_SECONDS = 600;

interface DecompressionStreamConstructor {
  new (format: string): TransformStream<Uint8Array, Uint8Array>;
}

export interface RuntimeIpcClientOptions {
  socketBaseUrl: string | (() => string | Promise<string>);
  socketPath: string;
  getToken: () => string | null;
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
    auth: { client_origin: options.clientOrigin ?? "wework" },
    logger: console,
  });

  return {
    request<T>(
      method: string,
      params: Record<string, unknown> = {},
      deviceId?: string,
      timeoutMs = method === "runtime.tasks.transcript.search"
        ? TRANSCRIPT_SEARCH_TIMEOUT_MS
        : ACK_TIMEOUT_MS,
    ): Promise<T> {
      if (
        method === "runtime.tasks.transcript" &&
        params.transcriptProtocolVersion === undefined
      ) {
        return readRuntimeTranscript<T>(params, (query) =>
          emitRuntimeRequest<unknown>(
            client,
            method,
            query,
            deviceId,
            timeoutMs,
          ),
        );
      }
      return emitRuntimeRequest<T>(client, method, params, deviceId, timeoutMs);
    },
    async subscribe(
      handler: (event: RuntimeEvent) => void,
    ): Promise<() => void> {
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
      client.dispose();
    },
  };
}

async function emitRuntimeRequest<T>(
  client: AuthenticatedSocketClient,
  method: string,
  params: Record<string, unknown>,
  deviceId?: string,
  timeoutMs = ACK_TIMEOUT_MS,
): Promise<T> {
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
    await client.ensureConnected();
  } catch (error) {
    console.warn("[Wework] Cloud runtime RPC connection failed", {
      request_id: requestId,
      method,
      device_id: targetDeviceId,
      elapsed_ms: Date.now() - startedAt,
    });
    throw error;
  }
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
      client.socket.off("disconnect", onDisconnect);
    };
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

    client.socket.on("disconnect", onDisconnect);
    if (!client.socket.connected) {
      onDisconnect("connection closed before request");
      return;
    }
    client.socket.emit(
      REQUEST_EVENT,
      {
        type: "request",
        id: requestId,
        method,
        params,
        device_id: targetDeviceId,
        timeout_seconds: relayTimeoutSeconds,
      },
      (ack: RuntimeIpcAck<T> | undefined) => {
        if (settled) {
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
          const receipt = readRejectedTaskReceipt(method, params, ack);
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
        void decodeRuntimeIpcResult<T>(ack.result ?? null).then(
          (result) => {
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

async function decodeRuntimeIpcResult<T>(result: unknown): Promise<T> {
  if (!isCompressedRuntimeIpcResult(result)) {
    return result as T;
  }

  const DecompressionStreamCtor = (
    globalThis as unknown as {
      DecompressionStream?: DecompressionStreamConstructor;
    }
  ).DecompressionStream;
  if (!DecompressionStreamCtor) {
    throw new Error("Runtime RPC gzip decompression is not supported");
  }

  const binary = globalThis.atob(result.payload);
  const payload = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    payload[index] = binary.charCodeAt(index);
  }
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStreamCtor("gzip"));
  const decoded = await new Response(stream).text();
  return JSON.parse(decoded) as T;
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
  params: Record<string, unknown>,
  ack: RuntimeIpcAck<unknown>,
): object | undefined {
  if (ack.ok !== false || !ack.error) return undefined;
  const { code, message, details } = ack.error;
  const turnFork =
    method === "runtime.tasks.fork_at_turn" ||
    method === "runtime.tasks.fork_at_turn_keyed" ||
    method === "runtime.tasks.replay_fork_at_turn";
  const receipt =
    method === "runtime.tasks.guidance" && code === "no_active_turn"
      ? details?.guidanceReceipt
      : method === "runtime.tasks.rollback" ||
          method === "runtime.tasks.compact" ||
          turnFork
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
  if (!turnFork) return receipt;
  const requestedId = params.forkOperationId;
  const receiptId =
    "forkOperationId" in receipt ? receipt.forkOperationId : undefined;
  const requestedUuid = normalizedForkUuid(requestedId);
  if (!requestedUuid || requestedUuid !== normalizedForkUuid(receiptId)) {
    return undefined;
  }
  return receiptId === requestedId
    ? receipt
    : { ...receipt, forkOperationId: requestedId };
}

// Accept the same UUID spellings as the executor, which sends hyphenated lowercase IDs.
function normalizedForkUuid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.length === 32 && /^[0-9a-f]{32}$/i.test(value)) {
    return value.toLowerCase();
  }
  const id =
    value.length === 38 && value.startsWith("{") && value.endsWith("}")
      ? value.slice(1, -1)
      : value.length === 45 && value.startsWith("urn:uuid:")
        ? value.slice(9)
        : value;
  if (
    id.length === 36 &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  ) {
    return id.replaceAll("-", "").toLowerCase();
  }
  return undefined;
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
