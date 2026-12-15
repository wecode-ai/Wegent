import type { RuntimeContextUsage, RuntimeTaskAddress } from "./runtime";

export type RuntimeTokenMetricsPhase = "streaming" | "settled";

export interface RuntimeTokenMetricsSnapshot {
  turnId: string;
  phase: RuntimeTokenMetricsPhase;
  tokensPerSecond: number | null;
  cacheHitPercent: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  updatedAt: number;
}

export interface RuntimeTokenMetricsTurnIdentity {
  address: RuntimeTaskAddress;
  turnId: string;
}

interface OutputBucket {
  at: number;
  tokens: number;
}

interface CacheUsage {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
}

interface TurnState {
  turnId: string;
  lastDeltaAt: number | null;
  lastTokensPerSecond: number | null;
  liveWindow: OutputBucket[];
  cacheUsage: CacheUsage | null;
  lastPublishAt: number;
}

const LIVE_WINDOW_MS = 4_000;
const LIVE_BUCKET_MS = 250;
const STREAMING_PUBLISH_INTERVAL_MS = 1_000;
const MAX_OUTPUT_BUCKETS = Math.ceil(LIVE_WINDOW_MS / LIVE_BUCKET_MS) + 1;
const MAX_RETAINED_TASKS = 64;
const MIN_LIVE_WINDOW_MS = 1_000;
const MIN_LIVE_TOKENS = 3;

const turnsByTask = new Map<string, TurnState>();
const listenersByTask = new Map<string, Set<() => void>>();
const snapshotsByTask = new Map<string, RuntimeTokenMetricsSnapshot>();
const pendingPublishTimers = new Map<string, ReturnType<typeof setTimeout>>();
let collectionEnabled = false;

export function setRuntimeTokenMetricsCollectionEnabled(
  enabled: boolean,
): void {
  if (collectionEnabled === enabled) return;
  collectionEnabled = enabled;
  if (!enabled) clearAllRuntimeTokenMetrics();
}

export function runtimeTokenMetricsCollectionEnabled(): boolean {
  return collectionEnabled;
}

export function runtimeTokenMetricsKey(address: RuntimeTaskAddress): string {
  return address.deviceId + ":" + address.taskId;
}

export function runtimeTokenMetricsTaskHasListeners(
  address: RuntimeTaskAddress,
): boolean {
  return hasListeners(runtimeTokenMetricsKey(address));
}

function clearAllRuntimeTokenMetrics(): void {
  pendingPublishTimers.forEach((timer) => clearTimeout(timer));
  pendingPublishTimers.clear();
  turnsByTask.clear();
  snapshotsByTask.clear();
  listenersByTask.forEach((listeners) =>
    listeners.forEach((listener) => listener()),
  );
}

function clearTaskState(taskKey: string): void {
  turnsByTask.delete(taskKey);
  snapshotsByTask.delete(taskKey);
  clearPublishTimer(taskKey);
}

function touchTask(taskKey: string): void {
  const turn = turnsByTask.get(taskKey);
  if (!turn) return;
  turnsByTask.delete(taskKey);
  turnsByTask.set(taskKey, turn);
  while (turnsByTask.size > MAX_RETAINED_TASKS) {
    const oldest = turnsByTask.keys().next().value;
    if (oldest === undefined) break;
    clearTaskState(oldest);
    listenersByTask.get(oldest)?.forEach((listener) => listener());
  }
}

function hasListeners(taskKey: string): boolean {
  return (listenersByTask.get(taskKey)?.size ?? 0) > 0;
}

function publish(taskKey: string, snapshot: RuntimeTokenMetricsSnapshot): void {
  snapshotsByTask.delete(taskKey);
  snapshotsByTask.set(taskKey, snapshot);
  while (snapshotsByTask.size > MAX_RETAINED_TASKS) {
    const oldest = snapshotsByTask.keys().next().value;
    if (oldest === undefined) break;
    snapshotsByTask.delete(oldest);
  }
  listenersByTask.get(taskKey)?.forEach((listener) => listener());
}

function clearPublishTimer(taskKey: string): void {
  const timer = pendingPublishTimers.get(taskKey);
  if (timer !== undefined) clearTimeout(timer);
  pendingPublishTimers.delete(taskKey);
}

function publishNow(
  identity: RuntimeTokenMetricsTurnIdentity,
  turn: TurnState,
  phase: RuntimeTokenMetricsPhase,
  now: number,
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  clearPublishTimer(taskKey);
  if (!hasListeners(taskKey)) return;
  publish(taskKey, buildSnapshot(turn, phase, now));
  turn.lastPublishAt = now;
}

function scheduleStreamingPublish(
  identity: RuntimeTokenMetricsTurnIdentity,
  turn: TurnState,
  now: number,
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey) || pendingPublishTimers.has(taskKey)) return;
  const regularDelay = Math.max(
    0,
    STREAMING_PUBLISH_INTERVAL_MS - (now - turn.lastPublishAt),
  );
  const staleDelay =
    turn.lastDeltaAt === null
      ? regularDelay
      : Math.max(0, turn.lastDeltaAt + LIVE_WINDOW_MS - now);
  const timer = setTimeout(
    () => {
      pendingPublishTimers.delete(taskKey);
      if (turnsByTask.get(taskKey) !== turn) return;
      const publishedAt = Date.now();
      publish(taskKey, buildSnapshot(turn, "streaming", publishedAt));
      turn.lastPublishAt = publishedAt;
      if (
        turn.lastDeltaAt !== null &&
        publishedAt - turn.lastDeltaAt < LIVE_WINDOW_MS
      )
        scheduleStreamingPublish(identity, turn, publishedAt);
    },
    Math.min(regularDelay, staleDelay),
  );
  pendingPublishTimers.set(taskKey, timer);
}

function createTurn(turnId: string, now: number): TurnState {
  return {
    turnId,
    lastDeltaAt: null,
    lastTokensPerSecond: null,
    liveWindow: [],
    cacheUsage: null,
    lastPublishAt: now,
  };
}

function ensureTurn(
  identity: RuntimeTokenMetricsTurnIdentity,
  now: number,
): TurnState {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const current = turnsByTask.get(taskKey);
  if (current?.turnId === identity.turnId) {
    touchTask(taskKey);
    return current;
  }
  clearPublishTimer(taskKey);
  const turn = createTurn(identity.turnId, now);
  turnsByTask.set(taskKey, turn);
  touchTask(taskKey);
  return turn;
}

function estimateTextTokens(text: string): number {
  let tokens = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x20) continue;
    const isCjk =
      (codePoint >= 0x3000 && codePoint <= 0x303f) ||
      (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
      (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xff00 && codePoint <= 0xffef);
    tokens += isCjk ? 1 : 0.25;
  }
  return tokens;
}

function addOutput(turn: TurnState, tokens: number, now: number): void {
  if (tokens <= 0) return;
  turn.lastDeltaAt = now;
  const bucketStart = Math.floor(now / LIVE_BUCKET_MS) * LIVE_BUCKET_MS;
  const last = turn.liveWindow.at(-1);
  if (last?.at === bucketStart) last.tokens += tokens;
  else turn.liveWindow.push({ at: bucketStart, tokens });
  while (turn.liveWindow.length > MAX_OUTPUT_BUCKETS) turn.liveWindow.shift();
}

function pruneLiveWindow(turn: TurnState, now: number): void {
  const cutoff = now - LIVE_WINDOW_MS;
  while (turn.liveWindow.length > 0 && turn.liveWindow[0].at < cutoff)
    turn.liveWindow.shift();
}

function observeTokensPerSecond(turn: TurnState, now: number): number | null {
  if (turn.lastDeltaAt === null || now - turn.lastDeltaAt > LIVE_WINDOW_MS)
    return turn.lastTokensPerSecond;
  pruneLiveWindow(turn, now);
  if (turn.liveWindow.length === 0) return turn.lastTokensPerSecond;
  const first = turn.liveWindow[0];
  const elapsed = turn.lastDeltaAt - first.at;
  if (elapsed < MIN_LIVE_WINDOW_MS) return turn.lastTokensPerSecond;
  const tokens = turn.liveWindow.reduce(
    (sum, sample) => sum + sample.tokens,
    0,
  );
  if (tokens < MIN_LIVE_TOKENS) return turn.lastTokensPerSecond;
  turn.lastTokensPerSecond = tokens / (elapsed / 1000);
  return turn.lastTokensPerSecond;
}

function validTokenCount(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function cacheUsageFromUsage(
  usage: RuntimeContextUsage | null | undefined,
): CacheUsage | null {
  const last = usage?.last;
  if (!last) return null;
  const input = validTokenCount(last.inputTokens) ? last.inputTokens : 0;
  const cached = validTokenCount(last.cachedInputTokens)
    ? last.cachedInputTokens
    : 0;
  const output = validTokenCount(last.outputTokens) ? last.outputTokens : 0;
  // Providers differ on whether inputTokens includes cached tokens. Keep the
  // denominator valid for both conventions without admitting impossible usage.
  const uncached = cached > input ? input : Math.max(0, input - cached);
  if (cached === 0 && uncached === 0 && output === 0) return null;
  return {
    cachedInputTokens: cached,
    uncachedInputTokens: uncached,
    outputTokens: output,
  };
}

function cacheHitPercent(usage: CacheUsage | null): number | null {
  if (!usage) return null;
  const denominator = usage.cachedInputTokens + usage.uncachedInputTokens;
  if (denominator <= 0) return null;
  return Math.min(
    100,
    Math.max(0, (usage.cachedInputTokens / denominator) * 100),
  );
}

function buildSnapshot(
  turn: TurnState,
  phase: RuntimeTokenMetricsPhase,
  now: number,
): RuntimeTokenMetricsSnapshot {
  return {
    turnId: turn.turnId,
    phase,
    tokensPerSecond: observeTokensPerSecond(turn, now),
    cacheHitPercent: cacheHitPercent(turn.cacheUsage),
    cachedInputTokens: turn.cacheUsage?.cachedInputTokens ?? null,
    uncachedInputTokens: turn.cacheUsage?.uncachedInputTokens ?? null,
    outputTokens: turn.cacheUsage?.outputTokens ?? null,
    updatedAt: now,
  };
}

export function beginRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  baselineUsage: RuntimeContextUsage | null = null,
  now = Date.now(),
): boolean {
  if (!collectionEnabled) return false;
  if (!hasListeners(runtimeTokenMetricsKey(identity.address))) return false;
  const turn = ensureTurn(identity, now);
  turn.cacheUsage = cacheUsageFromUsage(baselineUsage);
  publishNow(identity, turn, "streaming", now);
  return true;
}

export function recordRuntimeTokenOutput(
  identity: RuntimeTokenMetricsTurnIdentity,
  output: {
    text: string;
    reasoning: string;
    contentMode?: "append" | "delta" | "snapshot";
  },
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey)) return;
  // Completed snapshots repeat already streamed content. Counting them would
  // inflate the estimate and create a false burst near the end of a turn.
  if (output.contentMode === "snapshot") return;
  const turn = ensureTurn(identity, now);
  addOutput(
    turn,
    estimateTextTokens(output.text) + estimateTextTokens(output.reasoning),
    now,
  );
  scheduleStreamingPublish(identity, turn, now);
}

export function recordRuntimeTokenUsage(
  identity: RuntimeTokenMetricsTurnIdentity,
  usage: RuntimeContextUsage,
  now = Date.now(),
): void {
  if (!collectionEnabled) return;
  const taskKey = runtimeTokenMetricsKey(identity.address);
  if (!hasListeners(taskKey)) return;
  const cacheUsage = cacheUsageFromUsage(usage);
  if (!cacheUsage) return;
  const turn = turnsByTask.get(taskKey);
  if (!turn || turn.turnId !== identity.turnId) return;
  turn.cacheUsage = cacheUsage;
  publishNow(identity, turn, "streaming", now);
}

export function settleRuntimeTokenMetrics(
  identity: RuntimeTokenMetricsTurnIdentity,
  now = Date.now(),
): void {
  const taskKey = runtimeTokenMetricsKey(identity.address);
  const turn = turnsByTask.get(taskKey);
  if (!turn || turn.turnId !== identity.turnId) return;
  publishNow(identity, turn, "settled", now);
  turnsByTask.delete(taskKey);
  clearPublishTimer(taskKey);
}

export function clearRuntimeTokenMetrics(address: RuntimeTaskAddress): void {
  const taskKey = runtimeTokenMetricsKey(address);
  clearTaskState(taskKey);
  listenersByTask.get(taskKey)?.forEach((listener) => listener());
}

export function clearRuntimeTokenMetricsForTests(): void {
  clearAllRuntimeTokenMetrics();
  listenersByTask.clear();
  collectionEnabled = false;
}

export function getRuntimeTokenMetrics(
  address: RuntimeTaskAddress | null | undefined,
): RuntimeTokenMetricsSnapshot | null {
  if (!address) return null;
  return snapshotsByTask.get(runtimeTokenMetricsKey(address)) ?? null;
}

export function subscribeRuntimeTokenMetrics(
  address: RuntimeTaskAddress | null | undefined,
  listener: () => void,
): () => void {
  if (!address) return () => {};
  const taskKey = runtimeTokenMetricsKey(address);
  const listeners = listenersByTask.get(taskKey) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByTask.set(taskKey, listeners);
  const turn = turnsByTask.get(taskKey);
  if (turn)
    scheduleStreamingPublish(
      { address, turnId: turn.turnId },
      turn,
      Date.now(),
    );
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    listenersByTask.delete(taskKey);
    clearPublishTimer(taskKey);
  };
}
